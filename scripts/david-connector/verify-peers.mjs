import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { waitForExit } from '../../server/testing/cleanup.ts';
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from '../control-omb.ts';
import { launchWorkbenchFixture } from './fixture.mjs';
import { PEER_SCHEMA } from './peer-protocol.mjs';

const fixture = await launchWorkbenchFixture();
const parentEnv = { OMB_TEST_PORTS: '19600-22599', FAKE_CLAUDE_REPLIES: JSON.stringify(['DSH_FIXTURE_CHALLENGE_6a9f']) };
let runtime, child;
const evidence = { mode: 'isolated native Runtime, real agents MCP; substitute Grok and DSH', modelRequests: 0 };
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
const state = () => readFile(join(fixture.config.stateDir, 'state.json'), 'utf8').then(JSON.parse);
try {
  runtime = await launchVerificationServer(parentEnv);
  const helper = (await post('/api/bots', { name: 'DSH fixture', settings: { computer: 'off', browser: false } })).bot;
  await api('/api/bots/' + helper.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  await waitForExit(runtime.child, { signal: 'SIGTERM' });
  const configPath = join(runtime.info.dataDir, 'config.json'), config = JSON.parse(await readFile(configPath, 'utf8'));
  const cli = [process.execPath, fileURLToPath(new URL('./fixture-peer-cli.mjs', import.meta.url)), fixture.configPath, helper.id].map(x => JSON.stringify(x)).join(' ');
  config.instances.david = { driver: 'customAcp', displayName: 'David peer fixture', config: { cli, promptMode: 'message-only' } };
  await writeFile(configPath, JSON.stringify(config));
  const env = verificationServerEnvironment(parentEnv, runtime.info.dataDir, Number(new URL(runtime.info.url).port)); env.PATH += ':/usr/bin:/bin'; env.OMB_AI_CHECKS = '0';
  const log = openSync(runtime.info.logPath, 'a', 0o600);
  try { child = spawn(runtime.child.spawnfile, runtime.child.spawnargs.slice(1), { cwd: fileURLToPath(new URL('../..', import.meta.url)), env, stdio: ['ignore', log, log] }); } finally { closeSync(log); }
  await wait(() => api('/api/health').catch(() => null), 'fixture restart');
  const david = (await post('/api/bots', { name: 'David fixture', modelSelection: { instanceId: 'david', model: 'david-session' }, settings: { toolScope: { allow: ['native:*', 'mcp:agents:coordinate_bots'] }, computer: 'off', browser: false } })).bot;
  await api('/api/bots/' + david.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  const sent = await control('send', '--bot', david.id, '--text', 'Ask @DSH fixture for its challenge, then report it here.');
  evidence.sent = sent;
  const wake = await fixture.accepted();
  const initial = Object.entries((await state()).sessions).find(([, s]) => s.turns.length);
  assert(initial); const [sessionId, session] = initial; const turn = session.turns[0];
  assert(turn.peerContext, 'native turn must negotiate peers');
  await fixture.complete(wake, turn.text, JSON.stringify({ schema: PEER_SCHEMA, nonce: turn.peerContext.nonce, tool: 'coordinate_bots', arguments: { bot_ids: [helper.id], message: 'Return the fixture challenge exactly', done_when: 'Return DSH fixture result' } }));
  await wait(() => fixture.dispatchCount() === 2, 'native DSH result must automatically resume David');
  const resumedState = await state();
  const continuation = Object.entries(resumedState.sessions).flatMap(([id, s]) => s.turns.map(t => ({ id, turn: t }))).find(item => item.turn.id !== turn.id);
  assert(continuation, 'a continuation was persisted');
  const next = continuation.turn;
  evidence.sameAcpSession = continuation.id === sessionId;
  assert(next.text.includes('DSH_FIXTURE_CHALLENGE_6a9f'), 'original David session received the DSH result');
  await fixture.complete(await fixture.accepted(1), next.text, 'David received DSH_FIXTURE_CHALLENGE_6a9f from DSH.');
  evidence.waited = await control('wait', '--thread', sent.taskId, '--for', 'turn', '--timeout', '30');
  evidence.messages = await control('messages', '--thread', sent.taskId, '--limit', '100');
  evidence.turns = Object.values((await state()).sessions).flatMap(s => s.turns);
  assert(evidence.messages.messages.some(m => m.role === 'bot' && m.text === 'David received DSH_FIXTURE_CHALLENGE_6a9f from DSH.'));
  assert.equal(fixture.wakeCount(), 2);
  assert.notEqual(evidence.turns[0].peerCall.receipt.isError, true);
  evidence.logPath = runtime.info.logPath;
  if (process.env.DAVID_CONNECTOR_EVIDENCE_FILE) await writeFile(process.env.DAVID_CONNECTOR_EVIDENCE_FILE, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ passed: true, grokTurns: 2, peerCalls: 1, sameConversationContinuation: true, sameAcpSession: evidence.sameAcpSession, logPath: runtime.info.logPath }));
} catch (error) { console.error('Fixture log:', runtime?.info.logPath); throw error; }
finally { if (child) await waitForExit(child, { signal: 'SIGTERM' }); await runtime?.close(); await fixture.close(); }
