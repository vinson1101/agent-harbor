import { createServer, request as httpRequest } from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function pilotGateway({ allowedHost, agentPort, clientPath, clientDigest }, audit = () => {}) {
  if (!/^[a-z0-9.-]+\.ts\.net:[1-9]\d{0,4}$/.test(allowedHost) || !Number.isInteger(agentPort) || agentPort < 1 || agentPort > 65535) throw new Error('Invalid pilot gateway config');
  const client = readFileSync(clientPath);
  if (createHash('sha256').update(client).digest('hex') !== clientDigest) throw new Error('Client artifact digest mismatch');
  return createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.on('finish', () => audit({ time: new Date().toISOString(), method: req.method, route: req.url === '/agent' ? 'agent' : 'other', status: res.statusCode }));
    if (req.headers.host !== allowedHost || req.headers.origin) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && req.url === '/cue-client.py') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': client.length }); res.end(client); return;
    }
    if (req.url !== '/agent' || !['GET', 'POST'].includes(req.method)) { res.writeHead(404).end(); return; }
    const parts = []; let size = 0;
    try {
      for await (const part of req) {
        size += part.length;
        if (size > 65536) { res.writeHead(413).end(); return; }
        parts.push(part);
      }
      const body = Buffer.concat(parts);
      const forward = httpRequest({ hostname: '127.0.0.1', port: agentPort, method: req.method, path: '/agent', signal: AbortSignal.timeout(12000),
        headers: { host: allowedHost, 'content-type': req.headers['content-type'] ?? '', ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), 'content-length': body.length } }, upstream => {
        res.writeHead(upstream.statusCode, { 'Content-Type': 'application/json' });
        upstream.on('error', () => res.destroy()); upstream.pipe(res);
      });
      forward.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
      forward.end(body);
    } catch { if (!res.headersSent) res.writeHead(503); res.end(); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid pilot listen port');
  const server = pilotGateway(config, value => console.log(JSON.stringify(value)));
  server.listen(config.port, '127.0.0.1', () => console.log(JSON.stringify({ mode: 'isolated-cue-gateway', port: config.port })));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.close(); server.closeAllConnections(); });
}
