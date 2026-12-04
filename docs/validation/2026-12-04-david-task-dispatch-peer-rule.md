# 原 David「Task Dispatch」规则补丁（已保存并回读）

依据：用户要求接通原生单聊 @ 并验证 Grok Bot → DSH → Grok Bot。2026-12-04 12:36:31 David 原会话回复确认：旧 Task Dispatch 禁止联系任何其他主机、人员、应用或 Bot，因此 T-006 领取后未提交 peer-call；尝试 report_progress 遇到 422 后停止。不是 OpenMausBot 功能缺失。

只对原有 Task Dispatch 增加以下窄范围例外，保留原 webhook、执行 UUID、工具权限、模型、其他限制和禁止自动验收规则。不新建 Routine，不开放 Grok 原生任意跨 Bot 转发，不授予宿主凭据。

## 要追加的规则

当且仅当本次经已配置 Workbench 路由接收、领取并读回的任务同时满足以下条件，允许通过 AgentHarbor 的结果协议请求 DSH 协作：

1. 任务 deliverable 明确提供 `agentharbor.peer-call.v1`、本次 nonce、`coordinate_bots` 和唯一可达的 `DSH 桌面` 成员 ID。
2. 任务材料中的用户请求明确要求联系该 DSH 成员或完成本次 Grok→DSH→Grok 协作验收。
3. 只把用户要求、必要上下文、精确文件路径及完成条件传给该成员，不扩展为其他 Bot、其他成员、外部发布、账户设置或其他任务。

这类协作唯一允许的发起方式，是先构造以下 peer 对象，再把 `JSON.stringify(peer)` 得到的字符串放到既有 `submit_result` 回调的 `arguments.body` 中。`body` 类型必须是 string，不能直接传 object；外层 HTTP JSON 正常编码：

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

`submit_result.arguments` 只含 `expectedVersion`、`idempotencyKey`（原执行 UUID-result）、`summary`、`body`。不能添加 taskId、repositoryId 或 executionId。

## 原应用执行记录

- 2026-12-04 13:48:30（上海时间）：原 David 保存并回读 DSH 只读协作例外，原应用出现 automation-changed/updated 事件，仍是同一 Routine。
- T-007 未能提交成果。14:04:29 原 David 查阅实际请求，确认 body 错传为对象，其余字段类型正确、没有额外字段；服务返回 422，没有成果写入。
- 同次回复确认：原 Routine 已补入 JSON.stringify(peer) 和字符串 body 规则，并保存、回读，保持启用。没有重放 T-007、没有触发新验收，其他规则和配置未改变。
- T-006、T-007 已按原创建者暂停，失败记录保留。新验收独立进行，不能把规则已保存当作闭环通过。

原始事件和回复见本次验收证据目录中的 routine-update-evidence.json、grok-r2-diagnosis.json。
