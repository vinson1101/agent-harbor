export const PEER_SCHEMA = 'agentharbor.peer-call.v1';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
export function peerContext(value) {
  if (!exact(value, ['nonce', 'targets']) || !/^[a-f0-9-]{36}$/.test(value.nonce ?? '') ||
      !Array.isArray(value.targets) || value.targets.length < 1 || value.targets.length > 32 || new Set(value.targets.map(target => target?.id)).size !== value.targets.length || value.targets.some(target =>
        !exact(target, ['id', 'name']) || !/^[\w-]{1,80}$/.test(target.id ?? '') || typeof target.name !== 'string' || !target.name.trim() || target.name.length > 80)) {
    throw new Error('INVALID_PEER_CONTEXT');
  }
  return value;
}
export function peerArguments(value, context) {
  peerContext(context);
  if (!exact(value, ['bot_ids', 'message', 'done_when', 'reason', 'consult', 'thread', 'reply']) ||
      (value.thread !== undefined && value.thread !== 'standing') || (value.reply !== undefined && value.reply !== 'resume') ||
      !Array.isArray(value.bot_ids) || value.bot_ids.length < 1 || value.bot_ids.length > 4 || new Set(value.bot_ids).size !== value.bot_ids.length || value.bot_ids.some(id => !context.targets.some(target => target.id === id)) ||
      typeof value.message !== 'string' || !value.message.trim() || value.message.length > 4000 ||
      !value.message.isWellFormed() || (value.consult !== undefined && typeof value.consult !== 'boolean')) throw new Error('PEER_ARGUMENTS_REFUSED');
  for (const [key, max] of [['done_when', 1000], ['reason', 200]]) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > max || !value[key].isWellFormed())) throw new Error('PEER_ARGUMENTS_REFUSED');
  }
  return { ...value, thread: 'standing', reply: 'resume' };
}
export function parsePeerCall(text, context) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (value?.schema !== PEER_SCHEMA) return null;
  if (!context || !exact(value, ['schema', 'nonce', 'tool', 'arguments']) || value.nonce !== context.nonce || value.tool !== 'coordinate_bots') throw new Error('PEER_BINDING_REFUSED');
  return peerArguments(value.arguments, context);
}

export function peerReplyInstructions(context) {
  peerContext(context);
  const request = { schema: PEER_SCHEMA, nonce: context.nonce, tool: 'coordinate_bots', arguments: { bot_ids: [context.targets[0].id], message: '具体任务和必要材料', done_when: '完成条件' } };
  return `\n\n[AgentHarbor 本轮协作接口]\n允许成员：${JSON.stringify(context.targets)}。用户明确要求联系成员时，可选择其中 1–4 个精确 ID，请求只读协作。目标只会收到 message，请写全路径、任务与约束。需要委派时，本轮最终回复必须且只能是以下结构的纯 JSON 文本（替换目标、任务和完成条件，保留 schema、nonce、tool）：${JSON.stringify(request)}。这是一份交给本地桥接的工具申请；桥接将验证权限并调用原生 coordinate_bots。不要自己通过 HTTP、SSH 或外部平台找同名 Bot，不输出凭据，不轮询、不另行重复派发。本轮结束后由原生任务树等待成员返回，并在同一 AgentHarbor 会话让你继续。若当前输入已经提供成员结果，正常回答用户，不再提交同一委派。没有协作需求时正常回答。此接口不改变原会话的模型、工具权限或审批。`;
}
export function peerInstructions(context) {
  peerContext(context);
  const peer = { schema: PEER_SCHEMA, nonce: context.nonce, tool: 'coordinate_bots', arguments: { bot_ids: [context.targets[0].id], message: '给对方的具体任务', done_when: '完成条件' } };
  const callback = { action: 'submit_result', arguments: { expectedVersion: '当前任务版本', idempotencyKey: '原执行UUID-result', summary: '请求成员只读协作', body: JSON.stringify(peer) } };
  return `本次启用 AgentHarbor 原生单聊协作工具 coordinate_bots，每次可选择 1–4 个列出的成员，必须使用其精确 ID，仅可联系 ${JSON.stringify(context.targets)}。是否调用由你按用户要求决定。需要对方实际做事时不要设置 consult:true。对方只会收到 peer.arguments.message，务必包含原任务、精确路径、约束与验收条件。调用方式：领取本任务后构造 peer 对象，再用 JSON.stringify(peer) 得到字符串，赋给 submit_result 的 arguments.body；body 的类型必须是 string，不能是 object，也不加 Markdown 代码块或前后文字。正常编码外层 HTTP JSON。回调请求结构示例（替换当前任务版本、原执行 UUID、具体任务和完成条件，保留 nonce/目标）：${JSON.stringify(callback)}。submit_result 的 arguments 只包含 expectedVersion、idempotencyKey、summary、body，不添加 taskId、repositoryId、executionId。此成果是工具调用请求，不是业务任务完成。连接器将验证原领取及成果，调用原生工具并结束本轮；对方返回后原生任务树会自动在同一 AgentHarbor 会话恢复你并提供结果。不要自行轮询、不要调用 Grok 中同名 Bot、不要重复委派。若材料已含对方返回结果，直接基于结果回答用户并正常 submit_result，不再提交工具调用。普通最终答案仍用文本成果。`;
}
