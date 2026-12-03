import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { launchVerificationServer, verificationServerEnvironment, runControlOmb } from '../control-omb.ts';

if (!process.argv.includes('--real') || !process.env.OPENCLAW_VERIFY_CONFIG || !process.env.OPENCLAW_VERIFY_EVIDENCE) {
  throw new Error('Explicit --real, OPENCLAW_VERIFY_CONFIG and OPENCLAW_VERIFY_EVIDENCE are required; this invokes real agents.');
}
const fixture = await launchVerificationServer();
let child;
const evidence = { mode: 'disposable AgentHarbor data; authorized real Pinchymeow and Codex', turns: [], fixture: fixture.info };
const save = () => writeFileSync(process.env.OPENCLAW_VERIFY_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n');
async function api(method, path, body) {
  const r = await fetch(fixture.info.url + path, { method, headers: { 'content-type': 'application/json', origin: fixture.info.url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000) });
  const data = await r.json(); assert(r.ok, `${method} ${path}: ${JSON.stringify(data)}`); return data;
}
async function stop() {
  if (child && child.exitCode === null) { const dead = once(child, 'exit'); child.kill('SIGTERM'); await dead; }
}
async function start() {
  const env = verificationServerEnvironment(process.env, fixture.info.dataDir, Number(new URL(fixture.info.url).port));
  env.PATH += ':/usr/bin:/bin:/usr/local/bin'; env.OMB_AI_CHECKS = '0';
  if (process.env.OPENCLAW_VERIFY_STATIC) env.OMB_STATIC_DIR = process.env.OPENCLAW_VERIFY_STATIC;
  const log = openSync(fixture.info.logPath, 'a', 0o600);
  child = spawn(fixture.child.spawnfile, fixture.child.spawnargs.slice(1), { cwd: new URL('../..', import.meta.url).pathname, env, stdio: ['ignore', log, log] });
  closeSync(log);
  const until = Date.now() + 25000;
  while (true) {
    try { if ((await api('GET', '/api/health')).pid === child.pid) break; } catch {}
    assert(Date.now() < until, 'fixture readiness: ' + fixture.info.logPath);
    await new Promise(r => setTimeout(r, 100));
  }
}
async function turn(botId, text, expected, name) {
  console.log(JSON.stringify({ stage: name, action: 'sending' }));
  const sent = await runControlOmb(['send', '--bot', botId, '--text', text, '--url', fixture.info.url]);
  const waited = await runControlOmb(['wait', '--bot', botId, '--timeout', '240', '--url', fixture.info.url]);
  const messages = await runControlOmb(['messages', '--bot', botId, '--limit', '40', '--url', fixture.info.url]);
  evidence.turns.push({ name, sent, waited, messages }); save();
  assert.equal(waited.status, 'settled', JSON.stringify(waited));
  const fresh = messages.messages.filter(m => m.role === 'bot' && m.kind === 'text' && m.at >= sent.at).map(m => m.text).join('\n');
  assert(fresh.includes(expected), fresh || JSON.stringify(messages).slice(-4000));
  console.log(JSON.stringify({ stage: name, passed: true }));
}
try {
  const dead = once(fixture.child, 'exit'); fixture.child.kill('SIGTERM'); await dead;
  const path = join(fixture.info.dataDir, 'config.json');
  const cfg = JSON.parse(readFileSync(path));
  const cli = [process.execPath, new URL('./connector.mjs', import.meta.url).pathname, '--config', process.env.OPENCLAW_VERIFY_CONFIG].map(x => JSON.stringify(x)).join(' ');
  cfg.instances.pinchymeow = { driver: 'customAcp', displayName: 'Pinchymeow · 原 OpenClaw', config: { cli, promptMode: 'message-only' } };
  cfg.instances.codex = { driver: 'codex', displayName: 'Codex 协作验收', config: { cli: '/Users/vinson/.local/bin/codex' }, environment: { CODEX_HOME: '/Users/vinson/.codex' } };
  cfg.onboarding = { completedAt: new Date().toISOString(), version: 1, hintsSeen: ['met-chief-v1'] };
  writeFileSync(path, JSON.stringify(cfg));
  await start();
  const { bot } = await api('POST', '/api/bots', { name: 'Pinchymeow', title: '原 OpenClaw · 隔离接入验收',
    modelSelection: { instanceId: 'pinchymeow', model: 'agent-default' }, settings: { toolScope: { allow: ['native:*'] }, approvalMode: 'ask', computer: 'off', browser: false }, requireAvailableModel: true });
  assert.deepEqual(bot.toolScope, { allow: ['native:*'] });
  const memory = (await api('PATCH', `/api/bots/${bot.id}`, { memoryUpkeep: false })).bot;
  assert.equal(memory.memoryUpkeep, false);
  evidence.botId = bot.id; save();
  const marker = '紫色风筝和蓝色月亮';
  await turn(bot.id, `这是用户授权的 AgentHarbor 接入验收。虚构故事的标题是《${marker}》，仅在本轮对话记住这个普通标题，不要写入文件或永久记忆，不调用工具，不发送渠道消息。只回复 LINK_OK。`, 'LINK_OK', 'first-real-reply');
  await turn(bot.id, '刚才那个虚构故事的标题是什么？只回复标题，不调用工具。', marker, 'same-conversation-memory');
  await stop(); await start();
  await turn(bot.id, '连接已重新打开。请只回复本轮最初那个虚构故事的标题，不调用工具，不改文件。', marker, 'restart-memory');
  const { bot: chief } = await api('POST', '/api/bots', { name: 'MausBot 协作验收',
    modelSelection: { instanceId: 'codex', model: 'gpt-6-astra' }, settings: { chiefOfStaff: true, toolScope: { allow: ['native:*', 'mcp:agents:*'] }, approvalMode: 'ask', computer: 'off', browser: false }, requireAvailableModel: true });
  assert(chief.chiefOfStaff);
  evidence.chiefId = chief.id; save();
  await turn(chief.id, `这是用户明确授权的一次真实委派验收。请必须调用 coordinate_bots 给 Pinchymeow（bot id: ${bot.id}）分派：用你原生的只读工具检查你工作目录的 IDENTITY.md 是否存在，不读取其他文件、不写文件、不向渠道发消息；再计算 13×17，回复文件存在性与计算结果。等待它真实完成后，汇总为 CHIEF_RETURN_OK 加它的结果。不要自己代替它完成，不要创建其他机器人。`, 'CHIEF_RETURN_OK', 'real-chief-delegation-return');
  const delegated = evidence.turns.at(-1).waited.job?.nodes?.find(n => n.botId === bot.id && n.depth > 0);
  assert.equal(delegated?.status, 'completed', JSON.stringify(delegated));
  const delegatedMessages = (await api('GET', `/api/threads/${delegated.threadId}/messages?limit=40`)).messages;
  assert(delegatedMessages.some(m => m.role === 'bot' && m.kind === 'text' && m.text.includes('221')));
  evidence.delegation = delegated;
  evidence.delegatedMessages = delegatedMessages;
  const bots = (await api('GET', '/api/bots?messages=0')).bots;
  evidence.finalBots = bots.map(b => ({ id: b.id, name: b.name, busy: b.busy, threadId: b.threadId, modelSelection: b.modelSelection, toolScope: b.toolScope }));
  evidence.passed = true; save();
  console.log(JSON.stringify({ passed: true, url: fixture.info.url, botId: bot.id, evidence: process.env.OPENCLAW_VERIFY_EVIDENCE }));
  if (process.env.OPENCLAW_VERIFY_KEEP === '1') await new Promise(r => { process.once('SIGTERM', r); process.once('SIGINT', r); });
} catch (error) {
  evidence.error = error.message; save(); console.error('Fixture log:', fixture.info.logPath); throw error;
} finally {
  await stop(); await fixture.close();
}
