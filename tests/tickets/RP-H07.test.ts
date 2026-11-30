import { beforeEach, describe, expect, it } from "vitest";
import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import {
  ACP_PROTOCOL_VERSION,
  DeepseekSessionError,
  ensureDeepseekHandshake,
  openDeepseekSession,
  resetDeepseekHandshake,
  type DeepseekResumeRef,
  type DeepseekSessionOptions,
  type InitializeOutcome,
} from "@rotaryphone/runner/harness/deepseek/session";

/**
 * A scripted ACP agent.
 *
 * Frame shapes follow the stable v1 schema: `initialize` answers with
 * `protocolVersion` + `agentCapabilities`, `session/new` and `session/resume`
 * answer with `sessionId` (and optionally `configOptions`), and
 * `session/set_config_option` answers with the updated option list.
 */
interface Frame {
  method: string;
  params: Record<string, unknown>;
}

interface AgentScript {
  initialize?: (params: Record<string, unknown>) => unknown;
  sessionNew?: (params: Record<string, unknown>) => unknown;
  sessionResume?: (params: Record<string, unknown>) => unknown;
  setConfigOption?: (params: Record<string, unknown>) => unknown;
}

class FakeConnection implements HarnessConnection {
  readonly frames: Frame[] = [];
  closed = false;
  pendingCount = 0;

  constructor(public script: AgentScript = {}) {}

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const record = (params ?? {}) as Record<string, unknown>;
    this.frames.push({ method, params: record });
    switch (method) {
      case "initialize":
        if (!this.script.initialize) throw new Error("unexpected initialize");
        return (await this.script.initialize(record)) as T;
      case "session/new":
        if (!this.script.sessionNew) throw new Error("unexpected session/new");
        return (await this.script.sessionNew(record)) as T;
      case "session/resume":
        if (!this.script.sessionResume) throw new Error("unexpected session/resume");
        return (await this.script.sessionResume(record)) as T;
      case "session/set_config_option":
        if (!this.script.setConfigOption) throw new Error("unexpected session/set_config_option");
        return (await this.script.setConfigOption(record)) as T;
      default:
        throw new Error(`unexpected method ${method}`);
    }
  }

  notify(): boolean {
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

  get sent(): string[] {
    return this.frames.map((frame) => frame.method);
  }

  paramOf(method: string): Record<string, unknown> {
    const frame = this.frames.find((candidate) => candidate.method === method);
    if (!frame) throw new Error(`no ${method} frame was sent`);
    return frame.params;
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

class FakeTimeoutError extends Error {
  constructor(message = "request timed out") {
    super(message);
    this.name = "JsonlTimeoutError";
  }
}

const IDENTITY = { instanceId: "inst-acp-1", homeRef: "/var/lib/rotaryphone/dsh" };
const CWD = "/work/project-alpha";

const MODEL_OPTIONS = [
  {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: "deepseek-v4",
    options: [{ value: "deepseek-v4" }, { value: "deepseek-v4-pro" }],
  },
];

/** An agent that advertises the full capability set including resume. */
function capableAgent(overrides: Partial<AgentScript> = {}): FakeConnection {
  let seq = 0;
  return new FakeConnection({
    initialize: () => ({
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {} },
      },
      agentInfo: { name: "deepseek-harness", version: "1.4.2" },
    }),
    sessionNew: () => ({ sessionId: `sess-new-${++seq}`, configOptions: MODEL_OPTIONS }),
    sessionResume: (params) => ({ sessionId: params.sessionId, configOptions: MODEL_OPTIONS }),
    setConfigOption: (params) => ({
      configOptions: MODEL_OPTIONS.map((option) =>
        option.id === "model" ? { ...option, currentValue: params.value } : option,
      ),
    }),
    ...overrides,
  });
}

beforeEach(() => {
  // Fresh connections each case; the WeakMap keyed by connection starts empty.
});

function options(overrides: Partial<DeepseekSessionOptions> = {}): DeepseekSessionOptions {
  return {
    identity: overrides.identity ?? IDENTITY,
    cwd: overrides.cwd ?? CWD,
    ...(overrides.mcpServers === undefined ? {} : { mcpServers: overrides.mcpServers }),
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
    ...(overrides.additionalDirectories === undefined
      ? {}
      : { additionalDirectories: overrides.additionalDirectories }),
  };
}

describe("RP-H07 handshake", () => {
  it("negotiates the protocol version and reads agent capabilities", async () => {
    const connection = capableAgent();
    const outcome = await ensureDeepseekHandshake(connection, options());

    expect(outcome).toMatchObject({
      protocolVersion: ACP_PROTOCOL_VERSION,
      loadSession: true,
      canResume: true,
      agentInfo: { name: "deepseek-harness", version: "1.4.2" },
    });
    expect(connection.paramOf("initialize").protocolVersion).toBe(ACP_PROTOCOL_VERSION);
  });

  it("sends client info and conservative client capabilities", async () => {
    const connection = capableAgent();
    await ensureDeepseekHandshake(connection, options());

    const params = connection.paramOf("initialize");
    expect(params.clientInfo).toMatchObject({ name: "rotaryphone-runner", version: "0.1.0" });
    expect(params.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    });
  });

  it("handshakes once per connection", async () => {
    const connection = capableAgent();
    await openDeepseekSession(connection, options({ cwd: "/work/a" }));
    await openDeepseekSession(connection, options({ cwd: "/work/b" }));

    expect(connection.sent.filter((m) => m === "initialize")).toHaveLength(1);
    expect(connection.sent.filter((m) => m === "session/new")).toHaveLength(2);
  });

  it("fails with version-incompatible when the agent answers another version", async () => {
    const connection = capableAgent({
      initialize: () => ({ protocolVersion: 2, agentCapabilities: { sessionCapabilities: { resume: {} } } }),
    });

    const failure = await openDeepseekSession(connection, options()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DeepseekSessionError);
    expect((failure as DeepseekSessionError).reason).toBe("version-incompatible");
    // Nothing else may be sent after a version mismatch.
    expect(connection.sent).toEqual(["initialize"]);
  });

  it("fails with version-incompatible when the agent omits the version", async () => {
    const connection = capableAgent({ initialize: () => ({ agentCapabilities: {} }) });
    const failure = await openDeepseekSession(connection, options()).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("version-incompatible");
  });

  it("classifies refused, timed-out and closed handshakes", async () => {
    const refused = capableAgent({
      initialize: () => {
        throw new FakeRpcError(-32602, "bad params");
      },
    });
    expect(((await openDeepseekSession(refused, options()).catch((e: unknown) => e)) as DeepseekSessionError).reason)
      .toBe("handshake-rejected");

    const timedOut = capableAgent({
      initialize: () => {
        throw new FakeTimeoutError();
      },
    });
    expect(((await openDeepseekSession(timedOut, options()).catch((e: unknown) => e)) as DeepseekSessionError).reason)
      .toBe("handshake-timeout");

    const closed = capableAgent({
      initialize: () => {
        const error = new Error("agent exited");
        error.name = "JsonlClosedError";
        throw error;
      },
    });
    expect(((await openDeepseekSession(closed, options()).catch((e: unknown) => e)) as DeepseekSessionError).reason)
      .toBe("handshake-closed");
  });

  it("does not retry a failed handshake on the next session open", async () => {
    const connection = capableAgent({
      initialize: () => {
        throw new FakeTimeoutError();
      },
    });

    await openDeepseekSession(connection, options()).catch(() => undefined);
    const second = await openDeepseekSession(connection, options({ cwd: "/work/b" })).catch((e: unknown) => e);

    expect((second as DeepseekSessionError).reason).toBe("handshake-timeout");
    expect(connection.sent.filter((m) => m === "initialize")).toHaveLength(1);
    expect(connection.sent).not.toContain("session/new");
  });

  it("rejects a second identity on one connection", async () => {
    const connection = capableAgent();
    await ensureDeepseekHandshake(connection, options());

    const failure = await openDeepseekSession(
      connection,
      options({ identity: { instanceId: "inst-other", homeRef: IDENTITY.homeRef } }),
    ).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("handshake-malformed");
  });
});

describe("RP-H07 new session", () => {
  it("creates a session with the manifest cwd and an empty MCP list by default", async () => {
    const connection = capableAgent();
    const session = await openDeepseekSession(connection, options());

    expect(session).toMatchObject({ cwd: CWD, resumed: false, sessionId: "sess-new-1" });
    expect(connection.paramOf("session/new").cwd).toBe(CWD);
    expect(connection.paramOf("session/new").mcpServers).toEqual([]);
  });

  it("passes MCP servers and additional directories when given", async () => {
    const connection = capableAgent();
    const mcp = [{ name: "rotaryphone", command: "node", args: ["mcp.js"] }];
    await openDeepseekSession(
      connection,
      options({ mcpServers: mcp, additionalDirectories: ["/work/shared"] }),
    );

    expect(connection.paramOf("session/new").mcpServers).toEqual(mcp);
    expect(connection.paramOf("session/new").additionalDirectories).toEqual(["/work/shared"]);
  });

  it("rejects a relative cwd before touching the wire", async () => {
    const connection = capableAgent();
    const failure = await openDeepseekSession(connection, options({ cwd: "project-alpha" })).catch(
      (error: unknown) => error,
    );

    expect((failure as DeepseekSessionError).reason).toBe("invalid-cwd");
    expect(connection.sent).toEqual([]);
  });

  it("fails when the agent returns no session id", async () => {
    const connection = capableAgent({ sessionNew: () => ({}) });
    const failure = await openDeepseekSession(connection, options()).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("handshake-malformed");
  });

  it("never sends session/prompt", async () => {
    const connection = capableAgent();
    await openDeepseekSession(connection, options());
    expect(connection.sent.some((method) => method === "session/prompt")).toBe(false);
  });
});

describe("RP-H07 model pin", () => {
  it("pins the model for the directory", async () => {
    const connection = capableAgent();
    const session = await openDeepseekSession(
      connection,
      options({ model: { configId: "model", value: "deepseek-v4-pro" } }),
    );

    expect(connection.paramOf("session/set_config_option")).toEqual({
      sessionId: "sess-new-1",
      configId: "model",
      value: "deepseek-v4-pro",
    });
    expect(session.model).toBe("deepseek-v4-pro");
  });

  it("reports the model the agent already had when nothing is pinned", async () => {
    const connection = capableAgent();
    const session = await openDeepseekSession(connection, options());
    expect(session.model).toBe("deepseek-v4");
    expect(connection.sent).not.toContain("session/set_config_option");
  });

  it("fails with model-unsupported instead of silently keeping another model", async () => {
    const connection = capableAgent({ sessionNew: () => ({ sessionId: "sess-1", configOptions: [] }) });
    const failure = await openDeepseekSession(
      connection,
      options({ model: { configId: "model", value: "deepseek-v4-pro" } }),
    ).catch((error: unknown) => error);

    expect((failure as DeepseekSessionError).reason).toBe("model-unsupported");
    expect(connection.sent).not.toContain("session/set_config_option");
  });
});

describe("RP-H07 resume", () => {
  const saved: DeepseekResumeRef = { sessionId: "sess-saved", identity: IDENTITY, cwd: CWD };

  it("resumes the exact session and reports it as resumed", async () => {
    const connection = capableAgent();
    const session = await openDeepseekSession(connection, options(), saved);

    expect(session).toMatchObject({ sessionId: "sess-saved", resumed: true });
    expect(connection.sent).toEqual(["initialize", "session/resume"]);
    expect(connection.paramOf("session/resume").sessionId).toBe("sess-saved");
  });

  it("refuses to fall back to session/new when the agent cannot resume", async () => {
    const connection = capableAgent({
      initialize: () => ({
        protocolVersion: ACP_PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: {} },
      }),
    });

    const failure = await openDeepseekSession(connection, options(), saved).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("resume-unsupported");
    // The prohibition that matters: no second session was created behind the caller's back.
    expect(connection.sent).not.toContain("session/new");
    expect(connection.sent).not.toContain("session/resume");
  });

  it("refuses to fall back when the agent omits sessionCapabilities entirely", async () => {
    const connection = capableAgent({
      initialize: () => ({ protocolVersion: ACP_PROTOCOL_VERSION, agentCapabilities: {} }),
    });
    const failure = await openDeepseekSession(connection, options(), saved).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("resume-unsupported");
  });

  it("rejects a session saved for another identity", async () => {
    const connection = capableAgent();
    const failure = await openDeepseekSession(
      connection,
      options(),
      { ...saved, identity: { instanceId: "inst-9", homeRef: IDENTITY.homeRef } },
    ).catch((error: unknown) => error);

    expect((failure as DeepseekSessionError).reason).toBe("resume-identity-mismatch");
    expect(connection.sent).not.toContain("session/resume");
  });

  it("rejects a session opened in another cwd", async () => {
    const connection = capableAgent();
    const failure = await openDeepseekSession(connection, options({ cwd: "/work/elsewhere" }), saved).catch(
      (error: unknown) => error,
    );

    expect((failure as DeepseekSessionError).reason).toBe("resume-cwd-mismatch");
    expect(connection.sent).not.toContain("session/resume");
  });

  it("rejects a resume the agent refused, without creating a replacement session", async () => {
    const connection = capableAgent({
      sessionResume: () => {
        throw new FakeRpcError(-32000, "session not found");
      },
    });

    const failure = await openDeepseekSession(connection, options(), saved).catch((error: unknown) => error);
    expect((failure as DeepseekSessionError).reason).toBe("resume-rejected");
    expect((failure as Error).message).toContain("session not found");
    expect(connection.sent).not.toContain("session/new");
  });

  it("rejects a resume answered with a different session id", async () => {
    const connection = capableAgent({ sessionResume: () => ({ sessionId: "sess-other" }) });
    const failure = await openDeepseekSession(connection, options(), saved).catch((error: unknown) => error);

    expect((failure as DeepseekSessionError).reason).toBe("resume-rejected");
    expect((failure as Error).message).toContain("sess-other");
  });

  it("rejects an empty saved session id", async () => {
    const connection = capableAgent();
    const failure = await openDeepseekSession(connection, options(), { ...saved, sessionId: " " }).catch(
      (error: unknown) => error,
    );
    expect((failure as DeepseekSessionError).reason).toBe("resume-rejected");
  });

  it("resumes without replaying the original prompt", async () => {
    const connection = capableAgent();
    await openDeepseekSession(connection, options(), saved);

    expect(connection.sent).not.toContain("session/prompt");
    // No history request either: resume must not ask for a replay.
    expect(connection.sent.some((method) => method === "session/load")).toBe(false);
  });

  it("handshakes before a resume", async () => {
    const connection = capableAgent();
    await openDeepseekSession(connection, options(), saved);
    expect(connection.sent.indexOf("initialize")).toBeLessThan(connection.sent.indexOf("session/resume"));
  });

  it("can re-handshake after an explicit reset", async () => {
    const connection = capableAgent();
    await ensureDeepseekHandshake(connection, options());
    resetDeepseekHandshake(connection);
    await openDeepseekSession(connection, options());

    expect(connection.sent.filter((m) => m === "initialize")).toHaveLength(2);
  });
});

describe("RP-H07 capability outcome", () => {
  it("exposes the raw capabilities for later tickets", async () => {
    const connection = capableAgent();
    const outcome: InitializeOutcome = await ensureDeepseekHandshake(connection, options());

    expect(outcome.capabilities).toMatchObject({ loadSession: true });
    expect(outcome.canResume).toBe(true);
  });

  it("treats an explicit null resume flag as unsupported", async () => {
    const connection = capableAgent({
      initialize: () => ({
        protocolVersion: ACP_PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: null } },
      }),
    });
    const outcome = await ensureDeepseekHandshake(connection, options());
    expect(outcome.canResume).toBe(false);
  });
});
