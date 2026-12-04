import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, readFile, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Connector, validateConfig } from './connector.mjs';

const context = () => ({ nonce: randomUUID(), targets: [{ id: 'helper', name: 'Helper' }] });
const peerReply = ctx => JSON.stringify({ schema: 'agentharbor.peer-call.v1', nonce: ctx.nonce, tool: 'coordinate_bots', arguments: { bot_ids: ['helper'], message: 'Read the supplied challenge', done_when: 'Return challenge' } });
const receipt = () => ({ content: [{ type: 'text', text: JSON.stringify({ receipts: [{ botId: 'helper', outcome: 'queued', requestId: 'native-request' }] }) }] });

test('DSH delegates once, preserves selected session, and resumes in a new ACP session', async t => {
  const f = await fixture(t), ctx = context(), calls = [];
  const config = { ...f.config, conversationId: 'conversation-a' };
  const a = new Connector(config, e => f.events.push(e), async p => { calls.push(p); return receipt(); });
  await a.bind('conversation-a', 'other-session');
  const first = await a.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  f.state.reply = () => peerReply(ctx);
  await a.prompt(first.sessionId, [{ type: 'text', text: 'Ask @Helper' }]);
  assert.equal(calls.length, 1);
  assert.equal(f.state.tasks[0].sessionId, 'other-session');
  assert.match(f.state.tasks[0].text, /AgentHarbor 本轮协作接口/);
  assert.equal((await a.read()).sessions[first.sessionId].turn.text, 'Ask @Helper');
  assert.equal(f.events.some(e => e.params.update.sessionUpdate === 'agent_message_chunk'), false);
  await assert.rejects(a.bind('conversation-a', 'desktop-session'), /不能切换/);
  const restored = new Connector(config, e => f.events.push(e), async p => { calls.push(p); return receipt(); });
  await restored.handle('session/load', { sessionId: first.sessionId, _meta: { agentharborPeerContext: context() } });
  await restored.prompt(first.sessionId, [{ type: 'text', text: 'Ask @Helper' }]);
  assert.equal(f.state.posts, 1); assert.equal(calls.length, 1);
  const second = await restored.handle('session/new', { _meta: { agentharborPeerContext: context() } });
  f.state.reply = () => 'Read back the helper result';
  await restored.prompt(second.sessionId, [{ type: 'text', text: 'Helper returned challenge' }]);
  assert.equal(f.state.tasks[1].sessionId, 'other-session'); assert.equal(calls.length, 1);
  assert.equal(f.events.at(-1).params.update.content.text, 'Read back the helper result');
  await restored.bind('conversation-a', 'desktop-session');
});

test('DSH refuses a stale peer nonce and a result without the verified task attribution', async t => {
  for (const badAttribution of [false, true]) {
    const f = await fixture(t), ctx = context(); let calls = 0;
    f.connector.callPeer = async () => { calls++; return receipt(); };
    const s = await f.connector.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
    f.state.reply = () => peerReply(badAttribution ? ctx : context());
    if (badAttribution) f.state.attribution = 'unverified';
    await assert.rejects(f.connector.prompt(s.sessionId, [{ type: 'text', text: 'Ask @Helper' }]), badAttribution ? /归属未确认/ : /PEER_ARTIFACT_REFUSED/);
    assert.equal(calls, 0);
  }
});

test('DSH retains unknown peer receipts across restart and never dispatches a second time', async t => {
  const f = await fixture(t), ctx = context(); let calls = 0;
  f.connector.callPeer = async () => { calls++; throw new Error('lost receipt'); };
  const s = await f.connector.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  f.state.reply = () => peerReply(ctx);
  await assert.rejects(f.connector.prompt(s.sessionId, [{ type: 'text', text: 'Ask @Helper' }]), /lost receipt/);
  const restored = new Connector(f.config, () => {}, async () => { calls++; return receipt(); });
  await restored.handle('session/load', { sessionId: s.sessionId, _meta: { agentharborPeerContext: context() } });
  await assert.rejects(restored.prompt(s.sessionId, [{ type: 'text', text: 'Ask @Helper' }]), /PEER_RECEIPT_UNKNOWN_NO_RESEND/);
  assert.equal(f.state.posts, 1); assert.equal(calls, 1);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-connector-test-'));
  const state = { sessions: [{ sessionId: 'desktop-session', title: 'AgentHarbor专用', cwd: '/default', deliverable: true }, { sessionId: 'other-session', title: '另一会话', cwd: '/other', deliverable: true }, { sessionId: 'archived-session', title: '已归档', deliverable: false }], posts: 0, tasks: [], complete: true, drop: false, duplicate: false, attribution: 'rpc-turn-segment', gets: 0 };
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'synthetic-token', { mode: 0o600 });
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-token') { res.writeHead(401).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    let data;
    if (url.pathname === '/health') data = { ok: true, name: 'dsh-task-dispatch', version: '0.6.3', auth: 'token' };
    else if (url.pathname === '/sessions') data = { ok: true, sessions: state.sessions };
    else if (url.pathname === '/send') {
      const chunks = []; for await (const part of req) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks));
      state.posts++;
      const task = { taskId: 'task-' + randomUUID(), requestId: body.requestId, sessionId: body.sessionId ?? 'desktop-session', workspace: body.workspace ?? null, text: body.text, afterSeq: 5, endSeq: 9, status: 'running', attribution: state.attribution, result: { text: 'DSH reply ' + state.posts } };
      if (state.reply) task.result.text = state.reply(body);
      state.tasks.push(task);
      if (state.duplicate) state.tasks.push({ ...task, taskId: 'task-' + randomUUID() });
      if (state.drop) { res.destroy(); return; }
      res.statusCode = 202;
      data = { ok: true, status: 'accepted', taskId: task.taskId, requestId: task.requestId, sessionId: task.sessionId, afterSeq: task.afterSeq };
    } else if (url.pathname === '/tasks') data = { ok: true, tasks: state.tasks };
    else if (url.pathname.startsWith('/tasks/')) {
      state.gets++;
      const task = state.tasks.find(x => x.taskId === url.pathname.slice(7));
      data = { ok: true, task: { ...task, status: state.complete ? 'completed' : 'running' } };
    } else { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, tokenFile, workspace: join(dir, 'workspace'), stateDir: join(dir, 'state'), pollMs: 25, timeoutMs: 3000 };
  const events = [];
  const connector = new Connector(config, e => events.push(e));
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); });
  const session = () => connector.handle('session/new');
  return { dir, state, config, connector, events, session };
}

test('real protocol flow: discovery sends nothing, two turns and persisted reload', async t => {
  const f = await fixture(t);
  await f.connector.handle('initialize', { clientInfo: { name: 'openmausbot-model-discovery' } });
  const discovery = await f.session();
  await assert.rejects(f.connector.prompt(discovery.sessionId, [{ type: 'text', text: 'hello' }]), /模型发现/);
  assert.equal(f.state.posts, 0);
  await f.connector.handle('initialize', { clientInfo: { name: 'openmausbot' } });
  const { sessionId } = await f.session();
  for (const text of ['first', 'second']) assert.equal((await f.connector.prompt(sessionId, [{ type: 'text', text }])).stopReason, 'end_turn');
  assert.equal(f.state.posts, 2);
  assert.deepEqual(f.state.tasks.map(task => task.text), ['first', 'second']);
  const stored = JSON.parse(await readFile(join(f.config.stateDir, 'state.json')));
  assert.equal(stored.remoteSessionId, 'desktop-session');
  const reopened = new Connector(f.config, e => f.events.push(e));
  await reopened.handle('session/load', { sessionId });
  await reopened.prompt(sessionId, [{ type: 'text', text: 'second' }]);
  assert.equal(f.state.posts, 2);
  assert.equal(f.events.at(-1).params.update.content.text, 'DSH reply 2');
});

test('lost send receipt recovers the exact request without another POST', async t => {
  const f = await fixture(t); f.state.drop = true;
  const { sessionId } = await f.session();
  assert.equal((await f.connector.prompt(sessionId, [{ type: 'text', text: 'recover' }])).stopReason, 'end_turn');
  assert.equal(f.state.posts, 1);
});

test('an unsent prepared turn can be superseded without blocking another session', async t => {
  const f = await fixture(t);
  const first = await f.session();
  const state = await f.connector.read();
  state.sessions[first.sessionId].turn = { requestId: randomUUID(), text: 'never sent', phase: 'prepared', finished: false };
  await f.connector.save(state);
  const second = await f.session();
  await f.connector.prompt(second.sessionId, [{ type: 'text', text: 'new request' }]);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.tasks[0].text, 'new request');
  assert.equal((await f.connector.read()).sessions[first.sessionId].turn.phase, 'not-sent');
});

test('duplicate receipts and weak attribution refuse result import', async t => {
  const f = await fixture(t); f.state.drop = true; f.state.duplicate = true;
  const { sessionId } = await f.session();
  await assert.rejects(f.connector.prompt(sessionId, [{ type: 'text', text: 'ambiguous' }]), /无法唯一确认/);
  await assert.rejects(f.connector.prompt(sessionId, [{ type: 'text', text: 'ambiguous' }]), /无法唯一确认/);
  assert.equal(f.state.posts, 1);
  f.state.tasks.pop(); f.state.complete = true; f.state.tasks[0].attribution = 'seq-turn-segment';
  await assert.rejects(f.connector.prompt(sessionId, [{ type: 'text', text: 'ambiguous' }]), /归属未确认/);
  assert.equal(f.events.filter(e => e.params.update.sessionUpdate === 'agent_message_chunk').length, 0);
});

test('Stop stops waiting, preserves remote work and prevents a new different request', async t => {
  const f = await fixture(t); f.state.complete = false;
  const { sessionId } = await f.session();
  const waiting = f.connector.prompt(sessionId, [{ type: 'text', text: 'slow' }]);
  while (f.state.gets === 0) await new Promise(r => setTimeout(r, 10));
  await f.connector.handle('session/cancel', { sessionId });
  assert.equal((await waiting).stopReason, 'cancelled');
  await assert.rejects(f.connector.prompt(sessionId, [{ type: 'text', text: 'different' }]), /未发送新的消息/);
  f.state.complete = true;
  await f.connector.prompt(sessionId, [{ type: 'text', text: 'slow' }]);
  assert.equal(f.state.posts, 1);
});

test('private token, loopback route and target binding are enforced', async t => {
  const f = await fixture(t);
  assert.throws(() => validateConfig({ ...f.config, baseUrl: 'https://example.com' }));
  await chmod(f.config.tokenFile, 0o644);
  await assert.rejects(f.connector.check(), /权限/);
  await chmod(f.config.tokenFile, 0o600);
  const { sessionId } = await f.session();
  const changed = new Connector({ ...f.config, workspace: join(f.dir, 'other') });
  await assert.rejects(changed.handle('session/load', { sessionId }), /绑定已变化/);
  assert.equal(f.state.posts, 0);
});

test('installed symlink entry executes the read-only health check', async t => {
  const f = await fixture(t);
  const path = join(f.dir, 'config.json'); await writeFile(path, JSON.stringify(f.config));
  const entry = join(f.dir, 'current.mjs');
  await symlink(new URL('./connector.mjs', import.meta.url).pathname, entry);
  const child = spawn(process.execPath, [entry, '--config', path, '--check']);
  let output = ''; child.stdout.on('data', x => { output += x; }); child.stderr.resume();
  const [code] = await once(child, 'exit');
  assert.equal(code, 0); assert.equal(JSON.parse(output).connected, true); assert.equal(f.state.posts, 0);
});

function client(configFile) {
  const child = spawn(process.execPath, [new URL('./connector.mjs', import.meta.url).pathname, '--config', configFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  let sequence = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line); const item = pending.get(message.id);
    if (item) {
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error.message));
      else item.resolve(message.result);
    }
  });
  child.stderr.resume();
  return { child, call(method, params = {}) { const id = ++sequence; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); } };
}

test('process death after delivery resumes same task through session/load', async t => {
  const f = await fixture(t); f.state.complete = false;
  const path = join(f.dir, 'config.json'); await writeFile(path, JSON.stringify(f.config));
  const a = client(path);
  await a.call('initialize');
  const { sessionId } = await a.call('session/new');
  void a.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'crash recovery' }] });
  const deadline = Date.now() + 5000;
  while (f.state.gets === 0) { assert(Date.now() < deadline); await new Promise(r => setTimeout(r, 10)); }
  const dead = once(a.child, 'exit'); a.child.kill('SIGKILL'); await dead;
  f.state.complete = true;
  const b = client(path);
  t.after(() => b.child.kill());
  await b.call('initialize'); await b.call('session/load', { sessionId });
  assert.equal((await b.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'crash recovery' }] })).stopReason, 'end_turn');
  assert.equal(f.state.posts, 1);
  const closed = once(b.child, 'exit'); b.child.stdin.end(); await closed;
});


test('per-conversation selection keeps the default, persists and does not forward old history', async t => {
  const f = await fixture(t);
  const seed = await f.session();
  await f.connector.prompt(seed.sessionId, [{ type: 'text', text: 'default seed' }]);
  const a = new Connector({ ...f.config, conversationId: 'thread-a' });
  const b = new Connector({ ...f.config, conversationId: 'thread-b' });
  const selected = await a.bind('thread-a', 'other-session');
  assert.equal(selected.effectiveSessionId, 'other-session');
  assert.equal((await b.targets()).effectiveSessionId, 'desktop-session');
  assert.equal(f.state.posts, 1);
  const localA = await a.handle('session/new');
  const localB = await b.handle('session/new');
  await a.prompt(localA.sessionId, [{ type: 'text', text: 'only A' }]);
  await b.prompt(localB.sessionId, [{ type: 'text', text: 'only B' }]);
  assert.deepEqual(f.state.tasks.map(x => [x.sessionId, x.text]), [['desktop-session', 'default seed'], ['other-session', 'only A'], ['desktop-session', 'only B']]);
  const restarted = new Connector({ ...f.config, conversationId: 'thread-a' });
  assert.equal((await restarted.targets()).selectedSessionId, 'other-session');
  await restarted.handle('session/load', localA);
  await restarted.prompt(localA.sessionId, [{ type: 'text', text: 'only A' }]);
  assert.equal(f.state.posts, 3);
  await restarted.bind('thread-a', null);
  await restarted.handle('session/load', localA);
  await restarted.prompt(localA.sessionId, [{ type: 'text', text: 'only A' }]);
  assert.equal(f.state.posts, 4);
  assert.equal(f.state.tasks.at(-1).sessionId, 'desktop-session');
  assert.equal((await restarted.read()).remoteSessionId, 'desktop-session');
});

test('explicit choice before the first default turn cannot replace the default workspace', async t => {
  const f = await fixture(t);
  const a = new Connector({ ...f.config, conversationId: 'thread-a' });
  await a.bind('thread-a', 'other-session');
  const session = await a.handle('session/new');
  await a.prompt(session.sessionId, [{ type: 'text', text: 'chosen first' }]);
  assert.equal((await a.read()).remoteSessionId, null);
  const original = await f.session();
  await f.connector.prompt(original.sessionId, [{ type: 'text', text: 'default later' }]);
  assert.equal(f.state.tasks.at(-1).sessionId, 'desktop-session');
});

test('invalid or unavailable targets never silently fall back or dispatch a prompt', async t => {
  const f = await fixture(t);
  await assert.rejects(f.connector.bind('thread-a', 'missing'), /不可投递/);
  await assert.rejects(f.connector.bind('thread-a', 'archived-session'), /不可投递/);
  const a = new Connector({ ...f.config, conversationId: 'thread-a' });
  await a.bind('thread-a', 'other-session');
  f.state.sessions = f.state.sessions.filter(x => x.sessionId !== 'other-session');
  const local = await a.handle('session/new');
  await assert.rejects(a.prompt(local.sessionId, [{ type: 'text', text: 'do not redirect' }]), /未改投/);
  assert.equal(f.state.posts, 0);
  assert.equal((await a.targets()).selectedSessionId, 'other-session');
});

test('a stopped local wait retains the original target and blocks rebinding until readback', async t => {
  const f = await fixture(t); f.state.complete = false;
  const a = new Connector({ ...f.config, conversationId: 'thread-a' });
  await a.bind('thread-a', 'other-session');
  const local = await a.handle('session/new');
  const waiting = a.prompt(local.sessionId, [{ type: 'text', text: 'pending A' }]);
  while (f.state.gets === 0) await new Promise(r => setTimeout(r, 10));
  await a.handle('session/cancel', local); await waiting;
  await assert.rejects(a.bind('thread-a', null), /不能切换/);
  f.state.complete = true;
  await a.prompt(local.sessionId, [{ type: 'text', text: 'pending A' }]);
  assert.equal(f.state.posts, 1);
  assert.equal(f.state.tasks[0].sessionId, 'other-session');
  await a.bind('thread-a', null);
});
