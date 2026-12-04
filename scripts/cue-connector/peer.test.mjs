import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Connector } from './connector.mjs';
import { launchWorkbenchFixture } from './fixture.mjs';

test('Cue consumes the shared peer contract and resumes its original session without duplicate handoff', async t => {
  const fixture = await launchWorkbenchFixture(); t.after(fixture.close);
  const events = [], calls = [], targets = [{ id: 'writer', name: 'Writer' }, { id: 'reviewer', name: 'Reviewer' }];
  const ctx = { nonce: randomUUID(), targets };
  const connector = new Connector(fixture.config, e => events.push(e), async args => {
    calls.push(args); return { content: [{ type: 'text', text: JSON.stringify({ receipts: targets.map(target => ({ botId: target.id, outcome: 'queued', requestId: randomUUID() })) }) }] };
  });
  const { sessionId } = await connector.handle('session/new', { _meta: { agentharborPeerContext: ctx } });
  const input = 'Ask the writer and reviewer to read the synthetic material';
  let pending = connector.prompt(sessionId, [{ type: 'text', text: input }]); void pending.catch(() => {});
  await fixture.complete(await fixture.accepted(), input, JSON.stringify({ schema: 'agentharbor.peer-call.v1', nonce: ctx.nonce, tool: 'coordinate_bots', arguments: { bot_ids: targets.map(t => t.id), message: 'Read only this synthetic material' } }));
  await pending; assert.equal(calls.length, 1); assert(!events.some(e => e.params.update.sessionUpdate === 'agent_message_chunk'));
  await connector.handle('session/load', { sessionId, _meta: { agentharborPeerContext: { ...ctx, nonce: randomUUID() } } });
  await connector.prompt(sessionId, [{ type: 'text', text: input }]); assert.equal(calls.length, 1); assert.equal(fixture.wakeCount(), 1);
  const returned = 'Writer and reviewer returned the synthetic result';
  pending = connector.prompt(sessionId, [{ type: 'text', text: returned }]); void pending.catch(() => {});
  await fixture.complete(await fixture.accepted(1), returned, 'Cue received both results.'); await pending;
  assert.equal(events.at(-1).params.update.content.text, 'Cue received both results.'); assert.equal(fixture.wakeCount(), 2);
});
