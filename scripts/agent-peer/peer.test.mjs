import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { peerArguments, peerContext } from './protocol.mjs';
import { PeerBridge } from './bridge.mjs';
import { targetResolver, validatePolicy, nativeSender, nativeRoster } from './policy.mjs';
import { settlePeerResult } from './turn.mjs';

const targets = [{ id: 'member-1', name: 'Writer' }, { id: 'member-2', name: 'Reader' }];
const context = () => ({ nonce: randomUUID(), targets });
const server = { name: 'agents', command: '/native/node', env: [{ name: 'OMB_BOT_ID', value: 'sender-1' }, { name: 'OMB_COMMS_TOKEN', value: 'local-only-token' }] };
const args = { bot_ids: targets.map(t => t.id), message: 'Read the authorized test material.' };
const envelope = ctx => JSON.stringify({ schema: 'agentharbor.peer-call.v1', nonce: ctx.nonce, tool: 'coordinate_bots', arguments: args });

test('target selection supports several registered members without name-based authority', () => {
  const ctx = context();
  assert.equal(peerArguments(args, ctx).reply, 'resume');
  assert.equal(peerArguments({ ...args, bot_ids: ['member-2'] }, ctx).bot_ids[0], 'member-2');
  for (const ids of [[], ['Reader'], ['member-1', 'member-1'], ['member-3']]) assert.throws(() => peerArguments({ ...args, bot_ids: ids }, ctx));
  assert.throws(() => peerContext({ ...ctx, targets: [targets[0], targets[0]] }));
  assert.throws(() => validatePolicy({ schema: 'agentharbor.peer-policy.v1', allow: { 'sender-1': ['sender-1'] } }));
});

test('native gated identity and roster use the existing scoped MCP channel', async () => {
  const wrapped = { env: [{ name: 'OMB_GATE_UPSTREAM', value: JSON.stringify({ env: Object.fromEntries(server.env.map(x => [x.name, x.value])) }) }] };
  assert.equal(nativeSender(wrapped), 'sender-1');
  const calls = [], client = { request: async (...args) => { calls.push(args); return { content: [{ type: 'text', text: 'Bots you can reach (every department; you can contact any of them):\n- Writer — Editor (Writes prose) [id: member-1, model: fixture, department: General]\n\nUse coordinate_bots for work.' }] }; } };
  assert.deepEqual(await nativeRoster(wrapped, client), [{ id: 'member-1', name: 'Writer' }]);
  assert.deepEqual(calls, [['tools/call', { name: 'list_bots', arguments: {} }]]);
  await assert.rejects(nativeRoster(wrapped, { request: async () => ({ isError: true }) }), /NATIVE_ROSTER_UNAVAILABLE/);
});

test('sender policy intersects the live native directory and rereads rename, removal and revocation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-policy-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'policy.json');
  const policy = { schema: 'agentharbor.peer-policy.v1', allow: { 'sender-1': ['member-1', 'member-2'], 'sender-2': ['member-2'] } };
  const save = () => writeFile(path, JSON.stringify(policy), { mode: 0o600 }); await save();
  let roster = targets;
  const resolve = targetResolver({ peerPolicyFile: path }, async () => roster);
  assert.deepEqual(await resolve(server), targets);
  roster = [{ ...targets[1], name: 'Renamed Reader', privateField: 'not forwarded' }];
  assert.deepEqual(await resolve(server), [{ id: 'member-2', name: 'Renamed Reader' }]);
  policy.allow['sender-1'] = []; await save(); assert.deepEqual(await resolve(server), []);
  assert.deepEqual(await resolve({ ...server, env: [{ name: 'OMB_BOT_ID', value: 'sender-2' }] }), [{ id: 'member-2', name: 'Renamed Reader' }]);
  await chmod(path, 0o644); await assert.rejects(resolve(server), /PRIVATE_POLICY_FILE_REQUIRED/);
});

async function activeBridge(resolveTargets) {
  const up = [], down = [], calls = [];
  const bridge = new PeerBridge({ resolveTargets, upstream: x => up.push(x), downstream: x => down.push(x),
    createMcp: () => ({ ready: async () => {}, close: () => {}, request: async (...a) => { calls.push(a); return { content: [] }; } }) });
  await bridge.fromHost({ id: 1, method: 'session/new', params: { mcpServers: [server] } });
  const ctx = down[0].params._meta.agentharborPeerContext;
  await bridge.fromRemote({ id: 1, result: { sessionId: 'session-1' } });
  await bridge.fromHost({ id: 2, method: 'session/prompt', params: { sessionId: 'session-1' } });
  const call = { id: 'peer-call', method: 'agentharbor/coordinate_bots', params: { sessionId: 'session-1', nonce: ctx.nonce, requestId: randomUUID(), arguments: args } };
  return { bridge, up, down, calls, call };
}

test('revocation after negotiation prevents dispatch and keeps host credentials local', async () => {
  let live = targets; const b = await activeBridge(async () => live);
  assert(!JSON.stringify(b.down).includes('local-only-token'));
  live = [targets[0]]; await b.bridge.fromRemote(b.call);
  assert.equal(b.calls.length, 0); assert(b.down.at(-1).error); b.bridge.close();
});

test('cancel while roster read is pending prevents the eventual native write', async () => {
  let release, block = false;
  const b = await activeBridge(async () => { if (block) await new Promise(resolve => { release = resolve; }); return targets; });
  block = true; const pending = b.bridge.fromRemote(b.call);
  await b.bridge.fromHost({ method: 'session/cancel', params: { sessionId: 'session-1' } });
  release(); await pending; assert.equal(b.calls.length, 0); b.bridge.close();
});

test('concurrent duplicate calls dispatch at most once after asynchronous policy reads', async () => {
  const b = await activeBridge(async () => targets);
  await Promise.all([b.bridge.fromRemote(b.call), b.bridge.fromRemote(b.call)]);
  assert.equal(b.calls.length, 1); b.bridge.close();
});

test('a member without outbound grants receives no host MCP or peer context', async () => {
  const down = [];
  const bridge = new PeerBridge({ resolveTargets: async () => [], upstream: () => {}, downstream: x => down.push(x), createMcp: () => ({ ready: async () => {}, close: () => {} }) });
  await bridge.fromHost({ id: 1, method: 'session/new', params: { mcpServers: [server] } });
  assert.deepEqual(down[0].params.mcpServers, []); assert.equal(down[0].params._meta.agentharborPeerContext, undefined); bridge.close();
});

test('every selected recipient needs its own receipt; partial delivery is retained without resend', async () => {
  const ctx = context(), turn = { taskId: 'T-1', peerContext: ctx, result: { text: envelope(ctx) } };
  let calls = 0;
  const run = () => settlePeerResult({ state: {}, turn, sessionId: 's1', context: ctx, callerName: 'Any platform', save: async () => {}, update: () => {},
    callPeer: async () => { calls++; return { content: [{ type: 'text', text: JSON.stringify({ receipts: [{ botId: 'member-1', outcome: 'queued', requestId: 'r1' }] }) }] }; } });
  await assert.rejects(run(), /PEER_DELIVERY_NOT_CONFIRMED/);
  await assert.rejects(run(), /PEER_DELIVERY_NOT_CONFIRMED/);
  assert.equal(calls, 1); assert.equal(turn.peerCall.phase, 'received'); assert(!turn.finished);
});
