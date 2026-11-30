import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import type { HarnessConnection } from "../jsonl.ts";

/**
 * DeepSeek ACP session lifecycle.
 *
 * Scope: handshake, session create/resume, and the per-directory model pin. Turns
 * belong to H08. The rule the plan insists on — never quietly open a second
 * session to "recover" from a refused resume — is why every rejection path here
 * throws instead of falling through to `session/new`.
 */

/** ACP version this client speaks. The agent may answer with another one. */
export const ACP_PROTOCOL_VERSION = 1;

export const AGENT_METHODS = {
  initialize: "initialize",
  sessionNew: "session/new",
  sessionResume: "session/resume",
  sessionSetConfigOption: "session/set_config_option",
} as const;

export interface DeepseekIdentity {
  /** Harness instance id; a session belongs to exactly one instance. */
  instanceId: string;
  /**
   * dsh profile / config home the agent process runs against. Sessions and their
   * model configuration live under it, so a resume under another home addresses a
   * different store even with the same session id.
   */
  homeRef: string;
}

export interface McpServerSpec {
  [key: string]: unknown;
}

/** A model pin for one directory, expressed as an ACP config option. */
export interface ModelPin {
  /** `configId` advertised by the agent, e.g. `model`. */
  configId: string;
  value: string | boolean;
}

export interface DeepseekSessionOptions {
  identity: DeepseekIdentity;
  /** Pre-resolved absolute working directory from the task manifest. */
  cwd: string;
  /** MCP servers to attach. Defaults to none — an empty list is the norm. */
  mcpServers?: McpServerSpec[];
  additionalDirectories?: string[];
  /** Model to pin for this directory, when the caller wants one fixed. */
  model?: ModelPin;
  clientInfo?: { name: string; title?: string; version: string };
  clientCapabilities?: Record<string, unknown>;
  /** Handshake/session RPC budget. */
  timeoutMs?: number;
}

export interface DeepseekResumeRef {
  sessionId: string;
  identity: DeepseekIdentity;
  cwd: string;
}

export interface DeepseekSession {
  sessionId: string;
  identity: DeepseekIdentity;
  cwd: string;
  resumed: boolean;
  /** Protocol version the agent answered with. */
  protocolVersion: number;
  /** `agentInfo` when reported; null otherwise. */
  agentInfo: { name?: string; version?: string } | null;
  /** The model actually in effect, when one was pinned or already configured. */
  model: string | null;
  /** Whether the agent advertises `session/resume`. */
  canResume: boolean;
}

export type DeepseekFailure =
  | "version-incompatible"
  | "resume-unsupported"
  | "resume-rejected"
  | "resume-identity-mismatch"
  | "resume-cwd-mismatch"
  | "model-unsupported"
  | "invalid-cwd"
  | "handshake-rejected"
  | "handshake-timeout"
  | "handshake-closed"
  | "handshake-malformed";

export class DeepseekSessionError extends Error {
  readonly reason: DeepseekFailure;
  /** RPC code when the failure came from the peer, else null. */
  readonly code: number | null;

  constructor(reason: DeepseekFailure, message: string, options?: { code?: number | null; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "DeepseekSessionError";
    this.reason = reason;
    this.code = options?.code ?? null;
  }
}

export interface InitializeOutcome {
  protocolVersion: number;
  agentInfo: { name?: string; version?: string } | null;
  loadSession: boolean;
  canResume: boolean;
  /** Raw capabilities, so later tickets can consult flags not modelled here. */
  capabilities: Record<string, unknown>;
}

interface HandshakeRecord {
  identity: DeepseekIdentity;
  outcome: InitializeOutcome;
  promise: Promise<InitializeOutcome>;
}

/**
 * One `initialize` per connection, memoised the same way the Codex adapter does:
 * an ACP agent rejects a second handshake on a live stream, and a wedged agent
 * must not be re-poked by every session opening behind it.
 */
const handshakes = new WeakMap<HarnessConnection, HandshakeRecord>();

function classify(error: unknown): DeepseekSessionError {
  const name = (error as { name?: string } | null)?.name;
  if (name === "JsonlTimeoutError") {
    return new DeepseekSessionError("handshake-timeout", `DeepSeek did not answer initialize: ${String((error as Error).message)}`, { cause: error });
  }
  if (name === "JsonlClosedError") {
    return new DeepseekSessionError("handshake-closed", `DeepSeek connection closed during initialize: ${String((error as Error).message)}`, { cause: error });
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number") {
    return new DeepseekSessionError("handshake-rejected", `DeepSeek refused initialize: ${String((error as Error).message)}`, { code, cause: error });
  }
  return new DeepseekSessionError("handshake-malformed", `DeepSeek initialize failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

function readCapabilities(response: Record<string, unknown>): InitializeOutcome {
  const protocolVersion = response.protocolVersion;
  const capabilities = (response.agentCapabilities ?? {}) as Record<string, unknown>;
  const sessionCapabilities = (capabilities.sessionCapabilities ?? {}) as Record<string, unknown>;
  const agentInfo = response.agentInfo;
  const info =
    typeof agentInfo === "object" && agentInfo !== null
      ? (agentInfo as { name?: string; version?: string })
      : null;

  return {
    protocolVersion: typeof protocolVersion === "number" ? protocolVersion : -1,
    agentInfo: info,
    loadSession: capabilities.loadSession === true,
    // `{}` or any object means resume is advertised; absent means unsupported.
    canResume: Object.prototype.hasOwnProperty.call(sessionCapabilities, "resume") &&
      sessionCapabilities.resume !== null,
    capabilities,
  };
}

export function ensureDeepseekHandshake(
  connection: HarnessConnection,
  options: DeepseekSessionOptions,
): Promise<InitializeOutcome> {
  const existing = handshakes.get(connection);
  if (existing) {
    if (!isDeepStrictEqual(existing.identity, options.identity)) {
      return Promise.reject(
        new DeepseekSessionError(
          "handshake-malformed",
          `connection is already handshaken for instance ${existing.identity.instanceId}/${existing.identity.homeRef}`,
        ),
      );
    }
    return existing.promise;
  }

  const record = { identity: options.identity } as HandshakeRecord;

  record.promise = (async () => {
    let response: Record<string, unknown>;
    try {
      response = await connection.request<Record<string, unknown>>(
        AGENT_METHODS.initialize,
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: options.clientCapabilities ?? {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: options.clientInfo ?? {
            name: "rotaryphone-runner",
            title: "RotaryPhone Runner",
            version: "0.1.0",
          },
        },
        { timeoutMs: options.timeoutMs ?? 30_000 },
      );
    } catch (error) {
      handshakes.set(connection, record);
      throw classify(error);
    }

    const outcome = readCapabilities(response);

    // A different protocol version is not something to paper over: the frame
    // shapes below may already differ, and continuing would fail later, worse.
    if (outcome.protocolVersion !== ACP_PROTOCOL_VERSION) {
      const failure = new DeepseekSessionError(
        "version-incompatible",
        `DeepSeek answered protocol version ${outcome.protocolVersion}; this client speaks ${ACP_PROTOCOL_VERSION}`,
      );
      record.outcome = outcome;
      handshakes.set(connection, record);
      throw failure;
    }

    record.outcome = outcome;
    return outcome;
  })();

  handshakes.set(connection, record);
  void record.promise.catch(() => undefined);
  return record.promise;
}

/** Test/ops hook: forget the memoised handshake for a connection. */
export function resetDeepseekHandshake(connection: HarnessConnection): void {
  handshakes.delete(connection);
}

function requireAbsolute(cwd: string): void {
  if (!isAbsolute(cwd)) {
    throw new DeepseekSessionError("invalid-cwd", `session cwd must be an absolute path, got ${JSON.stringify(cwd)}`);
  }
}

interface SessionResponse {
  sessionId?: unknown;
  configOptions?: unknown;
}

function sessionIdOf(response: SessionResponse | undefined, method: string): string {
  const id = response?.sessionId;
  if (typeof id !== "string" || id === "") {
    throw new DeepseekSessionError("handshake-malformed", `DeepSeek ${method} returned no session id`);
  }
  return id;
}

function readModelFrom(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const entry of configOptions) {
    if (typeof entry !== "object" || entry === null) continue;
    const option = entry as { id?: unknown; currentValue?: unknown; value?: unknown };
    if (option.id !== "model") continue;
    const current = option.currentValue ?? option.value;
    if (typeof current === "string") return current;
  }
  return null;
}

function hasConfigOption(configOptions: unknown, configId: string): boolean {
  if (!Array.isArray(configOptions)) return false;
  return configOptions.some(
    (entry) => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === configId,
  );
}

/**
 * Open an ACP session, or resume the one named by `resumeRef`.
 *
 * Both paths are gated on the handshake first: nothing is sent to an agent that
 * has not accepted our protocol version, and the resume path additionally refuses
 * to proceed when the agent does not advertise `session/resume` — in that case the
 * plan forbids falling back to `session/new`, because a fresh session would look
 * healthy while silently losing the thread the work order refers to.
 */
export async function openDeepseekSession(
  connection: HarnessConnection,
  options: DeepseekSessionOptions,
  resumeRef?: DeepseekResumeRef,
): Promise<DeepseekSession> {
  requireAbsolute(options.cwd);

  const handshake = await ensureDeepseekHandshake(connection, options);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const mcpServers = options.mcpServers ?? [];

  const base = {
    identity: options.identity,
    cwd: options.cwd,
    protocolVersion: handshake.protocolVersion,
    agentInfo: handshake.agentInfo,
    canResume: handshake.canResume,
  };

  let sessionId: string;
  let configOptions: unknown;
  let model: string | null = null;

  if (resumeRef !== undefined) {
    if (!isDeepStrictEqual(resumeRef.identity, options.identity)) {
      throw new DeepseekSessionError(
        "resume-identity-mismatch",
        `cannot resume session ${resumeRef.sessionId}: it belongs to a different harness identity`,
      );
    }
    if (resumeRef.cwd !== options.cwd) {
      throw new DeepseekSessionError(
        "resume-cwd-mismatch",
        `cannot resume session ${resumeRef.sessionId}: it was opened in ${resumeRef.cwd}, not ${options.cwd}`,
      );
    }
    if (resumeRef.sessionId.trim() === "") {
      throw new DeepseekSessionError("resume-rejected", "cannot resume an empty session id");
    }
    if (!handshake.canResume) {
      // Explicitly NOT a fallback to session/new.
      throw new DeepseekSessionError(
        "resume-unsupported",
        `DeepSeek does not advertise session/resume; refusing to open a new session in its place`,
      );
    }

    let response: SessionResponse | undefined;
    try {
      response = await connection.request<SessionResponse>(
        AGENT_METHODS.sessionResume,
        {
          sessionId: resumeRef.sessionId,
          cwd: options.cwd,
          mcpServers,
          ...(options.additionalDirectories === undefined
            ? {}
            : { additionalDirectories: options.additionalDirectories }),
        },
        { timeoutMs },
      );
    } catch (error) {
      throw new DeepseekSessionError(
        "resume-rejected",
        `DeepSeek refused to resume session ${resumeRef.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    sessionId = sessionIdOf(response, AGENT_METHODS.sessionResume);
    if (sessionId !== resumeRef.sessionId) {
      // Resuming must land on the same session; another id means the reference is
      // stale and continuing would write into a conversation nobody has seen.
      throw new DeepseekSessionError(
        "resume-rejected",
        `resume of ${resumeRef.sessionId} returned ${sessionId}`,
      );
    }
    configOptions = response?.configOptions;
    model = readModelFrom(configOptions);
  } else {
    const response = await connection.request<SessionResponse>(
      AGENT_METHODS.sessionNew,
      {
        cwd: options.cwd,
        mcpServers,
        ...(options.additionalDirectories === undefined
          ? {}
          : { additionalDirectories: options.additionalDirectories }),
      },
      { timeoutMs },
    );
    sessionId = sessionIdOf(response, AGENT_METHODS.sessionNew);
    configOptions = response?.configOptions;
    model = readModelFrom(configOptions);
  }

  if (options.model !== undefined) {
    if (!hasConfigOption(configOptions, options.model.configId)) {
      // The agent listed its options; asking for one it does not have would be a
      // silent no-op, leaving the directory on whatever model it happened to pick.
      throw new DeepseekSessionError(
        "model-unsupported",
        `DeepSeek session ${sessionId} has no config option ${JSON.stringify(options.model.configId)}`,
      );
    }
    const updated = await connection.request<{ configOptions?: unknown } | undefined>(
      AGENT_METHODS.sessionSetConfigOption,
      { sessionId, configId: options.model.configId, value: options.model.value },
      { timeoutMs },
    );
    const after = updated?.configOptions ?? configOptions;
    if (readModelFrom(after) === null && typeof options.model.value === "string") {
      model = options.model.value;
    } else {
      model = readModelFrom(after);
    }
    configOptions = after;
  }

  return {
    ...base,
    sessionId,
    resumed: resumeRef !== undefined,
    model,
  };
}
