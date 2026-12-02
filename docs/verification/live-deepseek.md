# 真实链路验收单 · DeepSeek（RP-I11）

**类型** 联调验收　**状态** 真链路已通（协议层全绿），执行器接线待补　**验收追踪** AT-06、AT-10
**验证时点** 2026-12-02T07:52–08:01 +08:00　**执行者** lead Agent
**被测对象** `dsh 0.2.3-alpha.2`（ACP 适配层自报 `agentInfo: {"name":"deepseek-harness-acp","version":"0.0.1"}`）+ `apps/runner` 的 DeepSeek 适配器

本单回答一个问题：**在这台机器上，通过 ACP 驱动 DeepSeek 能不能真的建会话、钉模型、跑一轮、取消、跨进程恢复，并且我们自己的适配器不把推理内容漏出去。**

与 `live-codex.md` 不同，**这一份的答案是「能」**：本机有可用的 DeepSeek 账号路由，下面每一条结论都来自真实进程与真实模型往返，不是推断。所以这一份里没有一条被跳过——`node --test` 的实测结果是 **10 通过 / 0 跳过 / 0 失败**。

---

## 1. 实测环境

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 采集时间 | `2026-12-02T07:52–08:01+08:00` | `date` |
| Node | `v26.13.1` | `node --version` |
| ACP 服务 | `dsh 0.2.3-alpha.2`（`~/.local/deepseek-harness-next/node_modules/.bin/dsh`） | `dsh --version` |
| ACP agentInfo | `{"name":"deepseek-harness-acp","version":"0.0.1"}` | `initialize` 响应 |
| `protocolVersion` | `1` | `initialize` 响应 |
| profile | `prob-acp`（`~/.dsh/profiles/prob-acp/cordis.yml` 存在） | 文件存在性 |
| ACP SDK | `@agentclientprotocol/sdk@2.12.0` | `apps/runner/package.json` |
| **可用模型路由** | `deepseek-account` → **`deepseek-flash`**（`DeepSeek-V4.1-Flash`） | `session/set_config_option` + 实测往返 |
| 不可用路由 | `deepseek-official`（无 `DEEPSEEK_API_KEY`）；**默认值就是它，不钉模型 = 一轮必然失败** | `p0-deepseek.md` §4 D-1 |
| 凭据 | `~/.dsh/.credentials.yaml` 存在。**未读取内容，未写入文档/日志/测试** | 文件存在性 |
| 推理强度 | `high`（`reasoning_effort` 的默认值） | `configOptions[1].currentValue` |

> 与本目录下 `p0-deepseek.md` 的一致性：那份单子验的是「协议成不成立」，本单验的是「链路在**当前**这台机器上通不通」。两边结论一致（本轮全部复现成功），差异只在 `p0` 记录了完整的原始帧序列，本单只记结论与可复查命令。

---

## 2. 验收脚本实测结果

```bash
$ node --test tests/integration-live/deepseek.spec.ts
✔ 前置探测查实了，缺项说得出口 (215ms)
✔ 找可执行文件不扫全盘，也不在路径钉错时悄悄回落 (0.2ms)
✔ 真握手：protocolVersion 1、agentInfo 自报、能力位里有 resume 这个键 (2768ms)
✔ 版本不匹配时服务端不拒绝，客户端必须自己比对 (2661ms)
✔ 真一轮：钉模型后跑 prompt，拿到 end_turn 与正文 (4523ms)
✔ 推理正文（agent_thought_chunk）与用户正文同构，只能靠 sessionUpdate 区分 (5419ms)
✔ 真取消：session/cancel 之后在途请求带 cancelled 返回 (5574ms)
✔ 真恢复：新进程 resume 同一会话成功，且不重播历史 (7870ms)
✔ 真恢复：cwd 不符必须被拒（服务端会校验，不像 Codex） (5893ms)
✔ 产品适配器：归一化后不留推理内容（由票证用例在 vitest 下跑） (0.4ms)

ℹ tests 10   ℹ pass 10   ℹ fail 0   ℹ skipped 0   ℹ duration_ms 35189
```

```bash
$ node scripts/test-ticket.mjs RP-I11
✓ tests/tickets/RP-I11.test.ts (16 tests)
Tests  16 passed (16)
```

`node --test` 那批碰真进程、真模型（一轮 2–8 秒，整批 35 秒）；`vitest` 那批不碰网络，只验探测函数、适配器归一化与文档口径。**两批都是 0 失败 0 跳过**，所以本单没有需要标注为「假通过」的条目。

---

## 3. 逐项结论

图例：**✅ 已实测通过**　**🚧 未接线（代码缺口，不在本单范围）**

| 验收项 | 结论 | 证据 |
| --- | --- | --- |
| 从发布包派发 | 🚧 | 控制面/协调器已就绪（RP-I04），但 runner 的 `ExecutePort` 仍是 `unsupportedExecute`（`apps/runner/src/main.ts:752`），派工能建 run、跑不起来。**见 §4** |
| 真实 `session/prompt` 与 update | ✅ | 收到 `agent_thought_chunk` → `agent_message_chunk` → `usage_update`，终态 `stopReason:"end_turn"` |
| 收 `stopReason` | ✅ | 终态由**在途请求的响应**带回，不是另造的通知 |
| 一次取消 | ✅ | `session/cancel` 是**通知**（用请求发会得到 `-32601 Method not found`）；在途请求返回 `stopReason:"cancelled"` |
| 明确续作（跨进程恢复） | ✅ | 新进程 `session/resume` 成功，**恢复期间零 `session/update`**（无历史重播） |
| 记录真实模型、能力及运行产物 | ✅ | 模型钉 `["deepseek-account","deepseek-flash"]`；能力位 `sessionCapabilities.{close,list,resume}` 全是**空对象 `{}`** |
| 恢复无历史重播 | ✅ | `resume` 前后 `session/update` 计数差为 0（用例直接断言） |
| 投递不明留证据 | ✅ | `DeepseekPromptOutcome.delivery ∈ {delivered, unknown, not-sent}`；本轮实测 `delivered`，`unknown` 分支由票证用例覆盖 |
| 可核验候选 | 🚧 | 需要真 run 产生制品；封存逻辑本身由 RP-G08/R05 票证覆盖 |

---

## 4. 唯一未通的一段：执行器接线

`apps/runner/src/main.ts:752` 的 `unsupportedExecute(what)` 是 RP-I07 明确留下的待补项。它挡住的不是协议（协议已实测通），而是**从派工到起进程这一段**：`executeSession`（`apps/runner/src/runtime/execute-session.ts`）还没有接上真容器与真 `buildAdapter`。

这意味着：本单能证明「runner 拿到一个已领取的 claim 之后，ACP 这一侧做得对」，不能证明「一条工单从看板上派下去能自己跑完」。后者要等执行器联调单。

**不把它记成通过的理由**：`node --test` 里没有一条用例真的走了控制面 → 协调器 → runner → 容器这条路。协议层的全绿不等于链路全绿，这两件事混在一起写，会让后面所有依赖本单的验收失去意义。

---

## 5. 四条硬性要求（实测推出，写进实现约束）

1. **必须丢弃 `agent_thought_chunk`**。它与 `agent_message_chunk` **同一种结构，只差 `sessionUpdate` 一个字段**（用例直接 `deepEqual(Object.keys(...))` 验证了这一点）。按「有 `content.text` 就转发」来写，推理正文会直接泄漏到界面。票证用例用 `findForbiddenFields` 与字面量 `SECRET-REASONING` 双重验证。
2. **钉模型再发 prompt**。默认路由是 `deepseek-official`，本机没有它的 key；`set_config_option` 的 `value` 必须是**序列化后的 JSON 字符串**（传数组 → `-32602`）。
3. **取消用通知，不用请求**。`session/cancel` 是 JSON-RPC notification；当请求发会得到 `-32601 Method not found`。终态仍由那个在途 `session/prompt` 的响应带回。
4. **恢复成功不校验 sessionId，恢复失败绝不回退新建**。ACP 的 `resume` 响应**不含 `sessionId`**（与 Codex 那侧的实质差异），所以「同一条会话」只能由请求方认定；失败必须上抛，静默 `session/new` 会让工单引用的对话在无人察觉时丢失。

附带两条已由实现覆盖、本单复核过的：**能力判断用键存在性**（`resume` 的值是 `{}`，真值判断会误判为不支持）；**版本自己比对**（传 `protocolVersion: 99` 服务端照样返回 `1`，不会拒绝）。

---

## 6. 复跑方法

```bash
cd /path/to/rotaryphone
export PATH=~/.local/deepseek-harness-next/node_modules/.bin:$PATH
node --test tests/integration-live/deepseek.spec.ts
node scripts/test-ticket.mjs RP-I11
```

`dsh` 不在 PATH 时用 `ROTARY_DSH_BIN` 钉死路径（脚本优先读它，且**不回落**：钉错就报错，不悄悄用别的构建）。

---

## 7. 踩过的坑（留档，避免下次重犯）

- **取消用例第一版必然假绿或假红**：用「回复 PONG」这种一眼就答完的提示词去取消，模型早就 `end_turn` 了，断言 `cancelled` 会红。改成「写 1 到 400」这类真要写一阵的事，并保留三次重试——终态是 `end_turn` 时说明**没测到**，既不算成功也不算失败。
- **`node --test` 跑不动产品代码**：Node 用仅剥类型模式，遇到 `constructor(private readonly handlers: ...)` 直接 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`（`apps/runner/src/harness/jsonl-framer.ts:39`）。所以适配器验证放在 vitest 那批，协议验证放在 `node --test` 那批——两边各做各能做的。
- **`node:test` 的 `test()` 在没有运行器时会直接执行回调**，vitest import 真进程脚本时会顺手起一串真会话。守卫用 `process.env.NODE_TEST_CONTEXT` 判别（`import.meta.main` 在两种情况下都是 true）。
