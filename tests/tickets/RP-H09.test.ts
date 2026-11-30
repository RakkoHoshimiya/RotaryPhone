// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  ACP_PERMISSION_METHOD,
  AcpApprovalError,
  PERMANENT_OPTION_KINDS,
  PERMISSION_DECISIONS,
  acpApprovalReceipts,
  cancelSessionApprovals,
  listAcpApprovals,
  onAcpApproval,
  readPermissionOptions,
  registerAcpApprovals,
  resetAcpApprovals,
  respondPermission,
  respondPermissionWithOption,
  selectOption,
  toAcpApprovalEvent,
} from "@rotaryphone/runner/harness/deepseek/approval";
import type { AcpApprovalRequest } from "@rotaryphone/runner/harness/deepseek/approval";
import type { HarnessConnection, NotificationListener, RequestHandler } from "@rotaryphone/runner/harness/jsonl";

interface PeerAnswer {
  method: string;
  params: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Plays the ACP agent side: sends permission requests, records the answers. */
class FakeConnection implements HarnessConnection {
  readonly handlers = new Map<string, RequestHandler>();
  readonly answers: PeerAnswer[] = [];
  closed = false;

  async request<T = unknown>(): Promise<T> {
    throw new Error("the approval layer must never open a new request");
  }

  notify(): boolean {
    throw new Error("the approval layer must not notify");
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

  async reverse(method: string, params: unknown): Promise<PeerAnswer> {
    const handler = this.handlers.get(method);
    const record: PeerAnswer = { method, params };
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

const ALL_OPTIONS = [
  { optionId: "opt-allow-once", name: "允许一次", kind: "allow_once" },
  { optionId: "opt-allow-always", name: "始终允许", kind: "allow_always" },
  { optionId: "opt-reject-once", name: "拒绝一次", kind: "reject_once" },
  { optionId: "opt-reject-always", name: "始终拒绝", kind: "reject_always" },
];

function permissionParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "call-1",
      title: "运行构建脚本",
      name: "shell",
      kind: "execute",
    },
    options: ALL_OPTIONS,
    ...overrides,
  };
}

const SESSION = { sessionId: "sess-1", harness: "deepseek-acp" as const };

function fresh(): FakeConnection {
  const connection = new FakeConnection();
  registerAcpApprovals(connection, { timeoutMs: 0 });
  return connection;
}

async function awaitPending(connection: FakeConnection): Promise<AcpApprovalRequest> {
  for (let i = 0; i < 50; i += 1) {
    const [request] = listAcpApprovals(connection);
    if (request) return request;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("no pending permission request appeared");
}

describe("RP-H09 request binding", () => {
  it("registers the session/request_permission handler", () => {
    const connection = fresh();
    expect(connection.handlers.has(ACP_PERMISSION_METHOD)).toBe(true);
    resetAcpApprovals(connection);
  });

  it("binds session, tool call and options from the request", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    expect(request.sessionId).toBe("sess-1");
    expect(request.toolCallId).toBe("call-1");
    expect(request.tool).toBe("shell");
    expect(request.options.map((option) => option.optionId)).toEqual([
      "opt-allow-once",
      "opt-allow-always",
      "opt-reject-once",
      "opt-reject-always",
    ]);
    expect(request.alternatives).toEqual([...PERMISSION_DECISIONS]);

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });

  it("rejects a request missing sessionId, toolCall or options", async () => {
    const connection = fresh();
    const noSession = await connection.reverse(ACP_PERMISSION_METHOD, {
      toolCall: { toolCallId: "call-1", title: "x" },
      options: ALL_OPTIONS,
    });
    expect(noSession.error?.code).toBe(-32602);

    const noOptions = await connection.reverse(ACP_PERMISSION_METHOD, {
      sessionId: "sess-1",
      toolCall: { toolCallId: "call-1", title: "x" },
    });
    expect(noOptions.error?.code).toBe(-32602);
    expect(listAcpApprovals(connection)).toHaveLength(0);
    resetAcpApprovals(connection);
  });

  it("keeps the idempotent registration from double dispatch", async () => {
    const connection = fresh();
    registerAcpApprovals(connection, { timeoutMs: 0 });
    const seen: AcpApprovalRequest[] = [];
    onAcpApproval(connection, (request) => seen.push(request));

    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);
    expect(seen).toHaveLength(1);

    respondPermission(connection, request.approvalId, "cancel");
    await pending;
    resetAcpApprovals(connection);
  });
});

describe("RP-H09 one-time options only", () => {
  it("flags the remembering options as not one-time", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    const byKind = new Map(request.options.map((option) => [option.kind, option]));
    expect(byKind.get("allow_once")?.oneTime).toBe(true);
    expect(byKind.get("reject_once")?.oneTime).toBe(true);
    expect(byKind.get("allow_always")?.oneTime).toBe(false);
    expect(byKind.get("reject_always")?.oneTime).toBe(false);

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });

  it("maps allow to allow_once and deny to reject_once", () => {
    const options = readPermissionOptions(ALL_OPTIONS);
    expect(selectOption(options, "allow")?.optionId).toBe("opt-allow-once");
    expect(selectOption(options, "deny")?.optionId).toBe("opt-reject-once");
    expect(selectOption(options, "cancel")).toBeNull();
  });

  it("answers allow with the one-time option id", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    const receipt = respondPermission(connection, request.approvalId, "allow");
    expect(receipt.optionId).toBe("opt-allow-once");
    expect((await pending).result).toEqual({ outcome: "selected", optionId: "opt-allow-once" });
    resetAcpApprovals(connection);
  });

  it("answers deny with the one-time rejection", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    respondPermission(connection, request.approvalId, "deny");
    expect((await pending).result).toEqual({ outcome: "selected", optionId: "opt-reject-once" });
    resetAcpApprovals(connection);
  });

  it("answers cancel with the cancelled outcome and no option id", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    const receipt = respondPermission(connection, request.approvalId, "cancel");
    expect(receipt.optionId).toBeNull();
    expect((await pending).result).toEqual({ outcome: "cancelled" });
    resetAcpApprovals(connection);
  });
});

describe("RP-H09 permanent permission cannot be granted", () => {
  it("refuses allow when the agent offers only allow_always", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({
        options: [
          { optionId: "always", name: "始终允许", kind: "allow_always" },
          { optionId: "never", name: "拒绝一次", kind: "reject_once" },
        ],
      }),
    );
    const request = await awaitPending(connection);

    // Selecting `always` would remove every future prompt for this operation.
    let caught: unknown;
    try {
      respondPermission(connection, request.approvalId, "allow");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AcpApprovalError);
    expect((caught as AcpApprovalError).reason).toBe("no-one-time-option");
    expect(listAcpApprovals(connection)[0]?.pending).toBe(true);

    respondPermission(connection, request.approvalId, "deny");
    expect((await pending).result).toEqual({ outcome: "selected", optionId: "never" });
    resetAcpApprovals(connection);
  });

  it("refuses a permanent option id passed directly", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    for (const kind of PERMANENT_OPTION_KINDS) {
      let caught: unknown;
      try {
        respondPermissionWithOption(connection, request.approvalId, "opt-allow-always");
      } catch (error) {
        caught = error;
      }
      expect((caught as AcpApprovalError).reason).toBe("invalid-decision");
      expect(kind).toBeTruthy();
    }

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    expect(connection.answers).toHaveLength(1);
    resetAcpApprovals(connection);
  });

  it("refuses an option id this request never offered", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    let caught: unknown;
    try {
      respondPermissionWithOption(connection, request.approvalId, "opt-from-another-request");
    } catch (error) {
      caught = error;
    }
    expect((caught as AcpApprovalError).reason).toBe("expired-option");

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });

  it("does not let a stale id answer a later request", async () => {
    const connection = fresh();
    const first = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const firstRequest = await awaitPending(connection);
    respondPermissionWithOption(connection, firstRequest.approvalId, "opt-allow-once");
    await first;

    // A second request for the same tool call: the earlier decision is gone.
    const second = connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({ options: [{ optionId: "fresh", name: "允许一次", kind: "allow_once" }] }),
    );
    let fresh2: AcpApprovalRequest | null = null;
    for (let i = 0; i < 50 && fresh2 === null; i += 1) {
      const [candidate] = listAcpApprovals(connection);
      if (candidate) fresh2 = candidate;
      else await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(fresh2?.approvalId).not.toBe(firstRequest.approvalId);

    expect(() => respondPermissionWithOption(connection, fresh2!.approvalId, "opt-allow-once")).toThrowError(
      /not part of permission request/,
    );
    respondPermissionWithOption(connection, fresh2!.approvalId, "fresh");
    await second;
    resetAcpApprovals(connection);
  });
});

describe("RP-H09 wrong session and expiry", () => {
  it("refuses an answer aimed at a different session", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    let caught: unknown;
    try {
      respondPermission(connection, request.approvalId, "allow", { sessionId: "sess-other" });
    } catch (error) {
      caught = error;
    }
    expect((caught as AcpApprovalError).reason).toBe("wrong-session");

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });

  it("does not answer a request twice", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    respondPermission(connection, request.approvalId, "allow");
    expect(() => respondPermission(connection, request.approvalId, "deny")).toThrowError(/already answered/);

    expect((await pending).result).toEqual({ outcome: "selected", optionId: "opt-allow-once" });
    expect(connection.answers).toHaveLength(1);
    resetAcpApprovals(connection);
  });

  it("marks the delivery unknown once the connection closed", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    connection.closed = true;
    let caught: unknown;
    try {
      respondPermission(connection, request.approvalId, "allow");
    } catch (error) {
      caught = error;
    }
    expect((caught as AcpApprovalError).reason).toBe("closed");

    // Dropping the runtime settles the request as an error, never as a grant.
    resetAcpApprovals(connection);
    const answer = await pending;
    expect(answer.error?.code).toBe(-32800);
    expect(acpApprovalReceipts(connection)).toHaveLength(0);
  });

  it("fails closed when nobody answers in time", async () => {
    const connection = new FakeConnection();
    const warnings: string[] = [];
    registerAcpApprovals(connection, {
      timeoutMs: 20,
      logger: { warn: (message) => warnings.push(message) },
    });
    const answer = await connection.reverse(ACP_PERMISSION_METHOD, permissionParams());

    expect(answer.result).toEqual({ outcome: "selected", optionId: "opt-reject-once" });
    expect(warnings.some((line) => line.includes("timed out"))).toBe(true);
    const [receipt] = acpApprovalReceipts(connection);
    expect(receipt?.decision).toBe("timed-out");
    resetAcpApprovals(connection);
  });

  it("answers cancelled on timeout when the agent offered no rejection", async () => {
    const connection = new FakeConnection();
    registerAcpApprovals(connection, { timeoutMs: 20 });
    const answer = await connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({ options: [{ optionId: "yes", name: "允许一次", kind: "allow_once" }] }),
    );
    expect(answer.result).toEqual({ outcome: "cancelled" });
    resetAcpApprovals(connection);
  });
});

describe("RP-H09 cancellation settles the session", () => {
  it("answers every pending request of the cancelled session", async () => {
    const connection = fresh();
    const first = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const second = connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({ toolCall: { toolCallId: "call-2", title: "写文件", kind: "edit" } }),
    );
    const other = connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({ sessionId: "sess-2", toolCall: { toolCallId: "call-3", title: "别的会话" } }),
    );
    for (let i = 0; i < 50; i += 1) {
      if (listAcpApprovals(connection).length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const cancelled = cancelSessionApprovals(connection, "sess-1");
    expect(cancelled).toBe(2);
    expect((await first).result).toEqual({ outcome: "cancelled" });
    expect((await second).result).toEqual({ outcome: "cancelled" });
    // The other session keeps waiting: cancelling one turn must not decide another.
    expect(listAcpApprovals(connection)).toHaveLength(1);

    cancelSessionApprovals(connection, "sess-2");
    await other;
    resetAcpApprovals(connection);
  });

  it("returns zero when nothing is pending for the session", () => {
    const connection = fresh();
    expect(cancelSessionApprovals(connection, "sess-nothing")).toBe(0);
    resetAcpApprovals(connection);
  });
});

describe("RP-H09 summaries and scope", () => {
  it("derives the scope from the tool kind", async () => {
    const connection = fresh();
    const cases: Array<[string, string]> = [
      ["edit", "write"],
      ["execute", "execute"],
      ["fetch", "network"],
      ["read", "read"],
      ["think", "other"],
    ];
    for (const [kind, expected] of cases) {
      const pending = connection.reverse(
        ACP_PERMISSION_METHOD,
        permissionParams({ toolCall: { toolCallId: `call-${kind}`, title: "t", kind } }),
      );
      let request: AcpApprovalRequest | null = null;
      for (let i = 0; i < 50 && request === null; i += 1) {
        const [candidate] = listAcpApprovals(connection).filter((entry) => entry.toolCallId === `call-${kind}`);
        if (candidate) request = candidate;
        else await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(request?.scope).toBe(expected);
      const event = toAcpApprovalEvent(request!, SESSION);
      expect(event.type).toBe("approval");
      expect(event.session.harness).toBe("deepseek-acp");
      respondPermission(connection, request!.approvalId, "cancel");
      await pending;
    }
    resetAcpApprovals(connection);
  });

  it("writes a one-line redacted summary", async () => {
    const connection = fresh();
    const pending = connection.reverse(
      ACP_PERMISSION_METHOD,
      permissionParams({
        toolCall: {
          toolCallId: "call-1",
          title: "run curl -H 'Authorization: Bearer abcdef123456'\n  https://x.test",
          name: "shell",
          kind: "execute",
          locations: [{ path: "src/app.ts" }],
        },
      }),
    );
    const request = await awaitPending(connection);

    expect(request.summary).toContain("shell");
    expect(request.summary).toContain("src/app.ts");
    expect(request.summary).not.toContain("abcdef123456");
    expect(request.summary).toContain("[redacted]");
    expect(request.summary.includes("\n")).toBe(false);

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });

  it("never exposes a permanent option as selectable", async () => {
    const connection = fresh();
    const pending = connection.reverse(ACP_PERMISSION_METHOD, permissionParams());
    const request = await awaitPending(connection);

    // The options the user may pick from carry no standing grant.
    const oneTime = request.options.filter((option) => option.oneTime).map((option) => option.kind);
    expect(oneTime).toEqual(["allow_once", "reject_once"]);
    expect(request.alternatives).not.toContain("allow_always");

    respondPermission(connection, request.approvalId, "deny");
    await pending;
    resetAcpApprovals(connection);
  });
});
