import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { VERSION } from './connector.mjs';
import { wirePeerBridge } from './peer-bridge.mjs';

if (process.argv.includes('--version')) {
  console.log(`AgentHarbor David connector ${VERSION}`);
} else {
  try {
    const index = process.argv.indexOf('--config');
    if (index < 0) throw new Error('Configuration required');
    const config = JSON.parse(readFileSync(process.argv[index + 1], 'utf8'));
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(config.host ?? '') ||
        ![config.remoteNode, config.remoteConnector, config.remoteConfig, config.sshConfig].every(value =>
          typeof value === 'string' && /^\/[a-zA-Z0-9._/-]+$/.test(value))) throw new Error('Invalid SSH paths');
    const child = spawn('/usr/bin/ssh', ['-T', '-F', config.sshConfig, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', config.host,
      config.remoteNode, config.remoteConnector, '--config', config.remoteConfig,
      ...(process.argv.includes('--check') ? ['--check'] : [])], { stdio: process.argv.includes('--check') ? 'inherit' : ['pipe', 'pipe', 'inherit'] });
    if (!process.argv.includes('--check')) wirePeerBridge(child, config.peerTargets ?? []);
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
    child.on('error', () => { console.error('David SSH transport could not start'); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
  } catch { console.error('David SSH configuration is invalid'); process.exitCode = 1; }
}
