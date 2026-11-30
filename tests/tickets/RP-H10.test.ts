import { describe, expect, it } from "vitest";
import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import {
  buildAdapter,
  CapabilityMissingError,
  ENVELOPE_MODE,
  InstanceNotDispatchableError,
  missingCapabilities,
  SUPPORTED_KINDS,
  TransportMismatchError,
  UnknownHarnessKindError,
  WorkspaceMismatchError,
  type AdapterSnapshot,
  type AdapterTransport,
  type AdapterWorkspace,
  type BuildAdapterOptions,
} from "@rotaryphone/runner/harness/registry";
import type { HarnessAdapter } from "@rotaryphone/contracts";

/**
 * One pipe that can play either native peer.
 *
 * The registry's whole job is to decide *which* peer a snapshot belongs to, so
 * the fake must be able to answer both protocols and then be asked which frames
 * it actually received. That is how "a DeepSeek snapshot never starts Codex" is
 * proven: not by a flag on the adapter object, but by the absence of Codex frames
 * on the wire.
 */
interface Frame {
  method: string;
  params: Record<string, unknown>;
}

class FakeConnection implements HarnessConnection {
  readonly frames: Frame[] = [];
  readonly notices: string[] = [];
  closed = false;

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const record = (params ?? {}) as Record<string, unknown>;
    this.frames.push({ method, params: record });
    switch (method) {
      // -- Codex app-server ------------------------------------------------
      case "initialize":
        return { userAgent: "rotaryphone/0.172.0", codexHome: "/home/codex", protocolVersion: 1 } as T;
      case "thread/start":
      case "thread/resume":
        return { thread: { id: "thread-1" } } as T;
      case "turn/start":
        return { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 1 } } as T;
      case "turn/interrupt":
        return {} as T;
      // -- ACP agent -------------------------------------------------------
      case "session/new":
      case "session/resume":
        if (method === "session/resume" && this.resumeRefuses) {
          throw new FakeRpcError(-32602, "Invalid params: session is not resumable");
        }
        return {
          sessionId: "session-1",
          configOptions: [{ id: "model", name: "model", type: "select", currentValue: "m" }],
        } as T;
      case "session/prompt":
        return { stopReason: "end_turn" } as T;
      case "session/close":
        throw new FakeRpcError(-32601, "method not found");
      default:
        throw new Error(`unexpected method ${method}`);
    }
  }

  resumeRefuses = false;

  notify(method: string): boolean {
    this.notices.push(method);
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

  get pendingCount(): number {
    return 0;
  }

  get sent(): string[] {
    return this.frames.map((frame) => frame.method);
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

const WORKSPACE: AdapterWorkspace = {
  cwd: "/work/project-alpha",
  homeRef: "/var/lib/rotaryphone/codex",
};

const CODEX_SNAPSHOT: AdapterSnapshot = {
  instanceId: "inst-codex",
  name: "codex-primary",
  kind: "codex",
  enabled: true,
  configVersion: 4,
  health: { status: "ready", reasonCode: null },
  config: { model: "gpt-6.2-sol", executable: "/opt/codex/bin/codex" },
};

const DEEPSEEK_SNAPSHOT: AdapterSnapshot = {
  instanceId: "inst-deepseek",
  name: "deepseek-primary",
  kind: "deepseek-acp",
  enabled: true,
  configVersion: 2,
  health: { status: "ready", reasonCode: null },
  config: { model: null, executable: "/opt/dsh/bin/dsh" },
};

const FIXED = () => new Date("2026-11-30T06:00:00.000Z");

function transport(connection: FakeConnection, envelopeMode: "codex" | "acp"): AdapterTransport {
  return { connection, envelopeMode };
}

function options(
  connection: FakeConnection,
  envelopeMode: "codex" | "acp",
  extra: Partial<BuildAdapterOptions> = {},
): BuildAdapterOptions {
  return { workspace: WORKSPACE, transport: transport(connection, envelopeMode), now: FIXED, ...extra };
}

/** The registry's adapter, with the getters the wire assertions need. */
interface InspectableAdapter extends HarnessAdapter {
  readonly instanceId: string;
  readonly sessionId: string | null;
}

function asAdapter(adapter: HarnessAdapter): InspectableAdapter {
  return adapter as InspectableAdapter;
}

const START = {
  workdir: WORKSPACE.cwd,
  resumeSessionId: null,
  prompt: "fix the failing test",
  timeoutMs: 1_000,
};

describe("RP-H10 registry shape", () => {
  it("speaks exactly the two native interfaces", () => {
    expect(SUPPORTED_KINDS).toEqual(["codex", "deepseek-acp"]);
    expect(ENVELOPE_MODE.codex).toBe("codex");
    expect(ENVELOPE_MODE["deepseek-acp"]).toBe("acp");
  });

  it("reports the flags a capability set is missing", () => {
    const available = {
      "session.resume": true,
      "activity.stream": false,
      "approval.request": false,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": true,
    } as const;
    expect(missingCapabilities(available as never)).toEqual([
      "activity.stream",
      "approval.request",
    ]);
    expect(missingCapabilities(available as never, ["run.cancel"])).toEqual([]);
  });
});

describe("RP-H10 kind selection", () => {
  it("fails an unknown kind instead of guessing one", () => {
    const connection = new FakeConnection();
    const snapshot = { ...CODEX_SNAPSHOT, kind: "claude-code" } as AdapterSnapshot;
    let caught: unknown;
    try {
      buildAdapter(snapshot, options(connection, "codex"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UnknownHarnessKindError);
    expect((caught as UnknownHarnessKindError).reason).toBe("unknown-kind");
    expect((caught as UnknownHarnessKindError).kind).toBe("claude-code");
    // Nothing may be written before the kind is known.
    expect(connection.sent).toEqual([]);
  });

  it("refuses an envelope the kind cannot be framed with", () => {
    const connection = new FakeConnection();
    let caught: unknown;
    try {
      // An ACP-framed connection would add `jsonrpc: "2.0"` to every Codex frame.
      buildAdapter(CODEX_SNAPSHOT, options(connection, "acp"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TransportMismatchError);
    expect((caught as TransportMismatchError).expected).toBe("codex");
    expect((caught as TransportMismatchError).actual).toBe("acp");
    expect(connection.sent).toEqual([]);

    const other = new FakeConnection();
    expect(() => buildAdapter(DEEPSEEK_SNAPSHOT, options(other, "codex"))).toThrow(
      /needs a "acp" framed connection/,
    );
    expect(other.sent).toEqual([]);
  });

  it("refuses a disabled instance", () => {
    const connection = new FakeConnection();
    let caught: unknown;
    try {
      buildAdapter({ ...CODEX_SNAPSHOT, enabled: false }, options(connection, "codex"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InstanceNotDispatchableError);
    expect((caught as InstanceNotDispatchableError).reasonCode).toBeNull();
  });

  it("refuses an unavailable instance and keeps the machine-readable reason", () => {
    const connection = new FakeConnection();
    const snapshot: AdapterSnapshot = {
      ...CODEX_SNAPSHOT,
      health: { status: "unavailable", reasonCode: "AUTH_MISSING" },
    };
    let caught: unknown;
    try {
      buildAdapter(snapshot, options(connection, "codex"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InstanceNotDispatchableError);
    expect((caught as InstanceNotDispatchableError).reasonCode).toBe("AUTH_MISSING");
    expect((caught as InstanceNotDispatchableError).message).toContain("AUTH_MISSING");
  });

  it("still builds for a degraded instance, because degraded is a warning not a wall", () => {
    const connection = new FakeConnection();
    const snapshot: AdapterSnapshot = {
      ...CODEX_SNAPSHOT,
      health: { status: "degraded", reasonCode: "PROBE_STALE" },
    };
    const adapter = buildAdapter(snapshot, options(connection, "codex"));
    expect(asAdapter(adapter).kind).toBe("codex");
  });
});

describe("RP-H10 capabilities", () => {
  it("keeps every built capability when the snapshot says nothing", () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter({ ...CODEX_SNAPSHOT, capabilities: null }, options(connection, "codex"));
    expect(adapter.capabilities).toEqual({
      "session.resume": true,
      "activity.stream": true,
      "approval.request": true,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": true,
    });
  });

  it("lets a snapshot narrow what the build supports", () => {
    const connection = new FakeConnection();
    const snapshot: AdapterSnapshot = {
      ...CODEX_SNAPSHOT,
      capabilities: { "approval.request": false },
    };
    const adapter = buildAdapter(snapshot, options(connection, "codex"));
    expect(adapter.capabilities["approval.request"]).toBe(false);
    // Unmentioned flags keep the build value: an instance registered before a
    // capability existed must not silently lose it.
    expect(adapter.capabilities["activity.stream"]).toBe(true);
  });

  it("exposes the missing flags when the caller requires them", () => {
    const connection = new FakeConnection();
    const snapshot: AdapterSnapshot = {
      ...CODEX_SNAPSHOT,
      capabilities: { "run.cancel": false, "approval.request": false },
    };
    let caught: unknown;
    try {
      buildAdapter(snapshot, options(connection, "codex", { require: ["run.cancel", "session.resume"] }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CapabilityMissingError);
    expect((caught as CapabilityMissingError).missing).toEqual(["run.cancel"]);
    expect((caught as CapabilityMissingError).message).toContain("run.cancel");
  });

  it("ignores capability keys this build does not understand", () => {
    const connection = new FakeConnection();
    // A snapshot written for a newer build may carry flags we have never heard of.
    // They must not appear in the map the coordinator reads.
    const snapshot: AdapterSnapshot = {
      ...CODEX_SNAPSHOT,
      capabilities: { "vision.input": true, "activity.stream": false } as never,
    };
    const adapter = buildAdapter(snapshot, options(connection, "codex"));
    expect(Object.keys(adapter.capabilities).sort()).toEqual([
      "activity.stream",
      "approval.request",
      "end.stopReason",
      "run.cancel",
      "session.multiTurn",
      "session.resume",
    ]);
    expect((adapter.capabilities as Record<string, unknown>)["vision.input"]).toBeUndefined();
  });
});

describe("RP-H10 workspace binding", () => {
  it("requires an absolute workspace", () => {
    const connection = new FakeConnection();
    let caught: unknown;
    try {
      buildAdapter(CODEX_SNAPSHOT, {
        ...options(connection, "codex"),
        workspace: { cwd: "work/project-alpha", homeRef: "/var/lib/x" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { reason?: string }).reason).toBe("invalid-workspace");
    expect(connection.sent).toEqual([]);
  });

  it("refuses a start in a different directory before writing a single frame", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    let caught: unknown;
    try {
      await adapter.start({ ...START, workdir: "/work/project-beta" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkspaceMismatchError);
    expect((caught as WorkspaceMismatchError).expected).toBe(WORKSPACE.cwd);
    expect((caught as WorkspaceMismatchError).actual).toBe("/work/project-beta");
    // The point of the check: an agent must never see a directory the work order
    // did not name, and a handshake would already have committed us to one.
    expect(connection.sent).toEqual([]);
  });
});

describe("RP-H10 codex routing", () => {
  it("starts only Codex frames for a codex snapshot", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    const result = await adapter.start(START);

    expect(result).toEqual({ sessionId: "thread-1", turnId: "turn-1" });
    expect(connection.sent).toContain("initialize");
    expect(connection.sent).toContain("thread/start");
    expect(connection.sent).toContain("turn/start");
    // Not one ACP method may appear on a Codex pipe.
    for (const acp of ["session/new", "session/resume", "session/prompt", "session/close"]) {
      expect(connection.sent).not.toContain(acp);
    }
    expect(connection.notices).toContain("initialized");
    expect(asAdapter(adapter).instanceId).toBe("inst-codex");
    expect(asAdapter(adapter).sessionId).toBe("thread-1");
  });

  it("resumes the thread the caller named", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    await adapter.start({ ...START, resumeSessionId: "thread-1" });
    expect(connection.sent).toContain("thread/resume");
    expect(connection.sent).not.toContain("thread/start");
    const resume = connection.frames.find((frame) => frame.method === "thread/resume");
    expect(resume?.params.threadId).toBe("thread-1");
  });

  it("pins the snapshot's model on the thread", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    await adapter.start(START);
    const start = connection.frames.find((frame) => frame.method === "thread/start");
    expect(start?.params.model).toBe("gpt-6.2-sol");
  });

  it("refuses a second turn while one is in flight", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    const first = await adapter.start(START);
    expect(first.turnId).toBe("turn-1");
    // The fake completes the turn only when the host says so; here it never does,
    // so the adapter must refuse to stack a second turn on the same thread.
    await expect(adapter.start(START)).rejects.toMatchObject({ reason: "turn-in-flight" });
  });

  it("refuses to cancel a session it does not own", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    await adapter.start(START);
    await expect(adapter.cancel("thread-other")).rejects.toMatchObject({
      reason: "session-mismatch",
    });
  });
});

describe("RP-H10 deepseek routing", () => {
  it("starts only ACP frames for a deepseek snapshot", async () => {
    const connection = new FakeConnection();
    const workspace: AdapterWorkspace = { cwd: "/work/project-alpha", homeRef: "/var/lib/dsh" };
    const adapter = buildAdapter(DEEPSEEK_SNAPSHOT, {
      ...options(connection, "acp"),
      workspace,
    });
    const result = await adapter.start(START);

    expect(result).toEqual({ sessionId: "session-1", turnId: null });
    expect(connection.sent).toContain("initialize");
    expect(connection.sent).toContain("session/new");
    expect(connection.sent).toContain("session/prompt");
    // Not one Codex method may appear on an ACP pipe. This is the acceptance
    // line "passing DeepSeek never starts Codex", asserted on the wire.
    for (const codex of ["thread/start", "thread/resume", "turn/start", "turn/interrupt"]) {
      expect(connection.sent).not.toContain(codex);
    }
    expect(connection.notices).not.toContain("initialized");
    expect(asAdapter(adapter).sessionId).toBe("session-1");
  });

  it("downgrades session.resume when the agent says it cannot resume", async () => {
    const connection = new FakeConnection();
    const workspace: AdapterWorkspace = { cwd: "/work/project-alpha", homeRef: "/var/lib/dsh" };
    // The fake announces no `sessionCapabilities.resume`, which is exactly what a
    // DeepSeek build without resume support looks like at handshake time.
    const adapter = buildAdapter(DEEPSEEK_SNAPSHOT, {
      ...options(connection, "acp"),
      workspace,
    });
    await adapter.start(START);
    expect(adapter.capabilities["session.resume"]).toBe(false);
  });
});

describe("RP-H10 lifecycle", () => {
  it("closes idempotently and refuses work afterwards", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    await adapter.close();
    await adapter.close();
    await expect(adapter.start(START)).rejects.toMatchObject({ reason: "closed" });
  });

  it("delivers one session event even though the projection emits its own", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    const events: string[] = [];
    adapter.onEvent((event) => {
      events.push(event.type);
    });
    await adapter.start(START);
    expect(events.filter((type) => type === "session")).toHaveLength(1);
    expect(events[0]).toBe("session");
  });

  it("stops delivering after a listener unsubscribes", async () => {
    const connection = new FakeConnection();
    const adapter = buildAdapter(CODEX_SNAPSHOT, options(connection, "codex"));
    const seen: string[] = [];
    const off = adapter.onEvent((event) => {
      seen.push(event.type);
    });
    off();
    await adapter.start(START);
    expect(seen).toEqual([]);
  });
});
