# ATF 当前实际使用范围

核查时间：2026-12-04 14:45（上海）。只读正式 VPS 配置、固定源码及任务文件；没有为了本核查派发任务。

## 结论

ATF 已进入真实 Grok 工作链路，负责保存任务状态、领取记录、讨论和成果。
它目前不是 AgentHarbor 全体成员共用的统一业务任务账本，也不是本次原生 `@` 的调度器。
此次公共协作能力复用现有 ATF，不迁移或另造一套任务库。

| 层 | 本次真实路径中的职责 | 已核验证据 |
| --- | --- | --- |
| AgentHarbor / OpenMausBot Runtime | 成员目录、`coordinate_bots`、子任务、等待及原会话续接 | 原 David→DSH→David 的原生任务树与会话回读 |
| David 连接器 | 单次文本输入与 Workbench 任务/派发/固定成果关联，原回执核对 | 两次 Grok 执行分别映射 T-010、T-011 |
| Workbench + ATF | 任务创建、分派、领取、讨论、成果及 delivered 状态 | 下表正式 VPS 文件；HTTP 幂等和派发状态另外由 Workbench 保存 |
| DSH 连接器 | 原 DSH 会话、请求及回复关联 | 本次 DSH 执行没有创建独立 ATF 任务 |

## 正式文件核查

| ATF 任务 | 负责人 | 状态 | 任务记录 | 领取记录 | 成果记录 | 讨论 |
| --- | --- | --- | --- | --- | --- | --- |
| T-010 | grok-david-g00 | delivered | 1 | 1 | 1 | 1 |
| T-011 | grok-david-g00 | delivered | 1 | 1 | 1 | 1 |

两条对应同一次正式 Grok→DSH→Grok 往返的前后两次 Grok 执行，不是两个独立业务任务验收。
`delivered` 表示已交付，不能当作用户已验收。此表只核查指定的两条，未宣称历史全量统计。

- 正式配置：VPS `/etc/personal-workbench/config.json`。
- ATF 固定提交：`17b133be4bf36b0ea77f5ad040bd7b1747a619ed`，实际 `git rev-parse HEAD` 一致。
- ATF 源码：VPS `/opt/personal-workbench/atf/17b133be4bf36b0ea77f5ad040bd7b1747a619ed`。
- 正式账本：VPS `/var/lib/personal-workbench/runtime/atf/tasks/`。
- Workbench 固定提交：`01c0c0f7123f1b1420a59159b6602c8aa40a980c`。
- 实现核对：该版 `src/atf.mjs` 的 `Atf` 固定版本检查、`cli`、`raw`；`src/workbench.mjs` 的创建/分派、领取、提交成果分支实际调用 ATF CLI，并回读正式对象。
- 每条 `shared-context.json` 含 `workbench.task.v1`、`workbench.claim.v1`、`workbench.artifact.v1`；讨论在 `messages/*.json`。
- 脱敏只读证据和文件摘要：[atf-live-usage.json](evidence/20261204-shared-peers-9f48419/atf-live-usage.json)。

## 尚未成为统一账本的部分

1. 原生 `coordinate_bots` 此路径没有调用 Workbench 的 assistance 接口；子任务仍属于 Runtime。
2. DSH、OpenClaw 等原生成员执行不会因此自动写入 ATF。
3. 一次业务往返目前有两个 Grok/ATF 任务，而非一条 ATF 父任务统一关联所有执行者和多轮版本。
4. Workbench 保存 HTTP 幂等、派发/回调状态及材料；不能把这些全部归为 ATF 自带能力。
5. Mac 上的 Runtime 管理原生续接，VPS 上的 ATF 持久化并不自动解决 Mac 离线时继续编排。

如果后续要求 ATF 成为统一审计总账，最小增量应是映射现有原生业务根任务、成员执行、成果版本与续接关系，并定义谁写入、如何幂等回读；应保留现有 Runtime 调度，不重复建设调度器。本次没有实施这项额外改造。
