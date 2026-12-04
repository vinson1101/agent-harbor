import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VERSION } from './connector.mjs';

test('local discovery returns the installed version without private config or SSH', () => {
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('./ssh-connector.mjs', import.meta.url)), '--version'], { encoding: 'utf8', timeout: 2000 });
  assert.equal(output.trim(), `AgentHarbor Cue connector ${VERSION}`);
});
