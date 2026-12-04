# Dot 接入与 grok-dot-bridge 源码核查

2026-12-04。范围：沿用用户已有 Dot 与 Grok 主 Bot，接入 AgentHarbor 的成员协作；不创建替代 Bot，不引入第二套调度和业务任务库。本次未连接用户 Dot、未安装插件、未申请新凭据或公开服务。

## 结论

**Dot 有可实施接入路线：把原 Dot 会话订阅到 MCP Events，由事件唤醒，再通过受限 MCP 工具领取任务、返回结果或申请成员协作。** `grok-dot-bridge` 已提供这条传输路径的参考实现，值得抽取；不能把整套程序直接作为 AgentHarbor 的新调度中心。

此路径不需要另建一个使用 API Key 的“Dot 替身”。模型仍由原 Dot 会话使用的产品配置决定。接入完成后，成员任务仍由 AgentHarbor 的 `coordinate_bots` / 原任务树负责；现有 Grok Webhook 与 ATF 链继续执行 Grok 任务，不新增第二条 Grok Routine。

## 固定源码及现场核验

- 实际仓库名是 [UnCooe/grok-dot-bridge](https://github.com/UnCooe/grok-dot-bridge)，用户称的 dot-grok-bridge 指它。
- 本地：`/Users/vinson/Projects/github/UnCooe/grok-dot-bridge`；固定 SHA `aff45858f22db4d37cd59124cf144db8173ebe3b`。
- MIT，Copyright 2026 UnCooe；抽取代码时保留许可证与归属。
- `bridge.py` 607 行、`test_bridge.py` 102 行；Python 标准库实现，无新增第三方运行库。
- 本轮跑上游隔离测试 **6/6**。另用临时 SQLite 和 mock HTTP 做 **2 个定向复现，2/2 均复现缺陷**；没有访问真实 Bot。
- 作者 README 的真实互通记录是作者环境证据；**本用户 Dot OAuth 连接、事件订阅、真实任务往返本轮均为 0 次**。

## 代码里已经做了什么

| 代码面 | 固定源码 | 已有做法 | 用于我们项目的边界 |
|---|---|---|---|
| MCP 接口 | [bridge.py L362–373](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L362) | 5 个工具：send/claim/complete/stop/history；1 个 message.created 事件 | 协议样例可复用；工具目标目前固定 Dot/Grok，须改为原成员 ID、原任务和会话 ID |
| OAuth | [L405–499](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L405) | 动态客户端注册、S256 PKCE、resource 校验、访问及刷新令牌 | 可借鉴路由和校验；owner key 单用户模型不能直接等同于 AgentHarbor 成员授权 |
| 事件签名 | [L234–246](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L234) | Standard Webhooks HMAC-SHA256、webhook-id/timestamp/signature、轮换窗口 | 可抽取签名逻辑和测试；密钥仅在服务端保存 |
| 订阅验证 | [L248–285](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L248) | callback 白名单、challenge 验证、TTL、续订和撤销 | 可复用验证步骤；增加订阅→原 Dot 会话→AgentHarbor 成员的持久映射 |
| HTTP 出站限制 | [L48–86](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L48) | HTTPS 443、公网地址检查、解析后固定地址、禁止跳转、响应限额 | 公网 callback 路线可抽取；不要直接拿来拒绝我们既有 Tailscale 内部任务接口，两条通道用途不同 |
| Grok 回调 | [L505–520](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L505) | 每消息短期 capability、领取/回复/完成 | 参考绑定原则；现有 Grok 已有验证链，不复制这套回调 |
| 调度与账本 | [L193–224](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L193)、[L287–337](https://github.com/UnCooe/grok-dot-bridge/blob/aff45858f22db4d37cd59124cf144db8173ebe3b/bridge.py#L287) | 自有 conversations/messages SQLite、轮询 worker、两 Agent、最多 4 轮/8 条消息 | 不整套迁入；映射到原任务树、回执和 continuation |

## 两个已复现问题

1. `dispatch_one()` 的进程内 RLock 不能保护两个服务实例：两实例连接同一个临时 DB，同时读到 queued 消息，**同一 m1 实际 mock POST 2 次**。应使用既有账本的原子状态转换/租约，不把它的 worker 原样用于多实例部署。
2. `finish()` 没检查会话停止状态：领取 final 消息后 stop，再 finish，结果为 **conversation=stopped、message=completed**。重复 finish 还会改 processed_at。接入应沿用当前任务版本与取消状态校验，明确“已经发出但晚到”的结果，不能把晚到结果恢复为业务成功。

持久复现证据：`/Users/vinson/Library/Application Support/AgentHarbor/deployment-records/evidence-20261204-member-peers-d0fe8c7/dot-bridge-boundaries.json`。以上不否认其演示已互通，说明整套复制仍需改造。

## 具体还缺哪些接口

| 缺口 | 最小实现 | 可复用部分 | 验收条件 |
|---|---|---|---|
| 真实 Dot 身份与会话绑定 | 注册一个代表原 Dot 的成员；OAuth subject、subscriptionId、原会话与成员 ID 绑定，不能仅按显示名匹配 | 当前成员目录、peer policy | 原 Dot 登录后只看到该成员允许的任务；撤销后拒绝旧请求 |
| 可达的 MCP 入口 | 使用受支持的 Secure MCP Tunnel 或 HTTPS 服务入口；OAuth 元数据、初始化、tools/events discovery | 上游 OAuth/MCP 路由与官方合同 | 用户账号能安装并授权此 MCP，发现工具/事件；不关闭认证 |
| 事件投递 | 原任务新增可领取任务→已验证订阅 webhook→Dot 原会话唤醒 | HMAC、challenge、TTL、重试分类 | 记录事件接收与 Agent 领取两份独立回执，重复事件不重复领取 |
| 领取及结果回传 | task/dispatch/execution/version 与原 Runtime assignment 映射；结果按原任务 ID 返回 | 现有 Workbench/ATF 验证、AgentHarbor continuation | A→Dot→A 一次实际任务；回到同一业务会话，刷新可回读 |
| Dot 发起协作 | 给原 Dot 最小 list/coordinate/status/result 工具，服务端绑定调用者、当前任务和允许成员；不透传全宿主 MCP | 本轮公共 peer 协议、动态成员目录、原 coordinate_bots | Dot→DSH→Dot 一次；伪造成员/nonce/版本失败；结果回传不再重复委派 |
| 离线/取消/恢复 | Mac 离线时持久记录为待接续；Mac 恢复后按同一回执接续，不能谎称 Mac 已执行；撤销订阅与任务取消分开 | VPS 原账本和当前未知回执不重发规则 | 断线、取消后晚到、服务重启各有实际记录 |

这不是“再为 Dot 单独写一套编排”。需新增的是 **Dot 的事件入口和受限任务工具适配器**；本轮 Cue/DSH/OpenClaw 的本地 ACP 桥不能直接代替 Dot 的 OAuth 与事件订阅。

## 实际配置顺序

1. 先在隔离实例把上述任务映射和最小 MCP 工具准备好；暂不创建新 Bot/Routine 或新 Grok Webhook。
2. 选择本机 Secure MCP Tunnel 或现有 VPS 的 HTTPS 入口，核对用户账号/工作区是否允许自定义 MCP。若走 VPS，先复用既有网络，再确定是否确需额外公网入口。
3. 在 ChatGPT 插件设置添加并授权 MCP，将其提供给用户要沿用的 Dot 会话。OAuth 授权和订阅必须发生在那个原会话，不以手工消息或开网页冒充接入。
4. 在 Dot 会话中明确订阅该成员的任务事件。服务端收到并验证 callback challenge 后，保存 subscriptionId、callback、到期时间和原会话关联。
5. 只用随机合成材料，依次验证 A→Dot→A、Dot→DSH→Dot；再做重复事件、取消晚到和重启回读。只有这些成功，才将 Dot 标成可双向协作成员。

工作量估算（尚未实施）：6 类接口，约 5–8 个文件、400–800 行适配与合同测试代码；2–4 个工程工作日，包括真实账号 OAuth/Events 验证。账号功能、Tunnel 可用性和回调策略未确认，不能承诺该时间内上线。**代码量是估算，不是本轮已完成量。**

## 官方合同核对

- [MCP Events](https://developers.openai.com/plugins/build/mcp-events)：事件订阅使用 callback URL/secret，需验证、签名及持久化；事件用于唤醒订阅会话。本文的 Dot 接入路线基于该合同，不基于对模型能力的猜测。
- [Connect from ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)：支持 URL 或 Secure MCP Tunnel 的连接方式；具体账号及工作区政策须在该用户环境验证。
- [MCP authentication](https://developers.openai.com/plugins/build/auth)：身份认证与工具授权需要独立处理。上游 demo 的 owner key 不能当作所有 Agent 的永久全权凭据。

本次状态：源码已下载、隔离核验已做、可复用面及配置流程已给出；**用户 Dot 实际连接未配置、真实往返未验收**。
