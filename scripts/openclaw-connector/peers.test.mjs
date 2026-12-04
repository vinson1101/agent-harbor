import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { OpenClawPeers } from './peers.mjs';

const context = () => ({ nonce: randomUUID(), targets: [{ id: 'helper', name: 'Helper' }] });
const artifact = ctx => JSON.stringify({ schema: 'agentharbor.peer-call.v1', nonce: ctx.nonce, tool: 'coordinate_bots', arguments: { bot_ids: ['helper'], message: 'Read challenge' } });
const prompt = (id, text = 'Ask helper') => ({ id, method: 'session/prompt', params: { sessionId: 'session-a', prompt: [{ type: 'text', text }] } });
const result = id => ({ id, result: { stopReason: 'end_turn' } });
const chunk = (text, sessionId = 'session-a') => ({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'openclaw-peers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = { host: 'synthetic', agent: 'pinchymeow', namespace: 'test', workspace: '/synthetic', peerStateDir: dir };
  const sent = [], received = [], calls = [], ctx = context();
  const io = { upstream: m => received.push(m), downstream: m => sent.push(m), callPeer: async p => { calls.push(p); return { content: [{ type: 'text', text: JSON.stringify({ receipts: [{ botId: 'helper', requestId: 'receipt-1', outcome: 'queued' }] }) }] }; } };
  const peers = new OpenClawPeers(config, io);
  t.after(() => peers.close());
  async function bind(instance = peers, method = 'session/new', bindingContext = ctx) {
    await instance.fromHost({ id: 'bind', method, params: { sessionId: 'session-a', _meta: { agentharborPeerContext: bindingContext } } }, 'original-session-key');
    await instance.fromRemote({ id: 'bind', result: { sessionId: 'session-a' } });
  }
  await bind(); return { config, peers, ctx, sent, received, calls, io, bind };
}

test('original OpenClaw delegates on verified end_turn and continues without changing its session', async t => {
  const f = await fixture(t);
  await f.peers.fromHost(prompt(1));
  assert.match(f.sent.at(-1).params.prompt[0].text, /AgentHarbor 本轮协作接口/);
  const text = artifact(f.ctx);
  await f.peers.fromRemote(chunk(text.slice(0, 20))); await f.peers.fromRemote(chunk(text.slice(20)));
  assert.equal(f.calls.length, 0);
  await f.peers.fromRemote(result(1));
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].sessionId, 'session-a');
  assert.equal(f.received.some(m => m.params?.update?.sessionUpdate === 'agent_message_chunk'), false);
  await f.peers.fromHost(prompt(2, 'Helper returned challenge'));
  await f.peers.fromRemote(chunk('I received the challenge')); await f.peers.fromRemote(result(2));
  assert.equal(f.calls.length, 1); assert.equal(f.received.at(-2).params.update.content.text, 'I received the challenge');
  assert.equal((await f.peers.read('original-session-key')).peerReceipts.length, 1);
  const reloaded = new OpenClawPeers(f.config, f.io); await f.bind(reloaded, 'session/load', context());
  const before = f.sent.length;
  await reloaded.fromHost(prompt(3, 'Helper returned challenge'));
  assert.equal(f.sent.length, before); assert.equal(f.calls.length, 1);
});

test('OpenClaw refuses nonce mismatch, ungranted target, truncated result, and non-final completion', async t => {
  for (const mode of ['nonce', 'target', 'truncated', 'not-final']) {
    const f = await fixture(t); await f.peers.fromHost(prompt(1));
    const text = mode === 'nonce' ? artifact(context()) : mode === 'target' ? artifact(f.ctx).replace('"helper"', '"outsider"') : mode === 'truncated' ? 'x'.repeat(32001) : artifact(f.ctx);
    await f.peers.fromRemote(chunk(text));
    await f.peers.fromRemote(mode === 'not-final' ? { id: 1, result: { stopReason: 'max_tokens' } } : result(1));
    assert.equal(f.calls.length, 0);
    assert.equal((await f.peers.read('original-session-key')).turn.finished, false);
  }
});

test('OpenClaw cancellation cannot dispatch an arriving peer artifact', async t => {
  const f = await fixture(t); await f.peers.fromHost(prompt(1));
  await f.peers.fromHost({ method: 'session/cancel', params: { sessionId: 'session-a' } });
  await f.peers.fromRemote(chunk(artifact(f.ctx))); await f.peers.fromRemote(result(1));
  assert.equal(f.calls.length, 0); assert.equal(f.received.at(-1).result.stopReason, 'cancelled');
});

test('OpenClaw connection loss and unknown peer receipts cannot cause automatic replay', async t => {
  for (const lostPeer of [false, true]) {
    const f = await fixture(t); let calls = 0;
    f.peers.callPeer = async () => { calls++; throw new Error('lost'); };
    await f.peers.fromHost(prompt(1));
    if (lostPeer) { await f.peers.fromRemote(chunk(artifact(f.ctx))); await f.peers.fromRemote(result(1)); }
    else f.peers.close();
    await new Promise(resolve => setImmediate(resolve));
    const restored = new OpenClawPeers(f.config, f.io); await f.bind(restored, 'session/load');
    const before = f.sent.length;
    await assert.rejects(restored.fromHost(prompt(2)), /UNKNOWN_NO_RESEND/);
    assert.equal(f.sent.length, before); assert.equal(calls, lostPeer ? 1 : 0);
  }
});

test('OpenClaw locks the original conversation across connector processes and ignores another session result', async t => {
  const f = await fixture(t); await f.peers.fromHost(prompt(1));
  const other = new OpenClawPeers(f.config, f.io); await f.bind(other);
  await assert.rejects(other.fromHost(prompt(2)), /CONVERSATION_BUSY/);
  await f.peers.fromRemote(chunk(artifact(f.ctx), 'another-session'));
  await f.peers.fromRemote(result(1));
  assert.equal(f.calls.length, 0);
  assert.equal(f.received.at(-1).error.message, 'OPENCLAW_RESULT_INCOMPLETE');
});
