import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const CHALLENGE = 'DIRECT_FIXTURE_CHALLENGE_72ca';
export function reply(text) {
  if (text.includes(CHALLENGE)) return 'Received ' + CHALLENGE;
  const targets = JSON.parse(text.match(/允许成员：(\[.+?\])。/)?.[1] ?? '[]');
  const nonce = text.match(/"nonce":"([a-f0-9-]+)"/)?.[1];
  const helper = targets.find(t => t.name === 'Reader member');
  assert(helper && nonce, 'Fixture must receive the actual authorized member list and nonce');
  return JSON.stringify({ schema: 'agentharbor.peer-call.v1', nonce, tool: 'coordinate_bots', arguments: { bot_ids: [helper.id], message: 'Return the fixture challenge', done_when: 'Return the exact challenge' } });
}

export async function launchDirectFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-peer-direct-')), tasks = [];
  const tokenFile = join(dir, 'synthetic-token'); await writeFile(tokenFile, 'synthetic-token', { mode: 0o600 });
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer synthetic-token');
      let body;
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (path === '/health') body = { ok: true, name: 'dsh-task-dispatch', version: '0.6.3', auth: 'token' };
      else if (path === '/sessions') body = { ok: true, sessions: [{ sessionId: 'original-desktop-session', deliverable: true }] };
      else if (path === '/send') {
        const chunks = []; for await (const c of req) chunks.push(c);
        const input = JSON.parse(Buffer.concat(chunks)); assert.equal(input.sessionId, 'original-desktop-session');
        const task = { ...input, taskId: randomUUID(), afterSeq: 1, endSeq: 2, status: 'completed', attribution: 'rpc-turn-segment', result: { text: reply(input.text) } };
        tasks.push(task); body = { ok: true, ...task, status: 'accepted' }; res.statusCode = 202;
      } else if (path.startsWith('/tasks/')) body = { ok: true, task: tasks.find(t => t.taskId === path.slice(7)) };
      else body = { ok: true, tasks };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body));
    } catch (error) { res.writeHead(500).end(JSON.stringify({ error: error.message })); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, tokenFile, workspace: dir, stateDir: join(dir, 'state'), sessionId: 'original-desktop-session', pollMs: 25 };
  return { dir, config, tasks, async close() { server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); } };
}
