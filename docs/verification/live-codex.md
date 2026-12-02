# 真实链路验收单 · Codex（RP-I10）

**类型** 联调验收　**状态** 前置阻塞，链路未通　**验收追踪** AT-06、AT-10
**验证时点** 2026-12-02 07:40–07:50 +08:00　**执行者** lead Agent
**被测对象** `apps/runner` 的 Codex 原生链路（`harness/codex/*` + `runtime/*` + 控制面结单管道）

本单回答一个问题：**在这台机器上，一条 Codex 工单能不能真的从发布包走到结单，并且每一步都留下可复查的证据。** 答案是不能：两个前置各自独立地缺失，第三个是已知的代码缺口。下面把「已实测」「阻塞」「未接线」分开写清楚——**没有模拟样例被记为已过**。

---

## 1. 实测环境

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 采集时间 | `2026-12-02T07:47:06+08:00` | `date -Iseconds` |
| Node | `v26.13.1` | `node --version` |
| Codex 可执行文件 | **不存在**。`which codex` 无输出，`$ROTARY_CODEX_BIN` 未设置 | `which codex` |
| Codex 凭据 | **没有**。`~/.codex/auth.json` 不存在，`env \| grep -ci openai` = **0** | `test -f`、`env \| grep -c` |
| `$CODEX_HOME` | 未设置；默认 `~/.codex` 里只有 sqlite 状态文件（`goals_1.sqlite`、`logs_2.sqlite`、`memories_1.sqlite`、`installation_id`），无 `auth.json` | `ls -a` |
| Docker | `29.10.0` | `docker version --format '{{.Server.Version}}'` |
| 数据库 | `rotaryphone-pg` 容器在跑，`pg_isready` → `accepting connections` | `docker exec rotaryphone-pg pg_isready` |
| runner 执行端口 | 仍是 `unsupportedExecute(what)` 占位（`apps/runner/src/main.ts:752`） | `grep` |

> 与本目录下 `p0-codex.md` 的差异：那份单子实测时 `codex-cli 0.172.0` 还在机器上（路径与 SHA-256 都记了），只是缺凭据。**现在连二进制都不在了**。所以本单无法重复 p0 的任何帧级结论，只能引用它、不能声称自己复验过。

---

## 2. 验收脚本的实测结果

脚本 `tests/integration-live/codex.spec.ts`，用 `node --test` 跑（vitest 的 `include` 是 `tests/**/*.test.ts(x)`，收不到 `.spec.ts`，这是有意的：真<｜place▁holder▁no▁195｜>进程的用例不该混进每次提交都跑的那批）。

```
$ node --test tests/integration-live/codex.spec.ts
✔ 前置探测把每一项都查实了，且缺项说得出口 (67.6ms)
✔ 找可执行文件不会去扫整个文件系统 (0.3ms)
﹣ 真 codex app-server：握手拿到 userAgent，版本与二进制自报一致
    # codex-binary: PATH 与 $ROTARY_CODEX_BIN 里都没有 codex；
      p0-codex.md 记录过 codex-cli 0.172.0 但当前已不在机器上
﹣ 真 codex thread：建线程、拿到会话 ID
    # codex-binary: ...（同上）
    # codex-credentials: $CODEX_HOME（~/.codex）下没有 auth.json，
      环境里也没有 OPENAI_API_KEY；p0-codex.md 的 codex doctor 同样是 AUTH_MISSING
﹣ 真取消：SIGTERM 之后 app-server 真的退出，退出码可读
    # codex-binary: ...（同上）
﹣ 整条链路：发布包派发 → 真会话 → 活动与 Git 证据
    # codex-binary: ...（同上）
    # codex-credentials: ...（同上）
ℹ tests 6   ℹ pass 2   ℹ fail 0   ℹ skipped 4
```

**2 通过 / 4 跳过 / 0 失败。** 通过的两条验的是探测逻辑本身（缺项说得出口、不去扫全盘），不是链路；跳过的四条每一条都带着「缺什么」，不是无声的减号。

跳过的用例不会被改名成通过。`skipReason()` 返回的字符串会直接进 `node --test` 的输出，任何人重跑都看到同样的话。

---

## 3. 逐项结论

图例：**✅ 已实测通过**　**⛔ 阻塞（环境缺失）**　**🚧 未接线（代码缺口）**

| 验收项 | 结论 | 依据 |
| --- | --- | --- |
| 从发布包派发（控制面 → 协调器 → runner） | 🚧 | 控制面与协调器已就绪（RP-I04 实测 41 例绿），但 runner 的 `ExecutePort` 是 `unsupportedExecute`，派工能建出 run，跑不起来 |
| 真实 thread / turn | ⛔ | 无二进制、无凭据。脚本已写好，接线条件一到即可实跑 |
| 读取活动与 Git 证据 | 🚧 | 活动上报（RP-R03/R04）与候选封存（RP-G08/R05）都有票证覆盖，但需要真 run 才会产生 |
| 单独测试取消 | ⛔ | 取消链路需要真进程，见上 |
| 通过门与签署 | ✅（逻辑） | RP-V07/V08/U32 票证覆盖；未在真链路上走查 |
| 记录版本、模型、会话 ID、候选 SHA、停止证据 | 🚧 | 五个字段的落库路径都在（`run_sessions`、`closure_reports`、`run_exit_proofs`），缺的是真数据 |

**没有任何一项可以记成「已通过」。** 逻辑层的通过一律注明是票证覆盖，不是链路实测。

---

## 4. 三个前置，各自缺什么、怎么补

### 4.1 没有 Codex 二进制

补：`npm i -g @openai/codex`，或从 `p0-codex.md` 记的来源重新下载 0.172.0（SHA-256 `ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d`）。装好后 `which codex` 能解析到，或者用 `ROTARY_CODEX_BIN` 钉死路径（脚本优先读它）。

**不要**把二进制塞进 `node_modules` 再依赖它——`find` 全盘找过一次，一分多钟，且给出的答案不比 `which` 可靠。

### 4.2 没有凭据

补：`codex login`，或在受支持的 auth 环境变量里放 API key。判断口径写死在脚本里：`OPENAI_API_KEY` 非空 **或** `$CODEX_HOME/auth.json` 存在。

⚠️ **凭据缺失不会让一轮快速失败。** `p0-codex.md` §4.2 实测：`turn/start` 之后服务端推 `Reconnecting... 2/5`、`5/5`，然后**150 秒内既没有 `turn/completed` 也没有新 error**。所以 runner 自带超时不是优化，是必需品——没有它，一个缺凭据的工单会永久占住 `running` 并吃着一个租约。

### 4.3 runner 的 execute 端口未接线

`apps/runner/src/main.ts:752`：

```ts
export function unsupportedExecute(what: string): ExecutePort {
```

这是 RP-I07 明确留下的待补项（见 `done/RP-I07`）。补它需要把 `executeSession`（`apps/runner/src/runtime/execute-session.ts`）接上真容器与真 `buildAdapter`，属于 RP-I11 或专门的执行器联调单。**在这条接线完成之前，即使 4.1 和 4.2 都补齐，整条链路仍然跑不通**——脚本最后一条用例的跳过理由把这一点写进去了。

---

## 5. 复跑方法

```bash
cd /path/to/rotaryphone
node --test tests/integration-live/codex.spec.ts
```

前置齐备后，四条跳过的用例会自动开始执行，不需要改脚本。届时要把新的实测值（版本、userAgent、会话 ID、候选 SHA、退出码与来源）追加到本单的 §1 与 §3，并把对应行从 🚧/⛔ 改成 ✅——**按实测结果改，不是按期望改**。

---

## 6. 对后续工单的要求

1. **执行器接线（I11/执行器单）完成后，本单必须重跑**，并把结果写进本文件，不能只在完成单里说「已通过」。
2. **任何「模拟样例」都不得回填到本单**：`tests/tickets/RP-I10.test.ts` 验的是探测函数与文档口径，它绿不等于链路通。
3. **超时兜底不可省**（§4.2）。缺凭据时没有终态事件，只有超时能救回一个卡住的 run。
4. **隔离以容器边界为准**，不依赖 Codex 自带沙箱（`p0-codex.md` §4.1：本机 bubblewrap 起不来，userns 拿不到权限）。
