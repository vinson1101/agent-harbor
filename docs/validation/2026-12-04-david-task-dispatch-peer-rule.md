# 原 David「Task Dispatch」规则补丁（待在原应用应用）

依据：用户要求接通原生单聊 @ 并验证 Grok Bot → DSH → Grok Bot。2026-12-04 12:36:31 David 原会话回复确认：旧 Task Dispatch 禁止联系任何其他主机、人员、应用或 Bot，因此 T-006 领取后未提交 peer-call；尝试 report_progress 遇到 422 后停止。不是 OpenMausBot 功能缺失。

只对原有 Task Dispatch 增加以下窄范围例外，保留原 webhook、执行 UUID、工具权限、模型、其他限制和禁止自动验收规则。不新建 Routine，不开放 Grok 原生任意跨 Bot 转发，不授予宿主凭据。

## 要追加的规则

当且仅当本次经已配置 Workbench 路由接收、领取并读回的任务同时满足以下条件，允许通过 AgentHarbor 的结果协议请求 DSH 协作：

1. 任务 deliverable 明确提供 `agentharbor.peer-call.v1`、本次 nonce、`coordinate_bots` 和唯一可达的 `DSH 桌面` 成员 ID。
2. 任务材料中的用户请求明确要求联系该 DSH 成员或完成本次 Grok→DSH→Grok 协作验收。
3. 只把用户要求、必要上下文、精确文件路径及完成条件传给该成员，不扩展为其他 Bot、其他成员、外部发布、账户设置或其他任务。

这类协作唯一允许的发起方式，是使用本次既有 `submit_result` 回调提交由你决定的完整 JSON：

```json
{"schema":"agentharbor.peer-call.v1","nonce":"本次 deliverable 给出的 nonce","tool":"coordinate_bots","arguments":{"bot_ids":["本次唯一允许的 DSH 成员 ID"],"message":"给 DSH 的具体任务与约束","done_when":"完成条件"}}
```

不要加 Markdown 代码块或前后文字。不要在 Grok 内调用同名 Bot，不向其他主机自行发送 HTTP/SSH/MCP，不编造 DSH 答复，不轮询或重复委派。该成果表示“请求原生工具”，不是用户业务任务完成。结束本次运行，等待 AgentHarbor 的原生任务树自动将 DSH 结果送回。

当后续任务材料已经包含 DSH 返回结果及原任务时，读取结果后由你正常提交最终文本答案，不重复提交 peer-call。不能凭你自己写出的字符串把工具调用、收件、DSH 执行或用户验收说成完成；最终答复必须使用真正返回的结果。其他普通任务继续遵循现有文本任务限制。

若确实阻塞，`report_progress` 的参数按固定接口填写，不能加入其他字段：

```json
{"action":"report_progress","arguments":{"expectedVersion":"当前任务版本","idempotencyKey":"原执行 UUID-progress","state":"blocked","summary":"具体阻塞原因"}}
```

读取和领取沿用原回调及原执行 UUID。写入未知时只查原回执，不换键重发。不改变既有错误停止规则，不代替用户验收。

## 待执行

在解锁的 Mac 上通过 Grok Bot 原应用查看并修改现有 Task Dispatch 规则；保存后回读确认该例外及其他限制。随后用新的明确验收任务重跑真实闭环；T-006 的拒绝记录保留，不能计为通过，也不自动重放已经拒绝的旧执行。
