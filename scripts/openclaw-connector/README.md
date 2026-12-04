# AgentHarbor → 现有 OpenClaw Agent

这个小型 stdio 适配器通过 SSH 运行原主机的 `openclaw acp`。它不创建替代模型、不复制模型凭据、不改变 Gateway 监听或原 Agent 的模型、记忆和工具。

OpenClaw 2026.8.34 支持 ACP `_meta.sessionKey` 路由。适配器把 AgentHarbor 的绝对对话目录映射为 `agent:<agent>:<namespace>:<sha256(cwd)>`，新建和恢复保持同一个键；不同对话目录使用不同键。远端 cwd 固定为原 Agent 工作目录。不要给该成员把所有对话覆盖到同一个自定义 cwd，除非明确需要共享上下文。改变数据目录/对话 cwd 会改变映射，迁移时必须保留路径或显式迁移绑定。

私有配置放在仓库外：

```json
{
  "host": "openclaw-vps",
  "agent": "pinchymeow",
  "namespace": "agentharbor",
  "workspace": "/root/.openclaw/workspace/pinchymeow",
  "sshConfig": "/absolute/private/ssh/config",
  "auditFile": "/absolute/private/agentharbor/openclaw-audit.jsonl"
}
```

SSH 复用本机原有别名和密钥，启用 BatchMode 与 StrictHostKeyChecking；远端使用自己的 Gateway 认证。审计只记录会话键、方法和提示摘要，不记录正文或密钥。

`--version` 只返回本地适配器版本，避免网络延迟超过宿主的 8 秒版本检查期限。`--config /absolute/config.json --check` 单独通过 SSH 检查远端版本；引擎入口显示可用不等于当前 SSH/Gateway 或模型任务成功。

实例采用 `customAcp`，`config.cli` 为 `node /absolute/connector.mjs --config /absolute/config.json`，`config.promptMode` 为 `message-only`。成员选择 `agent-default` 沿用原 Agent 模型。创建成员时工具设置必须放在请求的 `settings` 内：

```json
{
  "name": "Pinchymeow",
  "modelSelection": { "instanceId": "pinchymeow", "model": "agent-default" },
  "settings": { "toolScope": { "allow": ["native:*"] }, "computer": "off", "browser": false, "approvalMode": "ask" }
}
```

OpenClaw 2026.8.34 不支持会话级 MCP 注入。默认 `native:*` 仍可仅作为执行者。0.2.0 的反向协作需要 Mac 私有配置 `peerPolicyFile`、`peerStateDir`，以及该成员的 `mcp:agents:list_bots` / `mcp:agents:coordinate_bots` 授权。公共桥在本地消费唯一允许的 agents MCP，远端实际收到的 MCP 列表仍为空；其他 MCP 会拒绝。原生工具和审批仍归 Gateway 管理，AgentHarbor 权限档位不会替代远端审批策略。`deliver:false` 保持回复不自动投送原聊天渠道。

启用协作后，原会话收到允许成员 ID 和本轮 nonce，使用纯 JSON 最终回复申请协作。只有原 ACP session 的完整 `agent_message_chunk` 和 `end_turn` 到齐，才验证并交给原生 `coordinate_bots`。本地不创建调度器。普通回复在完整确认后显示；思考、工具和状态仍沿 ACP 回传。账本保存当前发送/结果/成员回执，以及最近 32 次已完成委派的回执引用；完整业务历史仍在 AgentHarbor。相同会话键跨进程互斥，未知发送或未知成员回执一律拒绝自动重发。OpenClaw 当前没有该 ACP 请求的权威结果查询接口，所以断线后未知任务需核对原会话，不能称为全自动断线恢复。

创建后先对这个成员 `PATCH /api/bots/:id` 保存 `{ "memoryUpkeep": false }`，再发送任务。它只关闭 AgentHarbor 的后台记忆整理，避免额外创建远端总结会话；原 OpenClaw Agent 的记忆与工具不受影响。此字段不在创建接口的 settings 白名单中，需要单独保存并回读。

`session/load`/`resume` 要求映射目标已存在，禁止重置远端会话；`session/cancel` 原样转发。是否完成远端取消需单独验证，SSH 断线不等于远端任务已停止。附件、复杂审批和中途断网恢复不是基础文本验收的结论。

本地离线检查：`node --test scripts/openclaw-connector/connector.test.mjs`。

`verify-real.mjs --real` 必须显式提供 `OPENCLAW_VERIFY_CONFIG` 和 `OPENCLAW_VERIFY_EVIDENCE`。它会创建临时 AgentHarbor 数据目录，调用真实 Pinchymeow 和现有 Codex，产生专用验收会话及模型用量；只有用户授权真实接入试验时才运行。覆盖真实回复、同线程续聊、空闲重启后恢复、Codex 主 Bot 委派、原生只读工具与结果返回。不得用正式 AgentHarbor 数据目录作测试夹具。
