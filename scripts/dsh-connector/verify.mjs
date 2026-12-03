import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WELCOME_VERSION } from '../../electron/onboarding-record.mjs';
import { launchVerificationServer, verificationServerEnvironment, runControlOmb } from '../control-omb.ts';

const fixture = await launchVerificationServer();
let child;
let relay;
const evidence = { mode: 'isolated fake relay', posts: 0, turns: [] };
async function api(method, path, body) {
  const r = await fetch(fixture.info.url + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await r.json(); assert(r.ok, `${method} ${path}: ${JSON.stringify(data)}`); return data;
}
async function stop() { if (child && child.exitCode === null) { const dead = once(child, 'exit'); child.kill('SIGTERM'); await dead; } }
async function start() {
  const env = verificationServerEnvironment(process.env, fixture.info.dataDir, Number(new URL(fixture.info.url).port));
  env.PATH += ':/usr/bin:/bin';
  env.OMB_AI_CHECKS = '0';
  if (process.env.CONNECTOR_STATIC_DIR) env.OMB_STATIC_DIR = process.env.CONNECTOR_STATIC_DIR;
  const log = openSync(fixture.info.logPath, 'a', 0o600);
  child = spawn(fixture.child.spawnfile, fixture.child.spawnargs.slice(1), { cwd: new URL('../..', import.meta.url).pathname, env, stdio: ['ignore', log, log] });
  closeSync(log);
  const until = Date.now() + 20000;
  while (true) {
    try { if ((await api('GET', '/api/health')).pid === child.pid) break; } catch {}
    assert(Date.now() < until, 'fixture readiness: ' + fixture.info.logPath);
    await new Promise(r => setTimeout(r, 100));
  }
}
try {
  const stopped = once(fixture.child, 'exit'); fixture.child.kill('SIGTERM'); await stopped;
  const tasks = [];
  const tokenFile = join(fixture.info.dataDir, 'relay-token');
  writeFileSync(tokenFile, 'synthetic-connector-token', { mode: 0o600 });
  relay = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-connector-token') { res.writeHead(401).end(); return; }
    const url = new URL(req.url, 'http://localhost'); let data;
    if (url.pathname === '/health') data = { ok: true, name: 'dsh-task-dispatch', version: '0.6.3', auth: 'token' };
    else if (url.pathname === '/sessions') data = { ok: true, sessions: [{sessionId:'isolated-dsh',title:'AgentHarbor专用',cwd:'/fixture/default',deliverable:true},{sessionId:'isolated-other',title:'资料检索',cwd:'/fixture/research',deliverable:true},{sessionId:'isolated-archived',title:'已归档会话',deliverable:false,reason:'已归档'}] };
    else if (url.pathname === '/send') {
      let body = ''; for await (const chunk of req) body += chunk;
      const input = JSON.parse(body); evidence.posts++;
      const task = { taskId: 'task-' + randomUUID(), requestId: input.requestId, sessionId: input.sessionId ?? 'isolated-dsh', workspace: input.workspace ?? null, text: input.text, status: 'completed', afterSeq: 1, endSeq: 3, attribution: 'rpc-turn-segment', result: { text: `DSH_ISOLATED_REPLY_${evidence.posts}` } };
      tasks.push(task); res.statusCode = 202;
      evidence.deliveries = tasks.map(t => ({ sessionId: t.sessionId, text: t.text }));
      if (process.env.CONNECTOR_KEEP_PREVIEW === '1' && process.env.CONNECTOR_EVIDENCE_FILE) writeFileSync(process.env.CONNECTOR_EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
      data = { ok: true, status: 'accepted', taskId: task.taskId, requestId: task.requestId, sessionId: task.sessionId, afterSeq: task.afterSeq };
    } else if (url.pathname === '/tasks') data = { ok: true, tasks };
    else data = { ok: true, task: tasks.find(t => t.taskId === url.pathname.slice(7)) };
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data));
  });
  relay.listen(0, '127.0.0.1'); await once(relay, 'listening');
  const connectorConfig = join(fixture.info.dataDir, 'connector.json');
  const workspace = join(fixture.info.dataDir, 'workspace'); mkdirSync(workspace);
  writeFileSync(connectorConfig, JSON.stringify({ baseUrl: `http://127.0.0.1:${relay.address().port}`, tokenFile, workspace, stateDir: join(fixture.info.dataDir, 'connector-state'), pollMs: 50 }), { mode: 0o600 });
  const cli = [process.execPath, new URL('./connector.mjs', import.meta.url).pathname, '--config', connectorConfig].map(x => JSON.stringify(x)).join(' ');
  const configPath = join(fixture.info.dataDir, 'config.json');
  const config = JSON.parse(readFileSync(configPath));
  config.onboarding = { completedAt: new Date().toISOString(), version: WELCOME_VERSION, hintsSeen: ['met-chief-v1'] };
  config.instances.dshConnector = { driver: 'customAcp', displayName: 'DSH 桌面连接器', config: { cli, promptMode: 'message-only', dshSessionRouting: true } };
  writeFileSync(configPath, JSON.stringify(config));
  await start();
  const models = await api('POST', '/api/instances/dshConnector/refresh-models', {});
  const instance = models.instances.find(i => i.instanceId === 'dshConnector');
  assert.equal(instance.snapshot.state, 'available');
  assert.equal(instance.capabilities.dshSessions, true);
  assert(instance.models.options.some(m => m.id === 'dsh-desktop'));
  assert.equal(evidence.posts, 0);
  const { bot } = await api('POST', '/api/bots', { name: 'DSH 连接器隔离验证', modelSelection: { instanceId: 'dshConnector', model: 'dsh-desktop' }, requireAvailableModel: true });
  assert.equal(evidence.posts, 0);
  for (const text of ['First synthetic connector turn', 'Second synthetic connector turn']) {
    const sent = await runControlOmb(['send', '--bot', bot.id, '--text', text, '--url', fixture.info.url]);
    const waited = await runControlOmb(['wait', '--bot', bot.id, '--timeout', '30', '--url', fixture.info.url]);
    const messages = await runControlOmb(['messages', '--bot', bot.id, '--limit', '20', '--url', fixture.info.url]);
    evidence.turns.push({ sent, waited, messages });
    assert(JSON.stringify(messages).includes(`DSH_ISOLATED_REPLY_${evidence.turns.length}`), JSON.stringify(waited));
    assert.equal(tasks.at(-1).text, text);
  }
  assert.equal(evidence.posts, 2);
  const firstThread = (await api('GET', '/api/bots?messages=0')).bots.find(b => b.id === bot.id).threadId;
  assert(firstThread);
  const targetPath = `/api/bots/${bot.id}/threads/${firstThread}/dsh-sessions`;
  const listing = await api('GET', targetPath);
  assert.equal(listing.defaultSessionId, 'isolated-dsh');
  assert.equal(listing.selectedSessionId, null);
  assert.equal((await api('PUT', targetPath, { sessionId: 'isolated-other' })).effectiveSessionId, 'isolated-other');
  assert.equal(evidence.posts, 2);
  await runControlOmb(['send', '--bot', bot.id, '--text', 'Selected target only', '--url', fixture.info.url]);
  await runControlOmb(['wait', '--bot', bot.id, '--timeout', '30', '--url', fixture.info.url]);
  assert.equal(tasks.at(-1).sessionId, 'isolated-other');
  assert.equal(tasks.at(-1).text, 'Selected target only');
  const { bot: secondBot } = await api('POST', '/api/bots', { name: '默认会话验证', modelSelection: { instanceId: 'dshConnector', model: 'dsh-desktop' }, requireAvailableModel: true });
  await runControlOmb(['send', '--bot', secondBot.id, '--text', 'Separate default conversation', '--url', fixture.info.url]);
  await runControlOmb(['wait', '--bot', secondBot.id, '--timeout', '30', '--url', fixture.info.url]);
  assert.equal(tasks.at(-1).sessionId, 'isolated-dsh');
  assert.equal(evidence.posts, 4);
  await stop(); await start();
  assert.equal((await api('GET', targetPath)).selectedSessionId, 'isolated-other');
  await runControlOmb(['send', '--bot', bot.id, '--text', 'After restart still selected', '--url', fixture.info.url]);
  await runControlOmb(['wait', '--bot', bot.id, '--timeout', '30', '--url', fixture.info.url]);
  assert.equal(tasks.at(-1).sessionId, 'isolated-other');
  assert.equal(tasks.at(-1).text, 'After restart still selected');
  assert.equal((await api('PUT', targetPath, { sessionId: null })).effectiveSessionId, 'isolated-dsh');
  assert.equal(evidence.posts, 5);
  evidence.sessionSelection = { defaultPreserved: true, explicitTarget: true, independentConversation: true, survivesRestart: true, selectionSendsNoPrompt: true };
  evidence.targetPath = targetPath;

  const afterRestart = await runControlOmb(['messages', '--bot', bot.id, '--limit', '20', '--url', fixture.info.url]);
  assert(JSON.stringify(afterRestart).includes('DSH_ISOLATED_REPLY_2'));
  evidence.restartReadback = true;
  evidence.exactMessageForwarding = true;
  evidence.instance = { snapshot: instance.snapshot, models: instance.models };
  evidence.fixture = fixture.info;
  evidence.botId = bot.id;
  const output = process.env.CONNECTOR_EVIDENCE_FILE;
  if (output) writeFileSync(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: true, posts: evidence.posts, restartReadback: true, url: fixture.info.url, botId: bot.id }));
  if (process.env.CONNECTOR_KEEP_PREVIEW === '1') await new Promise(r => { process.once('SIGTERM', r); process.once('SIGINT', r); });
} catch (error) {
  console.error('Fixture log:', fixture.info.logPath);
  throw error;
} finally {
  await stop();
  if (relay) { relay.closeAllConnections(); await new Promise(r => relay.close(r)); }
  await fixture.close();
}
