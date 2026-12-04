import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { wirePeerBridge } from './peer-bridge.mjs';
const child = spawn(process.execPath, [fileURLToPath(new URL('./connector.mjs', import.meta.url)), '--config', process.argv[2]], { stdio: ['pipe', 'pipe', 'inherit'] });
wirePeerBridge(child, [{ id: process.argv[3], name: 'DSH fixture' }]);
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('exit', code => { process.exitCode = code ?? 1; });
