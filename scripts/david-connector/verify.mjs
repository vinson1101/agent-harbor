import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { waitForExit } from '../../server/testing/cleanup.ts';
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from '../control-omb.ts';
import { assertRecoveredReceipts, launchWorkbenchFixture, resultText } from './fixture.mjs';

const fixture = await launchWorkbenchFixture({ dropReceipts: ['record_create', 'material_register', 'create', 'dispatch'] });
const input = 'DAVID_RUNTIME_INPUT\n第二行  保留 Unicode 😀、引号 "原话" 和内部空格。';
const parentEnv = { OMB_TEST_PORTS: '19600-22599' };
const evidence = { mode: 'isolated AgentHarbor custom ACP / Workbench / ATF / substitute David', pins: fixture.pins,
  remoteDavidRequests: 0, modelRequests: 0, commands: [] };
let runtime;
let child;

async function api(path, init = {}, baseUrl = runtime.info.url) {
  assert.equal(baseUrl, runtime.info.url);
  const response = await fetch(baseUrl + path, {
    ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', origin: baseUrl },
  });
  const body = await response.json();
  assert(response.ok, `${init.method ?? 'GET'} ${path}: ${JSON.stringify(body)}`);
  return body;
}

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

async function start() {
  const env = verificationServerEnvironment(parentEnv, runtime.info.dataDir, Number(new URL(runtime.info.url).port));
  env.PATH += ':/usr/bin:/bin';
  env.OMB_AI_CHECKS = '0';
  const log = openSync(runtime.info.logPath, 'a', 0o600);
  try {
    child = spawn(runtime.child.spawnfile, runtime.child.spawnargs.slice(1), {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), env, stdio: ['ignore', log, log],
    });
  } finally { closeSync(log); }
  const deadline = Date.now() + 20000;
  for (;;) {
    const health = await api('/api/health', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.pid === child.pid) return;
    assert(Date.now() < deadline && child.exitCode === null && child.signalCode === null, 'isolated AgentHarbor restart failed');
    await delay(75);
  }
}

async function control(...args) {
  args.push('--url', runtime.info.url);
  evidence.commands.push(args);
  return runControlOmb(args, { env: {}, request: api });
}

const stop = () => waitForExit(child, { signal: 'SIGTERM' });
function replies(transcript) {
  const source = transcript.messages.findIndex(message => message.role === 'user' && message.kind === 'text' && message.text === input);
  assert(source !== -1, 'original user message is absent from the thread');
  return transcript.messages.slice(source + 1).filter(message => message.role === 'bot' && message.kind === 'text')
    .map(message => message.text);
}

try {
  runtime = await launchVerificationServer(parentEnv);
  assert.equal((await api('/api/health')).pid, runtime.child.pid);
  await waitForExit(runtime.child, { signal: 'SIGTERM' });
  const configPath = join(runtime.info.dataDir, 'config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const entry = fileURLToPath(new URL('./connector.mjs', import.meta.url));
  const cli = [process.execPath, entry, '--config', fixture.configPath].map(value => JSON.stringify(value)).join(' ');
  config.instances.davidConnector = { driver: 'customAcp', displayName: 'David 隔离连接器', config: { cli, promptMode: 'message-only' } };
  await writeFile(configPath, JSON.stringify(config));
  await start();

  const models = await post('/api/instances/davidConnector/refresh-models', {});
  const instance = models.instances.find(item => item.instanceId === 'davidConnector');
  assert.equal(instance.snapshot.state, 'available');
  assert(instance.models.options.some(model => model.id === 'david-session'));
  const { bot } = await post('/api/bots', { name: 'David 隔离验证', modelSelection: { instanceId: 'davidConnector', model: 'david-session' },
    settings: { toolScope: { allow: ['native:*'] }, computer: 'off', browser: false }, requireAvailableModel: true });
  assert.deepEqual(bot.toolScope, { allow: ['native:*'] });
  await api('/api/bots/' + bot.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  assert.equal((await api('/api/bots/' + bot.id + '/memory/upkeep')).enabled, false);
  assert.deepEqual([fixture.taskCount(), fixture.dispatchCount(), fixture.wakeCount()], [0, 0, 0]);
  assert(fixture.requests.every(request => request.method === 'GET'));
  evidence.discovery = { snapshot: instance.snapshot, models: instance.models, writes: 0, wakes: 0 };

  const sent = await control('send', '--bot', bot.id, '--text', input);
  assert.equal(sent.success, true);
  const wake = await fixture.accepted();
  const preResult = await control('messages', '--thread', sent.taskId, '--limit', '20');
  assert.deepEqual(replies(preResult), []);
  const result = await fixture.complete(wake, input);
  const waited = await control('wait', '--thread', sent.taskId, '--for', 'turn', '--timeout', '30');
  assert.equal(waited.status, 'settled', JSON.stringify(waited));
  const messages = await control('messages', '--thread', sent.taskId, '--limit', '20');
  assert.deepEqual(replies(messages), [resultText]);
  assertRecoveredReceipts(fixture.requests, ['record_create', 'material_register', 'create', 'dispatch']);
  assert.deepEqual(fixture.requests.filter(request => request.dropped).map(request => request.status), [201, 201, 201, 200]);
  evidence.turn = { sent, beforeResult: preResult, acceptedWebhookHttpStatus: 200, workbenchResult: result, waited, messages };

  await stop();
  await start();
  const readback = await control('messages', '--thread', sent.taskId, '--limit', '20');
  assert.deepEqual(replies(readback), [resultText]);
  await fixture.tick();
  assert.deepEqual([fixture.taskCount(), fixture.dispatchCount(), fixture.wakeCount()], [1, 1, 1]);
  evidence.afterRestart = readback;
  evidence.workbenchWrites = fixture.requests.filter(request => request.method === 'POST');
  evidence.recoveryLookups = fixture.requests.filter(request => request.path.startsWith('/v1/requests/'));
  evidence.wakes = fixture.wakeCount();
  evidence.runtimeLog = runtime.info.logPath;
  const output = process.env.DAVID_CONNECTOR_EVIDENCE_FILE;
  if (output) await writeFile(output, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ passed: true, tasks: 1, wakes: 1, lostReceiptsRecovered: 4, restartReadback: true,
    remoteDavidRequests: 0, modelRequests: 0, runtimeLog: runtime.info.logPath, evidence: output }));
} catch (error) {
  if (runtime) console.error('Fixture log:', runtime.info.logPath);
  throw error;
} finally {
  await stop();
  await runtime?.close();
  await fixture.close();
}
