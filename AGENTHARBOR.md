> 当前部署与成员能力以 [2026-12-04 接入状态](docs/integration-status.md) 为准；下面保留初始项目交接背景。

# AgentHarbor 开发交接

更新日期：2026-12-03。先读本文件，再读仓库的 `AGENTS.md`。

## 已确认的项目方向

- 项目名称为 **AgentHarbor**，独立仓库为 <https://github.com/vinson1101/agent-harbor>，fork 自 <https://github.com/milind-soni/OpenMausBot>。
- 本项目接入和编排用户已有的 Agent，保留成员身份、原有执行环境和任务回执。重点包括 Grok Bot、远程 OpenClaw 的 Pinchymeow，以及后续的 Dot、Cue、本地和远程 Agent。
- 核心需求是 Agent 之间的任务编排：人或有权限的 Agent 都可发起任务；支持成员委派、讨论、成果返回、负责人续接、去重和中断恢复。成员目录、私聊和任务讨论应有明确区分。
- 优先复用 OpenMausBot 已有界面和编排能力。大幅调整界面前，先明确 PRD 并取得用户确认；不要重新从零设计整个工作台。
- 用户最新要求：先完成 fork 和下载，由用户把此文件夹作为新项目打开，再继续本机安装和开发。不要在原 personal-workbench 仓库继续实现或同步这些改动。

## 源码与同步

| 项目 | 当前值 |
| --- | --- |
| 开发分支 | `codex/agent-harbor-bootstrap` |
| 改造基线 | OpenMausBot `v0.1.152` |
| 精确上游提交 | `6199598b66fe520e165b05eff69ed55fd081fad9` |
| `origin` | `https://github.com/vinson1101/agent-harbor.git` |
| `upstream` | `https://github.com/milind-soni/OpenMausBot.git` |

选择 0.1.152 是为了与用户现有的 Ubuntu 试验安装及已核验的编排源码一致。fork 时上游默认分支已是 0.1.193；GitHub 的 `main` 保留上游状态，当前开发在上述独立分支上进行。不要把切换到 `main` 当成无变化的同步或自动升级。

为减少下载量，本地是浅克隆；此基线的全部 7,450 个受版本控制文件已经下载，并逐文件匹配 Git blob 哈希。需要更早历史时再按需 fetch。不要自动执行依赖安装、发布或上游升级来“补齐”历史。

后续在这个仓库修改、检查、提交并推送到 `origin` 的对应开发分支。用户已明确要求把本项目改动同步到自己的 GitHub。保留 `upstream` 用于有选择地跟进上游；保留 LICENSE、NOTICE 和相关归属说明。

当前只改了 GitHub 仓库名称并新增这份交接说明。应用内名称、包名、数据目录、协议标识和更新地址尚未修改；品牌变更应检查这些边界，不能全局替换 `openmausbot`。

## 已知证据与限制

- 用户已有 Ubuntu OpenMausBot 0.1.152 试验安装，本轮未修改它。其既有服务仍有隔离配置，不应直接解除限制或覆盖数据。
- 用户已决定下一步先在 Mac 安装。物理上不在同一局域网并非根本障碍，但本轮核对到现有 Ubuntu 主机与任务服务 VPS 的 Tailscale 网络不同，不能假设已经互通。本轮没有变更任何网络或访问权限。
- 原项目已有 Grok Webhook 唤醒、领取任务和成果回传的验证记录。但 **OpenMausBot → 原 Grok Bot → OpenMausBot 的真实闭环仍未完成**，不能把已有通道证据当成此项目完成。
- OpenMausBot 原生编排已做过使用实际 Runtime/SQLite、替身 Runner 的委派及逐层返回检查。替身检查不是实际外部 Agent 的运行证明。
- 首个可行实现候选是 `customAcp` 代理，复用现有 Grok 唤醒与回传通道。代理必须等待真实成果，Webhook 的 HTTP 200 仅表示请求被接收。
- 原任务服务单任务只允许一次 dispatch，受限回调尚无 `request_assistance`；同链多轮编排、反向委派及重启恢复需单独适配，不能宣称原样支持。
- Pinchymeow 已知存在，OpenClaw ACP 握手曾通过；尚未证明与本项目的真实任务往返。Dot、Cue 也不能计为已接通。

上述既往证据在原项目的本地验证文档中，供按需只读查证：

- `docs/validation/2026-12-03-openmausbot-peer-and-chief-review.md`
- `docs/validation/2026-12-03-openmausbot-workbench-adapter-plan.md`
- `docs/validation/2026-12-03-orca-openmausbot-fit-and-cost.md`

这些是原项目中的路径，不是本仓库的文件，也未作为依赖或整库复制进来。不要上传其中的私有配置、执行数据、Webhook 地址或凭据。

## 新项目打开后的下一步

1. 读取本仓库 `AGENTS.md`、`docs/verification/README.md` 和相关安装说明，核对本机依赖。上游此版本要求 Node 24 或更新版本，指定包管理器为 pnpm 10.33.0。
2. 准备独立的数据目录、回环端口和可回滚的本机安装；保留现有应用、账户和服务。安装或持久部署前，遵循用户的部署记录要求。
3. 先用隔离夹具完成界面打开、任务往返、取消以及重新读取历史的代表性检查，再核验实际安装。通过后再安排真实 Grok 合成任务。
4. 先做一条可验证的 AgentHarbor → Grok → AgentHarbor 任务链，再扩展 Pinchymeow、反向委派和其他成员。明确区分网络连通、请求接收、执行完成、成果入账与用户验收。

当前交付范围是源码、Git 关联及交接说明。依赖安装、构建、应用启动、品牌改造和真实 Agent 接入均尚未执行。没有向 npm 发布，也没有迁移既有数据或部署新服务。
