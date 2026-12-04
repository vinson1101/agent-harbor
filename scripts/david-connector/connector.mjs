#!/usr/bin/env node
import { constants, realpathSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parsePeerCall, peerContext, peerInstructions } from './peer-protocol.mjs';

export const VERSION = '0.2.0';
const id = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(x);
const digest = x => 'sha256:' + createHash('sha256').update(x).digest('hex');
const fail = code => { throw new ConnectorError(code); };
class ConnectorError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }
const options = () => ({ configOptions: [{ id: 'model', name: 'David 原会话', category: 'model', type: 'select', currentValue: 'david-session', options: [{ value: 'david-session', name: '沿用 David 会话的模型与工具' }] }] });

export function validateConfig(c) {
  if (!c || !/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.test(c.baseUrl) || Number(new URL(c.baseUrl).port) > 65535) fail('INVALID_LOCAL_ENDPOINT');
  for (const key of ['tokenFile', 'stateDir', 'runtimeDb']) if (typeof c[key] !== 'string' || !isAbsolute(c[key]) || c[key].includes('\0')) fail('INVALID_PRIVATE_PATH');
  for (const key of ['repositoryId', 'routeId', 'ownerId']) if (!id(c[key])) fail('INVALID_BINDING');
  for (const [key, min, max] of [['pollMs', 20, 60000], ['timeoutMs', 100, 3600000], ['requestTimeoutMs', 100, 30000]]) {
    if (c[key] !== undefined && (!Number.isSafeInteger(c[key]) || c[key] < min || c[key] > max)) fail('INVALID_TIMEOUT');
  }
  return { pollMs: 2000, timeoutMs: 600000, requestTimeoutMs: 10000, ...c };
}

async function privateRead(path, maxSize = 4 * 1024 * 1024) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.mode & 0o077 || s.size > maxSize || (process.getuid && s.uid !== process.getuid())) fail('PRIVATE_FILE_REQUIRED');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export class Connector {
  constructor(config, notify = () => {}, callPeer) {
    this.config = validateConfig(config); this.notify = notify;
    this.fingerprint = digest(JSON.stringify([config.baseUrl, config.repositoryId, config.routeId, config.ownerId, config.runtimeDb]));
    this.active = new Map(); this.reloaded = new Set(); this.discovery = new Set();
    this.peerContexts = new Map(); this.callPeer = callPeer;
  }
  async request(path, body, key) {
    const token = (await privateRead(this.config.tokenFile, 4096)).trim();
    if (!/^[\x21-\x7e]{16,4096}$/.test(token)) fail('INVALID_TOKEN_FILE');
    let response;
    try {
      response = await fetch(this.config.baseUrl + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(this.config.requestTimeoutMs),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const parts = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) fail('RESPONSE_TOO_LARGE');
        parts.push(chunk);
      }
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
      if (!response.ok) throw new ConnectorError(/^[A-Z_]{1,64}$/.test(data.code) ? data.code : 'HTTP_ERROR', response.status);
      return data;
    } catch (error) { if (error instanceof ConnectorError) throw error; fail('TRANSPORT_UNKNOWN'); }
  }
  async check() {
    const catalog = await this.request('/v1/catalog');
    if (catalog.repositoryId !== this.config.repositoryId || !catalog.routes?.some(r => r.id === this.config.routeId && r.principalId === this.config.ownerId && r.dispatch === 'grok')) fail('DAVID_ROUTE_UNAVAILABLE');
    return { connected: true, connectorVersion: VERSION, repositoryId: this.config.repositoryId, routeId: this.config.routeId };
  }
  async lock() {
    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 });
    const directory = await open(this.config.stateDir, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const s = await directory.stat(); if (!s.isDirectory() || s.mode & 0o077 || (process.getuid && s.uid !== process.getuid())) fail('PRIVATE_DIRECTORY_REQUIRED'); }
    finally { await directory.close(); }
    const path = join(this.config.stateDir, 'writer.lock');
    for (let n = 0; n < 3; n++) {
      try {
        const file = await open(path, 'wx', 0o600);
        try { await file.writeFile(String(process.pid)); await file.sync(); } finally { await file.close(); }
        return () => unlink(path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const reaperPath = join(this.config.stateDir, 'reaper.lock');
        let reaper;
        try { reaper = await open(reaperPath, 'wx', 0o600); }
        catch (e) { if (e.code === 'EEXIST') fail('LOCK_RECOVERY_BUSY'); throw e; }
        try {
          const pid = Number(await privateRead(path, 32));
          if (!Number.isSafeInteger(pid) || pid <= 0) fail('LOCK_REVIEW_REQUIRED');
          try { process.kill(pid, 0); fail('DAVID_BUSY'); }
          catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
          await unlink(path);
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        finally { await reaper.close(); await unlink(reaperPath); }
      }
    }
    fail('DAVID_BUSY');
  }
  async read() {
    try {
      const state = JSON.parse(await privateRead(join(this.config.stateDir, 'state.json')));
      if (state.schema !== 'agentharbor.david-state.v1' || state.fingerprint !== this.fingerprint || !state.sessions) fail('STATE_BINDING_CHANGED');
      return state;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return { schema: 'agentharbor.david-state.v1', fingerprint: this.fingerprint, sessions: {} };
    }
  }
  async save(state) {
    const path = join(this.config.stateDir, 'state.json'), tmp = path + '.' + randomUUID();
    const file = await open(tmp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
    await rename(tmp, path);
    const dir = await open(this.config.stateDir, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  update(sessionId, update) { this.notify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  text(sessionId, text) { this.update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }
  async operation(state, turn, action, path, payload) {
    let op = turn[action];
    if (!op) {
      op = turn[action] = { key: `${turn.id}-${action}`, phase: 'prepared', payload };
      await this.save(state);
    }
    if (op.phase === 'completed') return op.receipt;
    if (op.phase === 'prepared') {
      // Persist before a possible write. A restart or lost response may only query this original key.
      op.phase = 'sending'; await this.save(state);
      try { op.receipt = await this.request(path, op.payload, op.key); }
      catch (error) { op.lastError = { code: error instanceof ConnectorError ? error.code : 'TRANSPORT_UNKNOWN', ...(error.status ? { status: error.status } : {}) }; await this.save(state); }
    }
    if (!op.receipt || op.receipt.state !== 'completed') {
      try { op.receipt = await this.request(`/v1/requests/${op.key}?action=${action}`); }
      catch (e) { fail(e.status === 404 ? 'ORIGINAL_REQUEST_UNCONFIRMED_NO_RESEND' : 'RECEIPT_UNAVAILABLE_NO_RESEND'); }
    }
    const r = op.receipt;
    if (r.state !== 'completed' || !id(r.operationId) || !r.result) fail('OPERATION_NOT_CONFIRMED');
    if (action === 'record_create') {
      if (!id(r.result.recordId) || !id(r.result.version) || r.result.withdrawnAt) fail('RECORD_NOT_CONFIRMED');
    } else if (action === 'material_register') {
      if (!id(r.result.materialId) || r.result.recordId !== turn.record_create.receipt.result.recordId ||
          r.result.recordVersion !== turn.record_create.receipt.result.version || r.result.contentDigest !== turn.inputDigest ||
          r.result.routeIds?.length !== 1 || r.result.routeIds[0] !== this.config.routeId) fail('INPUT_MATERIAL_MISMATCH');
    } else if (!/^T-\d+$/.test(r.result.taskId) || !id(r.result.version) ||
      (turn.taskId && r.result.taskId !== turn.taskId) ||
      (action === 'create' && (r.result.repositoryId !== this.config.repositoryId || !id(r.result.deliveryId))) ||
      (action === 'dispatch' && !id(r.result.dispatchId))) fail('OPERATION_NOT_CONFIRMED');
    op.phase = 'completed'; await this.save(state); return r;
  }
  async task(turn) {
    const task = await this.request(`/v1/tasks/${turn.taskId}?repositoryId=${encodeURIComponent(this.config.repositoryId)}`);
    if (task.repositoryId !== this.config.repositoryId || task.taskId !== turn.taskId || task.deliveryId !== turn.deliveryId || task.owner !== this.config.ownerId || task.consistency !== 'verified' ||
        (turn.dispatchId && task.dispatch?.id !== turn.dispatchId)) fail('TASK_BINDING_MISMATCH');
    return task;
  }
  async result(turn, task) {
    const artifact = task.artifacts?.find(a => a.artifactId === task.dispatch.artifactId && a.artifactVersion === task.dispatch.artifactVersion);
    if (task.state !== 'delivered' || task.deliveryState !== 'claimed' || !artifact || artifact.dispatchId !== turn.dispatchId ||
        artifact.deliveryId !== turn.deliveryId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(artifact.executionId) || artifact.actor !== this.config.ownerId ||
        !id(artifact.artifactId) || !Number.isSafeInteger(artifact.artifactVersion) || artifact.artifactVersion < 1 || !id(artifact.sourceRef)) fail('RESULT_BINDING_MISMATCH');
    // Workbench 01c0c0f omits execution identity from HTTP snapshots. Read only this dispatch to bind its original claim.
    const db = new DatabaseSync(this.config.runtimeDb, { readOnly: true });
    try {
      const row = db.prepare('SELECT document FROM dispatches WHERE id=? AND task_id=?').get(turn.dispatchId, turn.taskId);
      const dispatch = row && JSON.parse(row.document);
      if (!dispatch || dispatch.kind !== 'grok' || dispatch.state !== 'completed' || dispatch.owner !== this.config.ownerId ||
          dispatch.input.deliveryId !== turn.deliveryId || dispatch.executionId !== artifact.executionId ||
          dispatch.artifactId !== artifact.artifactId || dispatch.artifactVersion !== artifact.artifactVersion) fail('EXECUTION_BINDING_MISMATCH');
      const claim = db.prepare("SELECT document FROM operations WHERE task_id=? AND action='claim' AND principal=?").all(turn.taskId, this.config.ownerId)
        .map(r => JSON.parse(r.document)).filter(op => op.plan?.dispatchId === turn.dispatchId && op.plan?.executionId === artifact.executionId && op.plan?.deliveryId === turn.deliveryId);
      if (claim.length !== 1 || claim[0].state !== 'completed') fail('CLAIM_BINDING_MISMATCH');
    } finally { db.close(); }
    const result = await this.request('/v1/materials/' + artifact.sourceRef);
    if (result.id !== artifact.sourceRef || typeof result.body !== 'string' || !result.body.trim() || result.body.length > 8000 ||
        !result.body.isWellFormed() || digest(result.body) !== artifact.contentDigest || result.contentDigest !== artifact.contentDigest) fail('RESULT_DIGEST_MISMATCH');
    return { text: result.body, artifactId: artifact.artifactId, artifactVersion: artifact.artifactVersion, contentDigest: artifact.contentDigest,
      sourceRef: artifact.sourceRef, executionId: artifact.executionId, userAcceptance: 'pending' };
  }
  async prompt(sessionId, prompt) {
    if (this.discovery.has(sessionId)) fail('DISCOVERY_CANNOT_SEND');
    if (!id(sessionId) || !Array.isArray(prompt) || !prompt.length || prompt.some(b => b.type !== 'text' || typeof b.text !== 'string')) fail('TEXT_ONLY');
    const text = prompt.map(b => b.text).join('\n');
    if (!text.trim() || text.length > 8000 || !text.isWellFormed()) fail('TEXT_LIMIT_8000');
    const unlock = await this.lock(), abort = new AbortController();
    this.active.set(sessionId, abort);
    let pulse;
    try {
      const state = await this.read(), session = state.sessions[sessionId];
      if (!session) fail('SESSION_NOT_FOUND');
      const pending = Object.entries(state.sessions).find(([, s]) => s.turns.some(t => !t.finished));
      if (pending && pending[0] !== sessionId) fail('PENDING_DAVID_TURN');
      let turn = session.turns.at(-1);
      const reloaded = this.reloaded.delete(sessionId);
      if (turn?.finished && reloaded && turn.text === text && turn.result) {
        const current = await this.task(turn);
        if (current.dispatch.state !== 'completed') fail('RESULT_NO_LONGER_AVAILABLE');
        const verified = await this.result(turn, current);
        if (verified.artifactId !== turn.result.artifactId || verified.artifactVersion !== turn.result.artifactVersion || verified.contentDigest !== turn.result.contentDigest) fail('RESULT_BINDING_MISMATCH');
        if (!turn.peerCall) this.text(sessionId, turn.result.text);
        return { stopReason: 'end_turn' };
      }
      if (turn && !turn.finished && turn.text !== text) fail('RESUME_ORIGINAL_TEXT_ONLY');
      if (!turn || turn.finished) {
        turn = { id: randomUUID(), text, inputDigest: digest(text), startedAt: new Date().toISOString(), finished: false,
          ...(this.peerContexts.has(sessionId) ? { peerContext: this.peerContexts.get(sessionId) } : {}) };
        session.turns.push(turn); await this.save(state);
      }
      this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: turn.id, kind: 'other', title: 'David：投递并等待真实成果', status: 'in_progress' });
      pulse = setInterval(() => this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.id, title: '正在回读原 David 任务；尚未收到成果', status: 'in_progress' }), 15000);
      if (!turn.taskId) {
        await this.check();
        if (abort.signal.aborted) return { stopReason: 'cancelled' };
        const record = await this.operation(state, turn, 'record_create', '/v1/records', { kind: 'note', body: text });
        const material = await this.operation(state, turn, 'material_register', '/v1/materials', {
          recordId: record.result.recordId, recordVersion: record.result.version, routeIds: [this.config.routeId],
        });
        const receipt = await this.operation(state, turn, 'create', '/v1/tasks', {
          goal: '完成 AgentHarbor 发来的这条文本任务；仅按给定材料答复。', ownerRouteId: this.config.routeId,
          deliverable: '按用户要求完成一份文本回复，保留指定事实与格式。只使用给定材料与任务回调，不浏览其他资料、不对外发布、不变更账户、不代替用户验收。先领取，再提交一条简短讨论和文本成果；写入未知时只查原回执，不换键重发。' +
            (turn.peerContext ? peerInstructions(turn.peerContext) : '本轮未授予协作工具，不委派其他 Agent。'),
          allowedActions: ['read_materials', 'report_progress', 'post_message', 'submit_artifact'], materialRefs: [material.result.materialId],
          sourceRecord: { recordId: record.result.recordId, recordVersion: record.result.version },
        });
        Object.assign(turn, { taskId: receipt.result.taskId, deliveryId: receipt.result.deliveryId }); await this.save(state);
      }
      if (!turn.dispatchId) {
        const task = await this.task(turn);
        if (!turn.dispatch && (task.state !== 'assigned' || task.dispatch)) fail('TASK_NOT_DISPATCHABLE');
        if (!turn.dispatch) {
          if (task.materialRefs?.length !== 1 || task.materialRefs[0] !== turn.material_register.receipt.result.materialId) fail('INPUT_MATERIAL_MISMATCH');
          const input = await this.request('/v1/materials/' + task.materialRefs[0]);
          if (input.contentDigest !== turn.inputDigest || typeof input.body !== 'string' || digest(input.body) !== turn.inputDigest) fail('INPUT_MATERIAL_MISMATCH');
        }
        if (abort.signal.aborted) return { stopReason: 'cancelled' };
        const receipt = await this.operation(state, turn, 'dispatch', `/v1/tasks/${turn.taskId}/dispatch`, { repositoryId: this.config.repositoryId, expectedVersion: task.version });
        turn.dispatchId = receipt.result.dispatchId; await this.save(state);
      }
      const deadline = Date.now() + this.config.timeoutMs;
      while (!abort.signal.aborted) {
        const task = await this.task(turn);
        if (task.dispatch.state === 'completed') {
          turn.result = await this.result(turn, task);
          let args;
          try { args = parsePeerCall(turn.result.text, turn.peerContext); } catch { fail('PEER_ARTIFACT_REFUSED'); }
          if (args) {
            if (!this.callPeer || !this.peerContexts.has(sessionId)) fail('PEER_CONTEXT_UNAVAILABLE');
            if (turn.peerCall?.phase === 'sending') fail('PEER_RECEIPT_UNKNOWN_NO_RESEND');
            if (!turn.peerCall) {
              turn.peerCall = { phase: 'sending', arguments: args, requestId: randomUUID() };
              await this.save(state);
              this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId: turn.peerCall.requestId, kind: 'other', title: 'coordinate_bots：David 请求 DSH 协作', status: 'in_progress', rawInput: args });
              turn.peerCall.receipt = await this.callPeer({ sessionId, nonce: this.peerContexts.get(sessionId).nonce, requestId: turn.peerCall.requestId, arguments: args });
              turn.peerCall.phase = 'received'; await this.save(state);
            }
            const receipt = turn.peerCall.receipt;
            let body;
            try { body = JSON.parse(receipt.content.filter(part => part.type === 'text').map(part => part.text).join('\n')); } catch { fail('PEER_RECEIPT_INVALID'); }
            if (receipt.isError || body.error || !body.receipts?.some(item => item.botId === args.bot_ids[0] && ['queued', 'injected'].includes(item.outcome) && item.requestId)) fail('PEER_DELIVERY_NOT_CONFIRMED');
            turn.finished = true; await this.save(state);
            this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.peerCall.requestId, title: 'DSH 已接收；原生任务树等待结果后续接 David', status: 'completed', rawOutput: body });
            this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.id, title: `${turn.taskId}：David 协作请求已验证并交给原生任务树`, status: 'completed' });
            return { stopReason: 'end_turn' };
          }
          turn.finished = true; await this.save(state);
          this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: turn.id, title: `${turn.taskId}：David 成果已核对，待用户验收`, status: 'completed' });
          this.text(sessionId, turn.result.text); return { stopReason: 'end_turn' };
        }
        if (['paused', 'cancelled', 'archived'].includes(task.state) || ['failed', 'blocked'].includes(task.dispatch.state)) fail('REMOTE_STOPPED_OR_BLOCKED_REVIEW_REQUIRED');
        if (Date.now() >= deadline) fail('WAIT_TIMEOUT_RESUME_ORIGINAL_REQUEST');
        await new Promise(resolve => { const timer = setTimeout(done, this.config.pollMs); function done() { clearTimeout(timer); abort.signal.removeEventListener('abort', done); resolve(); } abort.signal.addEventListener('abort', done, { once: true }); });
      }
      this.text(sessionId, '已停止本地等待，David 远端执行未确认停止；原任务已保存，恢复时只回读原请求。');
      return { stopReason: 'cancelled' };
    } finally { clearInterval(pulse); this.active.delete(sessionId); await unlock(); }
  }
  async handle(method, params = {}) {
    if (['session/new', 'session/load', 'session/resume'].includes(method) &&
        (!Array.isArray(params.mcpServers ?? []) || (params.mcpServers ?? []).length)) fail('DAVID_USES_OWN_TOOLS_SET_NATIVE_SCOPE');
    if (method === 'initialize') {
      this.discovering = params.clientInfo?.name === 'openmausbot-model-discovery';
      return { protocolVersion: 1, agentInfo: { name: 'agentharbor-david-connector', version: VERSION }, agentCapabilities: { loadSession: true, promptCapabilities: { image: false } }, authMethods: [] };
    }
    if (method === 'session/new') {
      await this.check(); const sessionId = randomUUID();
      if (this.discovering) this.discovery.add(sessionId);
      else {
        const unlock = await this.lock();
        try { const state = await this.read(); state.sessions[sessionId] = { turns: [] }; await this.save(state); } finally { await unlock(); }
      }
      if (params._meta?.agentharborPeerContext) this.peerContexts.set(sessionId, peerContext(params._meta.agentharborPeerContext));
      return { sessionId, ...options() };
    }
    if (method === 'session/load' || method === 'session/resume') {
      if (!id(params.sessionId) || !(await this.read()).sessions[params.sessionId]) fail('SESSION_NOT_FOUND');
      this.reloaded.add(params.sessionId);
      if (params._meta?.agentharborPeerContext) this.peerContexts.set(params.sessionId, peerContext(params._meta.agentharborPeerContext));
      else this.peerContexts.delete(params.sessionId);
      return options();
    }
    if (method === 'session/set_config_option') {
      if (params.configId !== 'model' || !['agent-default', 'david-session'].includes(params.value)) fail('MODEL_MANAGED_BY_DAVID');
      return options();
    }
    if (method === 'session/prompt') return this.prompt(params.sessionId, params.prompt);
    if (method === 'session/cancel' || method === 'session/close') { this.active.get(params.sessionId)?.abort(); return {}; }
    fail('UNSUPPORTED_ACP_METHOD');
  }
}

async function main() {
  const i = process.argv.indexOf('--config');
  if (process.argv.includes('--version')) { console.log(`AgentHarbor David connector ${VERSION}`); return; }
  if (i < 0 || !process.argv[i + 1]) fail('CONFIG_REQUIRED');
  const config = JSON.parse(await privateRead(process.argv[i + 1]));
  const out = value => process.stdout.write(JSON.stringify(value) + '\n');
  const pending = new Map();
  const callPeer = params => new Promise((resolve, reject) => {
    const id = 'peer-' + params.requestId;
    const timer = setTimeout(() => { pending.delete(id); reject(new ConnectorError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); }, 45000);
    pending.set(id, { resolve, reject, timer });
    out({ jsonrpc: '2.0', id, method: 'agentharbor/coordinate_bots', params });
  });
  const connector = new Connector(config, out, callPeer);
  if (process.argv.includes('--check')) { out(await connector.check()); return; }
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    let m;
    try { if (line.length > 65536) fail('ACP_REQUEST_TOO_LARGE'); m = JSON.parse(line); }
    catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'INVALID_ACP_REQUEST' } }); return; }
    if (!m.method && pending.has(m.id)) {
      const wait = pending.get(m.id); pending.delete(m.id); clearTimeout(wait.timer);
      if (m.error) wait.reject(new ConnectorError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); else wait.resolve(m.result);
      return;
    }
    Promise.resolve().then(() => connector.handle(m.method, m.params)).then(
      result => { if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result }); },
      error => { if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: error instanceof ConnectorError ? error.code : 'CONNECTOR_STORAGE_OR_PROTOCOL_ERROR' } }); },
    );
  });
  lines.on('close', () => {
    for (const abort of connector.active.values()) abort.abort();
    for (const wait of pending.values()) { clearTimeout(wait.timer); wait.reject(new ConnectorError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); }
    pending.clear();
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main().catch(() => { console.error('David connector could not start; check private config and local task service.'); process.exitCode = 1; });
