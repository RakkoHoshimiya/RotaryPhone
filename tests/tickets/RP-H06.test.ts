// @vitest-environment node
import { describe, expect, it, beforeEach } from "vitest";
import {
  APPROVAL_DECISIONS,
  CODEX_APPROVAL_METHODS,
  CodexApprovalError,
  UNSUPPORTED_CODEX_REQUESTS,
  codexApprovalReceipts,
  listCodexApprovals,
  onCodexApproval,
  registerCodexApprovals,
  resetCodexApprovals,
  respondApproval,
  toApprovalEvent,
} from "@rotaryphone/runner/harness/codex/approval";
import type { CodexApprovalRequest } from "@rotaryphone/runner/harness/codex/approval";
import type { HarnessConnection, NotificationListener, RequestHandler } from "@rotaryphone/runner/harness/jsonl";

/** What the fake peer recorded for one reverse request it sent us. */
interface PeerAnswer {
  method: string;
  nativeId: number;
  params: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * A connection that lets a test play the Codex side: it sends reverse requests
 * and records exactly what came back. It implements only the transport surface
 * the approval layer is allowed to use.
 */
class FakeConnection implements HarnessConnection {
  readonly handlers = new Map<string, RequestHandler>();
  readonly answers: PeerAnswer[] = [];
  readonly notices: Array<{ method: string; params: unknown }> = [];
  private nextId = 100;
  closed = false;

  async request<T = unknown>(): Promise<T> {
    throw new Error("the approval layer must never open a new request");
  }

  notify(method: string, params?: unknown): boolean {
    this.notices.push({ method, params });
    return true;
  }

  onNotification(_method: string, _listener: NotificationListener): () => void {
    return () => {};
  }

  onAnyNotification(_listener: NotificationListener): () => void {
    return () => {};
  }

  handleRequest(method: string, handler: RequestHandler): () => void {
    this.handlers.set(method, handler);
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method);
    };
  }

  close(): void {
    this.closed = true;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return 0;
  }

  /** Sends a reverse request the way the real transport does: awaits the handler. */
  async reverse(method: string, params: unknown, nativeId?: number): Promise<PeerAnswer> {
    const id = nativeId ?? this.nextId++;
    const handler = this.handlers.get(method);
    const record: PeerAnswer = { method, nativeId: id, params };
    this.answers.push(record);
    if (!handler) {
      record.error = { code: -32601, message: `method not found: ${method}` };
      return record;
    }
    try {
      record.result = await handler(params);
    } catch (error) {
      const payload = error as { code?: unknown; message?: unknown };
      record.error = {
        code: typeof payload.code === "number" ? payload.code : -32603,
        message: typeof payload.message === "string" ? payload.message : String(error),
      };
    }
    return record;
  }
}

/** The exact params both locked Codex schemas require. */
function commandParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemId: "item-1",
    startedAtMs: 1_700_000_000_000,
    threadId: "thread-1",
    turnId: "turn-1",
    command: "rm -rf build && npm run build",
    cwd: "/work/project-alpha",
    reason: "to rebuild the bundle",
    ...overrides,
  };
}

function fileParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemId: "item-2",
    startedAtMs: 1_700_000_000_000,
    threadId: "thread-1",
    turnId: "turn-1",
    reason: "write the generated client",
    ...overrides,
  };
}

const SESSION = { sessionId: "thread-1", harness: "codex" as const };

function fresh(): FakeConnection {
  const connection = new FakeConnection();
  registerCodexApprovals(connection, { timeoutMs: 0 });
  return connection;
}

/** Waits until one approval with the expected method is registered. */
async function awaitPending(connection: FakeConnection, method: string): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (listCodexApprovals(connection).some((request) => request.method === method)) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`no pending ${method} approval appeared`);
}

describe("RP-H06 approval wiring", () => {
  beforeEach(() => {
    // Each test builds its own connection; nothing is shared.
  });

  it("registers handlers for both command and file approval requests", () => {
    const connection = fresh();
    for (const method of CODEX_APPROVAL_METHODS) {
      expect(connection.handlers.has(method)).toBe(true);
    }
    resetCodexApprovals(connection);
  });

  it("is idempotent: registering twice does not double-dispatch", async () => {
    const connection = fresh();
    registerCodexApprovals(connection, { timeoutMs: 0 });
    const seen: CodexApprovalRequest[] = [];
    onCodexApproval(connection, (request) => seen.push(request));

    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");
    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "allow");

    expect((await pending).result).toEqual({ decision: "accept" });
    expect(seen).toHaveLength(1);
    resetCodexApprovals(connection);
  });

  it("derives a stable approval id from the native item id", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    const [request] = listCodexApprovals(connection);
    expect(request?.approvalId).toBe("codex:item/commandExecution/requestApproval:item-1");
    expect(request?.scope).toBe("execute");
    expect(request?.alternatives).toEqual([...APPROVAL_DECISIONS]);

    respondApproval(connection, request!.approvalId, "deny");
    await pending;
    resetCodexApprovals(connection);
  });

  it("binds the decision to one thread and turn", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      "item/fileChange/requestApproval",
      fileParams({ threadId: "thread-9", turnId: "turn-9" }),
    );
    await awaitPending(connection, "item/fileChange/requestApproval");

    const [request] = listCodexApprovals(connection);
    expect(request?.threadId).toBe("thread-9");
    expect(request?.turnId).toBe("turn-9");
    const event = toApprovalEvent(request!, SESSION);
    expect(event).toMatchObject({
      type: "approval",
      session: { sessionId: "thread-1", harness: "codex" },
      scope: "write",
    });

    respondApproval(connection, request!.approvalId, "allow");
    await pending;
    resetCodexApprovals(connection);
  });
});

describe("RP-H06 decisions", () => {
  it("maps allow to accept", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    const receipt = respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "allow");
    expect(receipt.nativeDecision).toBe("accept");
    expect((await pending).result).toEqual({ decision: "accept" });
    resetCodexApprovals(connection);
  });

  it("maps deny to decline", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny");
    expect((await pending).result).toEqual({ decision: "decline" });
    resetCodexApprovals(connection);
  });

  it("maps deny_and_interrupt to cancel", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/fileChange/requestApproval", fileParams());
    await awaitPending(connection, "item/fileChange/requestApproval");

    respondApproval(connection, "codex:item/fileChange/requestApproval:item-2", "deny_and_interrupt");
    expect((await pending).result).toEqual({ decision: "cancel" });
    resetCodexApprovals(connection);
  });

  it("never offers a session-wide decision", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    // This is the property the plan cares about: the alternatives a human may
    // pick from contain no standing grant.
    const [request] = listCodexApprovals(connection);
    expect(request?.alternatives).not.toContain("acceptForSession");
    expect(request?.alternatives.every((value) => ["allow", "deny", "deny_and_interrupt"].includes(value))).toBe(
      true,
    );

    respondApproval(connection, request!.approvalId, "deny");
    await pending;
    resetCodexApprovals(connection);
  });
});

describe("RP-H06 scope cannot grow", () => {
  it("refuses acceptForSession instead of forwarding it", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    // The caller forwards the native vocabulary by mistake. Forwarding this one
    // would remove the prompt for the rest of the session.
    let caught: unknown;
    try {
      respondApproval(
        connection,
        "codex:item/commandExecution/requestApproval:item-1",
        "acceptForSession" as never,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexApprovalError);
    expect((caught as CodexApprovalError).reason).toBe("widening-decision");

    // The request is still pending, and the peer has not been answered.
    expect(listCodexApprovals(connection)[0]?.pending).toBe(true);
    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny");
    expect((await pending).result).toEqual({ decision: "decline" });
    expect(connection.answers).toHaveLength(1);
    resetCodexApprovals(connection);
  });

  it("refuses the execpolicy and network amendment decisions", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    for (const widening of ["acceptWithExecpolicyAmendment", "applyNetworkPolicyAmendment"]) {
      expect(() =>
        respondApproval(
          connection,
          "codex:item/commandExecution/requestApproval:item-1",
          widening as never,
        ),
      ).toThrowError(CodexApprovalError);
    }
    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny");
    await pending;
    resetCodexApprovals(connection);
  });

  it("refuses an unrecognised decision locally", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    expect(() =>
      respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "ok" as never),
    ).toThrowError(/unrecognised decision/);
    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny");
    await pending;
    resetCodexApprovals(connection);
  });
});

describe("RP-H06 exactly one answer", () => {
  it("does not answer the peer twice", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "allow");
    expect(() =>
      respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny"),
    ).toThrowError(/already answered/);

    expect((await pending).result).toEqual({ decision: "accept" });
    // One request in, one decision out — the second attempt never reached the wire.
    expect(connection.answers).toHaveLength(1);
    resetCodexApprovals(connection);
  });

  it("counts duplicate attempts on the receipt", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "deny");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() =>
        respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "allow"),
      ).toThrowError(/already answered/);
    }
    await pending;

    const [receipt] = codexApprovalReceipts(connection);
    expect(receipt?.decision).toBe("deny");
    expect(receipt?.duplicateAttempts).toBe(2);
    resetCodexApprovals(connection);
  });

  it("rejects an unknown approval id", () => {
    const connection = fresh();
    expect(() => respondApproval(connection, "codex:nope:item-9", "allow")).toThrowError(
      /no approval codex:nope:item-9 is registered/,
    );
    resetCodexApprovals(connection);
  });

  it("rejects an answer after the connection closed", async () => {
    const connection = fresh();
    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    await awaitPending(connection, "item/commandExecution/requestApproval");

    connection.closed = true;
    let caught: unknown;
    try {
      respondApproval(connection, "codex:item/commandExecution/requestApproval:item-1", "allow");
    } catch (error) {
      caught = error;
    }
    expect((caught as CodexApprovalError).reason).toBe("closed");
    // Closing is not a grant: dropping the runtime settles the reverse request as
    // an error, never as an `accept`.
    resetCodexApprovals(connection);
    const answer = await pending;
    expect(answer.error?.code).toBe(-32800);
  });
});

describe("RP-H06 unknown request kinds", () => {
  it("refuses every unsupported server request with an error, never an accept", async () => {
    const connection = fresh();
    for (const method of UNSUPPORTED_CODEX_REQUESTS) {
      expect(connection.handlers.has(method)).toBe(true);
      const answer = await connection.reverse(method, { threadId: "thread-1", turnId: "turn-1" });
      expect(answer.error?.code).toBe(-32601);
      expect(answer.result).toBeUndefined();
    }
    const receipts = codexApprovalReceipts(connection);
    expect(receipts.every((receipt) => receipt.decision === "refused")).toBe(true);
    resetCodexApprovals(connection);
  });

  it("records an unregistered request kind as a refusal, not a silent success", async () => {
    const connection = fresh();
    // A method this build has never seen: the transport answers -32601 because no
    // handler is installed, which is also fail-closed.
    const answer = await connection.reverse("item/futureThing/requestApproval", {});
    expect(answer.error?.code).toBe(-32601);
    resetCodexApprovals(connection);
  });

  it("rejects a request missing the required fields", async () => {
    const connection = fresh();
    const answer = await connection.reverse("item/commandExecution/requestApproval", {
      itemId: "item-1",
      threadId: "thread-1",
      // turnId and startedAtMs are missing.
    });
    expect(answer.error?.code).toBe(-32602);
    expect(answer.error?.message).toMatch(/malformed item\/commandExecution\/requestApproval/);
    expect(listCodexApprovals(connection)).toHaveLength(0);
    resetCodexApprovals(connection);
  });
});

describe("RP-H06 timeout fails closed", () => {
  it("declines a request nobody answered", async () => {
    const connection = new FakeConnection();
    const warnings: string[] = [];
    registerCodexApprovals(connection, {
      timeoutMs: 20,
      logger: { warn: (message) => warnings.push(message) },
    });

    const pending = connection.reverse("item/commandExecution/requestApproval", commandParams());
    const answer = await pending;

    expect(answer.result).toEqual({ decision: "decline" });
    expect(warnings.some((line) => line.includes("timed out; denying"))).toBe(true);
    const [receipt] = codexApprovalReceipts(connection);
    expect(receipt?.decision).toBe("timed-out");
    expect(receipt?.nativeDecision).toBe("decline");
    resetCodexApprovals(connection);
  });

  it("does not also answer a request that was decided in time", async () => {
    const connection = new FakeConnection();
    registerCodexApprovals(connection, { timeoutMs: 30 });
    const pending = connection.reverse("item/fileChange/requestApproval", fileParams());
    await awaitPending(connection, "item/fileChange/requestApproval");
    respondApproval(connection, "codex:item/fileChange/requestApproval:item-2", "allow");

    expect((await pending).result).toEqual({ decision: "accept" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(codexApprovalReceipts(connection)).toHaveLength(1);
    resetCodexApprovals(connection);
  });
});

describe("RP-H06 summaries are safe to show", () => {
  it("describes a command request in one line", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      "item/commandExecution/requestApproval",
      commandParams({ command: "npm run build\n  --watch", reason: "rebuild" }),
    );
    await awaitPending(connection, "item/commandExecution/requestApproval");

    const [request] = listCodexApprovals(connection);
    expect(request?.summary).toBe("执行命令：npm run build --watch（rebuild）");
    expect(request!.summary.includes("\n")).toBe(false);
    respondApproval(connection, request!.approvalId, "deny");
    await pending;
    resetCodexApprovals(connection);
  });

  it("describes a file request by path", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      "item/fileChange/requestApproval",
      fileParams({ fileChanges: [{ path: "src/generated/client.ts" }, { path: "docs/api.md" }] }),
    );
    await awaitPending(connection, "item/fileChange/requestApproval");

    const [request] = listCodexApprovals(connection);
    expect(request?.summary).toBe("写入文件：src/generated/client.ts, docs/api.md（write the generated client）");
    respondApproval(connection, request!.approvalId, "deny");
    await pending;
    resetCodexApprovals(connection);
  });

  it("redacts credentials that appear in the command", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      "item/commandExecution/requestApproval",
      commandParams({ command: "curl -H 'Authorization: Bearer abcdef123456' https://x.test", reason: null }),
    );
    await awaitPending(connection, "item/commandExecution/requestApproval");

    const [request] = listCodexApprovals(connection);
    expect(request?.summary).not.toContain("abcdef123456");
    expect(request?.summary).toContain("[redacted]");
    respondApproval(connection, request!.approvalId, "deny");
    await pending;
    resetCodexApprovals(connection);
  });
});
