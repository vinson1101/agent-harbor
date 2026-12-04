import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { waitForExit } from '../../server/testing/cleanup.ts';
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from '../control-omb.ts';
import { launchDirectFixture, CHALLENGE } from './direct-fixture.mjs';

const adapter = process.argv.includes('--openclaw') ? 'openclaw' : 'dsh';
const fixture = await launchDirectFixture();
const parentEnv = { OMB_TEST_PORTS: '19600-22599', FAKE_CLAUDE_REPLIES: JSON.stringify([CHALLENGE]) };
let runtime, child;
const evidence = { mode: 'isolated native Runtime and gated agents MCP; synthetic remote agents', adapter, realModelRequests: 0 };
async function api(path, init = {}) {
  const r = await fetch(runtime.info.url + path, { ...init, signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json', origin: runtime.info.url } });
  const body = await r.json(); assert(r.ok, `${path}: ${JSON.stringify(body)}`); return body;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
const control = (...args) => runControlOmb([...args, '--url', runtime.info.url], { env: {}, request: api });
async function wait(check, label) {
  const deadline = Date.now() + 60000;
  for (;;) { const value = await check(); if (value) return value; assert(Date.now() < deadline, label); await delay(100); }
}
try {
  runtime = await launchVerificationServer(parentEnv);
  const unselected = (await post('/api/bots', { name: 'Unselected member', settings: { computer: 'off', browser: false } })).bot;
  const helper = (await post('/api/bots', { name: 'Reader member', settings: { computer: 'off', browser: false } })).bot;
  for (const bot of [unselected, helper]) await api('/api/bots/' + bot.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  await waitForExit(runtime.child, { signal: 'SIGTERM' });
  const configPath = join(runtime.info.dataDir, 'config.json'), config = JSON.parse(await readFile(configPath, 'utf8'));
  const peerPolicyFile = join(runtime.info.dataDir, 'peer-policy.json'), connectorConfig = join(fixture.dir, 'connector.json');
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: {} }), { mode: 0o600 });
  const auditFile = join(fixture.dir, 'openclaw-audit.jsonl');
  const ac = adapter === 'dsh' ? { ...fixture.config, peerPolicyFile } : { host: 'synthetic', agent: 'pinchymeow', namespace: 'test', workspace: '/synthetic', peerStateDir: join(fixture.dir, 'openclaw-state'), peerPolicyFile, auditFile };
  await writeFile(connectorConfig, JSON.stringify(ac), { mode: 0o600 });
  const argv = adapter === 'dsh' ? [process.execPath, fileURLToPath(new URL('../dsh-connector/connector.mjs', import.meta.url)), '--config', connectorConfig] : [process.execPath, fileURLToPath(new URL('../openclaw-connector/fixture-cli.mjs', import.meta.url)), connectorConfig];
  config.instances.direct = { driver: 'customAcp', displayName: 'Direct fixture', config: { cli: argv.map(x => JSON.stringify(x)).join(' '), promptMode: 'message-only', ...(adapter === 'dsh' ? { dshSessionRouting: true, peerCollaboration: true } : {}) } };
  await writeFile(configPath, JSON.stringify(config));
  const env = verificationServerEnvironment(parentEnv, runtime.info.dataDir, Number(new URL(runtime.info.url).port)); env.PATH += ':/usr/bin:/bin'; env.OMB_AI_CHECKS = '0';
  const log = openSync(runtime.info.logPath, 'a', 0o600);
  try { child = spawn(runtime.child.spawnfile, runtime.child.spawnargs.slice(1), { cwd: fileURLToPath(new URL('../..', import.meta.url)), env, stdio: ['ignore', log, log] }); } finally { closeSync(log); }
  await wait(() => api('/api/health').catch(() => null), 'fixture startup');
  const caller = (await post('/api/bots', { name: 'Direct caller', modelSelection: { instanceId: 'direct', model: adapter === 'dsh' ? 'dsh-desktop' : 'agent-default' }, settings: { toolScope: { allow: ['native:*', 'mcp:agents:coordinate_bots', 'mcp:agents:list_bots'] }, computer: 'off', browser: false } })).bot;
  await api('/api/bots/' + caller.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: { [caller.id]: [unselected.id, helper.id] } }), { mode: 0o600 });
  evidence.sent = await control('send', '--bot', caller.id, '--text', 'Ask @Reader member for its challenge, then report it here.');
  await wait(async () => {
    evidence.messages = await control('messages', '--thread', evidence.sent.taskId, '--limit', '100');
    if (process.env.AGENT_PEER_EVIDENCE_FILE) await writeFile(process.env.AGENT_PEER_EVIDENCE_FILE + '.pending', JSON.stringify({ ...evidence, remoteTurns: fixture.tasks }, null, 2), { mode: 0o600 });
    return evidence.messages.messages.some(m => m.role === 'bot' && m.text === 'Received ' + CHALLENGE);
  }, 'direct connector must receive the native continuation');
  evidence.waited = await control('wait', '--thread', evidence.sent.taskId, '--for', 'turn', '--timeout', '30');
  if (adapter === 'dsh') {
    assert.equal(fixture.tasks.length, 2);
    assert(fixture.tasks.every(t => t.sessionId === 'original-desktop-session'));
    evidence.remoteTurns = fixture.tasks;
  } else {
    evidence.remoteTurns = (await readFile(auditFile, 'utf8')).trim().split('\n').map(x => JSON.parse(x)).filter(x => x.syntheticRemotePrompt);
    assert.equal(evidence.remoteTurns.length, 2);
    const keys = (await readFile(auditFile, 'utf8')).trim().split('\n').map(x => JSON.parse(x)).filter(x => x.sessionKey).map(x => x.sessionKey);
    assert.equal(new Set(keys).size, 1, 'OpenClaw original session key is preserved across continuation');
  }
  assert(evidence.remoteTurns[1].text.includes(CHALLENGE));
  evidence.passed = true; evidence.logPath = runtime.info.logPath;
  if (process.env.AGENT_PEER_EVIDENCE_FILE) await writeFile(process.env.AGENT_PEER_EVIDENCE_FILE, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ passed: true, adapter, callerTurns: 2, nativeAllowedTargets: 2, selectedTargets: 1, originalRemoteSession: true, realModelRequests: 0, logPath: runtime.info.logPath }));
} catch (error) { console.error('Fixture log:', runtime?.info.logPath); console.error(JSON.stringify(evidence.messages)); throw error; }
finally { if (child) await waitForExit(child, { signal: 'SIGTERM' }); await runtime?.close(); await fixture.close(); }
