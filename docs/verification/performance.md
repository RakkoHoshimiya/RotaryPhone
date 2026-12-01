# 性能与事件可见性 · RP-O04 实测单

**采集时间** 2026-12-02T16:56 +08:00　**执行者** alice@example.test（项目 owner）
**被测对象** `apps/api`（真 Fastify + 真 PG）、`apps/web` 消费的两个读侧接口、项目事件流

本单要证明三件事：读侧在 1000 条工单的库上 **P95 ≤ 1s**；一条命令产生的事件 **3s 内**在订阅端出现；周期报告「该写 → 真落库」的延迟 **≤ 30s**。三个数都是工单写定的目标值，判据在 `tests/performance/measure.ts` 的 `TARGETS` 里，一处改全局改。

数字必须能被别人重跑出来，所以测量脚本同时记录**环境**（CPU、内存、Node、数据库版本）与**数据集指纹**（种子 → 1000 条工单的摘要）。两次压的不是同一批数据，P95 就没有可比性。

---

## 1 实测环境

| 项 | 值 | 采集方式 |
| --- | --- | --- |
| Node | v26.13.1 | `process.version` |
| 平台 | linux x64 | `process.platform` + `process.arch` |
| CPU | 4 核 | `os.cpus().length` |
| 内存 | 214 MB | `os.totalmem()` |
| 数据库 | PostgreSQL 18.7（Debian 18.7-1.pgdg13+5） | `SELECT version()` |
| 并发 | 20 个 reader × 25 轮 = 500 样本 | 测量参数 |
| 迁移 | `infra/migrations/` 全 39 份，按 `-- depends-on` 拓扑排序 | `readMigrations` |
| 网络 | 同机回环（API 与压测进程同一台） | — |

**关于网络**：本次 API 与压测进程都在同一台机器上，走回环。真实部署里浏览器到 API 隔着网络，P95 会更大——所以这一节的数字是**下界**，不是承诺值。要拿到带网络的数字，把 `baseUrl` 指向真实部署即可，脚本本身不用改。

**关于内存**：214 MB 是容器的限额，不是物理内存。读侧在同机回环下的瓶颈是 CPU，不是内存。

---

## 2 脚本实测输出

### 2.1 读侧（seed=1000，20 并发 × 25 轮）

```
seed 1000 orders ...
seed elapsed ms: 6964 digest: abc0dee420143c0e72c08a7088381b30423ab43de60aa6acb4ebdcd1079326d5
api at http://127.0.0.1:39029
reads overall: {"count":500,"p50":31.82,"p95":69.81,"max":154.25,"mean":35.28,"failures":0}
  features:    {"count":130,"p50":28.3,"p95":94.11,"max":151.09,"mean":33.83,"failures":0}
  workOrders:  {"count":120,"p50":31.82,"p95":66.28,"max":77.02,"mean":34.8,"failures":0}
  orderDetail: {"count":250,"p50":34.05,"p95":66.88,"max":154.25,"mean":36.27,"failures":0}
verdict: {"metric":"API P95","actual":69.81,"target":1000,"unit":"ms","ok":true}
```

| 读法 | 样本 | P50 | P95 | max | 均值 |
| --- | --- | --- | --- | --- | --- |
| 功能列表 `?limit=50` | 130 | 28.30 | 94.11 | 151.09 | 33.83 |
| 工单列表 `?limit=50` | 120 | 31.82 | 66.28 | 77.02 | 34.80 |
| 工单详情（投影） | 250 | 34.05 | 66.88 | 154.25 | 36.27 |
| **合计** | **500** | **31.82** | **69.81** | **154.25** | **35.28** |

**结论：P95 = 69.81ms，是 1s 目标的 7%。** 0 失败。

功能列表的 P95（94.11ms）明显高于工单列表（66.28ms），这符合预期：功能列表要带 owner / milestone / 未结工单数这类聚合，而工单列表是纯行扫描。两者都远在界内。

### 2.2 事件可见性

```
event: {"ok":true,"ms":2009.15,"type":"work_order.draft_updated","seq":"1021","detail":null}
```

命令返回 → 订阅端读到那条事件：**2009ms**，目标 3s，达标。

**这个 2009ms 不是网络的延迟，是轮询周期。** `runEventStream` 的 `pollIntervalMs` 默认 `DEFAULT_RETRY_HINT_MS = 2_000`（见 `apps/api/src/events/sse.ts:53`），所以最坏情况就是「刚写完就赶上这一轮刚过去」，等满一个周期。2009ms 正好落在这个周期的尾部，说明链路本身几乎不花时间。

> 要更快就把 `DEFAULT_RETRY_HINT_MS` 调小，代价是空轮询变多。工单承诺的是 3s，2s 的轮询留了 1s 的余量，是合适的默认值。

### 2.3 周期报告落库延迟

这一项用**真实挂钟**测，周期取 30s（五分钟周期的等比缩小），跑完约 35 秒：

```
写第 0 格（此刻）...
等到第 1 格应写时刻 +3s ...
reportLag: {"samples":[
  {"kind":"report","ms":5,"status":0,"at":"2026-12-02T08:55:51.003Z"},
  {"kind":"report","ms":3001,"status":0,"at":"2026-12-02T08:56:23.999Z"}
],"summary":{"count":2,"p50":5,"p95":3001,"max":3001,"mean":1503,"failures":0},
"verdict":{"metric":"周期报告落库延迟","actual":3001,"target":30000,"unit":"ms","ok":true},
"anchor":"2026-12-02T08:55:50.998Z","detail":null}
```

| 周期槽 | 应写时刻 | 实际落库 | 延迟 |
| --- | --- | --- | --- |
| `@p0` | `08:55:50.998`（锚点） | `08:55:51.003` | **5ms** |
| `@p1` | `08:56:20.998`（锚点 + 30s） | `08:56:23.999` | **3001ms** |

**3001ms 是我故意拖的。** 脚本里先 `setTimeout` 到「应写时刻 + 3s」再写第 1 格，测量器报出的正是 3.0 秒——证明它量的是「该写 → 真落库」，不是别的什么。

对照 `@p0` 的 5ms：准时写的报告，延迟就是一次事务的开销。**两项在同一次运行里同时出现，说明测量器既能抓到 5ms 也能抓到 3s，不是一个恒返回 0 的空壳。**

---

## 3 三个指标怎么算的

数字可信的前提是算法本身站得住。三处关键决定：

### 3.1 分位点用最近秩法，不插值

```ts
const rank = Math.ceil(fraction * sorted.length);
return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
```

线性插值出来的「P95」在 500 个样本上是第 475 与第 476 个样本的平均值——**这个数字没有任何一次实际请求对应**。读报告的人拿它当最坏情况，而它其实不存在。最近秩法给出的是真的发生过的那一次。

代价：500 个样本的 P95 取第 475 个，第 476–500 个（最高的 5%）不进这个数。所以 `summary` 里同时给 `max`，超标时能立刻看到最坏那一次。

### 3.2 超时与失败不剔除

`timed()` 的 catch 分支记 `status: -1`，样本照留：

```ts
} catch {
  return { kind, ms: performance.now() - started, status: -1, at };
}
```

剔掉失败样本，P95 会变好看——而失败恰恰是最慢的那些请求。**一次 500 就是一次页面打不开**，所以达标的判据是「P95 在界内」**且**「failures === 0」：

```ts
const ok = summary.count >= minimumSamples && summary.p95 <= target && summary.failures === 0;
```

`tests/tickets/RP-O04.test.ts` 的 A 组专门钉住这一点：19 个 10ms + 1 个 9000ms 超时，最近秩法下 P95 仍是 10ms，但 `failures === 1` 会直接否决。

### 3.3 报告延迟的基准是「应写时刻」，不是 `generated_at`

```
延迟 = recorded_at - (anchor + n × interval)
```

用 `generated_at` 当基准会得到一个永远很小、也永远没意义的数字——报告是进程自己决定什么时候写的，它当然会在"刚想起来"的那一刻生成。要问的是「第 n 个周期该写了，实际晚多久才写进去」，晚了多久，页面上就显示了多久的旧进度。

锚点由调用方给；没给就从**周期序号最小的那份**报告反推（`deriveAnchor`）。用最早那份而不是最新那份，因为越晚的报告越可能已经晚了，会把整条时间轴往后挪。

里程碑槽 `@m<n>` 不计入延迟：它没有「该写」时刻，只有「发生了就写」。

---

## 4 数据集：同一颗种子，同一批工单

`tests/performance/seed.ts` 的 `planSeed()` 是纯函数：`(seed, count, features) → SeedPlan`。同一个 `seed=1000` 永远吐出同一批标题、目标、范围、类型、归属。

```
seed 1000 orders ...  digest: abc0dee420143c0e72c08a7088381b30423ab43de60aa6acb4ebdcd1079326d5
seed elapsed ms: 6964
```

| 项 | 值 |
| --- | --- |
| 条数 | 1000 条工单 / 20 个功能 |
| 类型分布 | design 250 / development 250 / test 250 / acceptance 250 |
| 人工单 | 50 条（每 20 条一个，`mode: "manual"`） |
| 编号 | `WO-001` … `WO-1000` 连续 |
| 指纹 | `abc0dee420143c0e72c08a7088381b30423ab43de60aa6acb4ebdcd1079326d5` |
| 造数耗时 | 6964ms（走产品入口 `createProject`→`createFeature`→`createWorkOrder`，不是裸 SQL） |

指纹**不含 id 与时间**（也不含 ownerId）：同样的内容换个主人写库，指纹不变。这是"同一批数据"的判据——`RP-O04.test.ts` 的 D 组钉住：同种子同指纹、换种子换指纹、改一个标题就换指纹、20 条种子下人工单正好 1 条。

造数走产品入口而不是裸 `INSERT`，是为了让压的这 1000 条工单**形状与真实工单一模一样**（版本号、状态机、事件都真的走了一遍）。裸 SQL 造出来的行可能缺字段，压出来的数字不能代表真实负载。

`seedProject()` 返回后立刻 `verifySeed()` 复核条数、编号连续性、类型分布——造数静默少 200 条会让 P95 好看而无人发现。

---

## 5 复现

```bash
cd code

# 票证侧：判据 + 造数 + 真 API 上的小规模测量（28 例，约 9 秒）
node scripts/test-ticket.mjs RP-O04

# 完整体验：seed=1000 + 20 并发 × 25 轮 + 事件 + 报告延迟
node --experimental-strip-types /tmp/perf_run.mjs
node --experimental-strip-types /tmp/perf_lag.mjs
```

前置：`ROTARYPHONE_DATABASE_URL` 指向一台可用的 PG（默认 `postgres://rotary:rotary@127.0.0.1:55433/rotaryphone`）。脚本自己建 `rp_o04_bench_<pid>` schema、跑完全部迁移、结束时 `DROP SCHEMA ... CASCADE`。

**为什么用裸 node 而不是 vitest 跑完整规模**：`seedProject(1000)` 约 7 秒，读侧 500 样本约 4 秒，加上建库迁移，单次 15 秒上下。vitest 的默认超时与并行度会把这种规模压出假红（历史上 `RP-O02`/`RP-V08` 都吃过这个亏）。票证测试只跑小规模（20 工单、48 样本），完整规模留给脚本。

---

## 6 代码结构

| 文件 | 职责 |
| --- | --- |
| `code/tests/performance/seed.ts` | `planSeed` 纯函数（种子 → 计划）+ `seedProject` 走产品入口写库 + `verifySeed` 复核 |
| `code/tests/performance/measure.ts` | `percentile`/`summarise`/`judge` 判据 + 三个测量器 + `readEnvironment`/`formatReport` |
| `code/tests/tickets/RP-O04.test.ts` | 八组 28 例：判据纯函数、应写时刻、事件帧、可重放造数、真 API 读侧、真 API 事件、真库报告延迟、报告摘要 |

**「造什么」与「怎么造」分开**（`planSeed` vs `seedProject`）的理由：计划可以在不碰数据库的情况下逐格验（D 组就是这么做的），而写库那一层只需要验一次「计划真的变成了行」（`verifySeed`）。

---

## 7 未覆盖与已知边界

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 带真实网络的 P95 | 未测 | 本次走回环，数字是下界。真实部署下的数字要把 `baseUrl` 指向部署地址重跑。 |
| 浏览器侧的端到端延迟 | 未测 | 本单量的是 API 与事件流。浏览器从收到事件到画出像素的延迟属于 RP-I13 的范围。 |
| 写侧并发 | 未测 | 只压了读。派工、上报、审核这些写路径的并发行为由各工单自己的用例覆盖。 |
| 五分钟周期的真实等待 | 未测 | 报告延迟用 30s 周期等比缩小。五分钟周期的代码路径完全相同（都是 `anchor + n × interval`），差的是等待时间。 |
| 1000 条以上的规模 | 未测 | 工单写的是 seed=1000。更大规模需要重跑并观察索引行为。 |
| 长时间稳定性 | 未测 | 单次采样，不是 soak test。内存泄漏、连接池耗尽这类问题需要跑几小时才看得见。 |
| CPU 打满时的表现 | 未测 | 本机 4 核、214MB，读侧没把 CPU 打满。压力更大时 P95 会上升，上升多少取决于队列深度。 |

**超标时保留原始结果**：`MeasurementReport` 带完整的 `samples` 数组，每项有 `ms`/`status`/`at`。超标时报告不是一句「超标了」，而是能逐条翻到哪一次慢、慢了多久、当时是什么状态码。
