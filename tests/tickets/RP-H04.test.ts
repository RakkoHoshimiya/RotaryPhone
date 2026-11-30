import { beforeEach, describe, expect, it } from "vitest";
import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import {
  CodexHandshakeError,
  CodexResumeRejectedError,
  DEFAULT_CODEX_CLIENT_INFO,
  DEFAULT_CODEX_THREAD_CONFIG,
  ensureCodexHandshake,
  openCodexThread,
  resetCodexHandshake,
  type CodexResumeRef,
} from "@rotaryphone/runner/harness/codex/thread";

/**
 * A scripted Codex app-server.
 *
 * The frames in these tests are the contract: `initialize` is a request answered
 * with `{userAgent}`, `initialized` is a notification with no answer, and
 * `thread/start` / `thread/resume` answer with `{thread:{id}}`. Recording every
 * frame lets a case assert the *order* — the handshake-before-thread rule is not
 * observable from return values alone.
 */
interface Frame {
  method: string;
  params: Record<string, unknown>;
}

interface Script {
  initialize?: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  threadStart?: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  threadResume?: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  notify?: (method: string, params: unknown) => void;
}

class FakeConnection implements HarnessConnection {
  readonly frames: Frame[] = [];
  readonly notifications: { method: string; params: unknown }[] = [];
  closed = false;
  pendingCount = 0;

  constructor(public script: Script = {}) {}

  async request<T = unknown>(
    method: string,
    params?: unknown,
    _options?: { timeoutMs?: number },
  ): Promise<T> {
    this.frames.push({ method, params: (params ?? {}) as Record<string, unknown> });
    const record = (params ?? {}) as Record<string, unknown>;
    let result: unknown;
    if (method === "initialize") {
      result = this.script.initialize ? await this.script.initialize(record) : { userAgent: "codex/0.171.0" };
    } else if (method === "thread/start") {
      if (!this.script.threadStart) throw new Error("unexpected thread/start");
      result = await this.script.threadStart(record);
    } else if (method === "thread/resume") {
      if (!this.script.threadResume) throw new Error("unexpected thread/resume");
      result = await this.script.threadResume(record);
    } else {
      throw new Error(`unexpected method ${method}`);
    }
    return result as T;
  }

  notify(method: string, params?: unknown): boolean {
    this.frames.push({ method, params: (params ?? {}) as Record<string, unknown> });
    this.notifications.push({ method, params });
    this.script.notify?.(method, params);
    return true;
  }

  onNotification(): () => void {
    return () => undefined;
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

  /** Methods in the order they were sent. */
  get sent(): string[] {
    return this.frames.map((frame) => frame.method);
  }

  paramOf(method: string): Record<string, unknown> {
    const frame = this.frames.find((candidate) => candidate.method === method);
    if (!frame) throw new Error(`no ${method} frame was sent`);
    return frame.params;
  }
}

/** Mirrors the transport's RPC error shape so classification can be exercised. */
class FakeRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

class FakeTimeoutError extends Error {
  constructor(message = "request timed out") {
    super(message);
    this.name = "JsonlTimeoutError";
  }
}

class FakeClosedError extends Error {
  constructor(message = "connection closed") {
    super(message);
    this.name = "JsonlClosedError";
  }
}

const IDENTITY = { instanceId: "inst-1", homeRef: "/var/lib/rotaryphone/codex" };
const CWD = "/work/project-alpha";

let threadSeq = 0;
const newThread = (_params: Record<string, unknown>) => ({ thread: { id: `thread-new-${++threadSeq}` } });

function options(overrides: Partial<{ identity: typeof IDENTITY; cwd: string; model: string; config: Record<string, unknown> }> = {}) {
  return {
    identity: overrides.identity ?? IDENTITY,
    cwd: overrides.cwd ?? CWD,
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
    ...(overrides.config === undefined ? {} : { config: overrides.config }),
  };
}

let connection: FakeConnection;

beforeEach(() => {
  threadSeq = 0;
  connection = new FakeConnection({ threadStart: newThread, threadResume: (params) => ({ thread: { id: params.threadId } }) });
});

describe("RP-H04 handshake", () => {
  it("sends initialize as a request and initialized as a notification before any thread RPC", async () => {
    await openCodexThread(connection, options());

    expect(connection.sent).toEqual(["initialize", "initialized", "thread/start"]);
  });

  it("sends the client info and experimental capability Codex expects", async () => {
    await openCodexThread(connection, options());

    const params = connection.paramOf("initialize");
    expect(params.clientInfo).toEqual(DEFAULT_CODEX_CLIENT_INFO);
    expect(params.capabilities).toEqual({ experimentalApi: true });
  });

  it("reports the version Codex answered with", async () => {
    const thread = await openCodexThread(connection, options());
    expect(thread.userAgent).toBe("codex/0.171.0");
  });

  it("hands out null when Codex answers without a version", async () => {
    connection.script.initialize = () => ({});
    const thread = await openCodexThread(connection, options());
    expect(thread.userAgent).toBeNull();
  });

  it("handshakes once per connection even when several threads open", async () => {
    await openCodexThread(connection, options({ cwd: "/work/a" }));
    await openCodexThread(connection, options({ cwd: "/work/b" }));

    expect(connection.sent.filter((method) => method === "initialize")).toHaveLength(1);
    expect(connection.sent.filter((method) => method === "initialized")).toHaveLength(1);
    expect(connection.sent.filter((method) => method === "thread/start")).toHaveLength(2);
  });

  it("joins an in-flight handshake instead of sending a second initialize", async () => {
    await Promise.all([
      openCodexThread(connection, options({ cwd: "/work/a" })),
      openCodexThread(connection, options({ cwd: "/work/b" })),
    ]);

    expect(connection.sent.filter((method) => method === "initialize")).toHaveLength(1);
  });

  it("refuses to drive one connection from two harness identities", async () => {
    await ensureCodexHandshake(connection, options());
    await expect(
      openCodexThread(connection, options({ identity: { instanceId: "inst-2", homeRef: IDENTITY.homeRef } })),
    ).rejects.toBeInstanceOf(CodexHandshakeError);
  });

  it("treats 'Already initialized' from a shared app-server as a completed handshake", async () => {
    connection.script.initialize = () => {
      throw new FakeRpcError(-32600, "Already initialized");
    };

    const thread = await openCodexThread(connection, options());
    expect(thread.threadId).toBe("thread-new-1");
    expect(connection.sent).toEqual(["initialize", "initialized", "thread/start"]);
  });

  it("never sends a thread RPC when Codex refuses initialize", async () => {
    connection.script.initialize = () => {
      throw new FakeRpcError(-32602, "unsupported protocol version");
    };

    const failure = await openCodexThread(connection, options()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CodexHandshakeError);
    expect((failure as CodexHandshakeError).reason).toBe("rejected");
    expect((failure as CodexHandshakeError).code).toBe(-32602);
    expect(connection.sent).not.toContain("thread/start");
  });

  it("classifies a hung initialize as a timeout and does not retry it", async () => {
    connection.script.initialize = () => {
      throw new FakeTimeoutError("initialize timed out after 30000ms");
    };

    const first = await openCodexThread(connection, options()).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(CodexHandshakeError);
    expect((first as CodexHandshakeError).reason).toBe("timeout");

    // The failure is memoised: the next thread must not re-poke a wedged server.
    const second = await openCodexThread(connection, options({ cwd: "/work/b" })).catch((error: unknown) => error);
    expect((second as CodexHandshakeError).reason).toBe("timeout");
    expect(connection.sent.filter((method) => method === "initialize")).toHaveLength(1);
    expect(connection.sent).not.toContain("thread/start");
  });

  it("classifies a closed connection and an unknown failure", async () => {
    connection.script.initialize = () => {
      throw new FakeClosedError("codex exited");
    };
    const closed = await openCodexThread(connection, options()).catch((error: unknown) => error);
    expect((closed as CodexHandshakeError).reason).toBe("closed");

    connection = new FakeConnection({
      initialize: () => {
        throw new Error("socket exploded");
      },
      threadStart: newThread,
    });
    const malformed = await openCodexThread(connection, options()).catch((error: unknown) => error);
    expect((malformed as CodexHandshakeError).reason).toBe("malformed");
  });

  it("blocks a resume as well when the handshake fails", async () => {
    connection.script.initialize = () => {
      throw new FakeRpcError(-32602, "unsupported protocol version");
    };

    const failure = await openCodexThread(connection, options(), {
      threadId: "thread-saved",
      identity: IDENTITY,
      cwd: CWD,
    }).catch((error: unknown) => error);

    expect((failure as CodexHandshakeError).reason).toBe("rejected");
    expect(connection.sent).not.toContain("thread/resume");
  });

  it("re-handshakes after an explicit reset", async () => {
    await ensureCodexHandshake(connection, options());
    resetCodexHandshake(connection);
    await openCodexThread(connection, options());

    expect(connection.sent.filter((method) => method === "initialize")).toHaveLength(2);
  });
});

describe("RP-H04 new thread", () => {
  it("starts a thread in the confirmed cwd and returns its id", async () => {
    const thread = await openCodexThread(connection, options());

    expect(thread).toMatchObject({ threadId: "thread-new-1", cwd: CWD, resumed: false });
    const params = connection.paramOf("thread/start");
    expect(params.cwd).toBe(CWD);
    expect(params.config).toEqual(DEFAULT_CODEX_THREAD_CONFIG);
  });

  it("passes the model when one is requested and omits it otherwise", async () => {
    await openCodexThread(connection, options({ model: "gpt-5-codex" }));
    expect(connection.paramOf("thread/start").model).toBe("gpt-5-codex");

    const other = new FakeConnection({ threadStart: newThread });
    await openCodexThread(other, options());
    expect("model" in other.paramOf("thread/start")).toBe(false);
  });

  it("merges caller config over the defaults", async () => {
    await openCodexThread(connection, options({ config: { "tools.update_plan.enabled": false, approval_policy: "never" } }));

    expect(connection.paramOf("thread/start").config).toEqual({
      ...DEFAULT_CODEX_THREAD_CONFIG,
      "tools.update_plan.enabled": false,
      approval_policy: "never",
    });
  });

  it("fails loudly when thread/start answers without a thread id", async () => {
    connection.script.threadStart = () => ({ thread: {} });
    const failure = await openCodexThread(connection, options()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CodexHandshakeError);
    expect((failure as CodexHandshakeError).reason).toBe("malformed");
  });

  it("never calls turn/start", async () => {
    await openCodexThread(connection, options());
    expect(connection.sent.some((method) => method.startsWith("turn/"))).toBe(false);
  });
});

describe("RP-H04 resume", () => {
  const saved: CodexResumeRef = { threadId: "thread-saved", identity: IDENTITY, cwd: CWD };

  it("resumes the exact thread and reports it as resumed", async () => {
    const thread = await openCodexThread(connection, options(), saved);

    expect(thread).toMatchObject({ threadId: "thread-saved", resumed: true, cwd: CWD });
    expect(connection.sent).toEqual(["initialize", "initialized", "thread/resume"]);
    expect(connection.paramOf("thread/resume").threadId).toBe("thread-saved");
  });

  it("rejects resuming a thread saved for another harness identity", async () => {
    const otherIdentity: CodexResumeRef = { ...saved, identity: { instanceId: "inst-9", homeRef: IDENTITY.homeRef } };

    const failure = await openCodexThread(connection, options(), otherIdentity).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CodexResumeRejectedError);
    expect((failure as CodexResumeRejectedError).reason).toBe("identity-mismatch");
    expect(connection.sent).not.toContain("thread/resume");
  });

  it("rejects resuming a thread opened in another cwd", async () => {
    const failure = await openCodexThread(connection, options({ cwd: "/work/elsewhere" }), saved).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CodexResumeRejectedError);
    expect((failure as CodexResumeRejectedError).reason).toBe("cwd-mismatch");
    expect(connection.sent).not.toContain("thread/resume");
  });

  it("rejects an empty saved thread id", async () => {
    const failure = await openCodexThread(connection, options(), { ...saved, threadId: "  " }).catch(
      (error: unknown) => error,
    );
    expect((failure as CodexResumeRejectedError).reason).toBe("thread-mismatch");
  });

  it("rejects a resume that Codex answers with a different thread", async () => {
    connection.script.threadResume = () => ({ thread: { id: "thread-other" } });

    const failure = await openCodexThread(connection, options(), saved).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CodexResumeRejectedError);
    expect((failure as CodexResumeRejectedError).reason).toBe("thread-mismatch");
    expect((failure as Error).message).toContain("thread-other");
  });

  it("rejects a resume Codex refuses outright", async () => {
    connection.script.threadResume = () => {
      throw new FakeRpcError(-32000, "thread not found");
    };

    const failure = await openCodexThread(connection, options(), saved).catch((error: unknown) => error);
    expect((failure as CodexResumeRejectedError).reason).toBe("thread-mismatch");
    expect((failure as Error).message).toContain("thread not found");
  });

  it("still handshakes before a resume", async () => {
    await openCodexThread(connection, options(), saved);
    expect(connection.sent.indexOf("initialized")).toBeLessThan(connection.sent.indexOf("thread/resume"));
  });
});
