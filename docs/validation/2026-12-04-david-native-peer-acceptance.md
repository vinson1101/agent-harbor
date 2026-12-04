# 原 Grok Bot → DSH → 原 Grok Bot 单聊协作

状态：连接器实现与隔离验证完成；真实原成员验收未通过，阻塞原因已定位。不能把未完成接入写成 OpenMausBot 不支持。

## 实现

- 源码：`45a012826b5426b9c228a3f193851459631a83b1`，分支 `codex/david-peer-communication`；基线 `4cf2e3f2ed76f7e7f588c48bcce3c923d8ddc4fa`。
- 保留原 David Grok Bot、现有 Webhook/Routine、原 DSH 桌面会话。只扩展 David 连接器，不新增模型、API Key、调度器或 Agent。
- 原生单聊已有 @ 目标解析及 `coordinate_bots`、任务树、回传和续接。本次补齐外部连接器的调用传输，移除协作模式下的“禁止委派”限制。
- Mac 上的 SSH 中介只运行本轮宿主提供的 agents MCP。宿主凭据与命令不发给远端；远端仅收到一次协商 nonce 和允许的 DSH 成员 ID。
- 原 Grok 自己决定调用，并通过原结果工具提交精确调用对象。连接器核验原领取、执行 UUID、成果版本及摘要后调用原生工具。普通文本中的 @ 不会被连接器直接转发，用户不用填写 JSON。
- 只开放既有 DSH 一个目标；原生工具保留 standing 工作线程和 reply/resume。未知回执不重发；Runtime 负责真正的父子任务及返回续接。
- 这里是连接器提供的工具调用传输，不能宣称 Grok 平台本身新增了原生 MCP SDK。

## 已验证

1. 11/11 项隔离测试：原聊天回读、发现无派发、已提交 HTTP 回执丢失恢复、原执行/成果绑定、重复回放、进程重启、peer nonce/目标/工具校验、宿主凭据不穿透 SSH、未知 native 回执不重发。
2. 原聊天完整隔离流程通过：1 次派发，4 种丢失回执恢复，重启读回通过。
3. 原生协作完整隔离流程通过：2 次 Grok 替身运行、1 次 DSH 替身运行、1 次实际原生 coordinate_bots 调用；DSH 结果触发原用户聊天续接。这里真实模型调用数为 0。
4. 原生 Runtime 在续接时重建低层 ACP 会话；用户会话和任务谱系保持连续。不能将 ACP 会话 ID 不同当作换了 Agent，也不能声称该低层会话 ID 没变化。

## 真实验收

使用隔离 AgentHarbor 数据目录，接同一个原 David 路由和现有 DSH `session-fa15594d-8a56-4424-b0a4-f0e74a60c674`。要求 DSH 读取 Mac 本地随机文件，由原 Grok 回传随机原文；随机内容未提供给 Grok 输入。

- 12:32 首段任务 T-006 投递；12:34 原 Grok 已领取。
- 12:36:31 原 David 回复：旧 Task Dispatch 禁止联系其他主机或 Bot，因此拒绝 peer-call；尝试 report_progress 得到 422 后按旧规则停止。本次没有成果。原会话执行 UUID：`8defc1b3-f223-4bac-8b63-d549c8d536fa`。
- 本次计数：原 Grok 领取 1 次；native coordinate_bots 0 次；DSH 派发 0 次；原 Grok 续接 0 次；真实闭环通过 0/1。不能把替身测试计入这个分母。
- 发现客户端原回复后，已停止自己的隔离等待进程，并以用户任务创建者身份暂停 T-006，保留全部拒绝证据和账本；没有伪造 agent 成果或进度。
- [窄范围规则补丁](2026-12-04-david-task-dispatch-peer-rule.md)已准备。Mac 当前锁屏，原应用无法操作，尚未应用规则补丁；需解锁后修改原 Task Dispatch，再发起新的明确验收任务。
- 正式实例尚未启用新版；旧版本、配置、SQLite 在线快照及连接器账本已备份。

## 边界

Mac 需在线承接原生协作；未知原生回执需核对，不能自动换键重发。停止本地等待不等于取消已送达的 Grok/DSH 工作。每轮 Grok 执行保留一个 Workbench 任务，跨轮业务关系由原生 Runtime 记录。此版不自动开放 David 联系所有成员，也未验收 DSH 主动反向委派、Cue/Dot 或群聊。
