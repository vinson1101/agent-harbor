import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Connector } from './connector.mjs';
import { assertRecoveredReceipts, launchWorkbenchFixture, resultText } from './fixture.mjs';

const input = '  DAVID_FIXTURE_INPUT\n第二行保留 "引号" 和空格 😀。  ';
const prompt = [{ type: 'text', text: input }];
const chunks = events => events.filter(event => event.params.update.sessionUpdate === 'agent_message_chunk')
  .map(event => event.params.update.content.text);

test('refuses unsupported host MCP tools before network discovery or session writes', async () => {
  const connector = new Connector({ baseUrl: 'http://127.0.0.1:1', repositoryId: 'fixture', routeId: 'david', ownerId: 'david', tokenFile: '/missing', stateDir: '/missing', runtimeDb: '/missing.db' });
  for (const method of ['session/new', 'session/load', 'session/resume']) {
    await assert.rejects(connector.handle(method, { mcpServers: [{ name: 'agents' }] }), /DAVID_USES_OWN_TOOLS_SET_NATIVE_SCOPE/);
  }
});

test('discovery cannot dispatch; accepted wake waits for the bound artifact and reload reuses it', { timeout: 30000 }, async t => {
  const fixture = await launchWorkbenchFixture();
  t.after(fixture.close);
  const events = [];
  const connector = new Connector(fixture.config, event => events.push(event));
  const restricted = new Connector({ ...fixture.config, tokenFile: fixture.submitterTokenFile });
  await assert.rejects(restricted.handle('session/new'), /DAVID_ROUTE_UNAVAILABLE/);
  await connector.handle('initialize', { clientInfo: { name: 'openmausbot-model-discovery' } });
  const discovery = await connector.handle('session/new');
  assert.equal(discovery.configOptions[0].currentValue, 'david-session');
  await assert.rejects(connector.prompt(discovery.sessionId, prompt), /DISCOVERY_CANNOT_SEND/);
  assert.equal(fixture.taskCount(), 0);
  assert.equal(fixture.wakeCount(), 0);
  assert(fixture.requests.every(entry => entry.method === 'GET'));

  await connector.handle('initialize', { clientInfo: { name: 'openmausbot' } });
  const { sessionId } = await connector.handle('session/new');
  let settled = false;
  const pending = connector.prompt(sessionId, prompt).finally(() => { settled = true; });
  void pending.catch(() => {});
  const wake = await fixture.accepted();
  assert.equal(settled, false);
  assert.deepEqual(chunks(events), []);
  await fixture.complete(wake, input);
  assert.deepEqual(await pending, { stopReason: 'end_turn' });
  assert.deepEqual(chunks(events), [resultText]);

  const reloaded = new Connector(fixture.config, event => events.push(event));
  await reloaded.handle('session/load', { sessionId });
  assert.deepEqual(await reloaded.prompt(sessionId, prompt), { stopReason: 'end_turn' });
  const state = await reloaded.read();
  assert.equal(state.sessions[sessionId].turns[0].result.userAcceptance, 'pending');
  assert.deepEqual(chunks(events), [resultText, resultText]);
  await fixture.tick();
  assert.equal(fixture.taskCount(), 1);
  assert.equal(fixture.wakeCount(), 1);
});

test('lost committed create/dispatch HTTP receipts are looked up by the original keys', { timeout: 30000 }, async t => {
  const fixture = await launchWorkbenchFixture({ dropReceipts: ['record_create', 'material_register', 'create', 'dispatch'] });
  t.after(fixture.close);
  const connector = new Connector(fixture.config);
  const { sessionId } = await connector.handle('session/new');
  const pending = connector.prompt(sessionId, prompt);
  void pending.catch(() => {});
  const wake = await fixture.accepted();
  await fixture.complete(wake, input);
  assert.deepEqual(await pending, { stopReason: 'end_turn' });
  assertRecoveredReceipts(fixture.requests, ['record_create', 'material_register', 'create', 'dispatch']);
  assert.deepEqual(fixture.requests.filter(entry => entry.dropped).map(entry => entry.status), [201, 201, 201, 200]);
  assert.equal(fixture.taskCount(), 1);
  assert.equal(fixture.wakeCount(), 1);
});

test('an unconfirmed dispatch stays on its original key when retried', { timeout: 30000 }, async t => {
  const fixture = await launchWorkbenchFixture({ dropBeforeDispatch: true });
  t.after(fixture.close);
  const connector = new Connector(fixture.config);
  const { sessionId } = await connector.handle('session/new');
  await assert.rejects(connector.prompt(sessionId, prompt), /ORIGINAL_REQUEST_UNCONFIRMED_NO_RESEND/);
  const reopened = new Connector(fixture.config);
  await reopened.handle('session/load', { sessionId });
  await assert.rejects(reopened.prompt(sessionId, prompt), /ORIGINAL_REQUEST_UNCONFIRMED_NO_RESEND/);
  const writes = fixture.requests.filter(entry => entry.method === 'POST' && entry.path.endsWith('/dispatch'));
  assert.equal(writes.length, 1);
  const lookup = `/v1/requests/${writes[0].key}?action=dispatch`;
  assert.deepEqual(fixture.requests.filter(entry => entry.path.endsWith('?action=dispatch')).map(entry => entry.path), [lookup, lookup]);
  assert.equal(fixture.taskCount(), 1);
  assert.equal(fixture.dispatchCount(), 0);
  assert.equal(fixture.wakeCount(), 0);
});

function acp(configPath, t) {
  const entry = fileURLToPath(new URL('./connector.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, '--config', configPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  const pending = new Map();
  const events = [];
  let sequence = 0;
  child.stderr.resume();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === 'session/update') events.push(message);
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  });
  void exit.then(() => { for (const item of pending.values()) item.reject(new Error('ACP child exited')); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit; }
  });
  return { child, events, exit, call(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  } };
}

test('ACP process death after webhook acceptance resumes the same task and dispatch', { timeout: 30000 }, async t => {
  const fixture = await launchWorkbenchFixture();
  t.after(fixture.close);
  const first = acp(fixture.configPath, t);
  await first.call('initialize');
  const { sessionId } = await first.call('session/new');
  const pending = first.call('session/prompt', { sessionId, prompt });
  void pending.catch(() => {});
  const wake = await fixture.accepted();
  assert.deepEqual(chunks(first.events), []);
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.exit, [null, 'SIGKILL']);
  await assert.rejects(pending, /ACP child exited/);
  await fixture.complete(wake, input);

  const second = acp(fixture.configPath, t);
  await second.call('initialize');
  await second.call('session/load', { sessionId });
  assert.deepEqual(await second.call('session/prompt', { sessionId, prompt }), { stopReason: 'end_turn' });
  assert.deepEqual(chunks(second.events), [resultText]);
  assert.equal(fixture.requests.filter(entry => entry.method === 'POST').length, 4);
  await fixture.tick();
  assert.equal(fixture.taskCount(), 1);
  assert.equal(fixture.dispatchCount(), 1);
  assert.equal(fixture.wakeCount(), 1);
});

test('fixed result requires the original dispatch claim and digest; ordinary follow-up creates its own task', { timeout: 30000 }, async t => {
  const fixture = await launchWorkbenchFixture(); t.after(fixture.close);
  const connector = new Connector(fixture.config);
  const { sessionId } = await connector.handle('session/new');
  const pending = connector.prompt(sessionId, prompt); void pending.catch(() => {});
  const wake = await fixture.accepted(); await fixture.complete(wake, input); await pending;
  const turn = (await connector.read()).sessions[sessionId].turns[0];
  const task = await connector.task(turn);
  const altered = structuredClone(task); altered.artifacts[0].executionId = '00000000-0000-4000-8000-000000000001';
  await assert.rejects(connector.result(turn, altered), /EXECUTION_BINDING_MISMATCH/);
  const corrupt = structuredClone(task); corrupt.artifacts[0].contentDigest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(connector.result(turn, corrupt), /RESULT_DIGEST_MISMATCH/);
  const followup = '第二条任务：只处理本条材料。';
  const next = connector.prompt(sessionId, [{ type: 'text', text: followup }]); void next.catch(() => {});
  const nextWake = await fixture.accepted(1); await fixture.complete(nextWake, followup);
  assert.deepEqual(await next, { stopReason: 'end_turn' });
  assert.notEqual(nextWake.taskId, wake.taskId); assert.equal(fixture.wakeCount(), 2);
});

test('local SSH version discovery never connects', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./ssh-connector.mjs', import.meta.url)), '--version'], { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; });
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  assert.equal(output.trim(), 'AgentHarbor David connector 0.3.0');
});
