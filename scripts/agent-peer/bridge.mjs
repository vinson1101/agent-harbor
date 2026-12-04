import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { peerArguments, peerContext } from './protocol.mjs';
import { targetResolver } from './policy.mjs';

export class StdioMcp {
  constructor(server) {
    if (server.type && server.type !== 'stdio' || typeof server.command !== 'string' || !Array.isArray(server.args ?? [])) throw new Error('STDIO_AGENTS_REQUIRED');
    const env = Object.fromEntries((server.env ?? []).map(pair => [pair.name, pair.value]));
    this.pending = new Map(); this.sequence = 0;
    this.child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      if (line.length > 1024 * 1024) { this.close(); return; }
      try {
        const message = JSON.parse(line), wait = this.pending.get(message.id);
        if (!wait) return;
        this.pending.delete(message.id); clearTimeout(wait.timer);
        if (message.error) wait.reject(new Error('NATIVE_MCP_REFUSED')); else wait.resolve(message.result);
      } catch { this.close(); }
    });
    this.child.stdin.on('error', () => this.close());
    this.child.on('error', () => this.close());
    this.child.on('exit', () => this.close());
  }
  request(method, params) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('NATIVE_MCP_CLOSED')); return; }
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('NATIVE_MCP_RECEIPT_UNKNOWN')); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async ready() {
    await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agentharbor-peer-bridge', version: '1.0.0' } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listed = await this.request('tools/list', {});
    if (!listed.tools?.some(tool => tool.name === 'coordinate_bots')) throw new Error('NATIVE_COORDINATE_NOT_GRANTED');
  }
  close() {
    if (this.closed) return;
    this.closed = true; this.lines.close(); this.child.kill('SIGTERM');
    for (const wait of this.pending.values()) { clearTimeout(wait.timer); wait.reject(new Error('NATIVE_MCP_CLOSED')); }
    this.pending.clear();
  }
}

export class PeerBridge {
  constructor({ targets = [], resolveTargets, upstream, downstream, createMcp = server => new StdioMcp(server) }) {
    this.resolveTargets = resolveTargets ?? (async () => targets); this.upstream = upstream; this.downstream = downstream; this.createMcp = createMcp;
    this.bindings = new Map(); this.sessions = new Map(); this.prompts = new Map(); this.calls = new Set();
    if (targets.length) peerContext({ nonce: randomUUID(), targets });
  }
  async fromHost(message) {
    if (['session/new', 'session/load', 'session/resume'].includes(message.method)) {
      const params = { ...message.params }, servers = params.mcpServers ?? [];
      const agents = servers.filter(server => server.name === 'agents');
      if (agents.length === 0) { this.downstream(message); return; }
      if (agents.length !== 1 || servers.length !== 1) throw new Error('ONLY_NATIVE_AGENTS_GRANTED');
      const client = this.createMcp(agents[0]);
      let targets;
      try { await client.ready(); targets = await this.resolveTargets(agents[0], client); } catch (error) { client.close(); throw error; }
      params.mcpServers = [];
      if (!targets.length) {
        client.close();
        params._meta = { ...params._meta }; delete params._meta.agentharborPeerContext;
        this.downstream({ ...message, params }); return;
      }
      const context = peerContext({ nonce: randomUUID(), targets });
      this.bindings.set(message.id, { client, context, server: agents[0], sessionId: params.sessionId });
      params.mcpServers = [];
      params._meta = { ...params._meta, agentharborPeerContext: context };
      this.downstream({ ...message, params }); return;
    }
    if (message.method === 'session/prompt') this.prompts.set(message.id, message.params.sessionId);
    if (['session/cancel', 'session/close'].includes(message.method)) {
      for (const [id, session] of this.prompts) if (session === message.params.sessionId) this.prompts.delete(id);
    }
    this.downstream(message);
  }
  async fromRemote(message) {
    if (message.method === 'agentharbor/coordinate_bots') {
      try {
        const p = message.params, bound = this.sessions.get(p.sessionId);
        if (!bound || p.nonce !== bound.context.nonce || ![...this.prompts.values()].includes(p.sessionId) ||
            !/^[a-f0-9-]{36}$/.test(p.requestId ?? '') || this.calls.has(p.requestId)) throw new Error('PEER_CALL_NOT_ACTIVE');
        const args = peerArguments(p.arguments, bound.context);
        const currentTargets = await this.resolveTargets(bound.server, bound.client);
        peerArguments(args, { ...bound.context, targets: currentTargets });
        if (this.sessions.get(p.sessionId) !== bound || ![...this.prompts.values()].includes(p.sessionId) || this.calls.has(p.requestId)) throw new Error('PEER_CALL_NOT_ACTIVE');
        this.calls.add(p.requestId);
        const result = await bound.client.request('tools/call', { name: 'coordinate_bots', arguments: args });
        this.downstream({ jsonrpc: '2.0', id: message.id, result });
      } catch { this.downstream({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'PEER_CALL_REFUSED_OR_RECEIPT_UNKNOWN' } }); }
      return;
    }
    const binding = this.bindings.get(message.id);
    if (binding) {
      this.bindings.delete(message.id);
      const id = message.result?.sessionId ?? binding.sessionId;
      if (!message.error && id) { this.sessions.get(id)?.client.close(); this.sessions.set(id, binding); }
      else binding.client.close();
    }
    if (!message.method) this.prompts.delete(message.id);
    this.upstream(message);
  }
  close() {
    for (const value of [...this.bindings.values(), ...this.sessions.values()]) value.client.close();
    this.bindings.clear(); this.sessions.clear(); this.prompts.clear();
  }
}

export function wirePeerBridge(child, config = {}, input = process.stdin, output = process.stdout) {
  const write = (stream, message) => stream.write(JSON.stringify(message) + '\n');
  const bridge = new PeerBridge({ ...(Array.isArray(config) ? { targets: config } : { resolveTargets: targetResolver(config) }), upstream: message => write(output, message), downstream: message => write(child.stdin, message) });
  const host = createInterface({ input }), remote = createInterface({ input: child.stdout });
  let hostChain = Promise.resolve();
  const parse = line => { if (line.length > 1024 * 1024) throw new Error('RPC_TOO_LARGE'); return JSON.parse(line); };
  host.on('line', line => {
    let message;
    try { message = parse(line); } catch { return; }
    hostChain = hostChain.then(() => bridge.fromHost(message)).catch(error => {
      const code = /^[A-Z_]{1,80}$/.test(error.message ?? '') ? error.message : 'PEER_NEGOTIATION_FAILED';
      if (message.id !== undefined) write(output, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: code } });
    });
  });
  remote.on('line', line => { try { void bridge.fromRemote(parse(line)).catch(() => bridge.close()); } catch { bridge.close(); } });
  child.stdin.on('error', () => bridge.close());
  host.on('close', () => { bridge.close(); child.stdin.end(); });
  child.on('exit', () => { bridge.close(); host.close(); remote.close(); });
  return bridge;
}
