import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Connector } from './connector.mjs';
import { PeerBridge } from './peer-bridge.mjs';
import { PEER_SCHEMA, parsePeerCall } from './peer-protocol.mjs';
import { launchWorkbenchFixture } from './fixture.mjs';
const target = { id: 'dsh-fixture', name: 'DSH' };
const context = () => ({ nonce: randomUUID(), targets: [target] });
const envelope = (ctx, extra = {}) => JSON.stringify({ schema: PEER_SCHEMA, nonce: ctx.nonce, tool: 'coordinate_bots', arguments: { bot_ids: [target.id], message: 'Read the local challenge file', done_when: 'Return its exact contents' }, ...extra });
const receipt = { content: [{ type: 'text', text: JSON.stringify({ receipts: [{ botId: target.id, outcome: 'queued', requestId: 'assignment-1' }] }) }] };

test('only exact negotiated tool artifacts can call the single allowed peer', () => {
  const ctx = context();
  assert.equal(parsePeerCall('Please @DSH say hello', ctx), null);
  assert.equal(parsePeerCall('```json\n' + envelope(ctx) + '\n```', ctx), null);
  assert.equal(parsePeerCall(envelope(ctx), ctx).reply, 'resume');
  assert.throws(() => parsePeerCall(envelope(ctx), undefined));
  assert.throws(() => parsePeerCall(envelope(ctx, { nonce: randomUUID() }), ctx));
  assert.throws(() => parsePeerCall(envelope(ctx, { tool: 'exec' }), ctx));
  for (const args of [{ bot_ids: ['not-allowed'], message: 'x' }, { bot_ids: [target.id], message: 'x', group_id: 'room' }, { bot_ids: [target.id], message: 'x', reply: 'none' }]) {
    assert.throws(() => parsePeerCall(envelope(ctx, { arguments: args }), ctx));
  }
});

test('callback rejects an object body before writing; a serialized peer body reaches native coordination', async t => {
  const fixture = await launchWorkbenchFixture(); t.after(fixture.close);
  const calls = [], ctx = context();
  const connector = new Connector(fixture.config, undefined, async args => { calls.push(args); return receipt; });
  const { sessionId } = await connector.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  const pending = connector.prompt(sessionId, [{ type: 'text', text: 'Ask DSH to read the test file' }]);
  void pending.catch(() => {});
  t.after(async () => { await connector.handle('session/cancel', { sessionId }); await pending.catch(() => {}); });
  const wake = await fixture.accepted();
  const task = await fixture.callback(wake, 'read_task');
  const claimed = await fixture.callback(wake, 'claim_task', { expectedVersion: task.version, idempotencyKey: `${wake.dispatchId}-claim` });
  const args = { expectedVersion: claimed.result.version, idempotencyKey: `${wake.dispatchId}-result`, summary: 'Request DSH', body: JSON.parse(envelope(ctx)) };
  await assert.rejects(fixture.callback(wake, 'submit_result', args), /INVALID_INPUT/);
  assert.equal(fixture.task(wake.taskId).artifacts.length, 0);
  assert.equal(calls.length, 0);
  const submitted = await fixture.callback(wake, 'submit_result', { ...args, body: envelope(ctx) });
  assert.equal(submitted.state, 'completed');
  assert.equal((await pending).stopReason, 'end_turn');
  assert.equal(calls.length, 1);
  assert.equal(fixture.task(wake.taskId).artifacts.length, 1);
});

test('SSH mediator keeps host tools local and limits calls to an active negotiated turn', async () => {
  const up = [], down = [], calls = [];
  let closed = 0;
  const bridge = new PeerBridge({ targets: [target], upstream: x => up.push(x), downstream: x => down.push(x),
    createMcp: () => ({ ready: async () => {}, close: () => closed++, request: async (...args) => { calls.push(args); return receipt; } }) });
  await bridge.fromHost({ id: 1, method: 'session/new', params: { mcpServers: [{ name: 'agents', command: '/private/node', env: [{ name: 'SECRET', value: 'not-for-remote' }] }] } });
  assert(!JSON.stringify(down).includes('not-for-remote'));
  const ctx = down[0].params._meta.agentharborPeerContext;
  await bridge.fromRemote({ id: 1, result: { sessionId: 's1' } });
  const call = { id: 'peer-test', method: 'agentharbor/coordinate_bots', params: { sessionId: 's1', nonce: ctx.nonce, requestId: randomUUID(), arguments: JSON.parse(envelope(ctx)).arguments } };
  await bridge.fromRemote(call); assert.equal(calls.length, 0);
  await bridge.fromHost({ id: 2, method: 'session/prompt', params: { sessionId: 's1' } });
  await bridge.fromRemote(call); assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['tools/call', { name: 'coordinate_bots', arguments: parsePeerCall(envelope(ctx), ctx) }]);
  await bridge.fromRemote(call); assert.equal(calls.length, 1);
  await bridge.fromRemote({ id: 2, result: { stopReason: 'end_turn' } });
  await bridge.fromRemote({ ...call, params: { ...call.params, requestId: randomUUID() } }); assert.equal(calls.length, 1);
  assert(up.every(x => x.method !== 'agentharbor/coordinate_bots'));
  bridge.close(); assert.equal(closed, 1);
});

test('verified original Grok artifact calls native peer once; original session resumes with returned result', async t => {
  const fixture = await launchWorkbenchFixture(); t.after(fixture.close);
  const events = [], calls = [], ctx = context();
  const c = new Connector(fixture.config, x => events.push(x), async args => { calls.push(args); return receipt; });
  const { sessionId } = await c.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  const input = 'Ask @DSH for the challenge';
  let pending = c.prompt(sessionId, [{ type: 'text', text: input }]); void pending.catch(() => {});
  await fixture.complete(await fixture.accepted(), input, envelope(ctx));
  assert.equal((await pending).stopReason, 'end_turn'); assert.equal(calls.length, 1);
  assert(!events.some(event => event.params.update.sessionUpdate === 'agent_message_chunk'));
  await c.handle('session/load', { sessionId, _meta: { agentharborPeerContext: context() } });
  await c.prompt(sessionId, [{ type: 'text', text: input }]); assert.equal(calls.length, 1); assert.equal(fixture.wakeCount(), 1);
  const returned = 'DSH returned LOCAL_CHALLENGE. Answer the original user.';
  pending = c.prompt(sessionId, [{ type: 'text', text: returned }]); void pending.catch(() => {});
  await fixture.complete(await fixture.accepted(1), returned, 'DSH read LOCAL_CHALLENGE.');
  await pending;
  assert.equal(calls.length, 1); assert.equal(fixture.wakeCount(), 2);
  assert.equal(events.at(-1).params.update.content.text, 'DSH read LOCAL_CHALLENGE.');
});

test('lost native receipt never reissues the peer request on process restart', async t => {
  const fixture = await launchWorkbenchFixture(); t.after(fixture.close);
  let calls = 0; const ctx = context();
  const invoke = async () => { calls++; throw new Error('connection lost'); };
  const c = new Connector(fixture.config, undefined, invoke);
  const { sessionId } = await c.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  const input = 'Ask DSH'; const prompt = [{ type: 'text', text: input }];
  const pending = c.prompt(sessionId, prompt); void pending.catch(() => {});
  await fixture.complete(await fixture.accepted(), input, envelope(ctx));
  await assert.rejects(pending, /connection lost/);
  const restored = new Connector(fixture.config, undefined, invoke);
  await restored.handle('session/load', { sessionId, _meta: { agentharborPeerContext: context() } });
  await assert.rejects(restored.prompt(sessionId, prompt), /PEER_RECEIPT_UNKNOWN_NO_RESEND/);
  assert.equal(calls, 1); assert.equal(fixture.wakeCount(), 1);
});
