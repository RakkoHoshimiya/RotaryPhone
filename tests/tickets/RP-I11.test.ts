import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describeGap, findDshBinary, hasAcpProfile, routeHint, type Gap } from "../integration-live/deepseek.spec";

/**
 * RP-I11 · DeepSeek 真实链路验收的**票证侧**。
 *
 * 三段分工：
 *
 * 1. 前置探测本身（`describeGap` / `findDshBinary` / `hasAcpProfile` / `routeHint`）
 *    能在任何机器上跑、结论稳定、缺项说得出口。
 * 2. **适配器的归一化**——这一段是本单最要紧的负向验收：ACP 的
 *    `agent_thought_chunk` 与用户正文是**同一种结构、只差一个字段**，按形状
 *    转发就会把模型的推理泄漏到界面上。这里用真编译（vitest/esbuild）跑产品
 *    代码，不需要网络，所以不会被「本机没凭据」挡住。
 * 3. `docs/verification/live-deepseek.md` 与实测一致，没有把跳过写成通过。
 *
 * 真进程、真模型的那一半在 `tests/integration-live/deepseek.spec.ts`（`node --test`
 * 跑）。为什么分开：`node --test` 用的是 Node 的**仅剥类型**模式，遇上
 * `constructor(private readonly handlers: ...)` 这类参数属性会直接报
 * ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX（`apps/runner/src/harness/jsonl-framer.ts:39`）。
 * 本仓库里编译 TS 的是 vitest/esbuild，不是 node 自己。
 */

const DOC_PATH = fileURLToPath(new URL("../../docs/verification/live-deepseek.md", import.meta.url));
const SPEC_PATH = fileURLToPath(new URL("../integration-live/deepseek.spec.ts", import.meta.url));

function readDoc(): string {
  return readFileSync(DOC_PATH, "utf8");
}

/* ------------------------------------------------------------------ */
/* A 前置探测                                                          */
/* ------------------------------------------------------------------ */

describe("A 前置探测", () => {
  it("三项齐备且每项缺失都写清了缺什么", () => {
    const gaps = describeGap();
    expect(gaps.map((gap) => gap.name)).toEqual(["dsh-binary", "acp-profile", "credentials"]);
    for (const gap of gaps) {
      expect(typeof gap.ok).toBe("boolean");
      // 无法行动的描述等于没描述。
      expect(gap.detail.length).toBeGreaterThan(0);
    }
  });

  it("两次探测同一答案（跳过不能变成随机事件）", () => {
    const first = describeGap().map((gap) => [gap.name, gap.ok] as const);
    const second = describeGap().map((gap) => [gap.name, gap.ok] as const);
    expect(second).toEqual(first);
  });

  it("凭据那一项只说文件在不在，不读内容", () => {
    const cred = describeGap().find((gap) => gap.name === "credentials") as Gap;
    // 结论会被贴进工单和文档。凭据内容一旦进来就是泄漏。
    expect(cred.detail).toMatch(/存在|不存在/);
    expect(cred.detail).not.toMatch(/[A-Za-z0-9_-]{32,}/);
  });

  it("显式钉错的二进制路径不回落 PATH", () => {
    expect(findDshBinary({ ROTARY_DSH_BIN: "/nonexistent/dsh" })).toBeNull();
  });

  it("profile 判定看 cordis.yml，不是看目录在不在", () => {
    // 半成品 profile 目录也会存在，但起不来。
    expect(hasAcpProfile("/nonexistent/home", "prob-acp")).toBe(false);
  });

  it("模型路由按 p0 的实测结论钉，且 value 是 JSON 字符串", () => {
    const hint = routeHint();
    // set_config_option 的 value 类型是 string | boolean：传数组会被 -32602 拒。
    expect(typeof hint.pinned).toBe("string");
    expect(() => JSON.parse(hint.pinned)).not.toThrow();
    expect(JSON.parse(hint.pinned)).toEqual([hint.route, "deepseek-flash"]);
    // 默认路由 deepseek-official 在本机无 key，不钉模型 = 一轮必然失败。
    expect(hint.route).toBe("deepseek-account");
  });
});

/* ------------------------------------------------------------------ */
/* B 适配器：推理内容绝不能泄漏                                          */
/* ------------------------------------------------------------------ */

const SESSION = {
  sessionId: "sess-live-1",
  identity: { instanceId: "inst-live", homeRef: "/var/lib/rotaryphone/dsh" },
  cwd: "/work/project-alpha",
  resumed: false,
  protocolVersion: 1,
  agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
  model: '["deepseek-account","deepseek-flash"]',
  canResume: true,
};

interface Frame {
  method: string;
  params: Record<string, unknown>;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

/** 一个可以随时推通知的脚本化 ACP agent（与 H08 的假连接同构，但只留需要的部分）。 */
class ScriptedAgent {
  readonly frames: Frame[] = [];
  readonly notices: Frame[] = [];
  readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  readonly pendingPrompts: Pending[] = [];

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const record = (params ?? {}) as Record<string, unknown>;
    this.frames.push({ method, params: record });
    if (method === "session/prompt") {
      return new Promise<T>((resolve, reject) => {
        this.pendingPrompts.push({ resolve: resolve as (value: unknown) => void, reject });
      });
    }
    throw new Error(`unexpected method ${method}`);
  }

  notify(method: string, params?: unknown): boolean {
    this.notices.push({ method, params: (params ?? {}) as Record<string, unknown> });
    return true;
  }

  onNotification(method: string, listener: (params: unknown) => void): () => void {
    const set = this.listeners.get(method) ?? new Set();
    set.add(listener);
    this.listeners.set(method, set);
    return () => set.delete(listener);
  }

  onAnyNotification(): () => void {
    return () => undefined;
  }

  handleRequest(): () => void {
    return () => undefined;
  }

  close(): void {}
  get isClosed(): boolean {
    return false;
  }
  get pendingCount(): number {
    return this.pendingPrompts.length;
  }

  /** 推一条 `session/update`。ACP 的正文与推理正文走的是同一个方法。 */
  update(update: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get("session/update") ?? [])]) {
      listener({ sessionId: SESSION.sessionId, update });
    }
  }

  answer(stopReason: string): void {
    const pending = this.pendingPrompts.shift();
    if (!pending) throw new Error("no session/prompt in flight");
    pending.resolve({ stopReason });
  }
}

async function runPrompt(
  updates: readonly Record<string, unknown>[],
  stopReason = "end_turn",
): Promise<{ agent: ScriptedAgent; history: readonly unknown[] }> {
  const { startDeepseekPrompt } = await import("@rotaryphone/runner/harness/deepseek/prompt");
  const agent = new ScriptedAgent();
  const prompt = startDeepseekPrompt(
    agent as never,
    SESSION as never,
    { text: "17*23?" },
    { timeoutMs: 5_000 },
  );
  for (const update of updates) agent.update(update);
  agent.answer(stopReason);
  await prompt.ended;
  return { agent, history: prompt.history };
}

describe("B 适配器：推理正文与用户正文同构，只能靠 sessionUpdate 区分", () => {
  it("agent_thought_chunk 不会以任何形式进入归一化事件", async () => {
    const { findForbiddenFields } = await import("@rotaryphone/contracts");
    const { history } = await runPrompt([
      {
        sessionUpdate: "agent_thought_chunk",
        messageId: "m1",
        content: { type: "text", text: "SECRET-REASONING-17x20-340" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "391" },
      },
    ]);

    const serialised = JSON.stringify(history);
    // 这是整张单的核心负向验收：结构与正文一模一样，只差一个字段。
    // 按「有 content.text 就转发」来写，推理会直接漏到界面上。
    expect(serialised).not.toContain("SECRET-REASONING");
    expect(serialised).not.toContain("17x20");
    expect(serialised).toContain("391");
    for (const event of history) {
      expect(findForbiddenFields(event)).toEqual([]);
    }
  });

  it("未知的 sessionUpdate 值不会被当成正文", async () => {
    const { history } = await runPrompt([
      { sessionUpdate: "usage_update", used: 5898, size: 1048576 },
      { sessionUpdate: "vendor-specific-thing", content: { type: "text", text: "LEAK-ME" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
    ]);
    const serialised = JSON.stringify(history);
    // 白名单而不是黑名单：不认识的值一律不进正文。
    expect(serialised).not.toContain("LEAK-ME");
    expect(serialised).toContain("OK");
  });

  it("终态取 session/prompt 响应里的 stopReason，不是自己造的", async () => {
    const { history } = await runPrompt(
      [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } }],
      "cancelled",
    );
    const last = history[history.length - 1] as { type: string; stopReason?: string };
    expect(last.type).toBe("ended");
    expect(last.stopReason).toBe("canceled");
  });
});

/* ------------------------------------------------------------------ */
/* C 文档与实测一致                                                     */
/* ------------------------------------------------------------------ */

describe("C 验收单", () => {
  it("文档在，且写明了是本单的验收单", () => {
    expect(existsSync(DOC_PATH)).toBe(true);
    const doc = readDoc();
    expect(doc).toContain("RP-I11");
    expect(doc).toContain("AT-06");
    expect(doc).toContain("AT-10");
  });

  it("记下了真实模型路由与实例，不是「稍后补」", () => {
    const doc = readDoc();
    expect(doc).toMatch(/deepseek-account/);
    expect(doc).toMatch(/deepseek-flash|DeepSeek/);
    // 精确到分即可：要的是「什么时候测的」可复查，不是毫秒级仪式感。
    expect(doc).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });

  it("四条单独验收都留了结论", () => {
    const doc = readDoc();
    // plan 的四条：记录真实模型/能力/产物、恢复无历史重播、投递不明留证据、test:ticket。
    expect(doc).toMatch(/真实模型/);
    expect(doc).toMatch(/无历史重播/);
    expect(doc).toMatch(/投递不明|delivery/);
    // 两种写法都算：pnpm 脚本名与直接调用的脚本文件。
    expect(doc).toMatch(/test-ticket(\.mjs)? RP-I11/);
  });

  it("没有把 node --test 的跳过写成已通过", () => {
    const doc = readDoc();
    expect(doc).toMatch(/node --test/);
    // 如果有跳过，文档必须说明跳过了什么；如果全绿，也必须给出实际计数。
    expect(doc).toMatch(/(pass|通过)\s*\d+|skipped\s*\d+|跳过/);
  });

  it("复跑命令是可执行的 node --test", () => {
    expect(readDoc()).toMatch(/node --test tests\/integration-live\/deepseek\.spec\.ts/);
  });

  it("真进程脚本存在，且只在 node --test 下注册用例", () => {
    expect(existsSync(SPEC_PATH)).toBe(true);
    const spec = readFileSync(SPEC_PATH, "utf8");
    expect(spec).toMatch(/NODE_TEST_CONTEXT/);
    expect(spec).toMatch(/const case_ = UNDER_NODE_TEST/);
    expect(spec).not.toMatch(/^test\(/m);
  });

  it("取消是通知不是请求（这一条踩过一次）", () => {
    const spec = readFileSync(SPEC_PATH, "utf8");
    // 用 send 发 session/cancel 会拿到 -32601 Method not found。
    expect(spec).toMatch(/notify\("session\/cancel"/);
  });
});
