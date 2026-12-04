import { VERSION } from './connector.mjs';
import { startSshConnector } from '../agent-peer/ssh.mjs';

startSshConnector({ name: 'David', version: VERSION });
