# FEAT-042 浏览器验收主流程联调单（RP-I13）

**类型** 联调验收　**状态** 主流程与人工三步全部实测通过　**验收追踪** AT-01、AT-02、AT-03、AT-04、AT-07、AT-08、AT-09
**验证时点** 2026-12-02T13:47–13:55 +08:00　**执行者** lead Agent
**被测对象** 真 PostgreSQL 18.7（容器 `rotaryphone-pg`）+ 真 `apps/api`（`buildProductionApi`，进程内监听随机端口）+ 真 `apps/web` 构建产物（`apps/web/dist`，vite 8 现场构建）+ 真 Chromium 149.0.7827.55（裸 CDP 驱动）

本单回答一个问题：**把这条路从头走一遍，浏览器上看到的每一步和库里记下的每一行是不是同一件事。**

答案是是，而且不是靠读代码推断的：每条结论都来自**同一条时间轴上的**数据库状态、HTTP 响应与真实 DOM 断言。`node --test` 的实测结果是 **2 通过 / 0 跳过 / 0 失败**。

> 与前几份单子的区别：`runner-recovery.md` 验的是控制面的账目（容器、租约、对账），`live-codex.md` / `live-deepseek.md` 验的是执行器协议。本单验的是**人通过界面做决定时，系统有没有守住该守的线**——未验证的候选签不出通过、没开工的单附不上证据、五分钟周期的回写不会漂到别的运行上。

---

## 1. 实测环境

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 采集时间 | `2026-12-02T13:47–13:55+08:00` | `date -Iseconds` |
| Node | `v26.13.1`（原生 `WebSocket`，无第三方 CDP 库） | `node --version` |
| 数据库 | `PostgreSQL 18.7`，容器 `rotaryphone-pg`，`postgres://rotary@127.0.0.1:55433/rotaryphone` | `docker exec rotaryphone-pg psql -tAc "select version()"` |
| 迁移 | `infra/migrations/` 全部 39 份，每个用例独立 schema 全量迁移 | `readMigrations()` + `migrate()` |
| 浏览器 | `Google Chrome for Testing 149.0.7827.55`（`~/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`） | `chrome --version` |
| 前端产物 | 现场 `vite build` 到 `mkdtemp()` 出来的临时目录（`--outDir` / `--emptyOutDir`），退出即删 | 见 §7 |
| 运行方式 | `node --test tests/e2e/feat-042.spec.ts` | 见 §7 |

**为什么不用 vitest**：`vitest.config.ts` 的 `include` 只收 `tests/**/*.test.ts(x)`，刻意收不到 `tests/e2e/*.spec.ts`。这一份要真起浏览器、真连库，不该混进默认批。

**为什么不用 playwright**：仓库不依赖 playwright，本机只有它的浏览器二进制。这里用 Chromium 自带 DevTools 协议的三个方法（`Page.navigate` / `Runtime.evaluate` / `Page.reload`）直接驱动，`node:test` 下的一个 `WebSocket` 就够了——多一个依赖只为少写 60 行，不划算。

---

## 2. 脚本实测结果

```bash
$ node --test tests/e2e/feat-042.spec.ts
✔ FEAT-042 从需求评审走到交付签署：未验证候选签不出通过，同一份候选贯穿三张单 (6923.173187ms)
✔ 人工任务三步：没开工不能附证据，进度追加不覆盖，提交必须带证据 (4100.020474ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 14028.970918
```

前置条件（浏览器二进制 / 数据库 / 前端构建）缺失时整组**跳过而不是失败**，跳过的理由写在 `{ skip }` 里——`node --test` 的输出本身就是一份「这台机器能测什么」的报告。

---

## 3. 主流程逐步记录

一次运行从**空 schema** 开始：建项目 → 加一名 `author` 成员 → 建功能 → 批需求 → 批实施方案 → 配验证 profile → 建四类工单 → 登记实例与仓库基线。没有任何文档 ID、附件或测试结果是预置的。

| 步 | 谁 | 做了什么 | 留下的证据 |
| --- | --- | --- | --- |
| 0 | `alice@example.test`（owner） | 建项目 `feat042` / 建功能 `FEAT-042` / 批需求与实施方案（`bob` 提交，`alice` 批准）/ 配验证 profile（`requiredAssertions=[AC-042-01, AC-042-02]`） | `documents.current_rev=1` 且 `state='approved'` 两行；`project_events` 里的 `document.*` 事件 |
| 1 | `runner-a@example.test` | 设计单派工 → 领取 → 开工 → 结单（`noCodeReason="本单只产出设计与评审批次"`）→ `alice` 审通过 | `closure_reports.outcome='completed'`、`candidate_sha=SHA_HEAD`；工单 `done` |
| 2 | `runner-a` | 开发单派工 → **续租到 10 分钟** → 五分钟周期内两条进度报告（`@p0`、`@p1`）→ 结单（附 bundle 与报告）→ 受信重建 → `alice` 审通过 | `run_progress_reports` 两条同指一条 run；`candidate.evidence_verified` 事件 `state='verified'`；工单 `done` |
| 3 | `alice`（浏览器） | 打开验收页，看**第一版草稿** | 见 §4 |
| 4 | `verifier-1` | 独立用例对候选 `SHA_CANDIDATE` 跑验收套件，登记验证记录 | `run_validation_runs.status='passed'`，两条断言 `passed` |
| 5 | `alice`（浏览器） | 重出**第二版草稿**，看标准变成已验证 → 点「通过」→ 提交 | 见 §4、§5 |
| 6 | `alice`（浏览器） | 发起集成意图，刷新后确认原意图仍在 | `integration_intents.state='pending'`；刷新前后 DOM 里是同一条 `intentId` |
| 7 | `runner-a` + `alice` | 验收单结单 → 带签署事实审通过 | `delivery_reviews.signature_id` 指向那笔签署；工单 `done` |
| 8 | `alice` | 导出需求文档 `rev=1` | `exported.verified=true`，字节里含 `FEAT-042` |
| 9 | — | 收尾核对 | 四张单 `done`；**三条有代码改动的结单 `candidate_sha` 全部等于 `SHA_CANDIDATE`**，设计单那条等于 `SHA_HEAD` |

收尾那条断言是整条链的落点：`base_sha IS DISTINCT FROM candidate_sha` 的三行只允许出现**一个** SHA。设计单被显式排除，因为它没有代码改动，把它算进来只会让「同一个 SHA」这句话失去意义。

---

## 4. 关系一：未验证的候选签不出「通过」

这是本单最想证明的一条，因为它是最容易被界面糊过去的一条。

**同一份候选，两版草稿，两个界面状态。**

第一版草稿（测试记录还没到）：

| 观察点 | 实测值 |
| --- | --- |
| `acc-criterion[data-outcome]` | 非 `verified`（`unverified` / `no-verification`） |
| `sign-action[data-blocked]` | `yes` |
| `sign-choice-pass[data-disabled]` | `yes` —— 「通过」的 radio 是灰的，点不了 |
| `sign-submit[disabled]` | 存在 `disabled` |

第二版草稿（`verification` 记录到达之后重新生成）：

| 观察点 | 实测值 |
| --- | --- |
| `acc-criterion[data-outcome="verified"]` | 两条（`AC-042-01`、`AC-042-02`） |
| `sign-action[data-blocked]` | `no` |
| `sign-choice-pass[data-disabled]` | `no` |
| `sign-submit` | 选中结论后解灰 |

**两版草稿的 `candidateSha` 必须是同一个值**——脚本里显式断言了这一点。否则「不可签」和「可签」之间差的就不是时间，而是换了东西审。

这一步落地后才能继续：脚本点「通过」、点提交，然后**不等到界面回执**，而是轮询 `acceptance_signatures` 表——签署成功之后 `SignaturePanel` 会 invalidate 重读报告，屏幕上那份回执不保证还在。库里那一行（`candidate_sha`、`decision='pass'`、且只有一笔）才是证据。

---

## 5. 关系二：进度回写有归属

开发单的运行跨过一个完整的五分钟周期（`REPORT_INTERVAL_MS = 300_000`）。

| 槽键 | 时刻 | 指针 |
| --- | --- | --- |
| `<runId>@p0` | `T0+300s` | `runId` = 这条 run，`ordinal=1` |
| `<runId>@p1` | `T0+600s` | `runId` = 这条 run，`ordinal=2` |

四条断言：两条报告都 `replayed=false`；两条的 `current.runId` 都等于本条 run；历史里正好两条且槽键就是 `@p0` 与 `@p1`；`history.current` 与写路径返回的指针是同一个。

**为什么要先把租约续到 10 分钟**：`claimRun` 发出的租约是 60 秒。不做这一步，`T0+300s` 的第一条报告会撞上 `RUN_LEASE_EXPIRED`——那是租约的正确答案，但不是这一步要验的东西。这条在实现期撞过一次，记在这里免得下一个人再撞。

---

## 6. 关系三：人工任务三步的顺序是强制的

人工单单独一个用例、自己一套 schema：它证明的是「人自己干活时系统怎么记账」，与「同一份候选贯穿三张 Agent 单」无关，塞进主流程只会让那条时间轴多出三个与候选无关的时刻。

**第一步之前先撞一次墙。** 工单刚 `ready`、还没开工时，直接从 API 附一件证据：

```
ApiError: DEPENDENCY_NOT_READY「这张人工工单还没有被任何人开工，先开工再附证据」
```

注意它的**类型**：这是「前置没到」，不是「没权限」。说成没权限会让人去要一个本来就不该给的授权。

**浏览器上的三个状态。**

| 时点 | `human-progress-form` | `human-submit-form` | 理由文案 |
| --- | --- | --- | --- |
| 开工前 | 整块不渲染 | 整块不渲染 | 两处都有 `…-refusal` 说「还没有开始。先点「开始」…」 |
| 开工后 | 「开始工单」换成「这张工单已经开始，正在由人执行。」+ 开始时间 + 开始人 | 表单出现 | — |

底部两个区在不能用的时**整块不渲染**，而不是渲染一个灰按钮：一个永远点不动的按钮教不会任何人下一步做什么，一句话可以。

**三次点击各留一行。**

| 点击 | 写进哪里 |
| --- | --- |
| 「开始工单」 | `work_orders.state='running'` + 版本 +1 + `work_order.human_started` 事件；页面出现 `human-start-started-by` = `alice@example.test` |
| 「记录这条进度」×2 | `human_progress_entries` 两行（`seq=1,2`），**后一条不覆盖前一条**；页面上 `human-progress-entry` 数到 2 |
| 「提交审核」 | `project_events` 一条 `work_order.human_submitted`，`summary.summary` 里带 `evidenceCount=1`、`submittedBy`、64 位 `evidenceHash`；工单 `state='review'` |

进度那两条用的是**追加**：脚本直接查表拿 `seq` 与 `summary`，断言两行都在、顺序对、内容各自不同。界面上数 `human-progress-entry` 的条数只是辅助——一次重读把它画成一条也不该让测试通过。

**服务端守同一条线。** 再建一张人工单、开工、然后不带证据提交：

```
ApiError: VALIDATION_FAILED，details.refusal = "no-evidence"
「提交必须附带至少一件证据：没有东西可核对时，「已完成」不是可以审的说法」
```

页面上按钮灰着只是提示；绕开页面直接调接口也一样被拒。这条如果只在界面上做，等于没有。

---

## 7. 复现命令

```bash
cd /path/to/rotaryphone

# 前置：数据库在跑、前端产物可构建
docker ps --filter name=rotaryphone-pg --format '{{.Names}} {{.Status}}'
cd apps/web && ./node_modules/.bin/vite build && cd ../..

# 主流程 + 人工三步
node --test tests/e2e/feat-042.spec.ts

# 票证侧（纯函数与文档口径，不连库）
node scripts/test-ticket.mjs RP-I13

# 类型
npx tsc -p tsconfig.base.json --noEmit
```

前端产物**不写进仓库**。脚本用 `mkdtemp()` 开一个临时目录，`vite build --outDir <tmp> --emptyOutDir` 构建进去，进程退出时删掉（`process.on("exit")`）。

理由有两条，第二条是实测撞出来的：

1. 改了 `src/` 却跑旧的 bundle，浏览器证明的是一个已经不存在的页面，而测试会拿着通过的绿灯为它背书。每次构建到新目录，这件事从根上不会发生——也就不需要「比对源码与产物时间戳」那套判断。
2. `tests/tickets/RP-I00.test.ts` 有一条守则「仓库里不留 `dist`」，跑整批测试时它执行在前面。产物写进 `apps/web/dist` 会让那条守则红，**而它红得有道理**：构建产物不该被当成源码的一部分。第一版实现就是写进 `apps/web/dist`，整批 5600 例里因此多出 3 例失败。

构建失败不会退回旧产物，而是让浏览器流程跳过并写明理由。

---

## 8. 本单改变的产品行为

**`GET /projects/{id}/work-orders/{id}` 改成返回正文投影，不再返回裸工单实体。**

原因是一条两处不一致：前端 `apps/web/src/work-orders/detail.tsx` 的 `normaliseDetail()` 要的是 `workOrderId` / `approvedTaskText` / `latestProgress` / `closure` / `bodyMarkdown` / `eventHighWatermark`（即 RP-R06 的三段投影），而 `apps/api/src/wiring/project-routes.ts` 上这条路径返回的是 `getWorkOrder()` 的 `WorkOrder`（主键叫 `id`，没有三段）。投影本身早就存在——它挂在 `/work-orders/{id}/body` 上——于是**详情页在浏览器里必然渲染成「发生了未预期的错误」**，因为 `normaliseDetail` 找不到 `workOrderId` 就抛 `TypeError`。

修法是把这条路径接到 `readWorkOrderBody()`（`apps/api/src/work-orders/body-query.ts`），与 RP-R06 的计划口径一致（`project/plan/08-进度回写与结单/RP-R06.4agent.md:22`「GET /work-orders/{id} → approvedTaskText/latestProgress/closure/bodyMarkdown + eventHighWatermark」）。`/body` 那条旧地址保留，RP-R06 的 55 例与 RP-I03 的 26 例都仍绿。

顺带修的还有一处前端读形状的错误：`apps/web/src/quality/integrate-action.tsx` 的 `asIntent()` 只读外层，而服务端返回的是 `IntegrationView{intent, featureId, repositoryName, confirmed, open, expired}`——意图包在 `intent` 下面。后果是 `intentId` 读成空串，集成区渲染不出 `wiring-integration-<id>` 行，**用户会以为自己刚发的集成申请消失了**。同一文件里 `request()` 也没读 `{result:{intent,location,replayed}}` 这层壳。

---

## 9. 未覆盖与已知边界

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 写侧路由 | **未在浏览器里覆盖** | 功能编辑、文档编辑、评审、任务包编辑、冻结这些写侧页面还没有进 `createAppRoutes`（RP-I08/I09 只接了读侧与动作）。所以建功能、批需求、建包这些步骤走的是产品 API 函数，浏览器只验读侧与动作（签署、开工、进度、提交、集成发起）。这不是省事，是当前路由表的边界。 |
| 集成收据延迟 | **部分覆盖** | 脚本覆盖了「发起后 pending、刷新后仍跟踪同一条意图」。真正的收据延迟（`state='unknown'` → 对账 → `applied`）与 V08 的 `resolve` 命令由 RP-V08 的 61 例覆盖，本单没有在浏览器里走完那条二级路径。 |
| 独立执行器 | 不涉及 | 本单不启动真容器执行原生会话（那需要 `codex` / `dsh` 凭据，见 `live-codex.md` / `live-deepseek.md`）。运行期的一切（派工、领取、续租、结单、验证、签署）都走产品函数，因为本单验的是**这些记录在浏览器里读出来是不是同一件事**。 |
| 导出 | API 层覆盖 | `exportRevision` 的字节与哈希在脚本里断言；导出按钮所在的文档阅读页没有在浏览器里点过（导出接口没有对应的 UI 动作按钮）。 |
