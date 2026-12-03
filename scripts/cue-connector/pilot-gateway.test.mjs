import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { pilotGateway } from './pilot-gateway.mjs';

test('pilot serves only the pinned client and task callback; audits contain no secrets', async t => {
  const seen = [], audit = [], host = 'fixture.tail123.ts.net:18566';
  const backend = createServer(async (req, res) => {
    let text = ''; for await (const part of req) text += part;
    seen.push({ host: req.headers.host, auth: req.headers.authorization, text, url: req.url });
    res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"code":"UNAUTHENTICATED"}');
  });
  backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
  const clientPath = fileURLToPath(new URL('./cue_client.py', import.meta.url));
  const clientDigest = createHash('sha256').update(readFileSync(clientPath)).digest('hex');
  const config = { allowedHost: host, agentPort: backend.address().port, clientPath, clientDigest };
  assert.throws(() => pilotGateway({ ...config, clientDigest: 'bad' }), /digest mismatch/);
  const gateway = pilotGateway(config, e => audit.push(e));
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(async () => { for (const s of [gateway, backend]) { s.closeAllConnections(); await new Promise(r => s.close(r)); } });
  const request = (path, options = {}) => new Promise((resolve, reject) => {
    const r = httpRequest({ hostname: '127.0.0.1', port: gateway.address().port, path, method: options.method ?? 'GET', headers: { host, ...options.headers } }, res => {
      const parts = []; res.on('data', part => parts.push(part)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString() }));
    });
    r.on('error', reject); r.end(options.body);
  });
  const downloaded = await request('/cue-client.py');
  assert.equal(downloaded.status, 200);
  assert.equal(createHash('sha256').update(downloaded.text).digest('hex'), clientDigest);
  for (const path of ['/v1/catalog', '/etc/passwd', '/cue-client.py?token=private']) assert.equal((await request(path)).status, 404);
  assert.equal((await request('/agent', { headers: { host: 'wrong' } })).status, 403);
  const r = await request('/agent', { method: 'POST', headers: { authorization: 'Bearer fixture-secret', 'content-type': 'application/json' }, body: '{"private":"材料"}' });
  assert.equal(r.status, 401);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, host);
  assert.equal(seen[0].auth, 'Bearer fixture-secret');
  assert.equal(seen[0].text, '{"private":"材料"}');
  assert(!JSON.stringify(audit).includes('fixture-secret'));
  assert(!JSON.stringify(audit).includes('材料'));
  assert(!JSON.stringify(audit).includes('token='));
});
