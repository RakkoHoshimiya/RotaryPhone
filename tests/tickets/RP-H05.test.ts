import { beforeEach, describe, expect, it } from "vitest";
import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import {
  CodexInterruptTimeoutError,
  CodexTurnError,
  codexTurnLateEvents,
  interruptCodexTurn,
  resetCodexTurns,
  startCodexTurn,
  type CodexTurn,
} from "@rotaryphone/runner/harness/codex/turn";
import type { CodexThread } from "@rotaryphone/runner/harness/codex/thread";
import { findForbiddenFields } from "@rotaryphone/contracts";

/**
 * A scripted Codex app-server that can push notifications at any moment.
 *
 * The point of these tests is the *ordering* the native protocol allows: Codex may
 * announce a turn before it answers `turn/start`, it may complete one before that
 * answer arrives, and it may re-send items after a reconnect. A fake that only
 * answered requests could not exercise any of that.
 */
interface Frame {
  method: string;
  params: Record<string, unknown>;
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

class FakeConnection implements HarnessConnection {
  readonly frames: Frame[] = [];
  readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  readonly pendingStarts: Pending[] = [];
  closed = false;

  interruptAnswer: () => Promise<unknown> = async () => ({});

  async request<T = unknown>(
    method: string,
    params?: unknown,
    _options?: { timeoutMs?: number },
  ): Promise<T> {
    this.frames.push({ method, params: (params ?? {}) as Record<string, unknown> });
    if (method === "turn/start") {
      // The test decides when (and whether) Codex answers.
      return new Promise<T>((resolve, reject) => {
        this.pendingStarts.push({ resolve: resolve as (value: unknown) => void, reject });
      });
    }
    if (method === "turn/interrupt") {
      return (await this.interruptAnswer()) as T;
    }
    throw new Error(`unexpected method ${method}`);
  }

  notify(): boolean {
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
    return this.pendingStarts.length;
  }

  /** Push a native notification, the way the reader loop would. */
  push(method: string, params: unknown): void {
    for (const listener of [...(this.listeners.get(method) ?? [])]) listener(params);
  }

  answerStart(turnId: string): void {
    const pending = this.pendingStarts.shift();
    if (!pending) throw new Error("no turn/start is in flight");
    pending.resolve({ turn: { id: turnId, status: "inProgress", items: [] } });
  }

  failStart(error: Error): void {
    const pending = this.pendingStarts.shift();
    if (!pending) throw new Error("no turn/start is in flight");
    pending.reject(error);
  }

  get sent(): string[] {
    return this.frames.map((frame) => frame.method);
  }

  paramOf(method: string): Record<string, unknown> {
    const frame = this.frames.find((candidate) => candidate.method === method);
    if (!frame) throw new Error(`no ${method} frame was sent`);
    return frame.params;
  }
}

class FakeClosedError extends Error {
  readonly sent: boolean;
  constructor(sent: boolean) {
    super("stream ended");
    this.name = "JsonlClosedError";
    this.sent = sent;
  }
}

class FakeRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

const THREAD: CodexThread = {
  threadId: "thread-1",
  identity: { instanceId: "inst-1", homeRef: "/var/lib/rotaryphone/codex" },
  cwd: "/work/project-alpha",
  resumed: false,
  userAgent: "rotaryphone/0.172.0",
};

const FIXED = () => new Date("2026-11-30T06:00:00.000Z");

function collect(turn: CodexTurn): { types: string[]; events: unknown[] } {
  const events: { type: string }[] = [];
  turn.subscribe((event) => {
    events.push(event);
  });
  return {
    get types() {
      return events.map((event) => event.type);
    },
    events,
  } as { types: string[]; events: unknown[] };
}

let connection: FakeConnection;

beforeEach(() => {
  connection = new FakeConnection();
  resetCodexTurns(connection);
});

describe("RP-H05 turn start", () => {
  it("subscribes before sending so an early turn/started is not lost", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "修复登录" }, { now: FIXED });
    await Promise.resolve();

    // Codex announces the turn before it answers turn/start.
    connection.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    connection.answerStart("turn-1");

    const turn = await started;
    expect(turn.turnId).toBe("turn-1");
    expect(turn.history.map((event) => event.type)).toEqual(["started"]);
    expect(turn.state).toBe("running");
  });

  it("sends the prompt as a text input on the thread", async () => {
    const started = startCodexTurn(
      connection,
      THREAD,
      { text: "跑测试", clientUserMessageId: "msg-9" },
      { now: FIXED },
    );
    await Promise.resolve();
    connection.answerStart("turn-1");
    await started;

    expect(connection.paramOf("turn/start")).toEqual({
      threadId: "thread-1",
      input: [{ type: "text", text: "跑测试" }],
      clientUserMessageId: "msg-9",
    });
  });

  it("treats an accepted turn/start as running, not as finished", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    expect(turn.state).toBe("running");
    expect(turn.outcome).toBeNull();
  });

  it("rejects an empty prompt without sending anything", async () => {
    await expect(
      startCodexTurn(connection, THREAD, { text: "  " }, { now: FIXED }),
    ).rejects.toBeInstanceOf(CodexTurnError);
    expect(connection.sent).toEqual([]);
  });

  it("fails loudly when Codex accepts a turn without an id it can track", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    const pending = connection.pendingStarts.shift();
    pending?.resolve({ turn: { status: "inProgress" } });
    await expect(started).rejects.toMatchObject({ reason: "rejected" });
  });

  it("reports a native rejection with its code", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.failStart(new FakeRpcError(-32600, "thread not found"));
    await expect(started).rejects.toMatchObject({ reason: "rejected" });
  });
});

describe("RP-H05 activity projection", () => {
  it("projects an agent message and drops reasoning entirely", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "已经修好了" },
    });
    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i2", type: "reasoning", text: "隐秘的推理过程", summary: ["先看日志"] },
    });

    const activities = turn.history.filter((event) => event.type === "activity");
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ activity: { kind: "message", text: "已经修好了" } });
    // The reasoning text must not survive anywhere in the projected payload.
    expect(JSON.stringify(turn.history)).not.toContain("隐秘的推理过程");
  });

  it("maps a command execution to tool_call then tool_result without the output", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("item/started", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "c1", type: "commandExecution", command: "pnpm test" },
    });
    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        id: "c1",
        type: "commandExecution",
        command: "pnpm test",
        aggregatedOutput: "SECRET_TOKEN=abc123",
        exitCode: 0,
      },
    });

    const activities = turn.history.filter((event) => event.type === "activity") as {
      activity: { kind: string; text: string | null; tool: string | null };
    }[];
    expect(activities.map((event) => event.activity.kind)).toEqual(["tool_call", "tool_result"]);
    expect(activities[0]?.activity.tool).toBe("commandExecution");
    // Tool output belongs in the artifact; it must not ride along in the stream.
    expect(JSON.stringify(turn.history)).not.toContain("SECRET_TOKEN");
  });

  it("projects a plan item as a plan activity", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "p1", type: "plan", text: "1. 复现\n2. 修复" },
    });

    expect(turn.history.at(-1)).toMatchObject({
      type: "activity",
      activity: { kind: "plan", text: "1. 复现 2. 修复" },
    });
  });

  it("catalogues an item type it does not know instead of dropping it", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "x1", type: "futureThing", text: "?" },
    });

    expect(turn.history.at(-1)).toMatchObject({
      type: "unknown",
      nativeType: "item:futureThing",
    });
  });

  it("de-duplicates a repeated item replayed after a reconnect", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const completed = {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "一次" },
    };
    connection.push("item/completed", completed);
    connection.push("item/completed", completed);
    connection.push("item/completed", completed);

    const messages = turn.history.filter(
      (event) => event.type === "activity" && event.activity.kind === "message",
    );
    expect(messages).toHaveLength(1);
  });

  it("counts a late item that arrives after the turn ended", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    const before = turn.history.length;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "late", type: "agentMessage", text: "迟到" },
    });

    expect(turn.history).toHaveLength(before);
    expect(codexTurnLateEvents(connection)).toBeGreaterThan(0);
  });

  it("emits no forbidden wire fields in any projected event", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "ok", reasoning: "leak", apiKey: "sk-1" },
    });
    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [], environment: { apiKey: "sk-1" } },
    });

    expect(findForbiddenFields(turn.history)).toEqual([]);
  });
});

describe("RP-H05 terminal states", () => {
  it("ends the turn on turn/completed and normalizes the stop reason", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });

    const outcome = await turn.ended;
    expect(outcome).toMatchObject({
      stopReason: "completed",
      endedBy: "notification",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(turn.state).toBe("ended");
    expect(turn.history.at(-1)).toMatchObject({ type: "ended", stopReason: "completed" });
  });

  it("carries the redacted failure message on a failed turn", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: {
        id: "turn-1",
        status: "failed",
        items: [],
        error: { message: "context window exceeded" },
      },
    });

    await expect(turn.ended).resolves.toMatchObject({
      stopReason: "failed",
      error: "context window exceeded",
    });
  });

  it("maps a native interrupted status to interrupted", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "interrupted", items: [] },
    });
    await expect(turn.ended).resolves.toMatchObject({ stopReason: "interrupted" });
  });

  it("survives turn/completed arriving with no turn id at all", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;
    const before = codexTurnLateEvents(connection);

    connection.push("turn/completed", { threadId: "thread-1", turn: { status: "completed" } });

    expect(turn.state).toBe("running");
    expect(codexTurnLateEvents(connection)).toBe(before + 1);
  });

  it("marks a turn whose turn/start was sent and then lost as unknown, keeping the reference", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.failStart(new FakeClosedError(true));

    const turn = await started;
    expect(turn.outcome).toMatchObject({ stopReason: "unknown", endedBy: "eof" });
    expect(turn.state).toBe("ended");
    // The reference survives: a supervisor can still look for an orphan turn.
    expect(turn.history.some((event) => event.type === "unknown")).toBe(true);
    expect(turn.threadId).toBe("thread-1");
  });

  it("does not claim a turn started when the frame was never written", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.failStart(new FakeClosedError(false));

    const turn = await started;
    expect(turn.outcome).toMatchObject({ stopReason: "unknown", endedBy: "eof", error: null });
  });

  it("resolves the end promise only once even if Codex repeats the completion", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const completed = {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    };
    connection.push("turn/completed", completed);
    connection.push("turn/completed", completed);

    const endedEvents = turn.history.filter((event) => event.type === "ended");
    expect(endedEvents).toHaveLength(1);
    await expect(turn.ended).resolves.toMatchObject({ stopReason: "completed" });
  });
});

describe("RP-H05 interrupt", () => {
  it("sends turn/interrupt with the native ids and waits for the terminal state", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    // Codex only reports the terminal state after the interrupt; the call must not
    // return merely because the interrupt was accepted.
    const interrupted = interruptCodexTurn(connection, turn, { now: FIXED });
    await Promise.resolve();
    await Promise.resolve();
    expect(connection.paramOf("turn/interrupt")).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });

    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });

    // A completed turn that we asked to interrupt is an interrupted turn.
    await expect(interrupted).resolves.toMatchObject({ stopReason: "interrupted" });
  });

  it("reports a timeout when no terminal state arrives after the interrupt", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const interrupted = interruptCodexTurn(connection, turn, { timeoutMs: 20, now: FIXED });
    await expect(interrupted).rejects.toBeInstanceOf(CodexInterruptTimeoutError);
    // The turn is still running: a timeout is not permission to pretend it ended.
    expect(turn.state).toBe("running");
  });

  it("returns immediately for a turn that already ended", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;
    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });

    const outcome = await interruptCodexTurn(connection, turn, { now: FIXED });
    expect(outcome.stopReason).toBe("completed");
    expect(connection.sent).not.toContain("turn/interrupt");
  });

  it("refuses to interrupt a queued turn Codex never started", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    // Codex acknowledges the turn but has not emitted turn/started yet.
    const pending = connection.pendingStarts.shift();
    pending?.resolve({ turn: { id: "turn-queued", status: "inProgress", startedAt: null } });
    const turn = await started;

    await expect(
      interruptCodexTurn(connection, turn, { waitForStartMs: 5, now: FIXED }),
    ).rejects.toMatchObject({ turnId: null });
    expect(connection.sent).not.toContain("turn/interrupt");
  });

  it("works through the handle as well as the helper", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const interrupted = turn.interrupt({ timeoutMs: 50 });
    await Promise.resolve();
    await Promise.resolve();
    connection.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "interrupted", items: [] },
    });
    await expect(interrupted).resolves.toMatchObject({ stopReason: "interrupted" });
  });
});

describe("RP-H05 isolation between turns and connections", () => {
  it("does not let a second turn steal the first one's notifications", async () => {
    const first = startCodexTurn(connection, THREAD, { text: "one" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const a = await first;

    const second = startCodexTurn(connection, THREAD, { text: "two" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-2");
    const b = await second;

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-2",
      item: { id: "m2", type: "agentMessage", text: "只属于第二回" },
    });

    expect(a.history.some((event) => event.type === "activity")).toBe(false);
    expect(b.history.some((event) => event.type === "activity")).toBe(true);
  });

  it("keeps subscriptions from leaking after unsubscribe", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const seen: string[] = [];
    const unsubscribe = turn.subscribe((event) => seen.push(event.type));
    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "一" },
    });
    unsubscribe();
    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i2", type: "agentMessage", text: "二" },
    });

    expect(seen).toEqual(["activity"]);
    // History still records both: the pump is independent of listeners.
    expect(turn.history.filter((event) => event.type === "activity")).toHaveLength(2);
  });

  it("does not let one subscriber's throw stop the others", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    const seen: string[] = [];
    turn.subscribe(() => {
      throw new Error("bad listener");
    });
    turn.subscribe((event) => seen.push(event.type));

    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "ok" },
    });
    expect(seen).toEqual(["activity"]);
  });

  it("stops delivering once the router is reset", async () => {
    const started = startCodexTurn(connection, THREAD, { text: "hi" }, { now: FIXED });
    await Promise.resolve();
    connection.answerStart("turn-1");
    const turn = await started;

    resetCodexTurns(connection);
    connection.push("item/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "醒来后" },
    });
    expect(turn.history.filter((event) => event.type === "activity")).toHaveLength(0);
  });
});
