# P0 验证单 · Codex 原生接口（RP-O06）

**类型** 实施前验证　**状态** 已实测，含阻塞项　**验收追踪** AT-06、AT-10
**验证时点** 2026-11-30 14:00–14:20 +08:00　**执行者** lead Agent
**实测对象** `codex-cli 0.172.0`（npm `@openai/codex@0.172.0`，linux-x64 musl 静态二进制）

本单回答一个问题：**runner 驱动 Codex 时，能不能真正建立线程、跑一轮、打断、跨进程恢复，并且知道每一步的边界在哪。** 下面每条结论都来自实际进程与真实 JSONL 帧，不是对协议文档的转述。本机**没有任何 Codex 凭据**，因此「模型侧的质量、并发、配额、限流」这一整块只能记录为阻塞，不能填成已通过。

---

## 1. 实测环境与版本

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 宿主 | `ops`（占位用户名，真实宿主名已脱敏），Linux 6.8.0-151-generic，x86_64，Ubuntu 24.4.0 (noble) | `uname -a`、`codex doctor` |
| CLI 版本 | `codex-cli 0.172.0` | `codex --version` |
| 包版本 | `@openai/codex@0.172.0`，二进制为 musl 静态链接 | `node -p require(...).version` |
| 可执行文件 | 321244472 字节 | `ls -l .../vendor/x86_64-unknown-linux-musl/bin/codex` |
| **可执行文件 SHA-256** | `ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d` | `sha256sum` |
| 协议 schema | 39 个文件，v2 definitions 716 条，v1 definitions 83 条 | `codex app-server generate-json-schema --out schema` |
| `codexHome` | `~/.codex` | `initialize` 响应字段 |
| userAgent 回显 | `rotaryphone/0.172.0 (Ubuntu 24.4.0; x86_64) dumb (rotaryphone; 0.1.0)` | `initialize` 响应字段 |
| 凭据 | **无**。`codex doctor` → `✗ auth no Codex credentials were found` | `codex doctor`、`env \| grep -c OPENAI` = 0 |
| 网络可达性 | `✗ reachability one or more required provider endpoints are unreachable over HTTP`；`⚠ websocket Responses WebSocket timed out` | `codex doctor` |
| 终端 | `TERM=dumb`（本机非交互采集） | `codex doctor` |

### 1.1 最小握手日志与哈希

最小握手 = 启动 `codex app-server` → 发 `initialize` → 发 `initialized` 通知 → 立即 SIGKILL，只保留三行输出。

```
{"id":1,"result":{"userAgent":"rotaryphone/0.172.0 (Ubuntu 24.4.0; x86_64) dumb (rotaryphone; 0.1.0)","codexHome":"~/.codex","platformFamily":"unix","platformOs":"linux"}}
{"method":"configWarning","params":{"summary":"Codex's Linux sandbox uses bubblewrap and needs access to create user namespaces.","details":null},"emittedAtMs":1796019386971}
{"method":"remoteControl/status/changed","params":{"status":"disabled","serverName":"ops","installationId":"3be1e746-e78c-4d0f-925f-9567a9bd4eb8","environmentId":null},"emittedAtMs":1796019386971}
```

| 项 | 值 |
| --- | --- |
| 最小握手日志 SHA-256 | `6efd2dc1b41b27da6c1b14bafa4acb82e2334af61604b0cd771d954957ea690b`（3 行） |
| 说明 | 第 2、3 行是**服务端主动推送的通知**，出现在 `initialize` 响应之后、任何客户端请求之前。runner 的读循环必须先容纳未知/无关通知再谈其它 |

> `emittedAtMs` 与 `installationId` 每次启动都不同，所以**日志哈希只能在同一次采集内比对**，不能作为跨运行的回归基线。真正稳定的基线是「`initialize` 响应中除 `codexHome` 外的字段集合」。

---

## 2. 能力矩阵

图例：**✅ 已实测可用**　**⚠️ 可用但行为与预期不符**　**⛔ 不可用（环境/凭据阻塞）**　**🚫 协议未提供**

| 能力 | 结论 | 证据 |
| --- | --- | --- |
| 启动与 stdio JSONL 传输 | ✅ | `codex app-server` 直接讲 JSONL，**initialize 之前不打印任何 banner**，第一行就是响应 |
| `initialize` 握手 | ✅ | 返回 `{userAgent, codexHome, platformFamily, platformOs}`，**没有 `protocolVersion` 字段** |
| 重复 `initialize` | ⚠️ | 返回 `{"code":-32600,"message":"Already initialized"}`，非致命，可视为已初始化 |
| `thread/start` | ✅ | 见 3.1，返回 `thread.id` / `path` / `model` / `status:{type:"idle"}` |
| `turn/start` | ✅（仅发起） | 返回 `turn.id` 与 `status:"inProgress"`，随后推 `thread/status/changed`、`turn/started` |
| 事件流（items） | ✅ | `item/started`、`item/completed`，userMessage 带 `content:[{type:"text",text}]` |
| `turn/completed` 终态 | ✅ | `turn.status ∈ {completed, interrupted, failed, inProgress}` |
| 取消（`turn/interrupt`） | ✅ | 必须显式带 `turnId`，见 3.3 |
| 同进程 `thread/resume` | ✅ | 可恢复 |
| **跨进程 `thread/resume`** | ⛔ | `{"code":-32600,"message":"no rollout found for thread id <id>"}`，见 3.4 |
| resume 时校验 cwd | 🚫 | 传不同 cwd 仍成功，服务端不拒绝，见 3.4 |
| 历史分页 | ✅ | `thread/turns/list`、`thread/items/list`；全量 hydrate 已被标记弃用 |
| 审批请求（反向调用） | ✅（协议存在） | `thread/approveGuardianDeniedAction` 等，凭据缺失未跑通真实审批流 |
| 模型侧质量 / 并发 / 限额 / 限流 | ⛔ | **无凭据**，本轮零样本，见第 6 节 |
| Linux 沙箱（bubblewrap） | ⛔ | 启动即 `configWarning`，见 4.1 |

---

## 3. 实测帧序列

### 3.1 握手 + 建线程

```
→ {"id":1,"method":"initialize","params":{"clientInfo":{"name":"rotaryphone","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}
← {"id":1,"result":{"userAgent":"...","codexHome":"~/.codex","platformFamily":"unix","platformOs":"linux"}}
← {"method":"configWarning","params":{"summary":"Codex's Linux sandbox uses bubblewrap ...","details":null}}
← {"method":"remoteControl/status/changed","params":{"status":"disabled","serverName":"ops",...}}
→ {"method":"initialized","params":{}}
→ {"id":2,"method":"thread/start","params":{"cwd":"/tmp/codexprobe/ws","config":{}}}
← {"id":2,"result":{"thread":{"id":"01a22b14-...","sessionId":"01a22b14-...",
      "environments":[{"environmentId":"local","cwd":"/tmp/codexprobe/ws","runtimeWorkspaceRoots":["/tmp/codexprobe/ws"]}],
      "path":"~/.codex/sessions/2026/11/30/rollout-<ts>-<id>.jsonl",
      "model":"gpt-6.2-sol","modelProvider":"openai","historyMode":"paginated",
      "status":{"type":"idle"},"canAcceptDirectInput":true,"originator":"rotaryphone","source":"vscode","cliVersion":"0.172.0"}}}
← {"method":"thread/started","params":{...}}
```

要点：
- `initialized` 是**通知**（无 `id`），必须发，否则后续请求被拒。
- 线程标识有两个：`thread.id` 与 `thread.sessionId`，本版本两者相同，但**不得假设相等**，落库以 `thread.id` 为准。
- `thread/start` 的响应里 `status.type` 是 `idle`（枚举共 `notLoaded | idle | systemError | active`）。
- 服务端会返回 `model:"gpt-6.2-sol"` 一类默认值：模型不由客户端指定时，**服务端默认值必须被记录**，否则同一工单两次执行可能落在不同模型上。

### 3.2 发起一轮

```
→ {"id":3,"method":"turn/start","params":{"threadId":"<tid>","input":[{"type":"text","text":"say hi"}]}}
← {"id":3,"result":{"turn":{"id":"01a22b13-...","rootTurnId":"01a22b13-...","items":[],"itemsView":"notLoaded","status":"inProgress","error":null,"startedAt":null,"completedAt":null,"durationMs":null}}}
← {"method":"thread/status/changed","params":{"threadId":"<tid>","status":{"type":"active","activeFlags":[]}}}
← {"method":"turn/started","params":{"threadId":"<tid>","turn":{...}}}
← {"method":"item/started","params":{"item":{"type":"userMessage","id":"...","content":[{"type":"text","text":"say hi","text_elements":[]}],...},"threadId":"<tid>","turnId":"<trid>"}}
← {"method":"item/completed","params":{"item":{"type":"userMessage",...}}}
```

要点：`turn/start` 的**同步响应只表示已受理**（`status:"inProgress"`、`items:[]`）。回合结果必须从 `turn/completed` 通知取，不能从响应里读。

### 3.3 取消

```
→ {"id":4,"method":"turn/interrupt","params":{"threadId":"<tid>","turnId":"<trid>"}}
← {"id":4,"result":{}}
← {"method":"thread/status/changed","params":{"threadId":"<tid>","status":{"type":"idle",...}}}
← {"method":"turn/completed","params":{"threadId":"<tid>","turn":{"id":"<trid>","status":"interrupted","error":null,"startedAt":1796019117,"completedAt":...,"durationMs":...}}}
```

- `turnId` **必填**。只给 `threadId` 会得到 `{"code":-32600,"message":"Invalid request: missing field `turnId`"}`。runner 必须在 `turn/start` 的响应里存下 `turn.id`，否则取消失败。
- 打断后的终态是 `turn.status = "interrupted"`，**不是** `failed`，且 `error` 为 `null`。状态机要把 `interrupted` 当成「已取消」，不能当异常。
- 从发出 `interrupt` 到 `turn/completed` 之间仍有事件流动，`review` 状态不能在收到 `turn/completed` 之前落定。

### 3.4 恢复（跨进程）

```
进程 A：thread/start → turn/start → turn/interrupt → turn/completed(interrupted) → SIGKILL
进程 B：initialize → initialized
→ {"id":5,"method":"thread/resume","params":{"threadId":"<tid>"}}
← {"code":-32600,"message":"no rollout found for thread id <id>","id":5}
```

同一台机器、同一个 `codexHome`、rollout 文件确实已落盘（`thread.path` 指向的 `.jsonl` 存在），**跨进程仍然恢复失败**。因此本版本上：

- 「工作单元可以在另一个 runner 进程里续跑」这一能力**当前不成立**；
- H04 的实现里「resume 失败即报错、绝不静默 fallback 到 `thread/start`」的方向是对的，本单为它补上了真实错误文本；
- 恢复请求需要 `excludeTurns: true`，否则服务端推 `deprecationNotice`：「Full-history hydration is deprecated for paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`.」

`thread/resume` 传不同 `cwd`（原 `/tmp/codexprobe/ws`，请求 `/tmp`）依然成功，返回的 `environments[0].cwd` 仍是原值——**服务端不校验 cwd**。所以 cwd 一致性只能由 runner 自己比对后拒绝，不能指望服务端。

### 3.5 thread/read

```
→ {"id":6,"method":"thread/read","params":{"threadId":"<tid>"}}
← {"id":6,"result":{"thread":{"id":"...","preview":"hello","ephemeral":false,"historyMode":"paginated",...}}}
```

可用于「读回最近一轮的用户输入做核对」，但不含完整对话（`historyMode:"paginated"`）。

---

## 4. 环境阻塞

### 4.1 Linux 沙箱不可用（bubblewrap）

启动即推：

```
{"method":"configWarning","params":{"summary":"Codex's Linux sandbox uses bubblewrap and needs access to create user namespaces.","details":null}}
```

已确认这不是 sysctl 问题：`/proc/sys/kernel/unprivileged_userns_clone = 1`，`/proc/sys/user/max_user_namespaces = 47342`。宿主内核允许 userns，但当前执行环境（容器内、非特权）拿不到创建 userns 所需的权限。

影响：**Codex 自己的命令执行沙箱在本机不可用**。因此 runner **不能**依赖 Codex 的沙箱作为唯一隔离手段，必须叠加 RP-O08 已实测的容器边界（`--memory`、`--pids-limit`、`--read-only`、`--network none`）。这条与 RP-O08 的结论互为补充，不是重复。

### 4.2 无凭据

`codex doctor`：

```
✗ auth         no Codex credentials were found - Run codex login or provide an API key through a supported auth env var.
✗ reachability one or more required provider endpoints are unreachable over HTTP
⚠ websocket    Responses WebSocket timed out; HTTPS fallback may still work
```

`account/read` 返回 `{"account":null,"userId":null,"requiresOpenaiAuth":true,"workspaceRouting":null}`。

无凭据时发起一轮的真实行为（重要）：

```
→ turn/start
← turn/started
← item/started(userMessage) → item/completed(userMessage)
← {"method":"error","params":{"error":{"message":"Reconnecting... 2/5","codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":null}},"additionalDetails":"request timed out"},"willRetry":true,...}}
← {"method":"error","params":{"error":{"message":"Reconnecting... 5/5",...},"willRetry":true,...}}
← （此后 150 秒内既没有 turn/completed，也没有新的 error）
```

结论：**凭据缺失不会让一轮快速失败，而是让一轮挂死在重试里**。runner 必须在 `turn/start` 之后自带超时，否则一个缺凭据的工单会永久占住 `running` 状态。这条是本单除隔离边界外最需要固化的行为。

---

## 5. 对后续工单的硬性要求

以下几条由实测直接推出，写进 H04–H06 的实现约束：

1. **读循环必须容忍未知通知**。`initialize` 之后立刻会出现 `configWarning` 与 `remoteControl/status/changed`，二者都不在客户端请求的因果链上。
2. **`turnId` 是取消的前置条件**。`turn/start` 响应里取到 `turn.id` 并存住，`turn/interrupt` 必须携带，否则 -32600。
3. **终态只认 `turn/completed`**，且要把 `interrupted` 与 `failed` 分开处理。
4. **恢复失败必须上抛**（本机实测跨进程恢复必然失败），不得 fallback 到新建线程，否则工单引用的对话在无人察觉时丢失。
5. **cwd 一致性由 runner 自己校验**，服务端不校验。
6. **自带超时**。缺凭据时不会有终态事件，只能靠超时兜底。
7. **不依赖 Codex 自带沙箱**，隔离以容器边界为准（见 RP-O08）。
8. **记录服务端默认模型**，避免同一工单在不同运行落到不同模型。

---

## 6. 阻塞项与风险

| 编号 | 阻塞项 | 无法在本机澄清的原因 | 谁来解除 |
| --- | --- | --- | --- |
| B-1 | **无 Codex 凭据**，握手之后的一切「模型侧」结论都无样本 | 需要真实账号 `codex login`，本机未采集任何真实凭据，也不应采集 | 试点负责人提供账号或代为执行 |
| B-2 | **Linux 沙箱（bubblewrap）不可用** | 执行环境拿不到 userns 创建权限，非 sysctl 可调 | 目标机管理员 / 换成特权运行或改用容器隔离 |
| B-3 | **并发/配额/限流零样本** | 需要凭据 + 额度 | B-1 解除后重跑 |
| B-4 | 跨进程恢复失败，可能是凭据相关，也可能是 rollout 索引问题 | 无凭据无法区分 | B-1 解除后重跑 3.4 |
| B-5 | 审批（approval）真实流程未跑通 | 需要一轮真实执行才会触发审批 | B-1 解除后重跑 |

**本轮没有采集任何真实凭据**，也没有任何一次成功的模型调用。第 2 节能力矩阵中所有 ✅ 均为「协议层可用且已实际收发该帧」，不代表「模型侧已验证」。

---

## 7. 复现方式

```bash
mkdir -p /tmp/codexprobe && cd /tmp/codexprobe
npm_config_cache=/path/to/.npmcache npm i @openai/codex@0.172.0
./node_modules/.bin/codex --version                  # codex-cli 0.172.0
./node_modules/.bin/codex doctor                     # 确认 auth / reachability 状态
./node_modules/.bin/codex app-server generate-json-schema --out schema
./node_modules/.bin/codex app-server                 # 手工喂 JSONL 即可复现第 3 节
```

`app-server` 的 schema 里，`TurnStatus` 为 `["completed","interrupted","failed","inProgress"]`，`CodexErrorInfo` 的枚举含 `contextWindowExceeded`、`sessionBudgetExceeded`、`usageLimitExceeded`、`apiKeySpendLimitExceeded`、`projectSpendLimitExceeded`、`organizationSpendLimitExceeded`、`rateLimitExceeded`、`flexUnavailable`、`serverOverloaded`、`modelNotFound`、`policyCapacityUnavailable`、`cyberPolicy`、`bioPolicy`、`misalignmentPolicyViolation`、`tooManyDenials`、`internalServerError`、`unauthorized`、`badRequest`、`threadRollbackFailed`、`sandboxError`、`other`，以及结构化变体 `inferenceHookDenied` 与 `responseStreamDisconnected{httpStatusCode}`。**这些错误码是归一化 `unknown` 之前必须逐条映射的清单**（AT-10 的一部分）。
