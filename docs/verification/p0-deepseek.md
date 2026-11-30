# P0 验证单 · DeepSeek ACP 原生接口（RP-O07）

**类型** 实施前验证　**状态** 已实测，含阻塞项　**验收追踪** AT-06、AT-10
**验证时点** 2026-11-30 14:00–14:20 +08:00　**执行者** lead Agent
**实测对象** `dsh 0.2.3-alpha.2`（DeepSeek Harness 实现，ACP 适配层自报 `agentInfo: {"name":"deepseek-harness-acp","version":"0.0.1"}`）

本单回答一个问题：**runner 通过 ACP 驱动 DeepSeek 时，握手、建会话、钉模型、跑一轮、取消、跨进程恢复，各自到底成立到什么程度。** 与 RP-O06 不同，本单有一条**完整的真实模型往返**：本机存在可用的 DeepSeek 账号路由，因此「一轮真的能跑完并返回文本」这一点是实测通过的，不是推断。

---

## 1. 实测环境与版本

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| ACP 服务进程 | `dsh --profile prob-acp`，stdio JSONL | 直接启动 |
| 实现版本 | `dsh 0.2.3-alpha.2` | `dsh --version` |
| ACP agentInfo | `{"name":"deepseek-harness-acp","version":"0.0.1"}` | `initialize` 响应 |
| 协议版本 | `protocolVersion: 1` | `initialize` 响应 |
| profile | `prob-acp`（由内置模板 `--from-default-profile acp` 生成） | `~/.dsh/profiles/prob-acp/` |
| 凭据来源 | `~/.dsh/.credentials.yaml`（**未读取内容，不采集真实凭据**）；环境变量 `DEEPSEEK_API_KEY` 未设置（`env \| grep -c DEEPSEEK` = 0） | `env`、文件存在性 |
| 可用路由 | `deepseek-account`（DeepSeek Account）**可用**；`deepseek-official`（DeepSeek API）**无 key** | `session/prompt` 实测 |

### 1.1 最小握手日志与哈希

最小握手 = 启动 `dsh --profile prob-acp` → 发 `initialize` → 立即 SIGKILL，只保留一行输出。

```
{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentInfo":{"name":"deepseek-harness-acp","version":"0.0.1"},"agentCapabilities":{"mcpCapabilities":{"http":true},"promptCapabilities":{"image":false,"audio":false,"embeddedContext":false},"sessionCapabilities":{"close":{},"list":{},"resume":{}}},"authMethods":[]}}
```

| 项 | 值 |
| --- | --- |
| 最小握手日志 SHA-256 | `7930772afdebcd3e35f5b0d47350c74018b1d642f39cc9353abf2c4bd4e7bbf3`（1 行） |
| 说明 | 这一行**完全确定**（不含时间戳/随机 id），可以作为跨运行的回归基线；与 Codex 那侧不同，这里不需要排除易变字段 |

握手之后**服务端不主动推送任何通知**，与 Codex 的 `configWarning` / `remoteControl/status/changed` 形成对照。runner 的读循环仍应容忍未知通知（两套适配器共用同一套读循环），但在这里不能指望靠通知发现「启动有问题」——启动问题只在请求时暴露。

---

## 2. 能力矩阵

图例：**✅ 已实测可用**　**⚠️ 可用但与预期不符**　**⛔ 不可用**　**🚫 协议未提供**

| 能力 | 结论 | 证据 |
| --- | --- | --- |
| ACP 握手 | ✅ | 返回 `protocolVersion:1` + `agentInfo` + `agentCapabilities` |
| 版本协商（不匹配时拒绝） | ⚠️ | 传 `protocolVersion: 99` **照样返回 1，不报错**，见 3.1 |
| `session/new` | ✅ | 返回 `sessionId` + 两项 `configOptions` |
| 模型钉选 | ✅ | `session/set_config_option`，值必须是 **JSON 字符串**，见 3.2 |
| 跑一轮（`session/prompt`） | ✅ **真实成功** | 收到 `agent_thought_chunk` → `agent_message_chunk` → `usage_update`，终态 `stopReason:"end_turn"` |
| 流式事件 | ✅ | `session/update` 通知，`sessionUpdate ∈ {agent_thought_chunk, agent_message_chunk, usage_update}` |
| 取消 | ✅ | `session/cancel`（通知），终态 `stopReason:"cancelled"` |
| 跨进程恢复 | ✅ | 新进程 `session/resume` 成功，见 3.4 |
| 恢复时校验 cwd | ✅ | cwd 不符 → `-32602 "Invalid params: session cwd does not match: /tmp"` |
| 列出会话 | ✅ | `session/list` → `{sessions:[{sessionId, cwd}]}` |
| 关闭会话 | ✅（协议声明） | `sessionCapabilities.close = {}`，本单未单独跑 |
| 反向调用（`session/request_permission` 等） | ⚠️ | 协议声明支持，本轮执行未触发权限请求，无样本 |
| 拒绝恢复后是否回退新建 | 🚫 | 需要 H07 一侧保证；服务端不会替你区分，见 3.4 |

---

## 3. 实测帧序列

### 3.1 握手

```
→ {"jsonrpc":"2.0","id":0,"method":"initialize","params":{
     "protocolVersion":1,
     "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},
     "clientInfo":{"name":"rotaryphone","version":"0.1.0"}}}
← {"jsonrpc":"2.0","id":0,"result":{
     "protocolVersion":1,
     "agentInfo":{"name":"deepseek-harness-acp","version":"0.0.1"},
     "agentCapabilities":{
       "mcpCapabilities":{"http":true},
       "promptCapabilities":{"image":false,"audio":false,"embeddedContext":false},
       "sessionCapabilities":{"close":{},"list":{},"resume":{}}},
     "authMethods":[]}}
```

- `sessionCapabilities` 里 `resume` 的值是**空对象 `{}`**，不是 `true`。判断「是否支持恢复」必须用**键是否存在**，用真值判断会把 `{}` 误判为不支持（H07 的实现已经这么做了，本单确认其正确性）。
- **无版本协商拒绝**：请求 `protocolVersion: 99` 依然返回 `1`。这意味着客户端不能依赖服务端拒绝来解决版本不兼容，必须自己比对返回值。

### 3.2 建会话与钉模型

```
→ {"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp/codexprobe/ws","mcpServers":[]}}
← {"id":1,"result":{"sessionId":"29ac86c3-...","configOptions":[
     {"id":"model","name":"Model","category":"model","type":"select",
      "currentValue":"[\"deepseek-official\",\"deepseek-v4-flash\"]",
      "options":[
        {"group":"deepseek-official","name":"DeepSeek API","options":[
          {"value":"[\"deepseek-official\",\"deepseek-v4-flash\"]","name":"deepseek-v4-flash"}]},
        {"group":"deepseek-account","name":"DeepSeek Account","options":[
          {"value":"[\"deepseek-account\",\"deepseek-flash\"]","name":"DeepSeek-V4.1-Flash"},
          {"value":"[\"deepseek-account\",\"deepseek-v4-pro\"]","name":"DeepSeek-V4-Pro"}]}]},
     {"id":"reasoning_effort","name":"Reasoning effort","category":"thought_level","type":"select",
      "currentValue":"high","options":[
        {"value":"off","name":"Off"},{"value":"low","name":"Low"},
        {"value":"high","name":"High"},{"value":"max","name":"Max"}]}]}}
```

钉模型（正确写法）：

```
→ {"jsonrpc":"2.0","id":2,"method":"session/set_config_option",
   "params":{"sessionId":"<sid>","configId":"model","value":"[\"deepseek-account\",\"deepseek-flash\"]"}}
← {"id":2,"result":{"configOptions":[...]}}
```

钉模型（错误写法，实测报错）：

```
→ ... "value":["deepseek-account","deepseek-flash"]
← {"id":2,"error":{"code":-32602,"message":"Invalid params",
   "data":{"value":{"_errors":["Invalid input: expected boolean, received array",
                               "Invalid input: expected string, received array"]}}}}
```

- `value` 的类型是 **`string | boolean`**，模型路由要用**序列化后的 JSON 字符串**传，不能传数组。
- 未知 configId：`{"code":-32602,"message":"Invalid params: unknown session config option: nope"}`。
- 默认路由是 `deepseek-official`，而本机该路由**无 key**。因此**不钉模型直接用默认值 = 一轮必然失败**，见 3.3。

### 3.3 跑一轮（真实成功）

```
→ {"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<sid>",
   "prompt":[{"type":"text","text":"17*23?"}]}}
← {"method":"session/update","params":{"sessionId":"<sid>","update":{
     "sessionUpdate":"agent_thought_chunk","messageId":"508cae30-...",
     "content":{"type":"text","text":"17*23 = 391. Simple. Step by step: 17*20=340, ..."}}}}
← {"method":"session/update","params":{"sessionId":"<sid>","update":{
     "sessionUpdate":"agent_message_chunk","messageId":"...",
     "content":{"type":"text","text":"PONG"}}}}
← {"method":"session/update","params":{"sessionId":"<sid>","update":{
     "sessionUpdate":"usage_update","used":5827,"size":1048576}}}
← {"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}
```

要点：
- **`agent_thought_chunk` 是模型的推理正文，属于必须丢弃的内容**（对应 `FORBIDDEN_WIRE_FIELDS` 的语义）。它在 ACP 里和 `agent_message_chunk` 是**同一种结构、只差一个 `sessionUpdate` 值**，所以归一化时一旦按「有 `content.text` 就转发」来写，推理内容会直接泄漏到用户界面。这是本单最重要的负向结论。
- `usage_update` 给出 `used` / `size` 令牌账目，可用于成本核算；它不是消息内容，不能混进对话记录。
- 终态只在 `session/prompt` 的**响应**里（`stopReason`），不像 Codex 那样有独立的 `turn/completed` 通知。
- 走 `deepseek-official` 且无 key 时的错误是 `-32603`，带一句完整可读的补救说明：`no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment`。**这条错误文本包含内部路由名与部署细节，不能原样透给终端用户**，归一化时只能落成「执行环境未就绪」大类。

### 3.4 取消与恢复

取消（通知，无 id）：

```
→ {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<sid>"}}
← {"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}
```

取消后，在途的那个 `session/prompt` 请求自己带着 `stopReason:"cancelled"` 返回。runner 不能另造终态。

恢复（新进程）：

```
→ {"jsonrpc":"2.0","id":5,"method":"session/resume","params":{"sessionId":"<sid>","cwd":"/tmp/codexprobe/ws","mcpServers":[]}}
← {"jsonrpc":"2.0","id":5,"result":{"configOptions":[...]}}
```

- 恢复**成功**，返回的只有 `configOptions`，**不含 `sessionId`**。H07 的实现要求「恢复返回的 sessionId 必须等于请求值」在 ACP 侧无法直接执行（字段不存在），只能退化为「无 sessionId 则沿用请求值」。这是与 Codex 那侧的实质差异，必须写进归一化。
- 恢复保留模型钉选：resume 之后 `model.currentValue` 仍是 `["deepseek-account","deepseek-flash"]`。

三类失败（实测原文）：

| 情形 | 响应 |
| --- | --- |
| 会话仍活跃 | `-32602 "Invalid params: session is already active: <sid>"` |
| 会话不存在 | `-32602 "Invalid params: session is not resumable: <sid>"` |
| cwd 不符（会话不活跃时） | `-32602 "Invalid params: session cwd does not match: /tmp"` |
| 对未知会话发 prompt | `-32602 "Invalid params: unknown session: <sid>"` |

注意**判定顺序**：会话活跃时先报「already active」，不会走到 cwd 校验。所以「cwd 不符」这个失败只能在会话已不活跃的进程里复现，测试若在同一进程内先建会话再 resume，会拿到「already active」而不是「cwd 不符」——两者都是拒绝，但错误归类不同。

---

## 4. 环境阻塞

| 编号 | 项 | 现状 |
| --- | --- | --- |
| D-1 | `deepseek-official`（DeepSeek API）路由 | **无 key**，该路由一轮必失败；`deepseek-account` 路由可用，本单全部成功样本都走它 |
| D-2 | 权限请求（`session/request_permission`）真实流程 | 协议声明 + 能力位存在，但本轮执行没有触发任何权限请求，**零样本** |
| D-3 | 并发 / 配额 / 限流 | 只有单会话单轮样本，**零并发样本**，无法给出并发上限 |
| D-4 | `session/close`、`session/delete` | 能力位声明支持，未单独实测 |

**本轮没有读取 `~/.dsh/.credentials.yaml` 的内容**，也没有把任何凭据写入文档、日志或测试。

---

## 5. 对后续工单的硬性要求

1. **必须丢弃 `agent_thought_chunk`**。它与正文同构，只差 `sessionUpdate` 值；按内容形状转发会泄漏推理。
2. **钉模型再发 prompt**。默认路由 `deepseek-official` 在本机不可用，默认值不可信；`set_config_option` 的 `value` 必须是 JSON 字符串。
3. **版本自己比对**。服务端不会拒绝错误版本，`protocolVersion !== 1` 只能由客户端判定。
4. **能力判断用键存在性**，`sessionCapabilities.resume === {}` 表示支持。
5. **恢复成功不再校验 sessionId**（响应无该字段），只能沿用请求值；且恢复失败一律上抛，绝不回退 `session/new`。
6. **终态取 `session/prompt` 响应的 `stopReason`**，取值至少含 `end_turn` 与 `cancelled`。
7. **错误文本不得透传**：`-32603` 的补救说明含内部路由名与部署细节。
8. **`usage_update` 单独入账**，不进对话历史。

---

## 6. 复现方式

```bash
DSH=~/.local/deepseek-harness-next/node_modules/.bin/dsh
$DSH --version                       # 0.2.3-alpha.2
$DSH --profile prob-acp --from-default-profile acp   # 首次：从内置模板生成 acp profile
$DSH --profile prob-acp              # 之后：stdio 上讲 ACP，手工喂 JSONL 即可复现第 3 节
```

`prob-acp` 的补丁把 acp 插件配置为 `{provider:"deepseek-official", model:"deepseek-v4-flash"}`，所以**默认路由就是无 key 的那个**——这正是 3.3 里必须显式改路由的原因，也是任何「照模板跑一下就以为通了」的做法会踩的坑。
