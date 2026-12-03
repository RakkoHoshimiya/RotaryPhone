# RotaryPhone

> 用一台老式转盘电话，拨给不同的 AI Agent。
> 人看项目进展和功能方案，Agent 看任务包和工单。每次领取、执行和交付，都在同一张工单上留下记录。

RotaryPhone 是一台「给 AI 打电话」的交换台，也是一套把 AI Agent 接入软件交付流程的控制面。

发起协作时，人先选好线路，确认这次要做什么、需要哪些上下文、按什么标准验收；线路另一头，是一个等着领取工单的 AI Agent。聊天里一句话就能发出去，转盘得一格一格地拨——**拨号是一次确认**。慢下来的那几秒，留给人做决定。

---

## 为什么需要它

让 Agent 写代码不难，难的是回答这几个问题：

- 它这次到底被授权做什么？上下文从哪个提交开始？
- 它说「做完了」，凭什么信？
- 它中途崩了、容器没了、网络断了，那条正在跑的工单算谁的？
- 三个月后回头看，这个功能是谁批的、按哪一版方案做的、依据哪次测试签的字？

聊天窗口里这些都没有答案。RotaryPhone 的做法是：**把 Agent 的每一次执行当成一次有据可查的工单**，从需求评审到签署验收，每一步都落在可追溯的记录上。

---

## 一通电话如何完成

```mermaid
flowchart TD
    R[需求分析与评审] --> F[功能实施方案]
    F --> P[排期和任务包]
    P --> A[协调者按规则派工]
    A --> H[Codex 或 DeepSeek Harness]
    H --> U[定时回报与交付证据]
    U --> V[独立测试和人工验收]
    V --> D[验收报告与功能归档]
```

1. **人**查看项目进展、功能方案和待办，选定下一张工单以及负责它的 Agent；
2. 人**拨号确认**，把任务包和上下文交给选定的 Agent；
3. **Agent 领取工单**，执行期间按周期回写进展，完成后留下工作摘要、修改文件和交付证据；
4. 人**查看回写**，验收交付、调整方案，或拨出下一通电话。

每条线路对应一个可选的 Agent，每张工单是一通有明确目的的电话。工单上的进展、状态和证据是双方共用的记录，项目进度也随工单状态更新。

---

## 架构

```
            ┌────────────────────────────  浏览器  ────────────────────────────┐
            │                                                                   │
   :80 ─────┤  proxy (nginx)  ── 308 ────────────────────────────────────┐      │
   :443 ────┤      │                                                     │      │
            │      ├── /api/ ........................... api:8080        │      │
            │      ├── /api/v1/projects/*/events ...... api:8080 (SSE)   │      │
            │      └── /* ............................. web:8080         │      │
            └──────┼──────────────────────────────────────────────────────┼──────┘
                   │  network: edge（唯一对外暴露的网段）
      ┌────────────┼──────────────────────────────────────────────────────┘
      │   ┌────────┴─────┐        ┌──────────────┐        ┌───────────────┐
      └───┤     api      ├────────┤ coordinator  ├────────┤    runner     │
          │ edge + back  │        │  back only   │        │  back only    │
          └──────┬───────┘        └──────┬───────┘        └───────┬───────┘
                 │                       │                        │
                 └──────────────┬────────┘                  docker.sock
                                │                                  │
                        ┌───────┴────────┐                 job containers
                        │   db (18.x)    │             （无 socket、无外网）
                        │   back only    │
                        └────────────────┘
```

`back` 网段声明为 `internal: true`，所以它上面的容器没有默认网关。这就是「数据库躲在防火墙后面」和「即使防火墙配错了，数据库也无法从公网够到」的区别。

### 四个进程，各自只做一件事

| 进程 | 职责 | 不该做的事 |
| --- | --- | --- |
| **api** | 唯一的 HTTP 门面：项目面、调度面、证据面三组路由共用 `/api/v1`。写库、发事件、算投影 | 不执行工作负载，不碰容器 |
| **coordinator** | 按规则派工、重算预测、扫描过期租约 | 不持有 HTTP 会话，不接触浏览器 |
| **runner** | 唯一拥有容器运行时的进程。领取运行、起容器、收事件、上报、收尾结单 | 不直接改业务状态，一切经 api 记录 |
| **web** | React 单页应用：项目概况、功能、排期、看板、工单详情、验收与签署 | 不缓存真实状态，只读投影 |

`api` 是唯一同时挂在 `edge` 与 `back` 上的服务——它是唯一需要跨这两张网的进程。`runner` 是唯一挂载 `docker.sock` 的服务，它启动的**作业容器拿不到 socket，也拿不到外网**（见 `infra/runner/job-profile.json`）。

### 分层

```
apps/web      React 19 + react-router 7 + react-query：页面与交互
apps/api      Fastify 5：HTTP 门面、鉴权、命令收据、事件流、后台作业
apps/runner   Node：OCI 容器编排、Harness 适配器、工作区与制品、结单
apps/coordinator  纯函数式派工决策循环（无数据库、无 HTTP、无时钟依赖）
packages/contracts 跨进程共享的 schema、枚举、错误码、规范化事件
packages/domain    纯业务规则：工单状态机、排期、路径核对
infra         迁移、compose、proxy、备份脚本、告警
tests         票证回归、集成演练、浏览器端到端、性能测量
```

规模：TypeScript 约 **10.7 万行**（api 5.1 万 / web 3.0 万 / runner 2.0 万 / contracts+domain 5 千），39 份数据库迁移，**152 张工单的回归用例**。

---

## 核心设计

### 1. 工单是有状态的，而且状态机在领域层

```ts
WORK_ORDER_STATES = [
  "draft", "ready", "queued", "running", "waiting_input",
  "canceling", "review", "blocked", "failed", "done", "canceled",
]
```

状态转移写在 `packages/domain/src/work-orders/transitions.ts`，**纯函数，无数据库、无时钟、无副作用**——调用方负责加锁与持久化。这样「谁能从哪儿走到哪儿」可以在毫秒级被穷举测试，而不是靠读一遍 service 猜。

一个关键的分离：**「声称完工」与「确认完工」是两件事**。Agent 上报 `submit` 只是把工单推进到 `review`，真正的 `approve` 只能由人做出。

### 2. 派工靠租约，不靠心跳猜

协调者派工时发一张**有期限的租约**（`run_leases`，默认 60 秒），runner 必须持租约 + fence 令牌才能写任何东西。丢了租约就立刻停手——连「失败」都不写，只留一条 `abandoned` 给对账。

过期租约**不会被撤销**，只让时间窗过去。因为「撤销」意味着这个座位可以被卖第二次，而那个还在跑的容器并不知道自己已经不被承认了。

崩溃恢复走对账（`run_reconciliations`）：进程状态未知的运行标记为 `held`，**业务状态一概不动**，等人来决定。

### 3. 结单不自己作证

Agent 的「我完成了」要变成一条结单记录（`closure_reports`），必须凑齐：

- **退出证明**来自容器运行时（`run_exit_proofs`），不是 Agent 自己说的；
- **改动路径**来自受信 Git 的观测，不是 Agent 声明的清单；
- **制品哈希**与库里登记的一致，不是上传时声称的。

报告里的每个字段都能追到外部来源。报告自己不给自己背书。

### 4. 验证是可重放的，不是一次性的

独立测试（`run_validation_runs`）按绑定的候选提交重跑，断言以 `ASSERT <id> <passed|failed|missing>` 的行为输出，判定顺序是**固定的**：

> 拒绝 → 超时 → 无退出码 → 非零退出 → 必选断言缺失 → 断言失败 → 通过

超时排在退出码之前是有意的：被杀掉的进程退出码常是 137，那既可能是 OOM 也可能是超时，直接判「失败」会掩盖另一种。

### 5. 签署绑 SHA，不绑「最新」

验收签署记录 `{candidateSha, evidenceHash, revision}` 三元组。候选变了，签字就失效——不存在「批的是 A 版本，签的是 B 版本」这种事故。撤销是**另建一条记录**而不是 UPDATE，因为签名要活过撤销，历史必须能被重新读出。

必选验收标准只要有一项没有与候选一致的通过证据，**「通过」这个选项在界面上就是灰的**，服务端也会再拒一次。

### 6. 事件先落库，页面后看见

所有状态变化写 `project_events` 并带单调递增的 `seq`。SSE 只是这条日志的尾巴，不是真相来源——页面断线重连后按游标补读，不会因为漏了一帧就永远停在旧状态。

---

## 主要功能

### 项目与权限
- 项目、成员、角色（owner / admin / author / viewer），权限按角色判定并在服务端复检；
- 身份两种：人用 JWT（算法不得降级、issuer/audience 双钉住），服务用 `Service <id>.<secret>` 常量时间比对；
- **两条凭据路径完全分离**，人令牌不能冒充服务，反之亦然。

### 需求与文档
- 需求、实施方案、验收报告三类文档，每次修改是新修订（只追加，数据库触发器禁止 UPDATE 历史）；
- 提交评审 → 批准 / 退回，批准后的修订才能进入下一步；
- 需求里的验收标准（`AC-xxx`）由触发器自动索引成结构化数据，后续验收直接对照。

### 工单与任务包
- 工单有目标、范围、交付物、验收标准、依赖、执行实例选择；
- 任务包把若干工单打包发布，发布前置检查文档是否已批准、验证配置是否覆盖全部验收断言；
- 工单的**正文是算出来的投影**（任务 + 当前进度 + 结单记录），不是一段被反复追加的文本。

### 排期与调度
- 里程碑、功能、工单三层排期，日历与缓冲；
- 预测会重算，但输入没变时结果不变（靠 `input_hash` + `as_of_bucket` 幂等）；
- 派工按依赖顺序与槽位上限，用 `FOR UPDATE SKIP LOCKED` 抢占。

### 原生 Harness
- 直接对接 **Codex App Server** 与 **DeepSeek Harness ACP**，平台只维护对接、工单和证据，不重造 Agent 运行时；
- 两种 Harness 的事件被规范化成同一套 `NormalizedEvent`，上层不必分辨来源；
- 能力探测（probe）决定哪些选项可用，缺能力时降级为诊断而不是伪装成功。

### 工作区与制品
- 每次运行一个独立工作区，基线提交固定，克隆后校验；
- 作业容器：无 docker socket、无外网、只挂自己的目录、有 TTL 看门狗；
- 制品按 SHA-256 落库，跨项目引用被拒。

### 进度回写与结单
- 每五分钟一个周期槽（`runId@p0`、`runId@p1`…），槽键由运行与周期决定，重复上报是回放而不是覆盖；
- 进度历史追加，当前指针单独投影；
- 结单记录包含退出码、来源、改动路径、制品、实现摘要、未结问题。

### 验证与验收
- 候选提交要能在受信目录里被**重建**出来才算验证过；
- 独立测试在隔离工作区跑，跑完再查一次 HEAD，变了就强制判 `refused`；
- 验收草稿把需求标准、验证记录、人工证据汇总成一份可读报告；
- 集成请求要等执行者回执 `confirmed` 才算数，收据延迟时状态是 `unknown` 而不是「失败」或「成功」。

### Web 界面
项目概况 / 功能列表与详情 / 排期 / 工单看板 / 工单详情 / 验收与签署 / 集成动作 / 人工任务三步 / 文档阅读器。台式座机、转盘、听筒、交换台指示灯的交互线索被用在选择、确认与状态反馈上。

---

## 快速开始

### 环境要求

| 依赖 | 版本 |
| --- | --- |
| Node.js | ≥ 22（开发与验证在 26.x 上跑过） |
| pnpm | 12.21.0（`packageManager` 字段已固定） |
| PostgreSQL | 18.x |
| Docker | 29.x（runner 的作业容器与集成演练需要） |

### 安装与类型检查

```bash
pnpm install
pnpm typecheck     # tsc -p tsconfig.base.json --noEmit
```

### 起一个数据库

```bash
docker run -d --name rotaryphone-pg \
  -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone \
  --shm-size=1g -p 55433:5432 postgres:18
```

`--shm-size=1g` 不是可选项：迁移器会并行建表，PostgreSQL 默认 64MB 的 `/dev/shm` 会报 `could not resize shared memory segment`。

连接串默认 `postgres://rotary:rotary@127.0.0.1:55433/rotaryphone`，可用 `ROTARYPHONE_DATABASE_URL` 覆盖。

### 跑测试

```bash
pnpm test                                  # 全量回归
pnpm test:ticket RP-F05                    # 单张工单的用例
node node_modules/vitest/vitest.mjs run tests/e2e/feat-042.spec.ts   # 浏览器端到端
```

数据库里的测试 schema 会一直攒着。攒多了 `information_schema` 之类的跨库视图会变慢，让别人的断言莫名超时——所以提供了清理脚本：

```bash
node scripts/clean-test-databases.mjs --dry-run   # 先看会删什么
node scripts/clean-test-databases.mjs             # 真删
```

### 起服务

```bash
# API（迁移在 listen 之前自动跑）
node apps/api/src/main.ts

# 前端
cd apps/web && ./node_modules/.bin/vite dev

# 协调者
node apps/coordinator/src/main.ts

# runner
node apps/runner/src/main.ts
```

关键环境变量（完整清单见 `apps/api/src/main.ts` 的 `readApiSettings`）：

| 变量 | 作用 |
| --- | --- |
| `ROTARYPHONE_DATABASE_URL` | 数据库连接串 |
| `ROTARYPHONE_OIDC_ISSUER` / `_AUDIENCE` / `_HS256_SECRET` | 人的 JWT 校验配置 |
| `ROTARYPHONE_RUNNER_SECRET` / `_COORDINATOR_SECRET` | 服务凭据 |
| `ROTARYPHONE_ARTIFACT_ROOT` | 制品存储根目录 |
| `ROTARYPHONE_BACKUP_ROOT` | 备份根目录 |
| `ROTARYPHONE_JOB_RECOMPUTE` / `_SWEEP` / `_DISPATCH` | 三个后台作业的开关 |

### 部署

单机拓扑用 `infra/compose.yml`，六个服务、两张网、一个对外入口。deploy 前的约定写在 `infra/deploy.md` 里，包括**为什么每个镜像都按 digest 固定**（tag 是第三方维护的可变指针，digest 不是）。

备份与恢复：

```bash
infra/backup/create-backup.sh create      # 建一份带 BACKUP.READY 的备份
infra/backup/create-backup.sh verify DIR  # 校验
infra/backup/restore-backup.sh restore BACKUP_DIR TARGET_DIR
```

规则很硬：**没有 `BACKUP.READY` 的目录不是备份**；制品清单与 `pg_dump` 必须出自同一个快照；新备份成功之前不动旧备份。

---

## 质量

- **152 张工单，每张都有回归用例**，全量 5669 个测试；
- 数据库相关用例跑真实 PostgreSQL + 真实迁移，不用 mock；
- 集成演练（`tests/integration/runner-recovery.spec.ts`）起真容器、真 API、真库，验证「容器被杀之后系统怎么对账」；
- 浏览器端到端（`tests/e2e/feat-042.spec.ts`）用裸 CDP 驱动 Chromium，从需求评审一路走到签署，全程截图级断言；
- 性能基线（`tests/performance/`）：1000 张工单、20 并发读，API P95 实测 **69.81ms**（目标 ≤1s）。

验证记录在 `docs/verification/`：

| 文档 | 内容 |
| --- | --- |
| `p0-runner-host.md` | runner 宿主的隔离边界实测 |
| `p0-codex.md` / `live-codex.md` | Codex App Server 协议与凭据情况 |
| `p0-deepseek.md` / `live-deepseek.md` | DeepSeek Harness ACP 接入实测 |
| `runner-recovery.md` | 故障演练：容器被杀、租约过期、重新对账 |
| `feat-042.md` | 浏览器端到端：从需求到签署的完整证据链 |
| `performance.md` | 性能与事件可见性测量 |
| `pilot-acceptance.md` | 试点验收报告（12 条验收矩阵逐项证据） |

---

## 目录

```
apps/
  api/          HTTP 门面：routes、dispatch、reporting、quality、ops
  web/          React 页面：projects、features、work-orders、quality
  runner/       容器编排、harness 适配器、工作区、结单
  coordinator/  派工决策循环（纯函数）
packages/
  contracts/    跨进程 schema、枚举、错误码
  domain/       工单状态机、排期、路径规则
infra/
  migrations/   39 份有序迁移（依赖由 --depends-on 决定，不是文件号）
  compose.yml   单机部署拓扑
  backup/       建备份、校验、恢复
  ops/          告警规则、备份定时器
  runner/       作业容器 profile
tests/
  tickets/      152 份工单回归
  integration/  故障演练
  integration-live/ 真 Harness 联调
  e2e/          浏览器端到端
  performance/  性能测量
docs/verification/  验证报告
scripts/        测试入口与库清理
```

---

## 交互语言

台式座机、转盘、听筒、交换台的指示灯，都是这套界面的交互线索。转盘用来选择和确认，听筒里是这次任务的上下文与进展，线路灯亮起表示协作正在进行。声音与灯光只在需要反馈时出现。

旧设备的手感配上新的协作方式，让「给 AI 打电话」这件事具体，也有一点仪式感。

---

## 许可

本仓库为项目源码归档。第三方参考项目的许可与来源见各自目录说明。
