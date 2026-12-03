import { createHash } from 'node:crypto';
import { readFileSync, appendFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

export const VERSION = '0.1.0';

export function validateConfig(raw) {
  if (!raw || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(raw.host ?? '') ||
      !/^[a-z0-9][a-z0-9_-]*$/.test(raw.agent ?? '') ||
      !/^[a-z0-9][a-z0-9_-]*$/.test(raw.namespace ?? '') ||
      !isAbsolute(raw.workspace ?? '') || (raw.sshConfig && !isAbsolute(raw.sshConfig)) ||
      (raw.auditFile && !isAbsolute(raw.auditFile))) throw new Error('Invalid OpenClaw connector configuration');
  return raw;
}

export function sessionKey(config, cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('An absolute conversation workspace is required');
  return `agent:${config.agent}:${config.namespace}:${createHash('sha256').update(resolve(cwd)).digest('hex')}`;
}

/** OpenClaw 2026.8.34 accepts session routing through _meta; its MCP tools stay on the Gateway. */
export function routeMessage(message, config) {
  if (['session/new', 'session/load', 'session/resume'].includes(message.method)) {
    const params = message.params ?? {};
    if (!Array.isArray(params.mcpServers ?? []) || (params.mcpServers ?? []).length) {
      throw new Error('Use toolScope allow native:* for this member; OpenClaw cannot mount AgentHarbor MCP servers');
    }
    return { ...message, params: { ...params, cwd: config.workspace, mcpServers: [],
      _meta: { sessionKey: sessionKey(config, params.cwd), resetSession: false, prefixCwd: false,
        requireExisting: message.method !== 'session/new' } } };
  }
  if (message.method === 'session/prompt') return { ...message, params: { ...message.params,
    _meta: { ...message.params?._meta, prefixCwd: false, deliver: false } } };
  if (message.method === 'initialize') return { ...message, params: { ...message.params,
    clientCapabilities: { ...message.params?.clientCapabilities, fs: { readTextFile: false, writeTextFile: false }, terminal: false } } };
  return message;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) { console.log(`AgentHarbor OpenClaw connector ${VERSION}`); return; }
  const configPath = args[args.indexOf('--config') + 1];
  if (!args.includes('--config') || !configPath) throw new Error('--config is required');
  const config = validateConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    ...(config.sshConfig ? ['-F', config.sshConfig] : []), config.host,
    'env', 'OPENCLAW_HIDE_BANNER=1', 'OPENCLAW_SUPPRESS_NOTES=1', '/usr/local/bin/openclaw'];
  if (args.includes('--check')) {
    const remoteVersion = execFileSync('/usr/bin/ssh', [...sshArgs, '--version'], { encoding: 'utf8', timeout: 20000 }).trim();
    console.log(JSON.stringify({ connected: true, connectorVersion: VERSION, remoteVersion, agent: config.agent, workspace: config.workspace }));
    return;
  }
  const child = spawn('/usr/bin/ssh', [...sshArgs, 'acp', '--no-prefix-cwd'], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdout.pipe(process.stdout);
  const stop = () => { child.stdin.end(); const timer = setTimeout(() => child.kill('SIGTERM'), 1500); timer.unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop); process.stdin.on('end', stop);
  child.on('error', () => { console.error('OpenClaw SSH transport could not start'); process.exitCode = 1; process.stdin.destroy(); });
  child.on('exit', code => { process.exitCode = code ?? 1; process.stdin.destroy(); });
  child.stdin.on('error', () => { process.stdin.destroy(); });
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 8 * 1024 * 1024) { console.error('ACP input exceeds limit'); stop(); process.stdin.destroy(); return; }
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
        const routed = routeMessage(message, config);
        if (config.auditFile && ['session/new', 'session/load', 'session/resume', 'session/prompt', 'session/cancel'].includes(message.method)) {
          appendFileSync(config.auditFile, JSON.stringify({ at: new Date().toISOString(), method: message.method,
            sessionId: message.params?.sessionId, sessionKey: routed.params?._meta?.sessionKey,
            ...(message.method === 'session/prompt' ? { promptSha256: createHash('sha256').update(JSON.stringify(message.params.prompt)).digest('hex') } : {}) }) + '\n', { mode: 0o600 });
        }
        child.stdin.write(JSON.stringify(routed) + '\n');
      } catch (error) {
        if (message?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
          error: { code: -32602, message: error.message } }) + '\n');
        else { console.error('Invalid ACP input'); stop(); process.stdin.destroy(); }
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
