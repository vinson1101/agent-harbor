# AgentHarbor → DSH 桌面会话

通过 AgentHarbor 的 `customAcp` 接口复用已安装的 `dsh-task-dispatch 0.6.3`。不启动第二套 DSH ACP profile，不读取或迁移模型 API Key。推理模型、插件、工具和审批由原 DSH 桌面管理；AgentHarbor 的工具权限不会覆盖桌面权限。

配置文件留在仓库外，权限 `0600`：

```json
{
  "baseUrl": "http://127.0.0.1:7391",
  "tokenFile": "/absolute/private/dsh/relay/token",
  "workspace": "/absolute/agent-harbor",
  "stateDir": "/absolute/private/agentharbor-dsh-state"
}
```

可提供 `sessionId` 固定已有专用会话。否则第一次明确发送时，既有连接器根据 workspace 选择或创建主会话，回执里的会话编号会永久绑定到当前账本。用户已选择 AgentHarbor 专用会话；不要指向原 personal 工作区。

```sh
node connector.mjs --config /absolute/private/config.json --check
node --test connector.test.mjs
node --experimental-strip-types verify.mjs
```

`--check` / `--version`、模型发现、创建 AgentHarbor 成员均只读检查中继，不向 DSH 派发。`verify.mjs` 使用临时 HOME、临时数据库和模拟中继，经真实 AgentHarbor 路由验证两轮对话及服务重启回读。`CONNECTOR_KEEP_PREVIEW=1` 可保留夹具直到 SIGTERM；`CONNECTOR_STATIC_DIR` 指向已有静态产物以检查现成界面。

AgentHarbor 私有配置中的实例：

```json
{
  "driver": "customAcp",
  "displayName": "DSH 桌面连接器",
  "config": { "cli": "node /absolute/connector.mjs --config /absolute/private/config.json", "promptMode": "message-only", "dshSessionRouting": true }
}
```

路径有空格时逐参数引用。模型选择 `dsh-desktop`，界面标签为“沿用 DSH 会话的模型与插件”。默认未选择其他目标时，各 AgentHarbor 对话进入已绑定的 AgentHarbor 专用会话。启用 `dshSessionRouting: true` 后，聊天顶部的“DSH：会话名”可列出、搜索和选择已有桌面会话，或恢复默认。绑定按成员和对话保存，不影响其他对话；选择本身不向模型发送消息。显式选择时仅转发当前消息，不把原目标的历史转给新目标。连接器目前仍串行处理在途请求。

## 恢复与边界

- `promptMode: "message-only"` 只对该自定义实例生效。关闭 AgentHarbor 人设、工具和路径说明的转发，连接器本身也不添加前缀；直接对话保留用户正文，去掉时钟、自动回忆和历史重放；房间仍保留发言人上下文。DSH 使用自身会话上下文。其他引擎默认仍转发系统上下文。

- 发出前同步保存 requestId、原文和发送意图。回执丢失时只查询原请求，不再次 POST。结果必须匹配会话、请求、原文、回执位置，并具有 `rpc-turn-segment` 归属；截断或不明确结果拒绝导入。
- 停在 `prepared` 且尚无回执的请求从未进入发送阶段，可在新消息到来时记为 `not-sent` 并保留审计记录；`sending` 或已接受的请求仍必须结清，不自动替换。
- 进程重启可通过 ACP `session/load` 继续回读同一在途请求。内容改变时拒绝覆盖尚未结清的原请求。若原请求已经完成，但恢复后的第一条输入与其完全相同，重放已保存成果并显示恢复提示，不再派发；确需重复执行可新建 AgentHarbor 对话。
- 远端等待输入、失败、超时和未知状态不会显示成成功。需要审批或补充时去 DSH 桌面处理；本版不把审批卡片桥接到 AgentHarbor。原生中继的 steer 插话参数暂未接入界面。
- “停止”只停止本地等待。`dsh-task-dispatch 0.6.3` 没有取消 API，远端可能继续。保留在途账本；不清空或自动重发。
- 当前只转交文本和最终文本回复，无 token 流式输出、附件上传、会话历史导入或远端工具事件镜像。发现模型目录不代表推理验收。
- 本版把中继版本固定为 0.6.3，升级 DSH 插件后应重新验证；模型凭据始终由 DSH 使用，连接器只读既有私有中继令牌。

HTTP 路由、令牌文件校验和结果归属约束复用了 personal-workbench `src/dsh-relay.mjs` 的设计与 dsh-task-dispatch 0.6.3 的接口；本次新增的是 ACP 适配和独立持久账本，不改原中继。

## 会话选择与迁移

0.2.0 保留旧账本 `remoteSessionId` 作为默认目标；新增 `bindings` 保存按成员和对话命名空间的选择，每个请求单独固定实际远端会话。旧已完成记录仍可回读。选择不可投递、已归档或不存在的目标会被拒绝，已选目标失效不会回退到其他会话。请求正在执行或仍待回读时不能改变它的目标。

会话列表只含名称、目录、状态等元数据，不导入历史。HTTP 列表/选择接口只对所有者或管理员开放，沿用应用认证与 CSRF 校验；私有中继令牌仍只在连接器进程读取。连接器默认不提供 AgentHarbor MCP、图片或模型参数控制；DSH 自身插件和模型不受影响。

0.3.0 可在实例显式配置 `peerCollaboration: true`，连接器配置 `peerPolicyFile`，并为成员授予 `mcp:agents:list_bots` 和 `mcp:agents:coordinate_bots`。仅原生 agents MCP 由本地连接器消费，其他宿主工具不透传。允许成员目录和 nonce 随当前任务发送给原 DSH，原会话以纯 JSON 最终回复提交协作申请；原请求归属核验通过后才派发。用户正文、实际发送正文分别持久保存。成员结果由原生任务树带回原会话，等待结果期间不能切换该对话目标；续接可以使用新的 ACP sessionId，仍保留远端 DSH sessionId。其余身份、模型和桌面审批不变。

回滚前检查无在途任务。恢复旧版时保留账本及 `bindings` 备份；旧版不理解这些选择，会全部回到默认目标，需明确告知使用者，不能把回滚当成保持会话路由不变。

已安装的中继 0.6.3 仍从旧 header.title 取标题，当前桌面 DSH 的标题可能不返回。界面将缺标题的会话显示为项目目录和短编号，默认目标显示“AgentHarbor专用”。此限制不影响按精确 sessionId 选择和投递；本轮未改动或重启桌面 DSH 插件。
