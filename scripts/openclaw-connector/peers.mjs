import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { peerContext, peerReplyInstructions } from '../agent-peer/protocol.mjs';
import { settlePeerResult } from '../agent-peer/turn.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

export class OpenClawPeers {
  constructor(config, { upstream, downstream, callPeer }) {
    Object.assign(this, { config, upstream, downstream, callPeer });
    this.bindings = new Map(); this.sessions = new Map(); this.prompts = new Map();
    this.fingerprint = digest(JSON.stringify([config.host, config.agent, config.namespace, config.workspace]));
  }
  update(sessionId, update) { this.upstream({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  async lock(key) {
    if (!this.config.peerStateDir) throw new Error('OPENCLAW_PRIVATE_PEER_STATE_REQUIRED');
    await mkdir(this.config.peerStateDir, { recursive: true, mode: 0o700 });
    const path = join(this.config.peerStateDir, digest(key) + '.lock');
    for (let n = 0; n < 3; n++) {
      try {
        const file = await open(path, 'wx', 0o600);
        try { await file.writeFile(String(process.pid)); } finally { await file.close(); }
        return () => unlink(path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number(await readFile(path, 'utf8').catch(() => '0'));
        if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('OPENCLAW_LOCK_REQUIRES_REVIEW');
        try { process.kill(owner, 0); throw new Error('OPENCLAW_CONVERSATION_BUSY'); }
        catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
        await unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
      }
    }
    throw new Error('OPENCLAW_CONVERSATION_BUSY');
  }
  async read(key) {
    const path = join(this.config.peerStateDir, digest(key) + '.json');
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      let state;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.mode & 0o077 || stat.size > 1024 * 1024 || stat.uid !== process.getuid()) throw new Error('OPENCLAW_PRIVATE_STATE_REQUIRED');
        state = JSON.parse(await file.readFile('utf8'));
      } finally { await file.close(); }
      if (state.fingerprint !== this.fingerprint || state.key !== key) throw new Error('OPENCLAW_STATE_BINDING_CHANGED');
      return state;
    } catch (error) { if (error.code !== 'ENOENT') throw error; return { fingerprint: this.fingerprint, key }; }
  }
  async save(state) {
    const path = join(this.config.peerStateDir, digest(state.key) + '.json'), tmp = path + '.' + randomUUID();
    const file = await open(tmp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
    await rename(tmp, path);
    const dir = await open(this.config.peerStateDir, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  async fromHost(message, key) {
    if (['session/new', 'session/load', 'session/resume'].includes(message.method)) {
      const context = message.params?._meta?.agentharborPeerContext;
      this.bindings.set(message.id, { key, sessionId: message.params?.sessionId, context: context ? peerContext(context) : null, reloaded: message.method !== 'session/new' });
    }
    if (['session/cancel', 'session/close'].includes(message.method)) {
      for (const item of this.prompts.values()) if (item.sessionId === message.params?.sessionId) item.cancelled = true;
    }
    if (message.method !== 'session/prompt') { this.downstream(message); return; }
    const binding = this.sessions.get(message.params?.sessionId);
    if (!binding?.context && !this.config.peerStateDir) { this.downstream(message); return; }
    if (!binding) throw new Error('OPENCLAW_SESSION_BINDING_REQUIRED');
    const blocks = message.params.prompt;
    if (!Array.isArray(blocks) || !blocks.length || blocks.some(p => p.type !== 'text' || typeof p.text !== 'string')) throw new Error('OPENCLAW_PEER_TEXT_ONLY');
    const text = blocks.map(p => p.text).join('\n');
    if (!text.trim() || text.length > 50000 || !text.isWellFormed()) throw new Error('OPENCLAW_PROMPT_INVALID');
    const unlock = await this.lock(binding.key);
    let retained = false;
    try {
      const state = await this.read(binding.key), previous = state.turn, reloaded = binding.reloaded;
      binding.reloaded = false;
      if (previous && !previous.finished) throw new Error('OPENCLAW_PREVIOUS_TURN_UNKNOWN_NO_RESEND');
      if (previous?.finished && reloaded && previous.text === text) {
        if (!previous.peerCall) this.update(message.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: previous.result.text } });
        this.upstream({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }); return;
      }
      const wireText = text + (binding.context ? peerReplyInstructions(binding.context) : '');
      if (wireText.length > 60000) throw new Error('OPENCLAW_WIRE_PROMPT_TOO_LARGE');
      if (previous?.peerCall?.phase === 'received') {
        const body = JSON.parse(previous.peerCall.receipt.content.filter(p => p.type === 'text').map(p => p.text).join('\n'));
        state.peerReceipts = [...(state.peerReceipts ?? []), { turnId: previous.id, requestId: previous.peerCall.requestId, promptDigest: digest(previous.text), receipts: body.receipts.map(r => ({ botId: r.botId, requestId: r.requestId, outcome: r.outcome })) }].slice(-32);
      }
      state.turn = { id: randomUUID(), text, wireText, peerContext: binding.context, phase: 'sending', finished: false, startedAt: new Date().toISOString() };
      await this.save(state);
      this.prompts.set(message.id, { state, binding, sessionId: message.params.sessionId, unlock, text: '', cancelled: false });
      retained = true;
      this.downstream({ ...message, params: { ...message.params, prompt: [{ type: 'text', text: wireText }] } });
    } finally { if (!retained) await unlock(); }
  }
  async fromRemote(message) {
    const binding = !message.method && this.bindings.get(message.id);
    if (binding) {
      this.bindings.delete(message.id);
      const sessionId = message.result?.sessionId ?? binding.sessionId;
      if (!message.error && sessionId) this.sessions.set(sessionId, binding);
    }
    if (message.method === 'session/update') {
      const active = [...this.prompts.values()].filter(p => p.sessionId === message.params?.sessionId);
      if (active.length === 1 && message.params.update?.sessionUpdate === 'agent_message_chunk') {
        const block = message.params.update.content, item = active[0];
        if (block?.type !== 'text' || typeof block.text !== 'string') item.invalid = true;
        else if (item.text.length + block.text.length > 32000) item.invalid = true;
        else item.text += block.text;
        return;
      }
    }
    const item = !message.method && this.prompts.get(message.id);
    if (!item) { this.upstream(message); return; }
    this.prompts.delete(message.id);
    try {
      if (item.cancelled || message.error || message.result?.stopReason !== 'end_turn') {
        item.state.turn.phase = 'unconfirmed'; await this.save(item.state);
        this.upstream(item.cancelled && !message.error ? { ...message, result: { stopReason: 'cancelled' } } : message); return;
      }
      if (item.invalid || !item.text.trim() || !item.text.isWellFormed()) throw new Error('OPENCLAW_RESULT_INCOMPLETE');
      const turn = item.state.turn; turn.result = { text: item.text }; turn.phase = 'result-received'; await this.save(item.state);
      const peer = await settlePeerResult({ state: item.state, turn, sessionId: item.sessionId, context: item.binding.context, callPeer: this.callPeer, save: value => this.save(value), update: value => this.update(item.sessionId, value), callerName: 'OpenClaw' });
      if (!peer) {
        turn.finished = true; turn.phase = 'completed'; await this.save(item.state);
        this.update(item.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: item.text } });
      }
      this.upstream(message);
    } catch (error) {
      this.upstream({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: /^[A-Z_]+$/.test(error.message) ? error.message : 'OPENCLAW_PEER_RECEIPT_UNCONFIRMED' } });
    } finally { await item.unlock(); }
  }
  close() {
    // A lost ACP result has no authoritative result-query endpoint in OpenClaw 2026.8.34. Keep its sending record and refuse automatic replay.
    for (const item of this.prompts.values()) { item.cancelled = true; void item.unlock().catch(() => {}); }
    this.prompts.clear();
  }
}
