import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { waitForExit } from '../../server/testing/cleanup.ts';
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from '../control-omb.ts';

assert(process.argv.includes('--authorized-real-agents'), 'This check sends real tasks; explicitly authorize it.');
const arg = name => { const i = process.argv.indexOf(name); assert(i >= 0 && process.argv[i + 1], name); return process.argv[i + 1]; };
const callerType = arg('--caller'); assert(['dsh', 'openclaw'].includes(callerType));
const sourceDsh = JSON.parse(await readFile(arg('--dsh-config'), 'utf8'));
const sourceClaw = JSON.parse(await readFile(arg('--openclaw-config'), 'utf8'));
const evidenceFile = arg('--evidence');
const originalDsh = JSON.parse(await readFile(join(sourceDsh.stateDir, 'state.json'), 'utf8'));
assert(originalDsh.remoteSessionId && !Object.values(originalDsh.sessions).some(s => s.turn && !s.turn.finished), 'Existing DSH must have a confirmed idle session.');
let runtime, child;
const evidence = { mode: 'isolated AgentHarbor; original DSH and Pinchymeow', callerType, startedAt: new Date().toISOString(), status: 'running' };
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
  const dshState = join(runtime.info.dataDir, 'dsh-state'), clawState = join(runtime.info.dataDir, 'openclaw-state');
  const peerPolicyFile = join(runtime.info.dataDir, 'peer-policy.json');
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: {} }), { mode: 0o600 });
  await mkdir(dshState, { mode: 0o700 }); await mkdir(clawState, { mode: 0o700 });
  const dshConfig = join(runtime.info.dataDir, 'dsh.json'), clawConfig = join(runtime.info.dataDir, 'openclaw.json');
  await writeFile(dshConfig, JSON.stringify({ ...sourceDsh, stateDir: dshState, sessionId: originalDsh.remoteSessionId, peerPolicyFile }), { mode: 0o600 });
  await writeFile(clawConfig, JSON.stringify({ ...sourceClaw, peerStateDir: clawState, auditFile: join(runtime.info.dataDir, 'openclaw-audit.jsonl'), peerPolicyFile }), { mode: 0o600 });
  const cli = args => args.map(x => JSON.stringify(x)).join(' ');
  config.instances.dsh = { driver: 'customAcp', displayName: 'Original DSH', config: { cli: cli([process.execPath, fileURLToPath(new URL('../dsh-connector/connector.mjs', import.meta.url)), '--config', dshConfig]), promptMode: 'message-only', dshSessionRouting: true, peerCollaboration: true } };
  config.instances.openclaw = { driver: 'customAcp', displayName: 'Original Pinchymeow', config: { cli: cli([process.execPath, fileURLToPath(new URL('../openclaw-connector/connector.mjs', import.meta.url)), '--config', clawConfig]), promptMode: 'message-only' } };
  await writeFile(configPath, JSON.stringify(config)); await start();
  const members = {};
  for (const type of ['dsh', 'openclaw']) {
    members[type] = (await post('/api/bots', { name: type === 'dsh' ? 'DSH 桌面' : 'Pinchymeow', modelSelection: { instanceId: type, model: type === 'dsh' ? 'dsh-desktop' : 'agent-default' }, settings: { toolScope: { allow: type === callerType ? ['native:*', 'mcp:agents:coordinate_bots', 'mcp:agents:list_bots'] : ['native:*'] }, computer: 'off', browser: false } })).bot;
    await api('/api/bots/' + members[type].id, { method: 'PATCH', body: JSON.stringify({ memoryUpkeep: false }) });
  }
  const helperType = callerType === 'dsh' ? 'openclaw' : 'dsh', caller = members[callerType], helper = members[helperType];
  await writeFile(peerPolicyFile, JSON.stringify({ schema: 'agentharbor.peer-policy.v1', allow: { [caller.id]: [helper.id] } }), { mode: 0o600 });
  const challenge = 'DIRECT_REAL_PROOF_' + randomBytes(16).toString('hex');
  let challengePath;
  if (helperType === 'dsh') { challengePath = join(runtime.info.dataDir, 'challenge.txt'); await writeFile(challengePath, challenge + '\n', { mode: 0o600 }); }
  else {
    challengePath = '/tmp/agentharbor-member-proof-' + randomBytes(12).toString('hex') + '.txt';
    const script = `import os\np=${JSON.stringify(challengePath)}\nf=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)\nos.write(f,${JSON.stringify(challenge + '\n')}.encode())\nos.close(f)`;
    execFileSync('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', ...(sourceClaw.sshConfig ? ['-F', sourceClaw.sshConfig] : []), sourceClaw.host, 'python3', '-'], { input: script, timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  evidence.challengePath = challengePath; evidence.challengeDigest = createHash('sha256').update(challenge).digest('hex');
  evidence.originalDshSessionId = originalDsh.remoteSessionId; evidence.bots = Object.fromEntries(Object.entries(members).map(([k, v]) => [k, v.id]));
  const text = `请你通过本轮 AgentHarbor 协作接口联系 @${helper.name}，委派它读取${helperType === 'dsh' ? ' Mac 本机' : ' openclaw-vps'}上的测试文件 ${challengePath}，逐字返回唯一一行并说明读取工具。用户已授权本次只读协作验收；只读该测试文件，不修改文件，不发布外部内容，不变更配置。请将完整路径和要求写入委派消息，不自行读取或猜测、不另找同名 Bot；仅用本轮允许列表的精确成员 ID。成员返回后，在本会话正常回答原文，说明已经收到成员回复，不重复委派。`;
  evidence.sent = await control('send', '--bot', caller.id, '--text', text); await save();
  console.log(JSON.stringify({ stage: 'sent', callerType, taskId: evidence.sent.taskId, url: runtime.info.url }));
  const deadline = Date.now() + 15 * 60000;
  for (;;) {
    evidence.messages = await control('messages', '--thread', evidence.sent.taskId, '--limit', '100');
    const ds = await readFile(join(dshState, 'state.json'), 'utf8').then(JSON.parse).catch(() => null);
    evidence.dshTurns = ds ? Object.values(ds.sessions).map(s => s.turn).filter(Boolean) : [];
    evidence.openclawStates = await Promise.all((await readdir(clawState)).filter(f => f.endsWith('.json')).map(f => readFile(join(clawState, f), 'utf8').then(JSON.parse)));
    const final = evidence.messages.messages?.find(m => m.role === 'bot' && m.kind === 'text' && m.text?.includes(challenge));
    if (final) {
      assert(evidence.dshTurns.some(t => t.finished && t.remoteSessionId === originalDsh.remoteSessionId));
      const peerReceipts = callerType === 'dsh' ? evidence.dshTurns.filter(t => t.peerCall?.phase === 'received') : evidence.openclawStates.flatMap(s => s.peerReceipts ?? []);
      assert.equal(peerReceipts.length, 1, 'Exactly one verified caller handoff');
      assert(evidence.openclawStates.some(s => s.turn.finished && s.turn.result?.text?.includes(challenge)), 'Original OpenClaw must supply or receive the challenge');
      evidence.final = final; evidence.status = 'passed'; evidence.completedAt = new Date().toISOString();
      await waitForExit(child, { signal: 'SIGTERM' }); await start();
      evidence.afterRestart = await control('messages', '--thread', evidence.sent.taskId, '--limit', '100');
      assert(evidence.afterRestart.messages.some(m => m.id === final.id && m.text === final.text));
      await save(); console.log(JSON.stringify({ stage: 'passed', callerType, peerCalls: 1, restartReadback: true, evidenceFile })); break;
    }
    await save(); assert(Date.now() < deadline, 'Original agent continuation deadline'); await delay(3000);
  }
} catch (error) { evidence.status = 'failed'; evidence.error = String(error.message); await save(); throw error; }
finally { if (child) await waitForExit(child, { signal: 'SIGTERM' }); await runtime?.close(); }
