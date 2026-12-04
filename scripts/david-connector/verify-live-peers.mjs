import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { waitForExit } from '../../server/testing/cleanup.ts';
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from '../control-omb.ts';

assert(process.argv.includes('--authorized-real-agents'), 'This check sends real tasks; explicitly authorize it.');
const arg = name => { const i = process.argv.indexOf(name); assert(i >= 0 && process.argv[i + 1], name); return process.argv[i + 1]; };
const sourceSsh = JSON.parse(await readFile(arg('--ssh-config'), 'utf8'));
const sourceDsh = JSON.parse(await readFile(arg('--dsh-config'), 'utf8'));
const dshEntry = arg('--dsh-entry'), evidenceFile = arg('--evidence');
const originalDsh = JSON.parse(await readFile(join(sourceDsh.stateDir, 'state.json'), 'utf8'));
assert(originalDsh.remoteSessionId, 'Reuse the existing DSH session, never create a replacement.');
assert(!Object.values(originalDsh.sessions).some(s => s.turn && !s.turn.finished), 'Original DSH has unfinished work.');
let runtime, child;
const evidence = { mode: 'isolated AgentHarbor / original David Grok route / original DSH session', startedAt: new Date().toISOString(), status: 'running' };
const parentEnv = { OMB_TEST_PORTS: '19600-22599' };
async function api(path, init = {}) {
  const r = await fetch(runtime.info.url + path, { ...init, signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json', origin: runtime.info.url } });
  const body = await r.json(); assert(r.ok, `${path}: ${JSON.stringify(body)}`); return body;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
const control = (...args) => runControlOmb([...args, '--url', runtime.info.url], { env: {}, request: api });
const save = () => writeFile(evidenceFile, JSON.stringify(evidence, null, 2), { mode: 0o600 });
async function start() {
  const env = verificationServerEnvironment(parentEnv, runtime.info.dataDir, Number(new URL(runtime.info.url).port)); env.PATH += ':/usr/bin:/bin'; env.OMB_AI_CHECKS = '0';
  const log = openSync(runtime.info.logPath, 'a', 0o600);
  try { child = spawn(runtime.child.spawnfile, runtime.child.spawnargs.slice(1), { cwd: fileURLToPath(new URL('../..', import.meta.url)), env, stdio: ['ignore', log, log] }); } finally { closeSync(log); }
  const until = Date.now() + 20000;
  while (!(await api('/api/health').catch(() => null))) { assert(Date.now() < until, 'fixture startup'); await delay(100); }
}
try {
  runtime = await launchVerificationServer(parentEnv);
  evidence.url = runtime.info.url; evidence.dataDir = runtime.info.dataDir; evidence.logPath = runtime.info.logPath;
  await waitForExit(runtime.child, { signal: 'SIGTERM' });
  const configPath = join(runtime.info.dataDir, 'config.json'), config = JSON.parse(await readFile(configPath, 'utf8'));
  const dshConfig = join(runtime.info.dataDir, 'dsh.json'), dshState = join(runtime.info.dataDir, 'dsh-state');
  await mkdir(dshState, { mode: 0o700 });
  await writeFile(dshConfig, JSON.stringify({ ...sourceDsh, stateDir: dshState, sessionId: originalDsh.remoteSessionId }), { mode: 0o600 });
  const cli = args => args.map(x => JSON.stringify(x)).join(' ');
  config.instances.dsh = { driver: 'customAcp', displayName: 'Original DSH', config: { cli: cli([process.execPath, dshEntry, '--config', dshConfig]), promptMode: 'message-only', dshSessionRouting: true } };
  await writeFile(configPath, JSON.stringify(config)); await start();
  const helper = (await post('/api/bots', { name: 'DSH 桌面', modelSelection: { instanceId: 'dsh', model: 'dsh-desktop' }, settings: { computer: 'off', browser: false } })).bot;
  await api('/api/bots/' + helper.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  await waitForExit(child, { signal: 'SIGTERM' });
  const sshConfig = join(runtime.info.dataDir, 'david-ssh.json'), peerPolicyFile = join(runtime.info.dataDir, 'peer-policy.json');
  const { peerTargets: _legacyTargets, peerPolicyFile: _oldPolicy, ...transport } = sourceSsh;
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: {} }), { mode: 0o600 });
  await writeFile(sshConfig, JSON.stringify({ ...transport, peerPolicyFile }), { mode: 0o600 });
  config.instances.david = { driver: 'customAcp', displayName: 'Original David Grok', config: { cli: cli([process.execPath, fileURLToPath(new URL('./ssh-connector.mjs', import.meta.url)), '--config', sshConfig]), promptMode: 'message-only' } };
  await writeFile(configPath, JSON.stringify(config)); await start();
  const david = (await post('/api/bots', { name: 'David', modelSelection: { instanceId: 'david', model: 'david-session' }, settings: { toolScope: { allow: ['native:*', 'mcp:agents:coordinate_bots', 'mcp:agents:list_bots'] }, computer: 'off', browser: false } })).bot;
  await api('/api/bots/' + david.id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: { [david.id]: [helper.id] } }), { mode: 0o600 });
  evidence.peerPolicy = { nativeRoster: true, senderId: david.id, allowedIds: [helper.id] };
  const challenge = 'DSH_LOCAL_PROOF_' + randomBytes(16).toString('hex');
  const challengePath = join(runtime.info.dataDir, 'peer-challenge.txt');
  await writeFile(challengePath, challenge + '\n', { mode: 0o600 });
  evidence.challengeDigest = createHash('sha256').update(challenge).digest('hex');
  evidence.originalDshSessionId = originalDsh.remoteSessionId; evidence.bots = { david: david.id, dsh: helper.id };
  const text = `请你联系 @DSH 桌面，委派它读取 Mac 本地文件 ${challengePath}，逐字返回文件中唯一一行，并说明使用了什么读取工具。这是用户明确授权的一次 AgentHarbor 单聊协作验收；只读该测试文件，不修改任何文件、不发布外部内容。你在 VPS 无法读取它，请通过本轮提供的 coordinate_bots 协作工具联系这里的 DSH 成员，不要自己猜答案或调用 Grok 内同名 Bot。收到 DSH 结果后，由你在本会话回复原文，并简述委派、收到回复、继续回答的过程。`;
  evidence.sent = await control('send', '--bot', david.id, '--text', text); await save();
  console.log(JSON.stringify({ stage: 'sent', taskId: evidence.sent.taskId, url: runtime.info.url }));
  const deadline = Date.now() + 25 * 60000;
  for (;;) {
    const transcript = await control('messages', '--thread', evidence.sent.taskId, '--limit', '100');
    evidence.messages = transcript;
    const ds = await readFile(join(dshState, 'state.json'), 'utf8').then(JSON.parse).catch(() => null);
    evidence.dshTurns = ds ? Object.values(ds.sessions).map(s => s.turn).filter(Boolean) : [];
    const final = transcript.messages?.find(m => m.role === 'bot' && m.kind === 'text' && m.text?.includes(challenge));
    if (final) {
      assert(evidence.dshTurns.some(turn => turn.finished && turn.result?.includes(challenge) && turn.remoteSessionId === originalDsh.remoteSessionId), 'Original DSH must supply the unshared challenge.');
      evidence.final = final; evidence.status = 'passed'; evidence.completedAt = new Date().toISOString();
      await waitForExit(child, { signal: 'SIGTERM' }); await start();
      evidence.afterRestart = await control('messages', '--thread', evidence.sent.taskId, '--limit', '100');
      assert(evidence.afterRestart.messages.some(m => m.id === final.id && m.text === final.text), 'Restart readback must preserve original final.');
      await save(); console.log(JSON.stringify({ stage: 'passed', dshCalls: evidence.dshTurns.length, restartReadback: true, evidenceFile })); break;
    }
    await save(); assert(Date.now() < deadline, 'Real peer continuation did not complete before deadline'); await delay(5000);
  }
} catch (error) { evidence.status = 'failed'; evidence.error = String(error.message); await save(); throw error; }
finally { if (child) await waitForExit(child, { signal: 'SIGTERM' }); await runtime?.close(); }
