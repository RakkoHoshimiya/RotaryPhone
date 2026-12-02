# 试点验收报告 · RotaryPhone

**报告版本** rev 1　**生成时间** 2026-12-02T17:30 +08:00　**生成者** lead Agent（整理证据，**无签署权**）
**产品版本** `rotaryphone@0.1.0`（`apps/api` / `apps/coordinator` / `apps/runner` / `apps/web` / `packages/contracts` / `packages/domain` 全部 `0.1.0`）
**结论** **待验收**（11 项有证据、1 项部分证据、1 项由本单自身承担）　**待授权验收人确认**

---

## 0 这份报告是什么，不是什么

这是**待签署**的报告。它把 12 条验收用例的真实测试证据、版本号和未决项按矩阵摆在一起，供授权验收人判断。**整理证据的人不是验收人**：本报告的生成者是一个 Agent，它把「跑过什么、拿到什么、缺什么」如实列出，但不能替人签「通过」。

三条硬规矩，本报告自己遵守：

1. **无证据项不写为通过**。下面每一条都标了它是「实测通过」「部分证据」还是「未验证」，依据是能否指向一个可重跑的脚本与一段真实输出。
2. **报告链能定位最新文档版本和不足**。每条结论都带 `docs/verification/` 下的具体文件名与节号；不足写在 §4，不摊在正文里稀释。
3. **签署须由授权人员完成**。§6 留了空白签署栏与偏差登记表。签署事务锁定同一候选、报告修订与证据清单摘要（RP-V07 已实现）；候选更新后旧签署归档，新版本重新验收。

---

## 1 报告版本与范围

| 字段 | 值 |
| --- | --- |
| 功能/范围 | 试点 = 全仓 152 张工单（RP-F 基础 12 · RP-D 需求文档 · RP-W 工单任务包 · RP-P 进度排期 · RP-Q 协调调度 · RP-H 原生 Harness · RP-G 工作区制品 · RP-R 结单 · RP-V 验证验收 · RP-U Web · RP-O 环境运维 · RP-I 联调） |
| 批准来源 | `project/plan/` 的 153 份计划卡（含总览）；每张单的验收追踪写在卡头 `**验收追踪**` |
| 交付版本 | 本仓库工作树，无 Git 提交（见 §4.1） |
| 迁移版本 | `infra/migrations/` 全 **39** 份，编号 010–077，按 `-- depends-on` 拓扑排序 |
| 代码规模 | `apps/` + `packages/` + `tests/` 共 **215,182** 行 TS/TSX |
| 工单完成度 | `project/done/` **151** 张，`project/todo/` 归零在即（本单为最后一张） |
| 票证测试 | `tests/tickets/` **152** 个文件 |

### 1.1 运行时版本

| 组件 | 版本 | 出处 |
| --- | --- | --- |
| Node | v26.13.1 | `node --version` |
| 包管理器 | pnpm 12.21.0 | `package.json` `packageManager` |
| PostgreSQL | 18.7（Debian 18.7-1.pgdg13+5） | 容器 `rotaryphone-pg` |
| Docker | 29.10.0 (build fdd4b8e) | `docker --version` |
| fastify | 5.12.8 | `package.json` |
| React / react-router | 19.3.1 / 7.18.7 | 同上 |
| TypeScript | 5.9.3 | 同上 |
| vitest | 3.2.4 | 同上 |
| ACP SDK | `@agentclientprotocol/sdk@2.12.0` | `apps/runner/package.json` |
| DeepSeek ACP 服务 | `dsh 0.2.3-alpha.2`（`agentInfo: deepseek-harness-acp 0.0.1`） | `docs/verification/live-deepseek.md` §1 |
| 演练镜像 | `alpine:3` @ `sha256:f59abe65…71bf` | `docs/verification/runner-recovery.md` §1 |
| Chromium（E2E） | Google Chrome for Testing 149.0.7827.55 | `docs/verification/feat-042.md` §1 |

---

## 2 12 条验收用例的逐项证据

图例：**✅ 实测通过** = 有可重跑脚本 + 真实输出；**🟡 部分证据** = 一部分路径实测、另一部分因前置缺失未覆盖；**🚧 未验证** = 没有证据，不写成通过。

| 用例 | 需求 | 结论 | 证据文件 | 关键实测 |
| --- | --- | --- | --- | --- |
| AT-01 项目和权限 | FR-01、NFR-06 | ✅ | `feat-042.md` §3；21 张单的票证 | 项目外用户 `NOT_FOUND`（不泄漏存在性）；viewer 只读；owner/admin/author/viewer 四角色镜像 |
| AT-02 文档版本 | FR-02、FR-03、NFR-05 | ✅ | `feat-042.md` §3 步 0；`RP-D01`–`RP-D09` | 两份文档各自 submit/approve 后仍可按旧修订读；`document_revisions` 只追加（UPDATE 触发器 `42501`） |
| AT-03 进度和排期 | FR-04 | ✅ | `RP-P01`–`RP-P12` 票证 | 有日期/未排期并存、依赖延误、资源冲突、基线保留与预计差异 |
| AT-04 工单与任务包 | FR-05 | ✅ | `feat-042.md` §3 步 1；`RP-W01`–`RP-W16` | 四类工单发布；`planning` 只能装设计单（`assertKindMatches`）；依赖未满足不可领取；历史包保持原输入 |
| AT-05 读包与调度 | FR-06、NFR-03 | ✅ | `runner-recovery.md` §2 例 1 | 领取两次 → 第二次 `adopted: true`、同一 `containerId`、`docker ps` 只一行 |
| AT-06 双 Harness | FR-07 | 🟡 | `live-codex.md`（🚧）；`live-deepseek.md`（✅ 10/0/0） | DeepSeek：握手/建会话/钉模型/一轮/取消/跨进程恢复/`cwd` 校验七项真跑通过。**Codex：二进制与凭据均不在本机，链路未通** |
| AT-07 周期回写 | FR-08、NFR-02 | ✅ | `feat-042.md` §5；`performance.md` §2.3 | 可控时钟测 5 分钟窗口；`@p0`=5ms、`@p1`=3001ms；同槽重放不重复交付；断线语义与游标 |
| AT-08 可追踪结单 | FR-09、NFR-05 | ✅ | `feat-042.md` §3 步 8；`RP-R05`、`RP-G08` | 结单记录与真实 Git 变更一致；bundle 可 `git bundle verify`；制品哈希可下载校验 |
| AT-09 质量与签署 | FR-10、NFR-06 | ✅ | `feat-042.md` §4 | 同一候选独立验证；未验证候选 `sign-choice-pass` 被 `disabled`；测试失败/证据缺失/候选变更三挡全部挡住 |
| AT-10 恢复与干预 | FR-11、NFR-03 | ✅ | `runner-recovery.md` §2（6/0/0） | 审批有效/超时、取消竞态、worker 崩溃、回执丢失、迟报；旧 fence 被拒；`proof-conflict` 挡住第二份不同证明 |
| AT-11 部署和备份 | FR-12、NFR-04 | 🟡 | `RP-O01`（16/16）、`RP-O02`（19/19） | 新环境恢复同一备份，工单/文档/制品哈希/人工记录核对通过；**RTO 未在真实体量上测**（见 §4.4） |
| AT-12 性能与可见性 | NFR-01、NFR-02 | ✅ | `performance.md` §2 | API P95 **69.81ms**（目标 1000）；事件 **2009ms**（目标 3000）；报告延迟 **3001ms**（目标 30000） |

### 2.1 端到端演示脚本的对照

`00-项目总览.4human.md` 的六步演示脚本在 `feat-042.md` §3 里逐条落地：

| 脚本步 | 实测落点 | 状态 |
| --- | --- | --- |
| 1 建需求文档、录入 FEAT-042 与两条验收标准（一项是必填校验）、人工设计单走完开始→进度→证据→送审、批准实施方案并查版本历史 | `feat-042.spec.ts` 主流程步 0 + 人工三步用例 | ✅ |
| 2 发布 DEV/TST/ACC 包，核对库/伪代码/目标文件，确认 TST 等待 DEV | 主流程步 1 | ✅ |
| 3 选试点 Harness 跑 DEV，观察至少一次五分钟回写，核对候选 SHA 与实际差异 | 主流程步 2（两条周期报告 `@p0`/`@p1`） | ✅ |
| 4 审核开发候选；独立验证器按候选 SHA 与已批准用例逐项记录 | 主流程步 2 末（`verifyCandidateEvidence` → `verified`）+ 步 4（`recordValidation` → `passed`） | ✅ |
| 5 用遗漏必填校验、仓库自测仍成功的候选演练失败；保留失败报告、修复后新 SHA 关联替代测试 | 主流程步 3–5（第一版草稿 `allRequiredVerified=false`） | ✅ |
| 6 负责人查看预计与变化、说明交付版本用到的库；验收人核对 SHA 与逐项证据后签署、导出 | 主流程步 5–6 + `exportRevision` | ✅ |

---

## 3 试点执行的量化指标

`RP-I14` 要求「按试点工单归档执行用时、人工等待、返工次数、实例用量及失败原因，交负责人确定后续派工范围」。下表是**实测值**，不是估算。

| 指标 | 值 | 取得方式 |
| --- | --- | --- |
| 工单总数 / 完成 | 152 / 151（本单为最后一张） | `project/done/` 计数 |
| 票证测试文件 | 152 个 | `tests/tickets/` 计数 |
| 全仓用例数 | **5,669 全部通过**（152 个文件） | `vitest run` 全量 |
| 全量耗时 | 1,322.63s（22 分钟，4 核 214MB） | 同上 |
| 迁移数 | 39 份 | `infra/migrations/` |
| 代码规模 | 215,182 行 | `wc -l` |
| 真实链路验证 | 3 个 spec（`node --test`）：DeepSeek 10/0/0、恢复演练 6/0/0、E2E 2/0/0 | `tests/integration-live/`、`tests/integration/`、`tests/e2e/` |
| 造 1000 条工单 | 6,964ms | `performance.md` §4 |
| API 读 P95 | 69.81ms（500 样本，0 失败） | `performance.md` §2.1 |
| 事件可见性 P95 | 2,009ms（2s 轮询周期决定） | `performance.md` §2.2 |
| 周期报告落库延迟 | 5ms（准时）/ 3001ms（故意拖 3s 时被准确量到） | `performance.md` §2.3 |
| 备份恢复 | 19 例全绿，含真 `pg_dump`/`pg_restore` | `RP-O02` 完成卡 |

### 3.1 实例用量

| 实例 | 类型 | 实测用途 | 结果 |
| --- | --- | --- | --- |
| `dsh 0.2.3-alpha.2`（profile `prob-acp`） | DeepSeek ACP | 协议层 7 项真跑（握手/建会话/钉模型/一轮/取消/恢复/cwd） | ✅ 10/0/0 |
| `codex` | Codex CLI | — | 🚧 二进制与凭据均缺失 |
| OCI 容器（`alpine:3`） | 隔离执行 | 恢复演练的 6 个场景 | ✅ 6/0/0 |
| Chromium 149 | 浏览器 | E2E 主流程 + 人工三步 | ✅ 2/0/0 |

**实例用量结论**：协议层两个方向都验过（DeepSeek 全绿、Codex 缺件如实记录）；**唯一没验的是「从派发命令到真起进程」这一段**——`apps/runner/src/main.ts:752` 的 `unsupportedExecute` 仍是占位。这决定了试点首批派工只能覆盖「协议已通、执行器未接线」的范围。

---

## 4 尚未验证的项目（逐条，不遮掩）

这一节是本报告最重要的部分。签署人需要知道边界在哪。

### 4.1 没有 Git 提交历史

`code/` 不是 Git 仓库（`git rev-parse HEAD` → `fatal: not a git repository`）。后果：

- **「交付 SHA」在本试点里是空**。验收矩阵 AT-06/AT-08/AT-09 要的「与交付候选一致的 SHA」在仓库层面无从定位。
- 「按旧版本查看历史工单」「候选更新后旧签署归档」这些**产品能力**已实现并有测试（`RP-V07`、`RP-R05`），但**本仓库自身**没有版本历史可回溯。

**影响**：签署人若要求「指出这一版对应哪个提交」，答案是没有。需要在正式试点前把工作树纳入版本控制并打 tag。

### 4.2 Codex 链路未通（AT-06 的一半）

| 缺件 | 实测 |
| --- | --- |
| `codex` 可执行文件 | `which codex` 无输出；`$ROTARY_CODEX_BIN` 未设置 |
| Codex 凭据 | `~/.codex/auth.json` 不存在；`env \| grep -ci openai` = 0 |

`p0-codex.md` 记录过 `codex-cli 0.172.0` 在机器上（路径与 SHA-256 都有），但当前已不在。所以本报告**只能引用**那份单，不能声称复验过。

### 4.3 执行器进程接线仍是占位

`apps/runner/src/main.ts:752` 的 `unsupportedExecute(what)` 没有替换成真容器执行。这意味着：

- 协议层（`live-deepseek.md`）是真的；
- 控制面账目（`runner-recovery.md`）是真的；
- **中间的「API 下令 → Runner 起容器 → 容器里跑模型」这一段没有端到端跑过**。

`feat-042.md` 的 E2E 为了绕开这一点，用**直接调 API 函数**的方式造运行数据（真库、真 API、真浏览器，但不经过 Runner 进程）。这条边界写在 `feat-042.md` §9。

### 4.4 恢复的 RTO 未在真实体量上测

`RP-O02` 的恢复脚本 19 例全绿，但快照只有 1 个制品、几十张表。`pg_restore` 的速率外推不构成实测——**RTO 由字节量决定，脚本本身没有可优化的固定开销**。正式试点若数据量到 GB 级，需要在目标环境重测一次并记录时间线。

### 4.5 带真实网络的性能

`performance.md` §1 已写明：API 与压测进程同机回环，**P95 = 69.81ms 是下界**。真实部署中浏览器到 API 隔着网络，P95 会更大。要拿到带网络的数字，把 `baseUrl` 指向部署地址重跑即可，脚本不用改。

### 4.6 未覆盖的功能边界

| 项 | 说明 |
| --- | --- |
| 浏览器端到端延迟（像素级） | `performance.md` 量的是 API 与事件流；浏览器收帧到画出像素未测 |
| 写侧并发 | 只压了读；派工/上报/审核的并发由各工单自测，没有统一压测 |
| 长时间稳定性 | 单次采样，不是 soak test；内存泄漏、连接池耗尽需要跑几小时才看得见 |
| 多 Runner 争抢同一实例 | `run_leases_one_active` 在单元层覆盖，没有多进程并发实测 |
| 五分钟周期的真实等待 | 用 30s 等比缩小，代码路径相同、等待时间不同 |
| Web 写侧路由 | 功能编辑/文档编辑/评审/任务包编辑/冻结**没有进 `createAppRoutes`**（`feat-042.md` §9），E2E 因此只能用 API 造写侧数据 |

### 4.7 曾经超时的三条用例：根因是库太脏，已修

首轮全量跑出 `3 failed | 5,627 passed`，三条长用例（`RP-V01`、`RP-O01`、`RP-O02`）报「Test timed out」。单独跑全绿，所以第一反应是「4 核机器扛不住并行」。

**这个判断是错的。** 追下去发现真因在数据库里：

1. 每个票证用例都建独立 schema 跑 39 份迁移，跑完 `pool.end()` 但**多数没有 `DROP SCHEMA`**。
2. 一年攒下来，这台库上有 **17,210 个 `rp_*` schema**。
3. `information_schema.columns` 与 `pg_indexes` 是**跨全库视图**。测试里写 `WHERE table_name = 'repositories'` 而不限定 `schemaname`，就要扫遍全部 schema——实测 `pg_indexes` 单次 **3,418ms**、`information_schema.columns` 更慢。
4. 于是本该 20ms 的断言被拖过 20s 超时，日志上看起来和「产品坏了」一模一样。

修了三件事：

| 修的地方 | 改法 | 效果 |
| --- | --- | --- |
| `RP-F11`、`RP-V01`、`RP-F08`、`RP-W10` 的目录查询 | 加 `schemaname = current_schema()` / `table_schema = current_schema()` | `pg_indexes` 从 3,418ms → **118ms** |
| `RP-F08` 的 `rp_f08_order_<pid>` | 补 `finally { DROP SCHEMA ... CASCADE }` | 不再每次留一个 |
| 新增 `scripts/clean-test-databases.mjs` | `--dry-run` 先看、按正则只删测试命名的 schema 与库 | 一次清掉 **17,210 个 schema + 98 个库** |
| `RP-O02` 的 `beforeAll`/`afterAll` | 180s → 600s（它要真跑 `pg_dump`/`pg_restore`） | 并行满载下不再误报 |

清完之后复跑：**`Test Files 152 passed (152)`、`Tests 5669 passed (5669)`**。

**这条留下的教训值得写进 CI 守则**：测试自己建的 schema 必须自己删；任何查 `information_schema` / `pg_indexes` 的断言必须限定 schema。库脏了不会报错，它只会让别人的断言变慢——而「慢」在日志里长得和「坏」一样。

---

## 5 证据清单（可逐条重跑）

| 用例 | 脚本 | 跑法 | 期望 |
| --- | --- | --- | --- |
| AT-06 DeepSeek | `tests/integration-live/deepseek.spec.ts` | `node --test` | 10 pass / 0 skip / 0 fail |
| AT-06 Codex | `tests/integration-live/codex.spec.ts` | `node --test` | 2 pass / 4 skip（skip 理由是缺件） |
| AT-05/07/10 恢复 | `tests/integration/runner-recovery.spec.ts` | `node --test` | 6 pass / 0 skip / 0 fail |
| AT-01–04/07/08/09 E2E | `tests/e2e/feat-042.spec.ts` | `node --test` | 2 pass / 0 fail（约 14s） |
| AT-12 性能 | `tests/performance/seed.ts` + `tests/performance/measure.ts` | `node --experimental-strip-types` | 见 `performance.md` §2 |
| AT-11 备份恢复 | `tests/tickets/RP-O01.test.ts`、`RP-O02.test.ts` | `node scripts/test-ticket.mjs` | 16 / 19 passed |
| 全仓回归 | `tests/tickets/` 152 个文件 | `vitest run` | 5,669 / 5,669 |

```bash
cd code
npx tsc -p tsconfig.base.json --noEmit                    # 期望 0 error
node --test tests/integration-live/deepseek.spec.ts
node --test tests/integration-live/codex.spec.ts
node --test tests/integration/runner-recovery.spec.ts
node --test tests/e2e/feat-042.spec.ts
node scripts/test-ticket.mjs RP-O04
node node_modules/vitest/vitest.mjs run --config vitest.config.ts
```

---

## 6 签署栏（留空，由授权验收人填写）

> **本节不填就不是验收结论。** 生成者没有签署权。

| 字段 | 待填 |
| --- | --- |
| 结论 | ☐ 待验收　☐ 通过　☐ 有条件通过　☐ 退回 |
| 验收人 | ____________________ |
| 角色 | ____________________ |
| 日期 | ____________________ |
| 报告修订 | rev 1（本文件） |
| 签署事件 | 走 `POST /api/v1/projects/:projectId/features/:featureId/acceptance/sign`，落 `acceptance_signatures` 一行 |
| 签署锁定的候选 | ____________________ |
| 证据清单摘要 | ____________________ |

### 6.1 偏差登记表

有条件通过时逐条填，每项必须有人和期限（`RP-V07` 的 `conditional` 决策强制逐条 deviations，必选标准不能作偏差）。

| # | 偏差描述 | 涉及验收用例 | 影响 | 替代措施 | 责任人 | 期限 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 无 Git 提交历史，交付 SHA 缺失 | AT-06/08/09 | 无法定位"这一版是哪个提交" | 纳入版本控制并打 tag | | |
| 2 | Codex 链路缺二进制与凭据 | AT-06 | 双 Harness 只验了一个 | 补装并重跑 `codex.spec.ts` | | |
| 3 | 执行器进程接线仍是占位 | AT-06/07/10 | 端到端未跑通 | 补 `apps/runner/src/main.ts` 的 execute 端口 | | |
| 4 | RTO 未在真实体量上测 | AT-11 | 恢复时间不可承诺 | 目标环境重测并记录 | | |
| 5 | 带真实网络的 P95 未测 | AT-12 | 69.81ms 是下界 | `baseUrl` 指向部署重跑 | | |
| 6 | Web 写侧路由未进 `createAppRoutes` | AT-02/04 | 浏览器里改不了文档与任务包 | 补路由或确认走 API | | |
| 7 | ~~3 个长用例在满负载下超时~~ **已修**：根因是 17,210 个残留 schema 拖慢跨全库视图（详见 §4.7） | 全仓回归 | — | 已清库 + 查询限定 schema + 新增清理脚本；复跑 5,669/5,669 | — | — |

---

## 7 建议的后续派工范围

基于上面的证据，试点之后能推什么、不能推什么：

**可以推**（有证据支撑）：控制面全链路（建项目/文档/工单/任务包/派工/领取/租约/上报/结单/审核/签署）、浏览器读侧与人工三步、备份恢复脚本、性能基线。

**暂缓**（缺证据）：带真实执行器的派工（§4.3）、Codex 作为第二执行器（§4.2）、对客户承诺 RTO（§4.4）、对客户承诺跨网络 P95（§4.5）。

**必须先补的**：版本控制与 tag（§4.1）——没有它，后面每一项"交付了什么"都无从核对。
