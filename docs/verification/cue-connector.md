# Cue 原会话适配验证 — 2026-12-03

后续状态：2026-12-04 已完成正式接入，详见 [正式连接与验收](../cue-connection.md)。以下保留 12 月 3 日历史试跑记录；其中临时服务/暂停状态不代表当前部署。

本轮在 `codex/cue-connector` 独立工作树实现，基线为
`b738b7e0d954beb34308afdbdc16680cfea05e5b`。不改现有界面、DSH 连接器、
正式 AgentHarbor 数据或 Grok 服务。

入口与复现命令见 [连接器说明](../../scripts/cue-connector/README.md)。
实际使用 `customAcp` 和 `promptMode: message-only`，任务服务仍采用已验证的
Workbench `2cf8c7c` 与 ATF `17b133be`，没有新增第二套业务账本。

## 隔离结果

- Python 客户端 14/14：Unicode/引号、安全序列化、固定执行 UUID、请求与回执落盘、
  重复准备/提交、预算预检、失联恢复、私有文件与锁、拒绝重定向。
- Node 合同 6/6：发现不派工；受限 agent-role token 关闭入口；两份已提交回执丢失；
  未确认派发不重发；真实 Python→Workbench `/agent`；ACP 进程在途被杀后恢复；
  临时网关仅提供固定客户端与 `/agent`。其中若干检查属于同一测试项，不重复计数。
- 实际 AgentHarbor 隔离 Runtime 1/1：用户文本经 ACP 创建不可变输入，Webhook
  返回 202 后仍等待；替身 Cue 使用实际 Python 客户端领取、讨论并交付；
  任务/投递/执行/成果版本与 digest 核对通过，原会话读回，Runtime 重启后仍可读。
- 正常 Python 回调 7 次，完成后两次重复调用均 0 请求/0 写入。
  独立故障测试丢失三份成功响应后累计 10 次，均查原键，不重复写。
- lint 与空白检查通过。

完整隔离证据：[2026-12-03-isolated.json](evidence/cue-connector/2026-12-03-isolated.json)。
模型调用和真实 Cue Webhook 请求均为 0；这不构成真实平台验收。

## 真实原 Cue 试跑

代码 `eda230ee70537896215d5faa45a85a4e7ae6fe67` 在干净提交后打包，
于 2026-12-03 北京时间 23:47 完成 **1/1 条真实合成往返**：隔离 AgentHarbor
原生 Runtime → SSH stdio ACP → VPS Workbench → 原 Cue Webhook → Tailscale
`/agent` Python 客户端 → 固定成果 → 原 AgentHarbor 会话。

本轮从创建到成果约 38 秒，没有人工修复协议、替换 UUID、重发 Webhook 或
通过聊天补交成果。实际客户端共 7 次回调：6 次 200、1 次预期的原 claim
回执 404；没有 401/422。原 Cue 生成一条 discussion 和一份文本成果。
测试编号与三个时间全部保留，任务为 `delivered`，派发为 `completed`，
用户验收仍为 0。AgentHarbor 重启后同一会话读回一致。

本轮新增 `T-002`，旧 `T-001` 的任务、操作、派发与事件记录逐项比较未变。
本轮没有重放真实 Webhook；重复和在途进程恢复使用上述隔离测试，不能算成
新的真实平台恢复验证。

真实证据：[2026-12-03-real-cue.json](evidence/cue-connector/2026-12-03-real-cue.json)。
临时运行记录：[Cue 适配试跑](../deployments/2026-12-03-cue-adapter-pilot.md)。

## 与旧试跑的区别

已读取原 Cue 会话的收尾回执：原 `Workbench Task Dispatch` 与 Webhook 入口
均暂停，revision 14；上轮 5 次入站评估，3 次未通过、2 次触发、0 次失败。
该回执晚于旧试跑记录中“暂停待确认”的状态。上轮的一份成果是经人工修正完成，
不能计为本连接器的无人工协议修正验收。

本轮已使用固定客户端完成新的合成任务；暂时启用不构成常驻授权。
完成后所有本轮 VPS 临时单元停止、四个临时端口关闭，Tailscale 转发配置
与之前逐项相同；Cue 配置页显示 Automations `0 running`。详细暂停回执
仍未读回，`0 running` 不足以证明两个 enabled 开关均关闭。正式 Grok PID 未变，当前日常 AgentHarbor 实例未改配置或安装本适配器。

## 当前边界

本连接器的任务创建凭据仅留在 VPS/任务服务宿主的私有配置中。
当前 HTTP catalog 对 agent-role 凭据不展示可派发路由，因此该类凭据会被拒绝，
首轮沿用隔离库的用户发起者凭据；Cue 本身仍只有短期单任务 capability。

交付与用户验收分离。未实现原 Cue 全部聊天记录导入、反向委派、同业务任务多轮、
远端强制停止，以及两名真实成员自动协作。适配器进程恢复已测，不能据此声称
AgentHarbor 界面会自动重新运行所有在途任务。
