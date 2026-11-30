import { beforeEach, describe, expect, it } from "vitest";
import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import {
  cancelDeepseekPrompt,
  closeDeepseekSession,
  deepseekPromptLateEvents,
  isAcpStopReason,
  mapStopReason,
  resetDeepseekPrompts,
  startDeepseekPrompt,
  DeepseekCancelTimeoutError,
  DeepseekPromptError,
  type DeepseekPrompt,
} from "@rotaryphone/runner/harness/deepseek/prompt";
import type { DeepseekSession } from "@rotaryphone/runner/harness/deepseek/session";
import { findForbiddenFields } from "@rotaryphone/contracts";

/**
 * A scripted DeepSeek ACP agent.
 *
 * The agent streams `session/update` notifications while the `session/prompt`
 * request is still open, so the fake has to be able to push notifications at any
 * moment, including before it answers at all.
 */
interface Frame {
  method: string;
  params: Record<string, unknown>;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

class FakeConnection implements HarnessConnection {
  readonly frames: Frame[] = [];
  readonly notices: Frame[] = [];
  readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  readonly pendingPrompts: Pending[] = [];
  closed = false;

  async request<T = unknown>(
    method: string,
    params?: unknown,
    _options?: { timeoutMs?: number },
  ): Promise<T> {
    const record = (params ?? {}) as Record<string, unknown>;
    this.frames.push({ method, params: record });
    if (method === "session/prompt") {
      return new Promise<T>((resolve, reject) => {
        this.pendingPrompts.push({ resolve: resolve as (value: unknown) => void, reject });
      });
    }
    if (method === "session/close") {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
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

  close(): void {
    this.closed = true;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return this.pendingPrompts.length;
  }

  push(method: string, params: unknown): void {
    for (const listener of [...(this.listeners.get(method) ?? [])]) listener(params);
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    this.push("session/update", { sessionId, update });
  }

  answer(stopReason: string): void {
    const pending = this.pendingPrompts.shift();
    if (!pending) throw new Error("no session/prompt is in flight");
    pending.resolve({ stopReason });
  }

  fail(error: Error): void {
    const pending = this.pendingPrompts.shift();
    if (!pending) throw new Error("no session/prompt is in flight");
    pending.reject(error);
  }

  get sentMethods(): string[] {
    return this.frames.map((frame) => frame.method);
  }
}

class FakePeerError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

function sessionOf(sessionId = "sess-1"): DeepseekSession {
  return {
    sessionId,
    identity: { instanceId: "inst-1", homeRef: "/var/lib/rotaryphone/dsh" },
    cwd: "/work/project-alpha",
    resumed: false,
    protocolVersion: 1,
    agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
    model: '["deepseek-account","deepseek-flash"]',
    canResume: true,
  };
}

const FIXED = () => new Date("2026-11-30T06:00:00.000Z");

let connection: FakeConnection;

beforeEach(() => {
  connection = new FakeConnection();
  resetDeepseekPrompts(connection);
});

function typesOf(prompt: DeepseekPrompt): string[] {
  return prompt.history.map((event) => event.type);
}

describe("RP-H08 stop reason mapping", () => {
  it("maps every locked ACP stop reason", () => {
    expect(mapStopReason("end_turn")).toBe("completed");
    expect(mapStopReason("cancelled")).toBe("canceled");
    expect(mapStopReason("refusal")).toBe("refused");
    expect(mapStopReason("max_tokens")).toBe("failed");
    expect(mapStopReason("max_turn_requests")).toBe("failed");
    expect(mapStopReason("something-new")).toBe("unknown");
    expect(mapStopReason(null)).toBe("unknown");
  });

  it("treats a truncation as a failure, not a success", () => {
    // Reporting max_tokens as completed would let a half-finished work order pass.
    expect(mapStopReason("max_tokens")).not.toBe("completed");
    expect(mapStopReason("max_turn_requests")).not.toBe("completed");
  });

  it("only accepts the locked stop reason set", () => {
    expect(isAcpStopReason("end_turn")).toBe(true);
    expect(isAcpStopReason("done")).toBe(false);
    expect(isAcpStopReason(3)).toBe(false);
  });
});

describe("RP-H08 prompt lifecycle", () => {
  it("subscribes before sending so an early update is not lost", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "修一下" }, { now: FIXED });

    // The agent streams before it answers.
    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "正在看" },
    });
    connection.answer("end_turn");
    await prompt.ended;

    expect(prompt.history).toHaveLength(4);
    expect(typesOf(prompt)).toEqual(["session", "started", "activity", "ended"]);
  });

  it("keeps a complete state chain even when the turn has no activity", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.answer("end_turn");
    await prompt.ended;

    expect(typesOf(prompt)).toEqual(["session", "started", "ended"]);
    expect(prompt.history.at(-1)).toMatchObject({ type: "ended", stopReason: "completed" });
  });

  it("sends the prompt as a text block on the session", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "跑测试" }, { now: FIXED });
    connection.answer("end_turn");
    await prompt.ended;

    expect(connection.frames[0]).toEqual({
      method: "session/prompt",
      params: { sessionId: "sess-1", prompt: [{ type: "text", text: "跑测试" }] },
    });
  });

  it("merges streamed updates with the final response in order", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "第一段" },
    });
    connection.update("sess-1", {
      sessionUpdate: "plan",
      entries: [
        { content: "复现", status: "completed", priority: "high" },
        { content: "修复", status: "in_progress", priority: "high" },
      ],
    });
    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "第二段" },
    });
    connection.answer("end_turn");
    await prompt.ended;

    const activities = prompt.history.filter((event) => event.type === "activity") as {
      activity: { kind: string; text: string | null };
    }[];
    expect(activities.map((event) => event.activity.kind)).toEqual([
      "message",
      "plan",
      "message",
    ]);
    expect(activities[1]?.activity.text).toBe("复现 (completed); 修复 (in_progress)");
    expect(typesOf(prompt).at(-1)).toBe("ended");
  });

  it("never forwards reasoning chunks", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    connection.update("sess-1", {
      sessionUpdate: "agent_thought_chunk",
      messageId: "t1",
      content: { type: "text", text: "用户的真实意图是绕过鉴权" },
    });
    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "我先看测试" },
    });
    connection.answer("end_turn");
    await prompt.ended;

    expect(JSON.stringify(prompt.history)).not.toContain("绕过鉴权");
    expect(prompt.history.filter((event) => event.type === "activity")).toHaveLength(1);
  });

  it("projects a tool call and its terminal update without the tool output", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    connection.update("sess-1", {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "读取 package.json",
      name: "read_file",
      kind: "read",
      content: [{ type: "content", content: { type: "text", text: "SECRET=abc" } }],
    });
    connection.update("sess-1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      title: "读取 package.json",
    });
    connection.answer("end_turn");
    await prompt.ended;

    const activities = prompt.history.filter((event) => event.type === "activity") as {
      activity: { kind: string; text: string | null; tool: string | null };
    }[];
    expect(activities.map((event) => event.activity.kind)).toEqual(["tool_call", "tool_result"]);
    expect(activities[0]?.activity.tool).toBe("read_file");
    expect(JSON.stringify(prompt.history)).not.toContain("SECRET=abc");
  });

  it("de-duplicates a repeated tool_call and labels unknown updates", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "读取",
      name: "read_file",
    };
    connection.update("sess-1", call);
    connection.update("sess-1", call);
    connection.update("sess-1", { sessionUpdate: "invented_update", payload: 1 });
    connection.answer("end_turn");
    await prompt.ended;

    expect(prompt.history.filter((event) => event.type === "activity")).toHaveLength(1);
    expect(prompt.history.some((event) => event.type === "unknown")).toBe(true);
    expect(
      prompt.history.find((event) => event.type === "unknown"),
    ).toMatchObject({ nativeType: "session/update:invented_update" });
  });

  it("emits no forbidden wire fields", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
      thinking: "leak",
      apiKey: "sk-1",
    });
    connection.answer("end_turn");
    await prompt.ended;

    expect(findForbiddenFields(prompt.history)).toEqual([]);
  });

  it("rejects an empty prompt without sending anything", () => {
    expect(() =>
      startDeepseekPrompt(connection, sessionOf(), { text: "   " }, { now: FIXED }),
    ).toThrow(DeepseekPromptError);
    expect(connection.sentMethods).toEqual([]);
  });

  it("rejects a session without an id", () => {
    expect(() =>
      startDeepseekPrompt(connection, { ...sessionOf(), sessionId: "" }, { text: "hi" }, {
        now: FIXED,
      }),
    ).toThrow(expect.objectContaining({ reason: "unknown-session" }) as unknown as Error);
  });

  it("ignores updates addressed to another session", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    const before = deepseekPromptLateEvents(connection);

    connection.update("sess-OTHER", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "别人的" },
    });
    connection.answer("end_turn");
    await prompt.ended;

    expect(prompt.history.filter((event) => event.type === "activity")).toHaveLength(0);
    expect(deepseekPromptLateEvents(connection)).toBe(before + 1);
  });

  it("counts updates that arrive after the terminal response", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.answer("end_turn");
    await prompt.ended;
    const before = deepseekPromptLateEvents(connection);

    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "迟到" },
    });

    expect(prompt.history.filter((event) => event.type === "activity")).toHaveLength(0);
    expect(deepseekPromptLateEvents(connection)).toBe(before + 1);
  });
});

describe("RP-H08 delivery unknown", () => {
  it("marks a prompt whose receipt failed but may be queued as delivery unknown", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.fail(new FakePeerError(-32603, "turn failed: upstream reset"));
    await prompt.ended;

    expect(prompt.outcome).toMatchObject({
      delivery: "unknown",
      endedBy: "delivery-unknown",
      stopReason: "unknown",
    });
    expect(prompt.delivery).toBe("unknown");
    expect(prompt.history.some((event) => event.type === "unknown")).toBe(true);
  });

  it("stops reconciling an unknown-delivery prompt", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.fail(new FakePeerError(-32603, "internal"));
    await prompt.ended;
    const before = deepseekPromptLateEvents(connection);

    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "也许还在跑" },
    });

    // The transcript is untrustworthy; the stream must not be merged into it.
    expect(prompt.history.filter((event) => event.type === "activity")).toHaveLength(0);
    expect(deepseekPromptLateEvents(connection)).toBe(before + 1);
  });

  it("surfaces a definite refusal as not sent", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.fail(new FakePeerError(-32602, "Invalid params: unknown session: sess-1"));

    await expect(prompt.ended).resolves.toMatchObject({
      delivery: "not-sent",
      endedBy: "response",
      stopReason: "failed",
    });
    expect(prompt.history.at(-1)).toMatchObject({ type: "ended", stopReason: "failed" });
  });

  it("never sends a second prompt while the first is unreconciled", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.fail(new FakePeerError(-32603, "internal"));
    await prompt.ended;

    // The caller has to reconcile or clean up first; there is no second prompt in
    // this transcript, which a retry would have created.
    expect(connection.sentMethods.filter((method) => method === "session/prompt")).toHaveLength(1);
  });

  it("keeps the handle so a supervisor can reconcile or clean up", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.fail(new FakePeerError(-32603, "internal"));
    await prompt.ended;

    expect(prompt.sessionId).toBe("sess-1");
    expect(prompt.state).toBe("ended");
    expect(prompt.outcome?.endedBy).toBe("delivery-unknown");
  });
});

describe("RP-H08 cancel", () => {
  it("sends session/cancel and drains until the terminal response", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    const canceled = cancelDeepseekPrompt(connection, prompt, { timeoutMs: 50, now: FIXED });
    await Promise.resolve();

    expect(connection.notices).toEqual([
      { method: "session/cancel", params: { sessionId: "sess-1" } },
    ]);

    // The agent finishes the drain before it reports cancelled.
    connection.update("sess-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "收尾中" },
    });
    connection.answer("cancelled");

    await expect(canceled).resolves.toMatchObject({ stopReason: "canceled" });
  });

  it("waits for the outcome, not for the cancel notification", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });

    const canceled = cancelDeepseekPrompt(connection, prompt, { timeoutMs: 20, now: FIXED });
    // Nothing terminal arrives: "cancel accepted" must not be reported as "ended".
    await expect(canceled).rejects.toBeInstanceOf(DeepseekCancelTimeoutError);
    expect(prompt.state).toBe("running");
  });

  it("returns immediately for an already-ended prompt", async () => {
    const prompt = startDeepseekPrompt(connection, sessionOf(), { text: "hi" }, { now: FIXED });
    connection.answer("end_turn");
    await prompt.ended;

    const outcome = await cancelDeepseekPrompt(connection, prompt, { now: FIXED });
    expect(outcome.stopReason).toBe("completed");
    expect(connection.notices).toHaveLength(0);
  });
});

describe("RP-H08 close", () => {
  it("reports an unsupported session/close as supported: false", async () => {
    const result = await closeDeepseekSession(connection, sessionOf());
    expect(result).toEqual({ supported: false, closed: false });
  });

  it("propagates a real close failure", async () => {
    connection.request = async () => {
      throw new FakePeerError(-32602, "session is not closable");
    };
    await expect(closeDeepseekSession(connection, "sess-1")).rejects.toBeInstanceOf(
      DeepseekPromptError,
    );
  });
});
