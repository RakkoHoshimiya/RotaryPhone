# 调度故障与迟报演练单（RP-I12）

**类型** 联调验收　**状态** 四条关系全部实测通过　**验收追踪** AT-05、AT-07、AT-10
**验证时点** 2026-12-02T08:55–09:06 +08:00　**执行者** lead Agent
**被测对象** 真 PostgreSQL 18（`rotaryphone-pg`）+ 真 `apps/api` 调度模块（`dispatch/*`）+ 真 Docker 29.10.0 + 真 `apps/runner` 的 OCI supervisor 与 watchdog

本单回答一个问题：**当原生回执丢失、控制面断线、Runner 崩溃、取消与完成撞在一起时，这套系统会不会多跑一份、多还一个座位、或者把「不知道」说成「已完成」。**

答案是不会，而且不是靠读代码推断的：每条结论都来自**同一条时间轴上的**数据库状态、API 返回值和真实容器退出码。`node --test` 的实测结果是 **6 通过 / 0 跳过 / 0 失败**。

> 与前两份单子的区别：`live-codex.md` 记的是「缺件导致链路未通」，`live-deepseek.md` 记的是「协议通、执行器未接线」。本单**不依赖任何模型凭据**——它验的是控制面的账目，所以四条关系全部跑到，没有一条被跳过。

---

## 1. 实测环境

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 采集时间 | `2026-12-02T08:55–09:06+08:00` | `date -Iseconds` |
| Node | `v26.13.1` | `node --version` |
| Docker | `29.10.0`（build `fdd4b8e`） | `docker --version` |
| 数据库 | `postgres:18`，容器 `rotaryphone-pg`，`pg_isready` 通过 | `docker ps` |
| 演练镜像 | `alpine:3` @ `sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf` | `docker image inspect` |
| 迁移 | `infra/migrations/` 全部 39 份，每个用例独立 schema 全量迁移（约 2.3 s） | `readMigrations()` + `migrate()` |
| 运行方式 | `node --test tests/integration/runner-recovery.spec.ts` | 见 §6 |

**为什么不用 vitest**：`vitest.config.ts` 的 `include` 只收 `tests/**/*.test.ts(x)`，刻意收不到 `tests/integration/`。这一份要真起容器、真连库，不该混进默认批让每次 `pnpm test` 都慢两秒并且依赖 Docker。

---

## 2. 脚本实测结果

```bash
$ node --test tests/integration/runner-recovery.spec.ts
✔ 领取两次只产生一个活动租约与一个容器 (1641.786121ms)
✔ 未知投递的重放不新增结论 (860.923070ms)
✔ held 期间座位不还，第二张工单领不到 (860.569531ms)
✔ 取消后的迟到启动只记诊断，退出证明只释放一次 (834.804066ms)
✔ runner 自述的退出不算证据 (797.219767ms)
✔ 看门狗对已退出容器给出 supervisor-observed 证据 (729.824446ms)
ℹ tests 6
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 6088.309639
```

前置条件（Docker / 数据库）缺失时整组**跳过而不是失败**，跳过的理由写在测试名里——`node --test` 的输出本身就是一份「这台机器能测什么」的报告。

---

## 3. 逐条结论

工单要求五条单独验收，下面逐条对账。每条都写「怎么测的」与「看到什么」，可复查。

### 3.1 全过程只保留一个可运行执行 ✅

**做法** 派工 → 领取 → 用 OCI supervisor 按 `jobIdForAttempt(runId, 1)` 起一个 `alpine:3@sha256:…` 容器跑 `sleep 30` → **再调用一次同一份 `createOrInspect`** → 同时查库里的活动租约数与 Docker 里带 `rotaryphone.job=<jobId>` 标签的容器数。

**看到什么** 第二次返回 `adopted: true` 且 `containerId` 与第一次完全相同；`docker ps -a --filter label=rotaryphone.job=…` 只列出一行。

**为什么重要** 认领靠 label 三元组 `(runId, fence, jobId)` 而不是靠内存里的变量。Runner 进程崩在「容器已起、还没记下来」那一刻时，重启后唯一能问的就是 Docker 自己——所以判据必须落在容器标签上。同一 `jobId` 但 `runId`/`fence` 不同、且旧容器还活着时，`createOrInspect` 直接报 `duplicate-identity` 而不是起第二个：宁可停下来问人，也不许出现两个同时在跑的容器说自己是同一次尝试。

### 3.2 未知投递不重复 ✅

**做法** 容器已起但控制面断线的场景，用真 `Journal` 复现：先 `appendBeforeDispatch("execute", …)` 写 intent，再 `appendOutbound("status", …)` 写一条出站记录，然后**重新打开同一个目录**模拟进程重启。

**看到什么** 重启后 `pending` 仍是那两条（intent 占 1 号、出站记录占 2 号），没有变成四条；intent 从没被 `trim` 掉；退回重放的账本里同一份证据只有一行结论（`held` 一行、`released` 一行，重放只把 `attempts` 加一）。

**为什么重要** 序号由**写日志的一方**分配，不是控制面分配。所以「同一条状态」重连后带的是原始序号，控制面能分辨「同一件事重发」和「状态变了」。反过来如果让控制面编号，断线重连就会把同一件事写成两件。

### 3.3 旧作业退出证明前不能开新尝试 ✅

**做法** 领取 → 启动确认 → 报一份**非确凿**证据（`status: "running"`，没有退出码）→ 让租约过期（`markExpired`）→ 再报确凿退出（`exited` / 137 / `supervisor-observed`）。

**看到什么** 第一次只得到 `held`，`leaseReleased: false`，租约仍是 `active`；`markExpired` 扫到并把它标成 `reconcile_state='held'`，但**租约一行没动**，`occupiedSlots` 仍是 1；直到确凿退出到达才 `released`，run 推 `lost`、工单推 `blocked`、`occupiedSlots` 归 0。之后拿旧 fence 调 `confirmStop` 一律被拒（`fence-mismatch`）。

**为什么重要** 这是全单最容易被写错的一条：**「过期」不等于「可以卖第二次」**。座位统计数的是 `run_leases WHERE state='active'`，所以对账过程中一旦顺手撤销租约，就等于把同一个座位卖给两张工单——两张单都以为自己独占了那个实例。正确做法是只让窗口过去（`requireLease` 报 `expired`），行继续留 `active`，直到有人拿出退出证明。

### 3.4 取消与完成竞态 ✅

**做法** 派工 → 领取 → **启动确认之前**提交取消 → 提交一份迟到且**换了原生会话**的启动确认 → 再报非确凿退出 → 再报确凿退出 → 重放确凿退出。

**看到什么**

| 步骤 | 结果 |
| --- | --- |
| 取消（run 还 `claimed`） | `stop-requested`、run → `stopping`、工单 → `canceling`、`leaseReleased: false` |
| 迟到的「已启动」（新会话） | `disposition: "diagnostic"`，run 仍 `stopping`、工单仍 `canceling`、租约仍 `active` |
| 同一次尝试的第二份**不同**证明 | `CONFLICT / proof-conflict`，租约不受影响 |
| 租约过期后经对账给出确凿退出 | `released`、释放座位、`occupiedSlots` 归 0 |
| 同一份证据再来一次 | `replayed: true`，还是同一行结论，不再释放 |

**为什么重要** 三条互斥的坏结果被同时挡住了：迟到的 started 把工单拉回 `running`（重启后又开始跑）；同一次尝试的两份不同证明被其中一份采信（可能采信了假的那份）；重放多释放一次座位（两张单抢一个实例）。

**顺带钉住的设计**：`confirmStart` 的 `diagnostic` 分支只写 `run_sessions`，**不动 run 与工单**——「登记了事实」和「改变了状态」是两件事。同一 attempt 上第二份不同的退出证明一律拒绝而不是覆盖：控制面判不了哪份为真，交给人或对账。

### 3.5 `pnpm test:ticket RP-I12` 退出码 0 ✅

票证用例在 `tests/tickets/RP-I12.test.ts`（vitest 批，不碰网络与容器），见 §6。

---

## 4. 另外钉住的两条

### 4.1 `runner-reported` 不是证据 ✅

报 `source: "runner-reported"` 且 `status: "exited"`、`exitCode: 0`，得到的是 **`held` + `source-not-definitive`**，不是抛错，也不释放座位。

**这是刻意的**：runner 说「我认为它退了」没有任何外部观察者。如果这里抛错，调用方会以为「换个参数重试就能过」；返回 `held` 才是准确的话——「我不知道，而且我因此不结账」。结账只认 `native-oci-exit` 与 `supervisor-observed`。

### 4.2 看门狗对真退出容器给出真退出码 ✅

起一个自己 `sh -c 'exit 7'` 退出的容器，让 watchdog 的 `stopAndVerify` 去观察。得到 `proof.source === "supervisor-observed"`、`proof.status === "exited"`、**`proof.exitCode === 7`**。

**为什么不猜 0**：把没看到退出码的容器报成「退出 0」，会在结单时变成「成功完成」——这是这份系统里最贵的一种谎。`settle` 里 `exitCode === null` 一律 `markUnverified("state-unknown")` 并给出 refusal，绝不填默认值。

---

## 5. 过程中被真实 API 纠正的五处

这一节留档，因为它们都是「我以为是 A，实际是 B」，而且 B 更合理：

1. **租约还活着时对账不接手**（`lease-still-live`）。第一版想直接 `reportReconciled` 报退出，被拒。正确顺序是「先 held（或先让租约过期）→ 再由对账接手」：owner 还在说话时轮不到别人替它判。
2. **同一 attempt 不能有第二份不同的退出证明**。第一版先报 `unknown/held` 再报 `exited/143`，被 `proof-conflict` 拦住。held 之后只能走对账通道，不能靠第二次 `confirmStop` 翻案。
3. **迟到的启动确认必须带新会话才走 `diagnostic`**。带同一个 `nativeSessionId` 只会重放成 `running`——那是「同一件事重说一遍」，不是「迟到的另一件事」。
4. **`observedAt` 必须是 ISO 字符串**，传 `Date` 会被 `assertObservedAt` 拒掉。
5. **`jobId` 必须用 `jobIdForAttempt(runId, attempt)` 的形状**（`job.<runId 去横线前 16 位>.<attempt>`）。随手写 `job-<runId>` 会让后续对账报 `job-mismatch`——标签是 supervisor 起的，控制面只能「先记下首报当锚点、之后要求一致」。

另外两处是 OCI 层的硬约束：`profile.image.digest` 要**裸** `sha256:…`（`docker image inspect` 给的 `repo@sha256:…` 得切掉前缀）；`profile.labels` 不许用 `rotaryphone.*` 命名空间（那是 runner 自己的，覆盖它就等于伪造身份）。

---

## 6. 复跑

```bash
# 前置：Docker 在跑、rotaryphone-pg 健康、alpine:3 已拉
cd /path/to/rotaryphone
node --test tests/integration/runner-recovery.spec.ts   # 6 例，约 6 秒
node scripts/test-ticket.mjs RP-I12                     # 票证用例
```

跑完不会留下容器：每个用例在 `finally` 里 `supervisor.stop(jobId)`，watchdog 那个用例还额外先 `docker rm -f` 一次同名容器——上一次若是被强杀留下的，会让「容器由自己新建」这个前提不成立（实测踩到过，`adopted` 变成 true）。

---

## 7. 未覆盖

- **真实 Runner 进程崩溃**：本单用「关闭并重开 Journal 目录」和「watchdog 独立观察」复现了崩溃后的两条判据，没有真的 `kill -9` 一个 `apps/runner` 进程。原因是 `apps/runner/src/main.ts` 的 execute 端口目前仍是 `unsupportedExecute` 占位（RP-I07 的待补项，见 `live-codex.md` §5），起不了完整链路。这一条在 RP-I13（浏览器验收主流程联调）与真实部署演练里补。
- **多 Runner 争抢同一个实例**：`run_leases_one_active` 与 `countActiveLeases` 在单元测试（RP-Q01/Q06）里覆盖，本单只验「单 Runner 重复领取」。
