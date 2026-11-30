import { isDeepStrictEqual } from "node:util";
import type { HarnessConnection } from "../jsonl.ts";

/**
 * Codex app-server thread lifecycle.
 *
 * Scope is deliberately narrow: this module opens (or resumes) a thread and stops
 * there. Turns — `turn/start`, activity, approvals — belong to H05, so nothing
 * here may send one. Keeping the boundary sharp is what lets a thread be reopened
 * by a second process without dragging turn state along.
 */

/** Who a thread belongs to. A different identity is a different thread universe. */
export interface CodexIdentity {
  /** Harness instance id; two instances never share a provider session. */
  instanceId: string;
  /**
   * Identifier of the CODEX_HOME the app-server runs with. Codex keys threads and
   * auth off this directory, so the same `threadId` under another home is a
   * different thread — the field exists to make that mismatch detectable.
   */
  homeRef: string;
}

/** The directory a thread may touch. Codex rejects a resume into another cwd. */
export type CodexCwd = string;

export interface CodexClientInfo {
  name: string;
  title: string;
  version: string;
}

export interface CodexThreadOptions {
  identity: CodexIdentity;
  cwd: CodexCwd;
  model?: string;
  /** Extra `config` keys merged over the defaults for this thread. */
  config?: Record<string, unknown>;
  clientInfo?: CodexClientInfo;
  capabilities?: Record<string, unknown>;
  /** Handshake and thread RPC budget. Codex answers initialize in under a second. */
  timeoutMs?: number;
}

/** An explicit continuation: everything needed to prove the thread is the same one. */
export interface CodexResumeRef {
  threadId: string;
  identity: CodexIdentity;
  cwd: CodexCwd;
}

export interface CodexThread {
  threadId: string;
  identity: CodexIdentity;
  cwd: CodexCwd;
  /** True when this reference came from `thread/resume`. */
  resumed: boolean;
  /** `initialize`'s reported version, for diagnostics; null when unreported. */
  userAgent: string | null;
}

export class CodexHandshakeError extends Error {
  readonly reason: HandshakeFailure;
  readonly code: number | null;

  constructor(reason: HandshakeFailure, message: string, options?: { code?: number | null; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "CodexHandshakeError";
    this.reason = reason;
    this.code = options?.code ?? null;
  }
}

/**
 * Why a handshake failed. Classifying instead of string-matching lets the caller
 * decide between retry (timeout/closed), surface-to-user (rejected) and
 * configuration error (malformed).
 */
export type HandshakeFailure = "rejected" | "timeout" | "closed" | "malformed";

export class CodexResumeRejectedError extends Error {
  readonly reason: ResumeFailure;

  constructor(reason: ResumeFailure, message: string) {
    super(message);
    this.name = "CodexResumeRejectedError";
    this.reason = reason;
  }
}

export type ResumeFailure = "identity-mismatch" | "cwd-mismatch" | "thread-mismatch";

export const DEFAULT_CODEX_CLIENT_INFO: CodexClientInfo = {
  name: "rotaryphone",
  title: "RotaryPhone Runner",
  version: "0.1.0",
};

/** Mirrors the reference adapter: plan tooling on, experimental API opted into. */
export const DEFAULT_CODEX_THREAD_CONFIG: Record<string, unknown> = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
};

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

interface HandshakeRecord {
  identity: CodexIdentity;
  userAgent: string | null;
  /** Rejects with a classified CodexHandshakeError; shared by every caller. */
  promise: Promise<void>;
}

/**
 * One handshake per connection.
 *
 * Codex rejects a second `initialize` on a shared app-server ("Already
 * initialized", -32600), and a hung app-server must not be re-asked by every
 * thread opening behind it. So the attempt is memoised per connection and every
 * caller awaits the same outcome — including the failure.
 */
const handshakes = new WeakMap<HarnessConnection, HandshakeRecord>();

function classify(error: unknown): CodexHandshakeError {
  const name = (error as { name?: string } | null)?.name;
  if (name === "JsonlTimeoutError") {
    return new CodexHandshakeError("timeout", `Codex did not answer initialize: ${String((error as Error).message)}`, { cause: error });
  }
  if (name === "JsonlClosedError") {
    return new CodexHandshakeError("closed", `Codex connection closed during initialize: ${String((error as Error).message)}`, { cause: error });
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number") {
    return new CodexHandshakeError("rejected", `Codex refused initialize: ${String((error as Error).message)}`, { code, cause: error });
  }
  return new CodexHandshakeError(
    "malformed",
    `Codex initialize failed: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

/**
 * Perform (or join) the initialize handshake for a connection.
 *
 * `initialize` is a request, `initialized` is the notification that closes the
 * handshake — both are needed before Codex accepts a thread. A second handshake on
 * the same connection joins the first rather than racing it with a duplicate
 * request Codex would reject.
 */
export function ensureCodexHandshake(
  connection: HarnessConnection,
  options: CodexThreadOptions,
): Promise<void> {
  const existing = handshakes.get(connection);
  if (existing) {
    if (!isDeepStrictEqual(existing.identity, options.identity)) {
      return Promise.reject(
        new CodexHandshakeError(
          "malformed",
          `connection is already handshaken for instance ${existing.identity.instanceId}/${existing.identity.homeRef}`,
        ),
      );
    }
    return existing.promise;
  }

  const record: HandshakeRecord = {
    identity: options.identity,
    userAgent: null,
    promise: Promise.resolve(),
  };

  record.promise = (async () => {
    let response: { userAgent?: unknown } | undefined;
    try {
      response = await connection.request<{ userAgent?: unknown }>(
        "initialize",
        {
          clientInfo: options.clientInfo ?? DEFAULT_CODEX_CLIENT_INFO,
          capabilities: options.capabilities ?? { experimentalApi: true },
        },
        { timeoutMs: options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS },
      );
    } catch (error) {
      // A retried handshake on a shared app-server answers -32600 "Already
      // initialized". That is a success for us: the server is ready, just not by
      // our request.
      const code = (error as { code?: unknown } | null)?.code;
      const message = error instanceof Error ? error.message : String(error);
      if (code === -32600 && /Already initialized/i.test(message)) {
        record.userAgent = null;
        connection.notify("initialized", {});
        return;
      }
      const classified = classify(error);
      // The failure is terminal for this connection: a hung or refused app-server
      // must not be retried by the next thread behind it.
      handshakes.set(connection, record);
      throw classified;
    }

    const userAgent = typeof response?.userAgent === "string" ? response.userAgent : null;
    record.userAgent = userAgent;
    // `initialized` is fire-and-forget by protocol; a connection that dropped
    // between the two frames surfaces on the next request, not here.
    connection.notify("initialized", {});
  })();

  handshakes.set(connection, record);
  // Avoid an unhandled rejection when nobody observes a failed memoised handshake.
  void record.promise.catch(() => undefined);
  return record.promise;
}

/** Test/ops hook: forget the memoised handshake for a connection. */
export function resetCodexHandshake(connection: HarnessConnection): void {
  handshakes.delete(connection);
}

function userAgentOf(connection: HarnessConnection): string | null {
  return handshakes.get(connection)?.userAgent ?? null;
}

function threadParams(options: CodexThreadOptions): Record<string, unknown> {
  return {
    cwd: options.cwd,
    ...(options.model === undefined ? {} : { model: options.model }),
    config: { ...DEFAULT_CODEX_THREAD_CONFIG, ...options.config },
  };
}

interface ThreadResponse {
  thread?: { id?: unknown } | null;
}

function threadIdOf(response: ThreadResponse | undefined, method: string): string {
  const id = response?.thread?.id;
  if (typeof id !== "string" || id === "") {
    throw new CodexHandshakeError("malformed", `Codex ${method} returned no thread id`);
  }
  return id;
}

/**
 * Open a new Codex thread, or resume the one named by `resumeRef`.
 *
 * Order matters and is enforced: handshake, then the thread RPC. A resume is only
 * accepted when the saved identity and cwd match the request, because resuming a
 * thread under another home or directory silently gives the agent a different
 * filesystem view than the work order was written against.
 */
export async function openCodexThread(
  connection: HarnessConnection,
  options: CodexThreadOptions,
  resumeRef?: CodexResumeRef,
): Promise<CodexThread> {
  // Everything after this line runs only on a completed handshake: the thread
  // RPCs are sent to an app-server Codex has already accepted us on.
  await ensureCodexHandshake(connection, options);

  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  if (resumeRef !== undefined) {
    if (!isDeepStrictEqual(resumeRef.identity, options.identity)) {
      throw new CodexResumeRejectedError(
        "identity-mismatch",
        `cannot resume thread ${resumeRef.threadId}: it belongs to a different harness identity`,
      );
    }
    if (resumeRef.cwd !== options.cwd) {
      throw new CodexResumeRejectedError(
        "cwd-mismatch",
        `cannot resume thread ${resumeRef.threadId}: it was opened in ${resumeRef.cwd}, not ${options.cwd}`,
      );
    }
    if (resumeRef.threadId.trim() === "") {
      throw new CodexResumeRejectedError("thread-mismatch", "cannot resume an empty thread id");
    }

    let response: ThreadResponse | undefined;
    try {
      response = await connection.request<ThreadResponse>(
        "thread/resume",
        { threadId: resumeRef.threadId, ...threadParams(options) },
        { timeoutMs },
      );
    } catch (error) {
      throw new CodexResumeRejectedError(
        "thread-mismatch",
        `Codex refused to resume thread ${resumeRef.threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const threadId = threadIdOf(response, "thread/resume");
    // A resume that comes back with another id means the saved reference is stale;
    // continuing would write into a thread the work order never saw.
    if (threadId !== resumeRef.threadId) {
      throw new CodexResumeRejectedError(
        "thread-mismatch",
        `resume of ${resumeRef.threadId} returned ${threadId}`,
      );
    }

    return {
      threadId,
      identity: options.identity,
      cwd: options.cwd,
      resumed: true,
      userAgent: userAgentOf(connection),
    };
  }

  const response = await connection.request<ThreadResponse>(
    "thread/start",
    threadParams(options),
    { timeoutMs },
  );

  return {
    threadId: threadIdOf(response, "thread/start"),
    identity: options.identity,
    cwd: options.cwd,
    resumed: false,
    userAgent: userAgentOf(connection),
  };
}
