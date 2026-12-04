# Cue 正式接入 — 2026-12-04

左侧 **Cue** 已连接原会话，入口为 <http://127.0.0.1:18879/>。可以直接提交整理、翻译、写作或基于给定材料的普通文本任务；模型和工具由原 Cue 管理。无需测试标记或长前缀。

## 版本与部署

主程序及 DSH 保持 `cf7d6806b0d2759b0e3d6fb3731cdbd45c0cdacb`，Pinchymeow 保持 `fb4f415128aa2975ebc9a113b585296b5e03097f`。Cue 0.2.0 源码 `aea9c5311cfe9f985b6f27a9c9feb73385dc60de`，分支 `codex/cue-production`，基线为上述 Pinchymeow 提交；代码打包时工作树干净。后续文档提交不改变运行代码。

Mac 固定连接器在安装目录 `connectors/cue/releases/0.2.0-aea9c53/`，私有配置 `connectors/cue/config.json` 只有 SSH 主机与路径，不含任务创建凭据。成员采用 `message-only`、`native:*`，关闭宿主的 memoryUpkeep，避免后台额外派发。

VPS 固定代码在 `/opt/agentharbor-cue/releases/0.2.0-aea9c53/`，私有配置 `/etc/agentharbor-cue/`，业务与回执 `/var/lib/agentharbor-cue/`。`agentharbor-cue-runtime`、`agentharbor-cue-gateway`、`agentharbor-cue-tailnet` 三个 systemd 服务均已启用。任务管理 API 仅回环；沿用原 Tailscale 回调 18566 与原凭据。原 Grok 服务和 18565 回调未改。

任务服务固定 `2cf8c7c071f964036e488eaa495fdf5cb10c6b87`，ATF 固定 `17b133be4bf36b0ea77f5ad040bd7b1747a619ed`。原 Cue 会话回读 revision 22、Trigger/入口均启用；固定 Python 客户端持久保存，临时 capability event 沿用既有 0600 临时处理方式，持久保存结果与脱敏 state。

## 验证结果

- 8 项 Node、14 项 Python 检查通过；实际隔离 Runtime 验证重复、丢失回执恢复与进程恢复。
- 原 Cue 普通文本往返 1/1：无测试标记的三项安排按日期、负责人、交付物正确返回。隔离 AgentHarbor 重启后同一会话成果一致。
- 新任务 T-003，派发 `c85dbf43-8526-4cac-8327-bfb12816ad1a`，固定成果版本 1；摘要、执行身份、投递与 SHA-256 均核对。
- VPS 常驻服务重启后完成成果回读通过，重复回读 0 新写入、0 新 Webhook；旧 Cue 任务事实保留。
- Mac 正式界面已显示 Cue、描述与输入框；既有成员、历史、DSH 账本和 Pinchymeow 配置均保留。正式 Mac 实例仅做只读检查，真实模型任务来自隔离 Runtime。

完整源版本、摘要、配置、数据基线、事故与回滚见 [部署记录](deployments/20261204-cue-aea9c53.json)。记录在 Mac、源码工作树和 VPS 镜像，摘要一致。测试通过与已部署不等于用户验收。

## 日常边界与回滚

每条新消息创建一个执行任务，原 Cue 会话全局串行；任务及成果在 VPS 持久保存，Mac 离线不会删除它们。提交任务和 AgentHarbor 界面仍需 Mac 在线。Stop 只停止本地等待，远端任务可能继续；不要删账本或重发相同任务来代替恢复。

附件、远端强停、反向委派、同业务任务多轮和真实平台在途恢复尚未验收；主 Bot 委派 Cue 也未计为已验证。此接入没有授予 Cue 宿主电脑/MCP 工具或新对外发布权限。

回滚前等待在途任务稳定，保留历史与回执；隐藏 Cue 成员，停止 AgentHarbor 后恢复本次备份配置并重启。暂停原 Cue Trigger/入口，停用仅本次三个 VPS 服务。备份路径和精确步骤见部署记录，勿用旧数据库覆盖后续任务。
