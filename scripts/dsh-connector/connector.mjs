#!/usr/bin/env node
import { constants, realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { peerContext, peerReplyInstructions } from '../agent-peer/protocol.mjs';
import { PeerBridge } from '../agent-peer/bridge.mjs';
import { targetResolver } from '../agent-peer/policy.mjs';
import { settlePeerResult, createPeerRpc } from '../agent-peer/turn.mjs';

export const VERSION = '0.3.0';
const idOk = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(x);
const hash = x => createHash('sha256').update(x).digest('hex');
const fail = message => { throw new Error(message); };
const options = () => ({ configOptions: [{ id: 'model', name: 'DSH 桌面当前模型', category: 'model', type: 'select', currentValue: 'dsh-desktop', options: [{ value: 'dsh-desktop', name: '沿用 DSH 会话的模型与插件' }] }] });

export function validateConfig(c) {
  if (!c || !/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.test(c.baseUrl) || new URL(c.baseUrl).port > 65535) fail('连接器只接受带端口的本机回环地址。');
  for (const key of ['tokenFile', 'stateDir', 'workspace']) if (typeof c[key] !== 'string' || !isAbsolute(c[key]) || c[key].includes('\0')) fail(`连接器 ${key} 必须是绝对路径。`);
  if (c.conversationId !== undefined && !idOk(c.conversationId)) fail('AgentHarbor 对话编号无效。');
  if (c.sessionId !== undefined && !idOk(c.sessionId)) fail('DSH 会话编号无效。');
  return { ...c, pollMs: Math.max(20, c.pollMs ?? 1500), timeoutMs: Math.max(100, c.timeoutMs ?? 600000) };
}

export class Connector {
  constructor(config, notify = () => {}, callPeer) {
    this.config = validateConfig(config);
    this.notify = notify;
    this.fingerprint = hash(JSON.stringify([config.baseUrl, config.workspace, config.sessionId ?? null]));
    this.reloaded = new Set();
    this.active = new Map();
    this.discovery = new Set();
    this.peerContexts = new Map(); this.callPeer = callPeer;
  }

  async request(path, body) {
    const file = await open(this.config.tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let token;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4096 || (process.getuid && stat.uid !== process.getuid())) fail('DSH 连接令牌文件权限或格式无效。');
      token = (await file.readFile('utf8')).trim();
      if (!/^[\x21-\x7e]+$/.test(token)) fail('DSH 连接令牌为空或格式无效。');
    } finally { await file.close(); }
    const response = await fetch(this.config.baseUrl + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status !== (body === undefined ? 200 : 202)) {
      await response.body?.cancel();
      fail(`DSH 连接器 HTTP ${response.status}。`);
    }
    let size = 0;
    const parts = [];
    for await (const part of response.body) {
      size += part.length;
      if (size > 1024 * 1024) fail('DSH 响应超过读取上限。');
      parts.push(part);
    }
    let data;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))); }
    catch { fail('DSH 响应不是有效 JSON。'); }
    if (data?.ok !== true) fail('DSH 响应未确认成功。');
    return data;
  }

  async check() {
    const health = await this.request('/health');
    if (health.name !== 'dsh-task-dispatch' || health.version !== '0.6.3' || health.auth !== 'token') fail('DSH 中继版本或认证方式不匹配；需要重新验证。');
    const sessions = await this.request('/sessions?cwd=' + encodeURIComponent(this.config.workspace));
    if (!Array.isArray(sessions.sessions)) fail('DSH 会话列表无效。');
    if (this.config.sessionId && !sessions.sessions.some(s => s.sessionId === this.config.sessionId && s.deliverable === true)) fail('绑定的 DSH 会话不可投递。');
    return { connected: true, connectorVersion: VERSION, relayVersion: health.version, workspace: this.config.workspace };
  }

  async targets(conversationId = this.config.conversationId) {
    if (!idOk(conversationId)) fail('AgentHarbor 对话编号无效。');
    const data = await this.request('/sessions');
    if (!Array.isArray(data.sessions)) fail('DSH 会话列表无效。');
    const state = await this.read();
    const selectedSessionId = state.bindings?.[conversationId] ?? null;
    return {
      defaultSessionId: state.remoteSessionId,
      selectedSessionId,
      effectiveSessionId: selectedSessionId ?? state.remoteSessionId,
      pending: Object.values(state.sessions).some(s => s.turn && ((!s.turn.finished && s.turn.phase !== 'prepared') || (s.turn.peerCall?.phase === 'received' && !s.turn.peerCall.resumedAt)) && (!s.conversationId || s.conversationId === conversationId)),
      sessions: data.sessions.filter(s => idOk(s.sessionId)).map(s => ({ sessionId: s.sessionId, title: typeof s.title === 'string' ? s.title : '', cwd: typeof s.cwd === 'string' ? s.cwd : '', deliverable: s.deliverable === true, running: s.running === true, ...(typeof s.reason === 'string' ? { reason: s.reason } : {}) })),
    };
  }

  async bind(conversationId, target) {
    if (!idOk(conversationId) || (target !== null && !idOk(target))) fail('会话编号无效。');
    const unlock = await this.lock();
    try {
      const listing = await this.targets(conversationId);
      if (listing.pending) fail('原 DSH 请求仍待回读，不能切换目标会话。');
      if (target !== null && !listing.sessions.some(s => s.sessionId === target && s.deliverable)) fail('所选 DSH 会话不存在或不可投递。');
      const state = await this.read();
      state.bindings ??= {};
      if (target === null) delete state.bindings[conversationId];
      else state.bindings[conversationId] = target;
      await this.save(state);
      return { ...listing, selectedSessionId: target, effectiveSessionId: target ?? state.remoteSessionId };
    } finally { await unlock(); }
  }

  async lock() {
    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const path = join(this.config.stateDir, 'writer.lock');
    for (let n = 0; n < 3; n++) {
      try {
        const file = await open(path, 'wx', 0o600);
        await file.writeFile(String(process.pid));
        await file.close();
        return () => unlink(path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number(await readFile(path, 'utf8').catch(() => '0'));
        if (!Number.isSafeInteger(owner) || owner <= 0) fail('连接器写锁需要人工核对。');
        try { process.kill(owner, 0); fail('DSH 专用会话已有请求正在处理，请等待或回读原请求。'); }
        catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
        await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    }
    fail('DSH 连接器暂时被占用。');
  }

  async read() {
    try {
      const state = JSON.parse(await readFile(join(this.config.stateDir, 'state.json'), 'utf8'));
      if (state.fingerprint !== this.fingerprint) fail('DSH 绑定已变化，不能沿用原请求账本。');
      return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { fingerprint: this.fingerprint, remoteSessionId: this.config.sessionId ?? null, sessions: {} };
    }
  }

  async save(state) {
    const path = join(this.config.stateDir, 'state.json');
    const tmp = path + '.' + randomUUID();
    const file = await open(tmp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
    await rename(tmp, path);
    const directory = await open(this.config.stateDir, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }

  update(sessionId, update) { this.notify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  text(sessionId, text) { this.update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }

  validateTask(task, turn, state) {
    if (!idOk(task?.taskId) || task.requestId !== turn.requestId || task.text !== (turn.wireText ?? turn.text) || !idOk(task.sessionId) ||
        ((turn.remoteSessionId ?? state.remoteSessionId) ? task.sessionId !== (turn.remoteSessionId ?? state.remoteSessionId) : task.workspace !== this.config.workspace) ||
        !['queued', 'running', 'completed', 'failed', 'awaiting-user', 'unknown', 'timeout'].includes(task.status) ||
        !Number.isSafeInteger(task.afterSeq) || task.afterSeq < -1 ||
        (turn.taskId && task.taskId !== turn.taskId) || (turn.afterSeq !== undefined && task.afterSeq !== turn.afterSeq)) fail('DSH 结果与原请求不匹配，未导入。');
    return task;
  }

  async recover(turn, state) {
    const target = turn.remoteSessionId ?? state.remoteSessionId;
    const filter = target ? 'sessionId=' + encodeURIComponent(target) : 'workspace=' + encodeURIComponent(this.config.workspace);
    const data = await this.request('/tasks?' + filter + '&limit=500');
    if (!Array.isArray(data.tasks)) fail('DSH 任务列表无效。');
    const found = data.tasks.filter(t => t.requestId === turn.requestId);
    if (found.length !== 1) fail('DSH 原请求送达状态无法唯一确认；已保留请求，未重发。');
    return this.validateTask(found[0], turn, state);
  }

  async prompt(sessionId, prompt) {
    if (this.discovery.has(sessionId)) fail('模型发现会话不接收任务。');
    if (!idOk(sessionId) || !Array.isArray(prompt) || !prompt.length || prompt.some(b => b.type !== 'text' || typeof b.text !== 'string')) fail('DSH 连接器目前只接受文本；附件请在 DSH 中处理。');
    const text = prompt.map(b => b.text).join('\n');
    if (!text.trim() || text.length > 50000 || !text.isWellFormed()) fail('DSH 消息为空或超过 50000 字符。');
    const unlock = await this.lock();
    const abort = new AbortController();
    this.active.set(sessionId, abort);
    let pulse;
    try {
      const state = await this.read();
      const session = state.sessions[sessionId];
      if (!session) fail('DSH 本地会话不存在。');
      if (session.conversationId && session.conversationId !== this.config.conversationId) fail('DSH 本地会话属于另一个 AgentHarbor 对话。');
      session.conversationId ??= this.config.conversationId;
      const target = state.bindings?.[session.conversationId] ?? state.remoteSessionId;
      for (const [id, other] of Object.entries(state.sessions)) {
        if (other.turn && !other.turn.finished && other.turn.phase === 'prepared' && !other.turn.taskId && (id !== sessionId || other.turn.text !== text)) {
          // The sending phase is persisted before POST; prepared is proof that this request was never dispatched.
          other.turn.finished = true;
          other.turn.phase = 'not-sent';
          await this.save(state);
        }
      }
      const pending = Object.entries(state.sessions).find(([, s]) => s.turn && !s.turn.finished);
      if (pending && pending[0] !== sessionId) fail('另一会话的 DSH 请求仍未结清，请先回读原请求。');
      const wasReloaded = this.reloaded.delete(sessionId);
      if (session.turn?.finished && session.turn.text === text && (session.turn.remoteSessionId ?? state.remoteSessionId) === target && wasReloaded && session.turn.result) {
        this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: session.turn.requestId, title: '已恢复上次完成的 DSH 请求，未重复派发', kind: 'other', status: 'completed' });
        if (!session.turn.peerCall) this.text(sessionId, session.turn.result);
        return { stopReason: 'end_turn' };
      }
      if (session.turn && !session.turn.finished && session.turn.text !== text) fail('原 DSH 请求仍待回读，未发送新的消息；请先在原对话重试。');
      if (!session.turn || session.turn.finished) {
        for (const other of Object.values(state.sessions)) {
          if (other.conversationId === session.conversationId && other.turn?.peerCall?.phase === 'received' && !other.turn.peerCall.resumedAt) other.turn.peerCall.resumedAt = new Date().toISOString();
        }
        session.turn = { requestId: randomUUID(), text, startedAt: new Date().toISOString(), phase: 'prepared', finished: false, remoteSessionId: target };
        const context = this.peerContexts.get(sessionId);
        if (context) Object.assign(session.turn, { peerContext: context, wireText: text + peerReplyInstructions(context) });
        if (session.turn.wireText?.length > 50000) fail('DSH 消息加协作说明后超过 50000 字符。');
        await this.save(state);
      }
      const turn = session.turn;
      this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: turn.requestId, title: 'DSH 桌面会话：投递与结果回读', kind: 'other', status: 'in_progress' });
      pulse = setInterval(() => this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.requestId, title: 'DSH 仍在处理；正在回读同一请求', status: 'in_progress' }), 15000);
      if (turn.phase === 'prepared') {
        await this.check();
        if (turn.remoteSessionId) {
          const rows = (await this.request('/sessions')).sessions;
          if (!Array.isArray(rows) || !rows.some(s => s.sessionId === turn.remoteSessionId && s.deliverable === true)) fail('目标 DSH 会话不可投递；未改投其他会话。');
        }
        if (abort.signal.aborted) return { stopReason: 'cancelled' };
        // dsh-task-dispatch 0.6.3 does not deduplicate POST /send. Persist before sending; unknown delivery is read back only.
        turn.phase = 'sending';
        await this.save(state);
        try {
          const receipt = await this.request('/send', { requestId: turn.requestId, text: turn.wireText ?? text, ...(turn.remoteSessionId ? { sessionId: turn.remoteSessionId } : { workspace: this.config.workspace }) });
          if (receipt.status !== 'accepted' || receipt.requestId !== turn.requestId || !idOk(receipt.taskId) || !idOk(receipt.sessionId) ||
              (turn.remoteSessionId && receipt.sessionId !== turn.remoteSessionId) || !Number.isSafeInteger(receipt.afterSeq) || receipt.afterSeq < -1) fail('DSH 投递回执无效。');
          turn.taskId = receipt.taskId;
          turn.afterSeq = receipt.afterSeq;
          turn.remoteSessionId = receipt.sessionId;
          if (!state.bindings?.[session.conversationId]) state.remoteSessionId ??= receipt.sessionId;
          turn.phase = 'accepted';
          await this.save(state);
        } catch {
          const recovered = await this.recover(turn, state);
          turn.taskId = recovered.taskId;
          turn.afterSeq = recovered.afterSeq;
          turn.remoteSessionId = recovered.sessionId; if (!state.bindings?.[session.conversationId]) state.remoteSessionId ??= recovered.sessionId;
          turn.phase = 'accepted';
          await this.save(state);
        }
      }
      if (!turn.taskId) {
        const recovered = await this.recover(turn, state);
        turn.taskId = recovered.taskId; turn.afterSeq = recovered.afterSeq;
        turn.remoteSessionId = recovered.sessionId; if (!state.bindings?.[session.conversationId]) state.remoteSessionId ??= recovered.sessionId; turn.phase = 'accepted';
        await this.save(state);
      }
      const deadline = Date.now() + this.config.timeoutMs;
      while (!abort.signal.aborted) {
        const task = this.validateTask((await this.request('/tasks/' + encodeURIComponent(turn.taskId))).task, turn, state);
        if (task.status === 'completed') {
          if (task.attribution !== 'rpc-turn-segment' || !Number.isSafeInteger(task.endSeq) || task.endSeq < task.afterSeq ||
              typeof task.result?.text !== 'string' || !task.result.text.trim() || task.result.text.length > 32000 || task.result.truncated || !task.result.text.isWellFormed()) fail('DSH 成果归属未确认或正文不完整，未导入。');
          turn.result = task.result.text;
          await this.save(state);
          if (await settlePeerResult({ state, turn, sessionId, context: this.peerContexts.get(sessionId), callPeer: this.callPeer, resultText: turn.result, save: value => this.save(value), update: value => this.update(sessionId, value), callerName: 'DSH' })) return { stopReason: 'end_turn' };
          turn.finished = true; turn.phase = 'completed';
          await this.save(state);
          this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.requestId, status: 'completed', title: 'DSH 回复已按原请求核对' });
          this.text(sessionId, turn.result);
          return { stopReason: 'end_turn' };
        }
        if (task.status === 'failed') {
          turn.finished = true; turn.phase = 'failed'; await this.save(state);
          fail(`DSH 任务失败，请在桌面查看原任务 ${turn.taskId}。`);
        }
        if (['awaiting-user', 'unknown', 'timeout'].includes(task.status)) fail(`DSH 状态为 ${task.status}，请在桌面处理后回读原请求 ${turn.taskId}；未重发。`);
        if (Date.now() >= deadline) fail(`DSH 等待超时，原请求 ${turn.taskId} 已保留；未取消远端任务或重发。`);
        await new Promise(resolve => { const timer = setTimeout(done, this.config.pollMs); function done() { clearTimeout(timer); abort.signal.removeEventListener('abort', done); resolve(); } abort.signal.addEventListener('abort', done, { once: true }); });
      }
      this.text(sessionId, '已停止本地等待。DSH 连接器没有远端取消接口，桌面任务可能仍在运行；再次发送前请核对原请求。');
      return { stopReason: 'cancelled' };
    } finally {
      clearInterval(pulse); this.active.delete(sessionId); await unlock();
    }
  }

  async handle(method, params = {}) {
    if (method === 'initialize') {
      this.discovering = params.clientInfo?.name === 'openmausbot-model-discovery';
      return { protocolVersion: 1, agentInfo: { name: 'agentharbor-dsh-connector', version: VERSION }, agentCapabilities: { loadSession: true, promptCapabilities: { image: false } }, authMethods: [] };
    }
    if (method === 'session/new') {
      await this.check();
      const sessionId = randomUUID();
      if (params._meta?.agentharborPeerContext) this.peerContexts.set(sessionId, peerContext(params._meta.agentharborPeerContext));
      if (this.discovering) this.discovery.add(sessionId);
      else {
        const unlock = await this.lock();
        try { const state = await this.read(); state.sessions[sessionId] = { createdAt: new Date().toISOString(), conversationId: this.config.conversationId }; await this.save(state); }
        finally { await unlock(); }
      }
      return { sessionId, ...options() };
    }
    if (method === 'session/load' || method === 'session/resume') {
      if (!(await this.read()).sessions[params.sessionId]) fail('DSH 本地会话不存在。');
      if (params._meta?.agentharborPeerContext) this.peerContexts.set(params.sessionId, peerContext(params._meta.agentharborPeerContext));
      else this.peerContexts.delete(params.sessionId);
      this.reloaded.add(params.sessionId); return options();
    }
    if (method === 'session/set_config_option') {
      if (params.configId !== 'model' || !['agent-default', 'dsh-desktop'].includes(params.value)) fail('模型由 DSH 桌面会话管理。');
      return options();
    }
    if (method === 'session/prompt') return this.prompt(params.sessionId, params.prompt);
    if (method === 'session/cancel') { this.active.get(params.sessionId)?.abort(); return {}; }
    if (method === 'session/close') { this.active.get(params.sessionId)?.abort(); this.discovery.delete(params.sessionId); return {}; }
    fail('不支持的 ACP 方法。');
  }
}

async function main() {
  const i = process.argv.indexOf('--config');
  if (i < 0 || !process.argv[i + 1]) fail('请指定 --config 私有配置文件。');
  const config = JSON.parse(await readFile(process.argv[i + 1], 'utf8'));
  const conversation = process.argv.indexOf('--conversation');
  if (conversation >= 0) config.conversationId = process.argv[conversation + 1];
  const out = value => process.stdout.write(JSON.stringify(value) + '\n');
  const connector = new Connector(config, out);
  const sessionApi = process.argv.indexOf('--session-api');
  if (sessionApi >= 0) {
    try {
      const action = process.argv[sessionApi + 1];
      if (!['list', 'bind'].includes(action)) fail('不支持的会话操作。');
      const target = process.argv.indexOf('--target');
      const data = action === 'list' ? await connector.targets() : await connector.bind(config.conversationId, target < 0 ? null : process.argv[target + 1]);
      out({ ok: true, data });
    } catch (error) { out({ ok: false, error: error.message }); }
    return;
  }
  if (process.argv.includes('--version') || process.argv.includes('--check')) {
    const status = await connector.check();
    console.log(process.argv.includes('--check') ? JSON.stringify(status) : `AgentHarbor DSH connector ${VERSION}`);
    return;
  }
  const lines = createInterface({ input: process.stdin });
  const peerRpc = createPeerRpc(message => { void bridge.fromRemote(message); });
  const bridge = new PeerBridge({ resolveTargets: targetResolver(config), upstream: out, downstream: message => {
    if (peerRpc.receive(message)) return;
    Promise.resolve().then(() => connector.handle(message.method, message.params)).then(
      result => { if (message.id !== undefined) void bridge.fromRemote({ jsonrpc: '2.0', id: message.id, result }); },
      error => { if (message.id !== undefined) void bridge.fromRemote({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message.replace(/(?:Bearer |sk-)[^\s]+/g, '[redacted]') } }); },
    );
  } });
  connector.callPeer = peerRpc.call;
  let hostChain = Promise.resolve();
  lines.on('line', line => {
    let message;
    try { if (line.length > 1024 * 1024) fail('ACP 请求过大。'); message = JSON.parse(line); }
    catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '无效 ACP 请求。' } }); return; }
    hostChain = hostChain.then(() => bridge.fromHost(message)).catch(() => { if (message.id !== undefined) out({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'PEER_NEGOTIATION_FAILED' } }); });
  });
  lines.on('close', () => { bridge.close(); peerRpc.close(); for (const active of connector.active.values()) active.abort(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main().catch(() => { console.error('DSH 连接器启动失败，请检查桌面服务及私有配置。'); process.exitCode = 1; });
