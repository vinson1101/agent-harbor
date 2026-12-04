# 原 David 主 Bot 接入 — 2026-12-04

入口：<http://127.0.0.1:18879/> 左侧 **David**，身份为 **David · G00 · 原 Grok 主 Bot**。现有 MausBot、DSH、Pinchymeow 和 Cue 保留。直接输入普通文本任务，不需要连接器前缀。模型与原工具由 David 所在 Grok 平台管理。

## 版本和位置

- 源码分支 `codex/david-connector`，代码 `8aa268f74565cfb633332b731cc7dd11bc2ad4d5`，基线 `d6743ab5e4bd2492bc145dda2195f40478a6ec19`；代码打包时工作树干净，后续文档提交不改变运行版。
- Mac 固定连接器：安装目录 `connectors/david/releases/0.1.0-8aa268f/`；配置 `connectors/david/config.json` 仅保存 SSH 元数据。
- VPS 固定代码 `/opt/agentharbor-david/releases/0.1.0-8aa268f/`；配置 `/etc/agentharbor-david/connector.json`；持久回执 `/var/lib/agentharbor-david/connector-state/`。
- 继续使用既有 Workbench `01c0c0f7123f1b1420a59159b6602c8aa40a980c`、ATF `17b133be4bf36b0ea77f5ad040bd7b1747a619ed`、原 `grok-david-g00` 路由和 18565 回调。74 个 Workbench 文件、102 个 ATF 文件逐一匹配固定来源。
- 没有重启、更换或修改原 Grok/Cue 服务、Routine、凭据和网络。David 连接器按需经既有 SSH 启动，业务服务继续常驻。任务创建凭据只在 VPS 读取，没有复制到 Mac。

## 实际验证

7 项隔离合同检查通过，覆盖四步写入的丢失回执恢复、未知派发不重发、ACP 进程恢复、固定成果身份/摘要拒绝、重复回读、独立追问任务和无网络版本发现。实际隔离 AgentHarbor Runtime 发送、回传、重启回读通过。

2026-12-04 11:33–11:37，隔离 AgentHarbor → SSH ACP → 原 Workbench → 原 David → 原回调 → 固定成果 → AgentHarbor，**普通文本往返 1/1**。三项安排中的日期、时间、负责人和交付物正确，约 234 秒（含 Runtime 启动和重启）。没有人工协议修复或换键重发。

任务 `T-004`，派发 `aae9fc7a-61ec-4d93-b935-cb22e29b92db`，成果摘要 `sha256:571b8f645cee5a7e7e84bdc34b4abf4f173ccc50ca4b54ca6e7ec47523288932`。一条派发、一次领取、一条讨论、一份成果、零用户验收；这是业务写入计数，不是全部 HTTP 尝试次数。服务端同时核对了原执行 UUID、claim、delivery、成果版本和正文摘要。Grok 原生 UI 未计为本轮验证。

完成后重启隔离 Runtime，原对话读回一致；切换到持久 release/state 后再读固定成果一致，重复回读 0 新写入、0 新 Webhook。旧 T-001/T-002/T-003 数据行保留。正式 Mac 安装只做发现、成员/历史/配置和界面读取，没有另外派发模型任务。

详见 [完整部署记录](deployments/20261204-david-8aa268f.json)。Mac、源码工作树与 VPS 的记录摘要一致，配置、备份及回滚记录齐全；用户验收仍待反馈。

## 能力边界

当前接通普通文本任务和结果回传。每条新消息形成新的执行任务；输入按旧 Workbench 合同保存为原始记录及固定材料，仅授予 David 路由。适配器串行处理尚未完成的请求，不导入原 David 的全部聊天记录。

Stop 只停止本地等待，远端可能继续；保留原请求回查，不删除账本或另发一次代替恢复。VPS 持久保存任务与成果，Mac 仍负责界面和提交。成员 `native:*`、`message-only`、`memoryUpkeep: false`，不注入宿主 MCP 或电脑工具。

Cue/David 从此入口反向委派 DSH、同业务任务多轮协作、附件、远端强停及真实平台在途恢复尚未打通或验收。在成员消息中写 `@DSH` 不会自动建立跨成员派发能力；不能把本次文本接入称为完整多 Agent 编排。

## 回滚

先核对在途任务，隐藏 David 成员并保留历史。停止 AgentHarbor 后恢复本次备份配置，重启原 LaunchAgent；不要覆盖后续数据库。原 Grok/Cue 服务、Routine、回调和任务数据均保留。连接器 release/账本留作审计，原业务服务无需回滚。精确备份路径见部署记录。
