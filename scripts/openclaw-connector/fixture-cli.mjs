import { spawn } from 'node:child_process';
import { readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { wireOpenClaw } from './connector.mjs';
import { reply } from '../agent-peer/direct-fixture.mjs';

if (process.argv[2] !== '--synthetic-remote') {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const child = spawn(process.execPath, [process.argv[1], '--synthetic-remote', config.auditFile], { stdio: ['pipe', 'pipe', 'inherit'] });
  wireOpenClaw(child, config);
} else {
  const out = m => process.stdout.write(JSON.stringify(m) + '\n');
  createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line); let result = {};
    if (m.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'synthetic-openclaw', version: '1' }, agentCapabilities: { loadSession: true }, authMethods: [] };
    if (['session/new', 'session/load', 'session/resume'].includes(m.method)) {
      if (m.params.mcpServers?.length) throw new Error('Native host MCP must not reach OpenClaw');
      if (m.params._meta.agentharborPeerContext) throw new Error('Local negotiation metadata must not reach OpenClaw');
      result = { sessionId: m.params.sessionId ?? randomUUID(), configOptions: [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'agent-default', options: [{ value: 'agent-default', name: 'Original model' }] }] };
    }
    if (m.method === 'session/prompt') {
      const text = m.params.prompt.map(p => p.text).join('\n');
      appendFileSync(process.argv[3], JSON.stringify({ syntheticRemotePrompt: true, sessionId: m.params.sessionId, text }) + '\n');
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply(text) } } } });
      result = { stopReason: 'end_turn' };
    }
    if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result });
  });
}
