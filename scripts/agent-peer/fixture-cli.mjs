import { spawn } from 'node:child_process';
import { wirePeerBridge } from './bridge.mjs';

const [entry, config, peerPolicyFile] = process.argv.slice(2);
const child = spawn(process.execPath, [entry, '--config', config], { stdio: ['pipe', 'pipe', 'inherit'] });
wirePeerBridge(child, { peerPolicyFile });
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('exit', code => { process.exitCode = code ?? 1; });
