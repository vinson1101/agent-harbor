import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeMessage, sessionKey, validateConfig } from './connector.mjs';

const config = { host: 'openclaw-vps', agent: 'pinchymeow', namespace: 'agentharbor', workspace: '/remote/pinchymeow' };
test('reports installed version without waiting on SSH or reading private configuration', () => {
  const text = execFileSync(process.execPath, [fileURLToPath(new URL('./connector.mjs', import.meta.url)), '--version'], { encoding: 'utf8', timeout: 2000 });
  assert.equal(text.trim(), 'AgentHarbor OpenClaw connector 0.2.0');
});
test('installed current symlink executes the same read-only version entry', t => {
  const dir = mkdtempSync(join(tmpdir(), 'openclaw-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'current.mjs'); symlinkSync(fileURLToPath(new URL('./connector.mjs', import.meta.url)), entry);
  const text = execFileSync(process.execPath, [entry, '--version'], { encoding: 'utf8', timeout: 2000 });
  assert.equal(text.trim(), 'AgentHarbor OpenClaw connector 0.2.0');
});
test('pins the real Agent and isolates conversation workspaces across restarts', () => {
  assert.equal(sessionKey(config, '/local/bot/thread-a'), sessionKey({ ...config }, '/local/bot/thread-a'));
  assert.notEqual(sessionKey(config, '/local/bot/thread-a'), sessionKey(config, '/local/bot/thread-b'));
  assert.match(sessionKey(config, '/local/bot/thread-a'), /^agent:pinchymeow:agentharbor:[a-f0-9]{64}$/);
  for (const method of ['session/new', 'session/load', 'session/resume']) {
    const out = routeMessage({ method, params: { cwd: '/local/bot/thread-a', sessionId: 'native-id', mcpServers: [],
      _meta: { sessionKey: 'agent:main:main', sessionLabel: 'other', reset: true } } }, config);
    assert.equal(out.params.cwd, config.workspace);
    assert.deepEqual(out.params._meta, { sessionKey: sessionKey(config, '/local/bot/thread-a'), resetSession: false, prefixCwd: false, requireExisting: method !== 'session/new' });
    assert.equal(out.params.sessionId, 'native-id');
  }
});
test('rejects MCP injection and invalid configuration instead of silently dropping it', () => {
  assert.throws(() => routeMessage({ method: 'session/new', params: { cwd: '/local', mcpServers: [{ name: 'agents' }] } }, config), /toolScope/);
  assert.throws(() => sessionKey(config, 'relative'), /absolute/);
  assert.throws(() => validateConfig({ ...config, host: '-o ProxyCommand=bad' }), /Invalid/);
  assert.throws(() => validateConfig({ ...config, agent: 'main:other' }), /Invalid/);
  assert.deepEqual(validateConfig(config), config);
});
test('preserves prompt and cancellation while disabling local filesystem and channel delivery', () => {
  const prompt = [{ type: 'text', text: 'Keep this body exactly.' }];
  const out = routeMessage({ method: 'session/prompt', params: { sessionId: 'native-id', prompt, _meta: { deliver: true } } }, config);
  assert.deepEqual(out.params.prompt, prompt); assert.equal(out.params._meta.deliver, false);
  const cancel = { method: 'session/cancel', params: { sessionId: 'native-id' } };
  assert.equal(routeMessage(cancel, config), cancel);
  assert.deepEqual(routeMessage({ method: 'initialize', params: {} }, config).params.clientCapabilities,
    { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
});
