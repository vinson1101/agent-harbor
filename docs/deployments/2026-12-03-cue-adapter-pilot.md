# Cue 适配临时试跑 — 2026-12-03

- 部署编号：`agentharbor-cue-eda230e-20261203`。
- 环境：openclaw-vps 上原有隔离 Cue 试验库；Mac 使用一次性 AgentHarbor Runtime。
- 上线版本：`eda230ee70537896215d5faa45a85a4e7ae6fe67`，
  基线 `b738b7e0d954beb34308afdbdc16680cfea05e5b`，分支 `codex/cue-connector`。
- 上线原因：将 Cue 的 JSON 序列化、执行标识、回执查询和 12 次请求预算固化为客户端，
  验证 AgentHarbor 与指定原 Cue 会话的单条文本往返。
- 授权：用户明确允许本适配，并在当场确认固定客户端配置和一次真实合成试跑。
- 构建：仅 `git archive` 干净已提交的 connector、Python client、临时 gateway。
  没有从其他工作树的未提交 DSH 改动打包。
- 制品 SHA-256：`39b204891b8f0c8a2fbe421ce37e6c564a2d1c8e0f202fc5dfedb5bf8256a521`。
- Python 客户端 SHA-256：`1419c2fa774ef07778473873e8dcfdc4b65a5a1959d0996a6ada55749ced2e9a`。
- 依赖：Workbench `2cf8c7c071f964036e488eaa495fdf5cb10c6b87`；
  ATF `17b133be4bf36b0ea77f5ad040bd7b1747a619ed`；VPS Node `24.17.0`；
  Cue 回报 Python `3.12.3`。沿用原 body-secret 过滤和单任务 capability，不增发长期密钥。

上线前 6 项 Node、14 项 Python 检查通过，真实 AgentHarbor 隔离 golden path 通过。
磁盘使用率 83.43%，低于 85% 门槛。旧试验库停止时保存一致备份；既有一条任务、
四条操作、一条派发均保留。新临时单元有 1800 秒上限，没有 enable 开机启动。
启动后核对连接器版本、路由、客户端摘要，私有 tailnet 与回环读取成功，未认证
任务回调 401。随后才允许一次新任务派发。

真实结果 1/1：`T-002`，一次领取、一次讨论、一份成果；7 次回调，无人工协议修正。
固定版本/执行身份/digest 与原会话读回匹配，Runtime 重启后仍可读。
[验证记录](../verification/cue-connector.md)和[脱敏证据](../verification/evidence/cue-connector/2026-12-03-real-cue.json)
保留具体任务与成果标识。交付不等于用户验收，验收记录为 0。

收尾：本轮 runtime/gateway/tailnet 三个临时单元已停止，43981、43982、43983、18566
均关闭；Tailscale serve 配置与试跑前完全相同。正式 Grok 服务 PID 2877231 未变。
Cue 配置页显示 `0 running`，但它不足以证明两个 enabled 开关均关闭；详细 Trigger/入口
暂停回执未读回，已提交暂停指令。Mac 一次性服务及
临时数据已清理，持久证据、原任务与新任务数据保留；日常 AgentHarbor 实例没有升级。

回滚：保持原 Cue Trigger 与入口暂停；只停本次三个临时单元。保留任务/成果/回执，
不因试跑结束把旧数据库备份覆盖到已成功交付的新数据上，不重发未知任务。
下一次复用须从已存在的固定请求和原执行身份读回。

运行事故：原生 UI 状态有延迟和屏幕捕获错误，配置送达由用户提醒后读取原会话证实；
没有增加真实任务唤醒。无源代码临时覆盖、预算超限或正式服务变更。
运行记录位于本机 `Projects/local/agent-harbor-cue-adapter-20261203`，并镜像到 VPS
本部署编号的私有目录；代码提交与后续文档提交分开。
