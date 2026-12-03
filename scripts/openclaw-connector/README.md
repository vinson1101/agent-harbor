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

OpenClaw 不支持会话级 MCP 注入；适配器收到非空 MCP 列表会明确拒绝，不静默丢弃。原生工具和审批仍归 Gateway 管理，AgentHarbor 的权限档位不会替代远端审批策略。主 Bot 可以委派并由 AgentHarbor 自动收回结果，但 Pinchymeow 不自动获得反向 `coordinate_bots` 或 AgentHarbor 电脑工具。`deliver:false` 防止 ACP 回复自动投送原聊天渠道。正文和原生 ACP 回复直接传递；不附加宿主人设或本机路径前缀。

创建后先对这个成员 `PATCH /api/bots/:id` 保存 `{ "memoryUpkeep": false }`，再发送任务。它只关闭 AgentHarbor 的后台记忆整理，避免额外创建远端总结会话；原 OpenClaw Agent 的记忆与工具不受影响。此字段不在创建接口的 settings 白名单中，需要单独保存并回读。

`session/load`/`resume` 要求映射目标已存在，禁止重置远端会话；`session/cancel` 原样转发。是否完成远端取消需单独验证，SSH 断线不等于远端任务已停止。附件、复杂审批和中途断网恢复不是基础文本验收的结论。

本地离线检查：`node --test scripts/openclaw-connector/connector.test.mjs`。

`verify-real.mjs --real` 必须显式提供 `OPENCLAW_VERIFY_CONFIG` 和 `OPENCLAW_VERIFY_EVIDENCE`。它会创建临时 AgentHarbor 数据目录，调用真实 Pinchymeow 和现有 Codex，产生专用验收会话及模型用量；只有用户授权真实接入试验时才运行。覆盖真实回复、同线程续聊、空闲重启后恢复、Codex 主 Bot 委派、原生只读工具与结果返回。不得用正式 AgentHarbor 数据目录作测试夹具。
