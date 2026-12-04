import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { peerContext } from './protocol.mjs';

const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][\w-]{0,79}$/.test(value);
export function validatePolicy(value) {
  if (!value || value.schema !== 'agentharbor.peer-policy.v1' || Object.keys(value).some(k => !['schema', 'allow'].includes(k)) ||
      !value.allow || typeof value.allow !== 'object' || Array.isArray(value.allow) || Object.keys(value.allow).length > 256) throw new Error('INVALID_PEER_POLICY');
  for (const [sender, targets] of Object.entries(value.allow)) {
    if (!identifier(sender) || !Array.isArray(targets) || targets.length > 32 || new Set(targets).size !== targets.length ||
        targets.some(id => !identifier(id) || id === sender)) throw new Error('INVALID_PEER_POLICY');
  }
  return value;
}

async function readPolicy(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('PRIVATE_POLICY_PATH_REQUIRED');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 65536 || (process.getuid && stat.uid !== process.getuid())) throw new Error('PRIVATE_POLICY_FILE_REQUIRED');
    return validatePolicy(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}

export function nativeSender(server) {
  let env = Object.fromEntries((server.env ?? []).map(pair => [pair.name, pair.value]));
  for (let depth = 0; depth < 4; depth++) {
    if (identifier(env.OMB_BOT_ID)) return env.OMB_BOT_ID;
    if (typeof env.OMB_GATE_UPSTREAM !== 'string' || env.OMB_GATE_UPSTREAM.length > 1024 * 1024) break;
    const upstream = JSON.parse(env.OMB_GATE_UPSTREAM);
    env = upstream.env ?? {};
  }
  throw new Error('NATIVE_SENDER_REQUIRED');
}

export async function nativeRoster(_server, client) {
  const result = await client.request('tools/call', { name: 'list_bots', arguments: {} });
  if (result.isError) throw new Error('NATIVE_ROSTER_UNAVAILABLE');
  if (Array.isArray(result.structuredContent?.bots)) return result.structuredContent.bots;
  const text = (result.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  if (text === 'No other bots you can reach yet.') return [];
  if (!text.startsWith('Bots you can reach (every department; you can contact any of them):\n')) throw new Error('INVALID_NATIVE_ROSTER');
  // OpenMausBot cf7d680's list_bots exposes text rows, with the canonical ID in the final metadata bracket.
  return text.split('\n').filter(line => line.startsWith('- ')).map(line => {
    const match = /^- (.+) \[id: ([\w-]{1,80}), model: .*\]$/.exec(line);
    if (!match) throw new Error('INVALID_NATIVE_ROSTER');
    return { id: match[2], name: match[1].split(' — ')[0].split(' (')[0] };
  });
}

export function targetResolver(config, roster = nativeRoster) {
  if (config.peerPolicyFile !== undefined && config.peerTargets !== undefined) throw new Error('AMBIGUOUS_PEER_POLICY');
  if (config.peerPolicyFile !== undefined && (typeof config.peerPolicyFile !== 'string' || !isAbsolute(config.peerPolicyFile))) throw new Error('PRIVATE_POLICY_PATH_REQUIRED');
  if (config.peerPolicyFile !== undefined) return async (server, client) => {
    const policy = await readPolicy(config.peerPolicyFile);
    const sender = nativeSender(server);
    const allowed = policy.allow[sender] ?? [];
    if (!allowed.length) return [];
    const members = await roster(server, client);
    const targets = allowed.flatMap(id => {
      const matches = members.filter(member => member.id === id && member.id !== sender);
      if (matches.length > 1) throw new Error('AMBIGUOUS_NATIVE_MEMBER');
      return matches.length ? [{ id, name: String(matches[0].name).slice(0, 80) }] : [];
    });
    if (targets.length) peerContext({ nonce: '00000000-0000-0000-0000-000000000000', targets });
    return targets;
  };
  const targets = config.peerTargets ?? [];
  if (!Array.isArray(targets)) throw new Error('INVALID_PEER_TARGETS');
  if (targets.length) peerContext({ nonce: '00000000-0000-0000-0000-000000000000', targets });
  return async () => targets;
}
