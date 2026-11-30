/**
 * RP-H11 — probing an instance without running anything.
 *
 * Every assertion here is about a distinction that a single "ok / not ok" answer
 * would destroy: a harness that cannot cancel versus one that cannot authenticate,
 * a probe that timed out versus one that was refused, a result that describes the
 * configuration it probed versus one that merely arrived later.
 */
import { describe, expect, it } from "vitest";

import type { HarnessConnection } from "@rotaryphone/runner/harness/jsonl";
import type { AdapterSnapshot } from "@rotaryphone/runner/harness/registry";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  probe,
  probeConfigHash,
  PROBE_AUTH_STATES,
  PROBE_REASON_CODES,
  PROBE_STATUSES,
} from "@rotaryphone/runner/harness/probe";

class FakeRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

class FakeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonlTimeoutError";
  }
}

/** One pipe that can play either native peer, and can be told how to fail. */
class FakeConnection implements HarnessConnection {
  readonly frames: string[] = [];
  readonly notices: string[] = [];
  closed = false;

  /** Replaces the `initialize` reply; throwing from it simulates a refusal. */
  initialize: (() => unknown) | null = null;

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.frames.push(method);
    switch (method) {
      case "initialize":
        if (this.initialize !== null) return this.initialize() as T;
        // One reply that satisfies both harnesses: `userAgent` is what Codex reads,
        // and an in-range `protocolVersion` is what ACP insists on before it will
        // open a session at all.
        return {
          userAgent: "rotaryphone/0.172.0",
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: "fake", version: "0.172.0" },
        } as T;
      case "thread/start":
      case "thread/resume":
        return { thread: { id: "thread-probe" } } as T;
      case "session/new":
      case "session/resume":
        return {
          sessionId: "session-probe",
          configOptions: [{ id: "model", name: "model", type: "select", currentValue: "deepseek-v4-flash" }],
        } as T;
      case "session/set_config_option":
        // Pinning the model is a config write, not a turn: it is the only extra
        // frame ACP needs before the probe can call the instance usable.
        return {
          configOptions: [{ id: "model", name: "model", type: "select", currentValue: "deepseek-v4-flash" }],
        } as T;
      default:
        throw new Error(`probe must not send ${method}${params === undefined ? "" : ""}`);
    }
  }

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
}

interface Harness {
  workspaces: string[];
  transports: string[];
  disposed: string[];
  closed: number;
  lastConnection: FakeConnection | null;
}

function fakeHost(options: {
  kind?: "codex" | "deepseek-acp";
  envelopeMode?: "codex" | "acp";
  openWorkspace?: () => Promise<never>;
  openTransport?: () => Promise<never>;
  disposeRejects?: boolean;
  initialize?: () => unknown;
} = {}): { host: Parameters<typeof probe>[2]["host"]; state: Harness } {
  const state: Harness = {
    workspaces: [],
    transports: [],
    disposed: [],
    closed: 0,
    lastConnection: null as FakeConnection | null,
  };
  let counter = 0;

  const host = {
    async openWorkspace(_snapshot: AdapterSnapshot, nonce: string) {
      if (options.openWorkspace !== undefined) return options.openWorkspace();
      counter += 1;
      const cwd = `/var/lib/rotaryphone/probes/${nonce}/w${counter}`;
      state.workspaces.push(cwd);
      return {
        cwd,
        homeRef: `/var/lib/rotaryphone/probes/${nonce}/home`,
        dispose: async () => {
          if (options.disposeRejects === true) throw new Error("dispose failed");
          state.disposed.push(cwd);
        },
      };
    },
    async openTransport(_snapshot: AdapterSnapshot, workspace: { cwd: string }) {
      if (options.openTransport !== undefined) return options.openTransport();
      state.transports.push(workspace.cwd);
      const connection = new FakeConnection();
      if (options.initialize !== undefined) connection.initialize = options.initialize;
      state.lastConnection = connection;
      return {
        connection,
        envelopeMode: options.envelopeMode ?? (options.kind === "deepseek-acp" ? "acp" : "codex"),
        close: async () => {
          state.closed += 1;
          connection.close();
        },
      };
    },
  };

  return { host: host as unknown as Parameters<typeof probe>[2]["host"], state };
}

function snapshot(overrides: Partial<AdapterSnapshot> = {}): AdapterSnapshot {
  return {
    instanceId: "inst-1",
    name: "codex-primary",
    kind: "codex",
    enabled: true,
    configVersion: 4,
    config: {
      executable: "/usr/local/bin/codex",
      model: "gpt-6.2-sol",
      concurrency: 2,
      credentialRef: "harness/codex-primary",
    },
    capabilities: null,
    health: { status: "unknown", reasonCode: null },
    ...overrides,
  };
}

describe("RP-H11 constants describe the closed vocabularies", () => {
  it("keeps the probe reason codes a subset of the catalog's health codes", () => {
    // The catalog knows two codes the probe must never emit: CONCURRENCY_EXHAUSTED
    // is a dispatch-time fact and PROBE_STALE is a statement about age.
    expect(PROBE_REASON_CODES).not.toContain("CONCURRENCY_EXHAUSTED");
    expect(PROBE_REASON_CODES).not.toContain("PROBE_STALE");
    expect(PROBE_STATUSES).toContain("degraded");
    expect(PROBE_AUTH_STATES).toEqual(["verified", "missing", "unknown"]);
  });

  it("defaults the budget but accepts an override", async () => {
    const { host } = fakeHost();
    const quick = await probe(snapshot(), "nonce-1", { host, timeoutMs: 50 });
    expect(quick.status).toBe("ready");
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBeGreaterThan(1_000);
  });
});

describe("RP-H11 a successful probe", () => {
  it("reports version, protocol, auth and capabilities", async () => {
    const { host, state } = fakeHost();
    const result = await probe(snapshot(), "nonce-2", { host });

    expect(result.status).toBe("ready");
    expect(result.reasonCode).toBeNull();
    expect(result.failure).toBeNull();
    expect(result.version).toEqual({ harness: "codex", agent: "0.172.0" });
    expect(result.protocol).toEqual({ mode: "codex", version: 1 });
    expect(result.auth.state).toBe("verified");
    expect(result.model.requested).toBe("gpt-6.2-sol");
    expect(Object.values(result.capabilities).every((value) => value === true)).toBe(true);
    expect(result.missingCapabilities).toEqual([]);
    expect(result.probeId).toBe("nonce-2");
    expect(state.closed).toBe(1);
    expect(state.disposed).toHaveLength(1);
  });

  it("opens a fresh workspace per probe and never reuses one", async () => {
    const { host, state } = fakeHost();
    await probe(snapshot(), "nonce-3", { host });
    await probe(snapshot(), "nonce-4", { host });

    expect(state.workspaces).toHaveLength(2);
    expect(new Set(state.workspaces).size).toBe(2);
    // The home is per-probe too: a shared CODEX_HOME would let the probe read the
    // instance's real session store.
    expect(state.disposed).toHaveLength(2);
  });

  it("closes the process before disposing the directory", async () => {
    const order: string[] = [];
    const host = {
      async openWorkspace() {
        return {
          cwd: "/tmp/probe-order",
          homeRef: "/tmp/probe-order-home",
          dispose: async () => {
            order.push("dispose");
          },
        };
      },
      async openTransport() {
        return {
          connection: new FakeConnection(),
          envelopeMode: "codex" as const,
          close: async () => {
            order.push("close");
          },
        };
      },
    };
    await probe(snapshot(), "nonce-5", { host });
    expect(order).toEqual(["close", "dispose"]);
  });

  it("sends only handshake and thread frames — never a turn", async () => {
    const { host, state } = fakeHost();
    await probe(snapshot(), "nonce-6", { host });

    const frames = state.lastConnection!.frames;
    expect(frames).toEqual(["initialize", "thread/start"]);
    expect(frames).not.toContain("turn/start");
    expect(frames).not.toContain("session/prompt");
  });

  it("handshakes and opens a session for an ACP instance", async () => {
    const { host, state } = fakeHost({ kind: "deepseek-acp" });
    const result = await probe(snapshot({ kind: "deepseek-acp", config: { model: "deepseek-v4-flash" } }), "nonce-7", {
      host,
    });

    expect(result.status).toBe("ready");
    expect(result.protocol.mode).toBe("acp");
    expect(result.model.effective).toBe("deepseek-v4-flash");
    expect(state.lastConnection!.frames).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
    ]);
    expect(state.lastConnection!.frames).not.toContain("session/prompt");
  });
});

describe("RP-H11 distinctions that a single status would erase", () => {
  it("separates missing authentication from a refused handshake", async () => {
    const authHost = fakeHost({
      initialize: () => {
        throw new FakeRpcError(-32001, "Unauthorized: no API key configured");
      },
    });
    const authResult = await probe(snapshot(), "nonce-8", { host: authHost.host });
    expect(authResult.status).toBe("unavailable");
    expect(authResult.reasonCode).toBe("AUTH_MISSING");
    expect(authResult.auth.state).toBe("missing");

    const protocolHost = fakeHost({
      initialize: () => {
        throw new FakeRpcError(-32600, "Invalid Request: unknown method initialize");
      },
    });
    const protocolResult = await probe(snapshot(), "nonce-9", { host: protocolHost.host });
    expect(protocolResult.status).toBe("unavailable");
    expect(protocolResult.reasonCode).toBe("PROTOCOL_INCOMPATIBLE");
    expect(protocolResult.reasonCode).not.toBe(authResult.reasonCode);
  });

  it("separates a missing capability from a broken instance", async () => {
    const { host } = fakeHost();
    const result = await probe(
      snapshot({ capabilities: { "run.cancel": false } }),
      "nonce-10",
      { host },
    );

    // The instance works; it simply cannot be cancelled. That is degraded, and it
    // is the fact the coordinator needs to route around.
    expect(result.status).toBe("degraded");
    expect(result.reasonCode).toBe("CAPABILITY_MISSING");
    expect(result.missingCapabilities).toEqual(["run.cancel"]);
    expect(result.auth.state).toBe("verified");

    const broken = fakeHost({
      initialize: () => {
        throw new FakeRpcError(-32001, "Unauthorized");
      },
    });
    const brokenResult = await probe(snapshot(), "nonce-11", { host: broken.host });
    expect(brokenResult.status).toBe("unavailable");
    expect(brokenResult.missingCapabilities).toEqual([]);
    expect(brokenResult.reasonCode).not.toBe(result.reasonCode);
  });

  it("refuses to condemn an instance on a timeout", async () => {
    const { host } = fakeHost({
      initialize: () => {
        throw new FakeTimeoutError("initialize did not answer within 30000ms");
      },
    });
    const result = await probe(snapshot(), "nonce-12", { host });

    // Nothing was learned, so the health column keeps `unknown`. Marking a healthy
    // harness unavailable because one probe hung would take it out of rotation on
    // no evidence.
    expect(result.status).toBe("unknown");
    expect(result.reasonCode).toBeNull();
    expect(result.failure).toBe("timeout");
  });

  it("cleans up the workspace and the process after a timeout", async () => {
    const { host, state } = fakeHost({
      initialize: () => {
        throw new FakeTimeoutError("probe exceeded its budget");
      },
    });
    const result = await probe(snapshot(), "nonce-13", { host, timeoutMs: 5_000 });

    expect(result.cleaned).toEqual({ workspace: true, transport: true });
    expect(state.closed).toBe(1);
    expect(state.disposed).toHaveLength(1);
    expect(state.lastConnection!.isClosed).toBe(true);
  });

  it("cleans up even when the workspace disposal itself fails", async () => {
    const { host, state } = fakeHost({ disposeRejects: true });
    const result = await probe(snapshot(), "nonce-14", { host });

    expect(result.status).toBe("ready");
    // The failure is reported rather than thrown: an undisposable directory is a
    // fact about the host, not a reason to lose the probe's findings.
    expect(result.cleaned.workspace).toBe(false);
    expect(state.closed).toBe(1);
  });

  it("never starts a disabled instance", async () => {
    const { host, state } = fakeHost();
    const result = await probe(snapshot({ enabled: false }), "nonce-15", { host });

    expect(result.status).toBe("unavailable");
    expect(result.failure).toBe("disabled");
    expect(state.workspaces).toEqual([]);
    expect(state.transports).toEqual([]);
    expect(result.cleaned).toEqual({ workspace: true, transport: true });
  });

  it("refuses an unsupported kind without touching the host", async () => {
    const { host, state } = fakeHost();
    const result = await probe(snapshot({ kind: "gemini" }), "nonce-16", { host });

    expect(result.failure).toBe("unsupported-kind");
    expect(result.status).toBe("unavailable");
    expect(state.workspaces).toEqual([]);
  });

  it("reports a transport framed for the wrong harness", async () => {
    const { host, state } = fakeHost({ envelopeMode: "acp" });
    const result = await probe(snapshot(), "nonce-17", { host });

    expect(result.reasonCode).toBe("PROTOCOL_INCOMPATIBLE");
    expect(result.failure).toBe("protocol-incompatible");
    // Nothing was written to the wire: a mismatched envelope corrupts every frame.
    expect(state.lastConnection!.frames).toEqual([]);
  });

  it("reports a missing executable as INSTALL_MISSING, not as a protocol error", async () => {
    const { host } = fakeHost({
      openTransport: async () => {
        throw Object.assign(new Error("spawn /usr/local/bin/codex ENOENT"), { name: "Error" });
      },
    });
    const result = await probe(snapshot(), "nonce-18", { host });

    expect(result.reasonCode).toBe("INSTALL_MISSING");
    expect(result.status).toBe("unavailable");
    expect(result.cleaned.workspace).toBe(true);
  });

  it("reports a workspace it could not prepare", async () => {
    const { host } = fakeHost({
      openWorkspace: async () => {
        throw new Error("mkdir failed: permission denied");
      },
    });
    const result = await probe(snapshot(), "nonce-19", { host });

    expect(result.reasonCode).toBe("WORKSPACE_FAILED");
    expect(result.status).toBe("unavailable");
    expect(result.cleaned).toEqual({ workspace: true, transport: true });
  });

  it("treats a relative probe workspace as unusable", async () => {
    const host = {
      async openWorkspace() {
        return { cwd: "relative/dir", homeRef: "/tmp/home" };
      },
      async openTransport() {
        return { connection: new FakeConnection(), envelopeMode: "codex" as const };
      },
    };
    const result = await probe(snapshot(), "nonce-20", { host });
    expect(result.reasonCode).toBe("WORKSPACE_FAILED");
    expect(result.failure).toBe("workspace-failed");
  });
});

describe("RP-H11 the result describes the configuration it probed", () => {
  it("hashes the config so a stale result cannot be applied to a new one", async () => {
    const { host } = fakeHost();
    const v4 = await probe(snapshot({ configVersion: 4 }), "nonce-21", { host });
    const v5 = await probe(snapshot({ configVersion: 5 }), "nonce-22", { host });

    expect(v4.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(v4.configHash).not.toBe(v5.configHash);
    // Same input, same hash — this is what makes the comparison meaningful.
    expect(probeConfigHash(snapshot({ configVersion: 4 }))).toBe(v4.configHash);
  });

  it("changes the hash when the model or the declared capabilities change", () => {
    const base = probeConfigHash(snapshot());
    expect(probeConfigHash(snapshot({ config: { model: "gpt-6.2-pro" } }))).not.toBe(base);
    expect(probeConfigHash(snapshot({ capabilities: { "run.cancel": false } }))).not.toBe(base);
    expect(probeConfigHash(snapshot({ instanceId: "inst-2" }))).not.toBe(base);
  });

  it("never puts credential material in the result", async () => {
    const { host } = fakeHost();
    const result = await probe(
      snapshot({
        config: {
          model: "gpt-6.2-sol",
          credentialRef: "harness/codex-primary",
          envRefs: ["OPENAI_API_KEY", "CODEX_HOME"],
        },
      }),
      "nonce-23",
      { host },
    );

    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain("sk-");
    expect(serialised).not.toContain("harness/codex-primary");
    expect(serialised).not.toContain("OPENAI_API_KEY");
    // The model is not a secret and stays visible — it is the answer to "what did
    // we pin".
    expect(result.model.requested).toBe("gpt-6.2-sol");
  });

  it("reports a version mismatch against an explicitly required version", async () => {
    const { host } = fakeHost();
    const result = await probe(snapshot(), "nonce-24", { host, requireVersion: "0.171.0" });

    expect(result.status).toBe("unavailable");
    expect(result.reasonCode).toBe("VERSION_MISMATCH");
    expect(result.version.agent).toBe("0.172.0");
    expect(result.message).toContain("0.171.0");
  });
});
