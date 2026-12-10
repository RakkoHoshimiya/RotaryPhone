import { describe, expect, it } from "vitest";
import {
  ACTIVITY_KINDS,
  APPROVAL_SCOPES,
  CAPABILITY_FLAGS,
  EVENT_STORAGE,
  FORBIDDEN_WIRE_FIELDS,
  HARNESS_KINDS,
  NORMALIZED_EVENT_TYPES,
  STOP_REASONS,
  capabilities,
  findForbiddenFields,
  isNormalizedEvent,
  isNormalizedEventType,
  type CapabilitySet,
  type HarnessAdapter,
  type HarnessStartRequest,
  type NormalizedEvent,
} from "@rotaryphone/contracts";

const SESSION = { sessionId: "sess-1", harness: "codex" } as const;
const AT = "2026-11-30T05:20:00.000Z";

/**
 * A fake Codex adapter. It only has to satisfy the contract: no real IO. If the
 * interface drifts, this file stops type-checking, which is the point.
 */
function fakeCodexAdapter(): HarnessAdapter {
  const caps: CapabilitySet = capabilities({
    "session.resume": true,
    "activity.stream": true,
    "end.stopReason": true,
  });
  const listeners = new Set<(e: NormalizedEvent) => void>();
  let closed = false;

  return {
    kind: "codex",
    capabilities: caps,
    async start(request: HarnessStartRequest) {
      emit({ type: "started", at: AT, session: SESSION, turnId: request.resumeSessionId ? null : "turn-1" });
      return { sessionId: SESSION.sessionId, turnId: "turn-1" };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async cancel() {
      emit({ type: "ended", at: AT, session: SESSION, turnId: "turn-1", stopReason: "canceled", error: null });
    },
    async decide(decision) {
      emit({
        type: "activity",
        at: AT,
        session: SESSION,
        turnId: "turn-1",
        activity: { kind: "status", text: `approval ${decision.decision}`, tool: null },
      });
    },
    async close() {
      closed = true;
      listeners.clear();
    },
  };

  function emit(event: NormalizedEvent) {
    if (closed) return;
    for (const listener of listeners) listener(event);
  }
}

/** A fake ACP adapter declaring a different capability profile. */
function fakeAcpAdapter(): HarnessAdapter {
  const listeners = new Set<(e: NormalizedEvent) => void>();
  return {
    kind: "deepseek-acp",
    capabilities: capabilities({ "approval.request": true, "run.cancel": true, "session.multiTurn": true }),
    async start() {
      const event: NormalizedEvent = {
        type: "session",
        at: AT,
        session: { sessionId: "acp-sess", harness: "deepseek-acp" },
      };
      for (const listener of listeners) listener(event);
      return { sessionId: "acp-sess", turnId: null };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async cancel() {},
    async decide() {},
    async close() {},
  };
}

/** Recursively deep-freeze so an adapter cannot mutate a shared event later. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("RP-H03 统一 Harness 事件与接口类型", () => {
  it("覆盖率包含 session、started、activity、approval、ended、unknown", () => {
    expect([...NORMALIZED_EVENT_TYPES].sort()).toEqual(
      ["activity", "approval", "ended", "session", "started", "unknown"].sort(),
    );
    for (const type of NORMALIZED_EVENT_TYPES) {
      expect(isNormalizedEventType(type)).toBe(true);
      expect(EVENT_STORAGE[type]).toBeTruthy();
    }
    expect(isNormalizedEventType("reasoning")).toBe(false);
  });

  it("两套假适配器通过类型检查并可各自驱动", async () => {
    const codex = fakeCodexAdapter();
    const acp = fakeAcpAdapter();

    // Compile-time proof: both are HarnessAdapter.
    const adapters: HarnessAdapter[] = [codex, acp];
    expect(adapters.map((a) => a.kind)).toEqual(["codex", "deepseek-acp"]);

    const seen: NormalizedEvent[] = [];
    const stop = codex.onEvent((e) => seen.push(e));
    await codex.start({ workdir: "/tmp/w", resumeSessionId: null, prompt: "hello", timeoutMs: 1000 });
    await codex.cancel("sess-1");
    stop();

    expect(seen.map((e) => e.type)).toEqual(["started", "ended"]);
    for (const event of seen) expect(isNormalizedEvent(event)).toBe(true);

    const acpSeen: NormalizedEvent[] = [];
    acp.onEvent((e) => acpSeen.push(e));
    await acp.start({ workdir: "/tmp/w", resumeSessionId: null, prompt: "hi", timeoutMs: 1000 });
    expect(acpSeen[0]?.type).toBe("session");
  });

  it("能力标志必须显式声明，未声明即 false", () => {
    const none = capabilities();
    for (const flag of CAPABILITY_FLAGS) expect(none[flag]).toBe(false);

    const codex = fakeCodexAdapter().capabilities;
    expect(codex["session.resume"]).toBe(true);
    expect(codex["approval.request"]).toBe(false);

    const acp = fakeAcpAdapter().capabilities;
    expect(acp["approval.request"]).toBe(true);
    expect(acp["session.resume"]).toBe(false);
  });

  it("事件分类与取值集合稳定", () => {
    expect(HARNESS_KINDS).toEqual(["codex", "deepseek-acp"]);
    expect(STOP_REASONS).toEqual(
      ["completed", "failed", "canceled", "interrupted", "refused", "unknown"],
    );
    expect(ACTIVITY_KINDS).toContain("tool_call");
    expect(APPROVAL_SCOPES).toContain("write");
  });

  it("投影后的最小事件只保留允许字段，不含任何 wire 字段", () => {
    const event: NormalizedEvent = deepFreeze({
      type: "activity",
      at: AT,
      session: { sessionId: "sess-1", harness: "codex" },
      turnId: "turn-1",
      activity: { kind: "tool_call", text: "读取 src/index.ts", tool: "read_file" },
    });

    expect(findForbiddenFields(event)).toEqual([]);
    // The whole serialized form is exactly the allowed keys.
    expect(Object.keys(JSON.parse(JSON.stringify(event))).sort()).toEqual(
      ["activity", "at", "session", "turnId", "type"].sort(),
    );
  });

  it("未经允许的原始 reasoning 与敏感字段一旦出现即被检出", () => {
    const leaked = {
      type: "activity",
      at: AT,
      session: { sessionId: "s", harness: "codex" },
      turnId: null,
      activity: { kind: "message", text: "ok", tool: null },
      // What a careless adapter might forward:
      reasoning: { text: "internal chain of thought" },
      wire: { method: "session/update", params: {} },
      environment: { OPENAI_API_KEY: "sk-live-xxx" },
    };

    const hits = findForbiddenFields(leaked);
    expect(hits).toEqual(
      expect.arrayContaining(["$.reasoning", "$.wire", "$.environment"]),
    );
    // Every forbidden name in the constant list is really checked.
    for (const field of FORBIDDEN_WIRE_FIELDS) {
      expect(findForbiddenFields({ [field]: 1 })).toContain(`$.${field}`);
    }
    // Nested leaks are found too.
    expect(findForbiddenFields({ a: { b: [{ token: "x" }] } })).toEqual(["$.a.b[0].token"]);
  });

  it("拒绝把原生载荷直接当作投影事件", () => {
    const nativeWire = {
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "hi" } } },
    };
    expect(isNormalizedEvent(nativeWire)).toBe(false);
    // A well-formed projection is accepted.
    expect(isNormalizedEvent({ type: "session", at: AT, session: SESSION })).toBe(true);
    // A malformed timestamp is rejected, not coerced.
    expect(isNormalizedEvent({ type: "session", at: "yesterday", session: SESSION })).toBe(false);
  });

  it("unknown 是一等分类，不当作错误，也不需要原始载荷", () => {
    const event: NormalizedEvent = {
      type: "unknown",
      at: AT,
      session: SESSION,
      nativeType: "session/update/unknown_v2",
    };
    expect(isNormalizedEvent(event)).toBe(true);
    expect(findForbiddenFields(event)).toEqual([]);
    expect(JSON.parse(JSON.stringify(event))).not.toHaveProperty("rawEvent");
  });

  it("关闭后不再分发事件", async () => {
    const adapter = fakeCodexAdapter();
    const seen: NormalizedEvent[] = [];
    adapter.onEvent((e) => seen.push(e));
    await adapter.close();
    await adapter.cancel("sess-1");
    expect(seen).toEqual([]);
  });
});

describe("RP-H03 regressions found in review", () => {
  it("把 snake_case 与表头写法的敏感字段也当作同一个字段", () => {
    // 原生协议里叫 `reasoning_content`、`api_key`、`raw_event`，HTTP 头叫
    // `Authorization`；只做精确驼峰匹配等于让它们全部溜过去。
    expect(findForbiddenFields({ reasoning_content: "chain" })).toEqual(["$.reasoning_content"]);
    expect(findForbiddenFields({ api_key: "sk-live" })).toEqual(["$.api_key"]);
    expect(findForbiddenFields({ raw_event: {} })).toEqual(["$.raw_event"]);
    expect(findForbiddenFields({ Authorization: "Bearer x" })).toEqual(["$.Authorization"]);
    expect(findForbiddenFields({ "api-key": "x" })).toEqual(["$.api-key"]);
  });

  it("遇到循环引用只报一次，而不是把栈撑爆", () => {
    const cyclic: Record<string, unknown> = { token: "x" };
    cyclic["self"] = cyclic;
    expect(findForbiddenFields(cyclic)).toEqual(["$.token"]);

    const list: unknown[] = [];
    list.push(list);
    expect(() => findForbiddenFields(list)).not.toThrow();
  });

  it("按类别校验必填载荷，而不是只看 type/at/session", () => {
    const session = { sessionId: "sess-1", harness: "codex" };
    // 缺 activity：过去只要 type/at/session 对就通过，消费方一读就 TypeError。
    expect(isNormalizedEvent({ type: "activity", at: AT, session, turnId: null })).toBe(false);
    expect(
      isNormalizedEvent({
        type: "activity",
        at: AT,
        session,
        turnId: null,
        activity: { kind: "not-a-kind", text: null, tool: null },
      }),
    ).toBe(false);
    expect(
      isNormalizedEvent({
        type: "activity",
        at: AT,
        session,
        turnId: null,
        activity: { kind: "message", text: "hi", tool: null },
      }),
    ).toBe(true);

    // 未知 harness 与缺 stopReason 的 ended 事件都不算合法。
    expect(isNormalizedEvent({ type: "session", at: AT, session: { sessionId: "s", harness: "other" } })).toBe(false);
    expect(isNormalizedEvent({ type: "ended", at: AT, session, turnId: null, error: null })).toBe(false);
    expect(
      isNormalizedEvent({
        type: "ended",
        at: AT,
        session,
        turnId: null,
        stopReason: "completed",
        error: null,
      }),
    ).toBe(true);

    // approval 需要 approvalId、scope 与 summary。
    expect(isNormalizedEvent({ type: "approval", at: AT, session, approvalId: "", scope: "read", summary: "x" })).toBe(false);
    expect(
      isNormalizedEvent({
        type: "approval",
        at: AT,
        session,
        approvalId: "appr-1",
        scope: "read",
        summary: "读一个文件",
      }),
    ).toBe(true);

    // unknown 需要 nativeType。
    expect(isNormalizedEvent({ type: "unknown", at: AT, session })).toBe(false);
    expect(isNormalizedEvent({ type: "unknown", at: AT, session, nativeType: "session/update" })).toBe(true);
  });
});
