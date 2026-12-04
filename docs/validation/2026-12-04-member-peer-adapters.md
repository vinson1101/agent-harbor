# 现有成员公共协作适配与验收

2026-12-04。用户要求继续其余适配，并研究 Dot 与 grok-dot-bridge。本文记录实际完成状态，不将配置、隔离模拟、真实成员往返或用户验收混在一起。

## 结果

**原 Cue、DSH、Pinchymeow 的发起端已实现并部署。** 与此前 David/Grok 共用成员目录、权限、`coordinate_bots`、原生任务树和 continuation。四个已接成员的私有目录已配置全部 12 个有向组合；其中 4 条有真实往返证据，其余 8 条尚未逐条实测。

原成员 ID、模型配置、DSH 默认及按对话选择的会话、原 Grok/Cue Routine、OpenClaw Agent 均保留；没有创建替代 Bot、新模型 API Key、第二套调度器或业务任务库。MausBot 原生入口未改。

| 新增真实验收 | 原始调用次数 | 总耗时 | 结果 |
|---|---|---|---|
| Cue→DSH→Cue | Cue 2 轮、DSH 1 轮；委派 1 次 | 88.7 秒 | 随机 Mac 文件内容经 DSH 返回 Cue，原会话答复；重启后读回通过 |
| DSH→Pinchymeow→DSH | DSH 2 轮、Pinchymeow 1 轮；委派 1 次 | 38.2 秒 | VPS 随机文件内容经原 Pinchymeow 返回原 DSH 会话；重启后读回通过 |
| Pinchymeow→DSH→Pinchymeow | Pinchymeow 2 轮、DSH 1 轮；委派 1 次 | 38.7 秒 | Mac 随机文件内容经原 DSH 返回原 Pinchymeow 会话键；重启后读回通过 |

上述 3 条使用隔离 AgentHarbor 任务记录和原执行成员，是真实模型调用，不是模拟答复；共 9 个成员执行轮次。Cue 对应 VPS T-005/T-006；3 条均使用同一个已有 DSH sessionId。原 David→DSH→David 的证据沿用上一部署，本轮未重放 Grok 任务。不能把 4/12 写成成功率：8 条没有运行，不是失败；历史所有尝试的分母未知。

正式实例安装后只做版本/哈希、服务、4 个连接器只读检查、数据库完整性及浏览器刷新回读，**未向正式 Runtime 追加新的模型测试任务**。浏览器已恢复连接并显示原成员与历史；用户验收仍待用户实际使用。

## 代码与配置改变

生产代码涉及 6 个文件，新增 239 行、删除 31 行（精确 diff：base `1d48f86fd6e94c1f41c80e0cb7230cd0a9116cef` 到 `562d858ff9b2c3a7ad3bb235c1ff92ecdf6f6cf5`，不含测试/文档）。

1. `scripts/agent-peer/protocol.mjs`：新增适用于直接会话回复的公共 JSON 请求说明；明确当前 nonce、精确 ID、1–4 个目标和原工具权限。
2. `scripts/agent-peer/turn.mjs`：允许从 DSH 已核验的文本结果进入同一个派发及回执验证函数，不再为每一对成员另写桥。
3. `scripts/dsh-connector/connector.mjs`：本地消费原生 agents MCP；保留用户原文和实际发送文本；按原请求核验 DSH 成果后派发。保留原会话选择；待成员回复时禁止改投，续接完成后可以再选。
4. `server/drivers/acp/custom.ts`：DSH 选择会话模式增加显式 `peerCollaboration: true`，只开放原生 agents MCP；默认关闭。图片、浏览器、电脑及任意自定义 MCP 仍不由该开关开放。
5. `scripts/openclaw-connector/connector.mjs`：本地桥接原 ACP；远端 MCP 列表仍为空，不更改 Gateway 工具。修复从 current 符号链接执行时入口判断失效。
6. `scripts/openclaw-connector/peers.mjs`：用原 sessionKey 固定身份和对话；收齐对应 ACP 最终文本与 end_turn 后才解析申请。发送、结果及成员回执持久化，未知回执不重发；保留最近 32 次已完成委派的回执引用，完整业务历史仍由原任务树保存。

Cue 已在原会话回读原 Trigger revision 23，允许按当前任务白名单提交 JSON 文本的协作请求。实际领取/回传继续使用原 cue_client.py；公共桥接在 Mac 侧负责真正派发与接续。没有新建 Trigger 或更换认证。

新增成员若属于已接平台，只需确认身份、传输配置及允许成员列表；新增平台仍要实现它自己的可验证收发接口。公共能力消除了“每一对 Agent 写一套桥”，不消除身份和授权配置。

## 验证边界

- 52 项 Node 连接器/协议测试通过；12 项受影响的 Vitest 测试通过。
- TypeScript 全量类型检查、lint、网页及服务构建、脱离 node_modules 的打包服务 smoke 通过。
- DSH、OpenClaw 各 1 条原生 Runtime 隔离流程通过：真实 MCP 权限门、2 个允许目标中选择 1 个、成员返回后接续。此处外部模型调用为 0。
- 单测覆盖错误 nonce、未授权成员、不完整成果、取消、并发锁、未知回执不重发、恢复时不重复派发；这些不冒充真实物理断网或实际业务取消验收。
- DSH 原中继仍无远端取消 API，“停止”只停止本地等待。OpenClaw 丢失 ACP 结果后缺少权威查询接口，保留为未知并停止自动重发；目前不是全自动断线恢复。
- 原成员工具权限和审批仍生效。允许联系某个成员不等于把对方所有工具变成安全沙箱；协作说明限定本次只读，未授权外发、账户或正式业务操作。
- Mac 需在线才能执行本地 DSH 和编排接续。VPS 的 Cue/Grok 账本不等于 Mac 离线时仍能执行 Mac 任务。

## 固定版本与落盘

工作树：`/Users/vinson/.codex/worktrees/agent-harbor-member-peers-20261204`，分支 `codex/member-peer-adapters`。

| 组件 | 正式源码 |
|---|---|
| 主程序、DSH 0.3.0、Cue Mac launcher | `d0fe8c78f06541a784f8ea4fa72cfba6b9a969b4` |
| OpenClaw 0.2.0 | `562d858ff9b2c3a7ad3bb235c1ff92ecdf6f6cf5` |
| Cue VPS 0.3.0、David 0.3.0 | `9f484195da8ecbbafdb26f475f13035779c5ff63` |

主程序相对此前正式 `cf7d680` 的产品代码改动只有上述 DSH capability 开关；未改 UI 组件或业务数据库结构。OpenClaw 后续提交只修复符号链接入口，并新增回归测试；主程序不因此重新构建或改号。真实预生产验收在 d0fe8c7 代码内容上完成，入口修正在独立回归及安装只读检查验证。

部署记录：[`20261204-member-peers-d0fe8c7.json`](../deployments/20261204-member-peers-d0fe8c7.json)。记录在本工作树、主仓库、Mac 安装目录、VPS David/Cue 两处共 **5 份**，内容 SHA-256 一致；Mac 及两处 VPS current 指针同步。原生头像部署引用保留。

证据及原始成果持久保存在 `/Users/vinson/Library/Application Support/AgentHarbor/deployment-records/evidence-20261204-member-peers-d0fe8c7/`。Mac 一致性备份在 `backups/20261204-member-peers-d0fe8c7/`；VPS 原 Cue 配置与账本备份在 `/opt/agentharbor-cue/backups/20261204-member-peers-d0fe8c7/`。回滚保留当前业务数据、会话和未知回执，按部署记录恢复指定配置与版本，不重放任务。

状态：本地已提交、已部署、安装检查通过；代码与报告已同步到 `origin/codex/member-peer-adapters`，未合并 `main`；用户验收待确认。部署 JSON 保留上线当时的未推送状态，作为历史记录不原地改写。临时 Runtime 已停止，原执行记录保留。

## Dot

另见 [Dot 接入与桥接源码核查](2026-12-04-dot-bridge-integration.md)。已下载固定源码，6 项上游隔离测试通过，2 个并发/停止边界问题已复现；可抽取 OAuth、签名和事件订阅实现。当前 Dot 授权、事件订阅及真实往返均为 0，未将其列为已接通成员。
