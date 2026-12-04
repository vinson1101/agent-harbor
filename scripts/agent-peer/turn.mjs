import { randomUUID } from 'node:crypto';
import { parsePeerCall } from './protocol.mjs';

export class PeerError extends Error {}

export async function settlePeerResult({ state, turn, sessionId, context, callPeer, save, update, callerName, resultText = turn.result.text }) {
  let args;
  try { args = parsePeerCall(resultText, turn.peerContext); } catch { throw new PeerError('PEER_ARTIFACT_REFUSED'); }
  if (!args) return false;
  if (!callPeer || !context) throw new PeerError('PEER_CONTEXT_UNAVAILABLE');
  if (turn.peerCall?.phase === 'sending') throw new PeerError('PEER_RECEIPT_UNKNOWN_NO_RESEND');
  if (!turn.peerCall) {
    turn.peerCall = { phase: 'sending', arguments: args, requestId: randomUUID() };
    await save(state);
    update({ sessionUpdate: 'tool_call', toolCallId: turn.peerCall.requestId, kind: 'other', title: `coordinate_bots：${callerName} 请求成员协作`, status: 'in_progress', rawInput: args });
    turn.peerCall.receipt = await callPeer({ sessionId, nonce: context.nonce, requestId: turn.peerCall.requestId, arguments: args });
    turn.peerCall.phase = 'received'; await save(state);
  }
  const receipt = turn.peerCall.receipt;
  let body;
  try { body = JSON.parse(receipt.content.filter(part => part.type === 'text').map(part => part.text).join('\n')); } catch { throw new PeerError('PEER_RECEIPT_INVALID'); }
  if (receipt.isError || body.error || !Array.isArray(body.receipts) || !args.bot_ids.every(id => {
    const matches = body.receipts.filter(item => item.botId === id);
    return matches.length === 1 && ['queued', 'injected'].includes(matches[0].outcome) && typeof matches[0].requestId === 'string' && matches[0].requestId;
  })) throw new PeerError('PEER_DELIVERY_NOT_CONFIRMED');
  turn.finished = true; await save(state);
  update({ sessionUpdate: 'tool_call_update', toolCallId: turn.peerCall.requestId, title: `成员已接收；原生任务树等待结果后续接 ${callerName}`, status: 'completed', rawOutput: body });
  update({ sessionUpdate: 'tool_call_update', toolCallId: turn.id ?? turn.requestId, title: `${turn.taskId ?? callerName}：协作请求已验证并交给原生任务树`, status: 'completed' });
  return true;
}

export function createPeerRpc(out) {
  const pending = new Map();
  return {
    call(params) {
      return new Promise((resolve, reject) => {
        const id = 'peer-' + params.requestId;
        const timer = setTimeout(() => { pending.delete(id); reject(new PeerError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); }, 45000);
        pending.set(id, { resolve, reject, timer });
        out({ jsonrpc: '2.0', id, method: 'agentharbor/coordinate_bots', params });
      });
    },
    receive(message) {
      if (message.method || !pending.has(message.id)) return false;
      const wait = pending.get(message.id); pending.delete(message.id); clearTimeout(wait.timer);
      if (message.error) wait.reject(new PeerError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); else wait.resolve(message.result);
      return true;
    },
    close() {
      for (const wait of pending.values()) { clearTimeout(wait.timer); wait.reject(new PeerError('PEER_RECEIPT_UNKNOWN_NO_RESEND')); }
      pending.clear();
    },
  };
}
