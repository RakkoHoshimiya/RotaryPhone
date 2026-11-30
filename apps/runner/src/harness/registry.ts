/**
 * Instance adapter routing.
 *
 * A registry that turns a frozen instance snapshot — the configuration the API
 * persisted when the work order selected this instance (RP-H01) — into a
 * `HarnessAdapter` bound to that one instance, that one directory and that one
 * transport. Everything the adapter does afterwards is routed to exactly one of
 * two native interfaces: Codex app-server JSONL or the DeepSeek ACP agent.
 *
 * Three rules are load-bearing, and each exists because the alternative failure
 * is silent:
 *
 * 1. The kind decides the wire. A `deepseek-acp` instance is never touched by a
 *    Codex code path, and vice versa — not at build time, not at start time. A
 *    "helpful" fallback to the other harness would run the work order against a
 *    different agent than the one the operator froze, with its own model, its
 *    own system prompt and its own permissions.
 * 2. The transport must match the kind. `JsonlConnection` frames an ACP peer and
 *    a Codex peer differently (`jsonrpc: "2.0"` is added on one side only), so a
 *    mismatched envelope corrupts every frame — the failure would look like a
 *    protocol error deep in the handshake instead of a wiring mistake here.
 * 3. Unavailable capabilities are reported as `false`, never omitted. The
 *    coordinator reads this map to decide whether an attempt is admissible at
 *    all; a missing key that defaults to "true" somewhere downstream is how a
 *    run gets planned onto an interface that cannot cancel or cannot ask.
 */

import type {
  CapabilityFlag,
  CapabilitySet,
  HarnessAdapter,
  HarnessApprovalDecision,
  HarnessEventEnvelope,
  HarnessSessionRef,
  HarnessStartRequest,
  HarnessStartResult,
  HarnessKind,
  NormalizedEvent,
} from "@rotaryphone/contracts";
import { CAPABILITY_FLAGS, capabilities } from "@rotaryphone/contracts";

import type { EnvelopeMode, HarnessConnection } from "./jsonl.ts";
import type { CodexIdentity, CodexThread } from "./codex/thread.ts";
import { openCodexThread } from "./codex/thread.ts";
import type { CodexTurn } from "./codex/turn.ts";
import { interruptCodexTurn, startCodexTurn } from "./codex/turn.ts";
import type { ApprovalDecision as CodexApprovalDecision } from "./codex/approval.ts";
import {
  onCodexApproval,
  registerCodexApprovals,
  respondApproval,
  toApprovalEvent as toCodexApprovalEvent,
} from "./codex/approval.ts";
import type { DeepseekIdentity, DeepseekSession } from "./deepseek/session.ts";
import { openDeepseekSession } from "./deepseek/session.ts";
import type { DeepseekPrompt } from "./deepseek/prompt.ts";
import { closeDeepseekSession, startDeepseekPrompt } from "./deepseek/prompt.ts";
import {
  cancelSessionApprovals,
  onAcpApproval,
  registerAcpApprovals,
  respondPermission,
  toAcpApprovalEvent,
} from "./deepseek/approval.ts";

/** Kinds this registry can build. Anything else fails loudly (see `buildAdapter`). */
export const SUPPORTED_KINDS: readonly HarnessKind[] = ["codex", "deepseek-acp"];

/**
 * The JSONL envelope a connection must be opened with for a given kind.
 *
 * Exported because the runner host creates the connection before it creates the
 * adapter; both sides have to agree on this table or the check below would be
 * comparing a value to itself.
 */
export const ENVELOPE_MODE: Readonly<Record<HarnessKind, EnvelopeMode>> = {
  codex: "codex",
  "deepseek-acp": "acp",
};

/** ACP `configId` that carries the model. Both harnesses name it `model`. */
export const DEFAULT_MODEL_CONFIG_ID = "model";

/**
 * One frozen instance, as much of it as routing needs.
 *
 * Deliberately structural rather than importing the API's type: the runner must
 * not depend on the control plane, and the API's `HarnessInstanceView` satisfies
 * this shape as-is (`id` is accepted as an alias of `instanceId`).
 */
export interface AdapterSnapshot {
  instanceId: string;
  /** Alias for `instanceId`, so `HarnessInstanceView` can be passed directly. */
  id?: string;
  name?: string;
  /** Checked at runtime; typed as string so an unknown kind still typechecks. */
  kind: string;
  enabled?: boolean;
  /** Configuration version the work order froze. Carried for diagnostics. */
  configVersion?: number;
  /** Machine-readable failure reason when the instance cannot run at all. */
  health?: { status?: string; reasonCode?: string | null } | null;
  /**
   * Only `model`/`reasoningEffort`/`executable` are consumed here. The rest of
   * the persisted configuration (image digest, env refs, credential ref,
   * concurrency) is the runner host's business, and duplicating its interpretation
   * in two places is how the two drift apart.
   */
  config?: {
    executable?: string;
    args?: readonly string[];
    imageDigest?: string | null;
    envRefs?: readonly string[];
    credentialRef?: string | null;
    concurrency?: number;
    model?: string | null;
    reasoningEffort?: string | null;
  } | null;
  capabilities?: Partial<CapabilitySet> | null;
}

/** Where the native process runs. Fixed for the adapter's whole life. */
export interface AdapterWorkspace {
  /** Absolute working directory. Every start must name this exact directory. */
  cwd: string;
  /** CODEX_HOME (codex) or the dsh profile home (deepseek). Part of the identity. */
  homeRef: string;
}

/** The framed connection plus the envelope it was opened with. */
export interface AdapterTransport {
  connection: HarnessConnection;
  envelopeMode: EnvelopeMode;
}

export interface BuildAdapterOptions {
  workspace: AdapterWorkspace;
  transport: AdapterTransport;
  /** Capabilities the caller cannot do without. Missing ones fail the build. */
  require?: readonly CapabilityFlag[];
  /** Override the snapshot's model pin (e.g. a work order that froze another one). */
  model?: string | null;
  /** ACP `configId` to pin the model through. Defaults to `model`. */
  modelConfigId?: string;
  /** Budget for the handshake and the first thread/session RPC. */
  timeoutMs?: number;
  /** Approval wait budget; passed through to the per-kind approval broker. */
  approvalTimeoutMs?: number;
  now?: () => Date;
}

/** Why the registry refused to produce an adapter. */
export type AdapterFailure =
  | "unknown-kind"
  | "transport-mismatch"
  | "workspace-mismatch"
  | "invalid-workspace"
  | "capability-missing"
  | "not-dispatchable"
  | "closed"
  | "session-mismatch"
  | "turn-in-flight";

export class HarnessAdapterError extends Error {
  readonly reason: AdapterFailure;

  constructor(reason: AdapterFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HarnessAdapterError";
    this.reason = reason;
  }
}

/** The snapshot named a kind this build does not speak. */
export class UnknownHarnessKindError extends HarnessAdapterError {
  readonly kind: unknown;
  readonly supported: readonly string[];

  constructor(kind: unknown, supported: readonly string[]) {
    super(
      "unknown-kind",
      `unsupported harness kind ${JSON.stringify(kind)}; this build speaks ${supported.join(", ")}`,
    );
    this.name = "UnknownHarnessKindError";
    this.kind = kind;
    this.supported = supported;
  }
}

export class TransportMismatchError extends HarnessAdapterError {
  readonly expected: EnvelopeMode;
  readonly actual: EnvelopeMode;

  constructor(kind: HarnessKind, expected: EnvelopeMode, actual: EnvelopeMode) {
    super(
      "transport-mismatch",
      `harness ${kind} needs a "${expected}" framed connection, got "${actual}"`,
    );
    this.name = "TransportMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

export class WorkspaceMismatchError extends HarnessAdapterError {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super(
      "workspace-mismatch",
      `this adapter is bound to ${expected}; refusing to start in ${actual}`,
    );
    this.name = "WorkspaceMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

export class CapabilityMissingError extends HarnessAdapterError {
  readonly missing: readonly CapabilityFlag[];

  constructor(missing: readonly CapabilityFlag[]) {
    super("capability-missing", `harness instance lacks required capabilities: ${missing.join(", ")}`);
    this.name = "CapabilityMissingError";
    this.missing = missing;
  }
}

export class InstanceNotDispatchableError extends HarnessAdapterError {
  readonly reasonCode: string | null;

  constructor(reasonCode: string | null) {
    super(
      "not-dispatchable",
      reasonCode === null
        ? "harness instance is disabled and cannot be dispatched to"
        : `harness instance is not dispatchable (${reasonCode})`,
    );
    this.name = "InstanceNotDispatchableError";
    this.reasonCode = reasonCode;
  }
}

/**
 * What each kind can actually do, given this build.
 *
 * These are not aspirations: every flag below is backed by a shipped ticket.
 * `session.resume` is Codex `thread/resume` (H04) and ACP `session/resume` (H07);
 * `activity.stream` is the turn/prompt projection (H05/H08); `approval.request`
 * is the per-kind broker (H06/H09); `run.cancel` is `turn/interrupt` and
 * `session/cancel`; `end.stopReason` is the native terminal status; and
 * `session.multiTurn` is one thread/session carrying several turns in sequence.
 */
const BUILD_CAPABILITIES: Readonly<Record<HarnessKind, CapabilitySet>> = {
  codex: capabilities({
    "session.resume": true,
    "activity.stream": true,
    "approval.request": true,
    "run.cancel": true,
    "end.stopReason": true,
    "session.multiTurn": true,
  }),
  "deepseek-acp": capabilities({
    "session.resume": true,
    "activity.stream": true,
    "approval.request": true,
    "run.cancel": true,
    "end.stopReason": true,
    "session.multiTurn": true,
  }),
};

/** Narrow a capability set to the flags that are off. */
export function missingCapabilities(
  available: CapabilitySet,
  required: readonly CapabilityFlag[] = CAPABILITY_FLAGS,
): CapabilityFlag[] {
  return required.filter((flag) => available[flag] !== true);
}

function isSupportedKind(value: unknown): value is HarnessKind {
  return typeof value === "string" && (SUPPORTED_KINDS as readonly string[]).includes(value);
}

function instanceIdOf(snapshot: AdapterSnapshot): string {
  const raw = typeof snapshot.instanceId === "string" && snapshot.instanceId !== ""
    ? snapshot.instanceId
    : (snapshot as { id?: unknown }).id;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new HarnessAdapterError("not-dispatchable", "harness snapshot has no instance id");
  }
  return raw;
}

function requireWorkspace(workspace: AdapterWorkspace): AdapterWorkspace {
  if (typeof workspace?.cwd !== "string" || !workspace.cwd.startsWith("/")) {
    throw new HarnessAdapterError(
      "invalid-workspace",
      `harness workspace cwd must be an absolute path, got ${JSON.stringify(workspace?.cwd)}`,
    );
  }
  // Relative or empty means the native process would inherit whatever cwd the
  // runner happened to have, which is never the directory the work order names.
  if (typeof workspace.homeRef !== "string" || workspace.homeRef.trim() === "") {
    throw new HarnessAdapterError("invalid-workspace", "harness workspace needs a homeRef");
  }
  return workspace;
}

/**
 * One instance, one interface, one directory.
 *
 * The class is intentionally thin — translate, forward, project — because every
 * policy question (retry, escalation, rescheduling) belongs to the coordinator,
 * not to the process that happens to hold the pipe.
 */
class InstanceAdapter implements HarnessAdapter {
  readonly kind: HarnessKind;
  private readonly connection: HarnessConnection;
  private readonly workspace: AdapterWorkspace;
  private readonly identity: CodexIdentity & DeepseekIdentity;
  private readonly model: string | null;
  private readonly modelConfigId: string;
  private readonly timeoutMs: number | undefined;
  private readonly approvalTimeoutMs: number | undefined;
  private readonly now: () => Date;
  private readonly listeners = new Set<(event: NormalizedEvent) => void>();

  private caps: CapabilitySet;
  private session: HarnessSessionRef | null = null;
  private turn: CodexTurn | null = null;
  private prompt: DeepseekPrompt | null = null;
  private unsubscribeTurn: (() => void) | null = null;
  private unsubscribeApprovals: (() => void) | null = null;
  private approvalsRegistered = false;
  private sessionAnnounced = false;
  private closing = false;
  private closed = false;

  constructor(
    kind: HarnessKind,
    connection: HarnessConnection,
    workspace: AdapterWorkspace,
    caps: CapabilitySet,
    settings: {
      instanceId: string;
      model: string | null;
      modelConfigId: string;
      timeoutMs?: number;
      approvalTimeoutMs?: number;
      now: () => Date;
    },
  ) {
    this.kind = kind;
    this.connection = connection;
    this.workspace = workspace;
    // The instance id is part of the identity the native side keys sessions and
    // auth off: two instances never share a thread, even on the same home.
    this.identity = { instanceId: settings.instanceId, homeRef: workspace.homeRef };
    this.caps = caps;
    this.model = settings.model;
    this.modelConfigId = settings.modelConfigId;
    this.timeoutMs = settings.timeoutMs;
    this.approvalTimeoutMs = settings.approvalTimeoutMs;
    this.now = settings.now;
  }

  /** Capabilities after any runtime narrowing (see `start`). */
  get capabilities(): CapabilitySet {
    return this.caps;
  }

  /** The frozen identity this adapter dispatches as. */
  get instanceId(): string {
    return this.identity.instanceId;
  }

  get sessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  onEvent(listener: (event: NormalizedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(request: HarnessStartRequest): Promise<HarnessStartResult> {
    this.assertOpen();
    if (request.workdir !== this.workspace.cwd) {
      // Checked before any frame is written: starting in the wrong directory
      // would give the agent a different filesystem view than the work order was
      // written against, and the mismatch is only visible right now.
      throw new WorkspaceMismatchError(this.workspace.cwd, request.workdir);
    }
    if (this.turn !== null || this.prompt !== null) {
      throw new HarnessAdapterError(
        "turn-in-flight",
        `${this.kind} adapter already has a turn in flight; finish it or cancel first`,
      );
    }
    this.ensureApprovals();
    return this.kind === "codex" ? this.startCodex(request) : this.startDeepseek(request);
  }

  async cancel(sessionId: string): Promise<void> {
    this.assertOpen();
    if (this.session !== null && this.session.sessionId !== sessionId) {
      // Cancelling another run's session would stop someone else's work order.
      throw new HarnessAdapterError(
        "session-mismatch",
        `this adapter owns session ${this.session.sessionId}, not ${sessionId}`,
      );
    }
    if (this.kind === "codex") {
      if (this.turn === null || this.turn.state === "ended") return;
      await interruptCodexTurn(this.connection, this.turn);
      return;
    }
    if (this.prompt === null || this.prompt.state === "ended") return;
    await this.prompt.cancel();
  }

  async decide(decision: HarnessApprovalDecision): Promise<void> {
    this.assertOpen();
    if (this.kind === "codex") {
      // Only one-shot decisions exist here: `acceptForSession` and the policy
      // amendments would widen a single answer into a standing permission.
      const mapped: CodexApprovalDecision = decision.decision === "allow" ? "allow" : "deny";
      respondApproval(this.connection, decision.approvalId, mapped);
      return;
    }
    respondPermission(this.connection, decision.approvalId, decision.decision === "allow" ? "allow" : "deny");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    this.unsubscribeTurn?.();
    this.unsubscribeApprovals?.();
    this.unsubscribeTurn = null;
    this.unsubscribeApprovals = null;
    const sessionId = this.session?.sessionId ?? null;
    if (this.kind === "deepseek-acp" && sessionId !== null) {
      // Settle anything still waiting on a human: closing is not an answer.
      cancelSessionApprovals(this.connection, sessionId);
      try {
        await closeDeepseekSession(this.connection, sessionId);
      } catch {
        // `session/close` is optional in ACP and a dead stream is no worse than
        // an unclosed one; the process teardown is the runner host's job.
      }
    }
    this.turn = null;
    this.prompt = null;
    this.listeners.clear();
    this.closed = true;
  }

  // -- kind-specific start paths -------------------------------------------

  private async startCodex(request: HarnessStartRequest): Promise<HarnessStartResult> {
    const threadOptions = {
      identity: this.identity,
      cwd: this.workspace.cwd,
      ...(this.model === null ? {} : { model: this.model }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
    };
    const thread: CodexThread =
      request.resumeSessionId === null
        ? await openCodexThread(this.connection, threadOptions)
        : await openCodexThread(this.connection, threadOptions, {
            threadId: request.resumeSessionId,
            identity: this.identity,
            cwd: this.workspace.cwd,
          });

    this.announce({ sessionId: thread.threadId, harness: "codex" });

    const turn = await startCodexTurn(
      this.connection,
      thread,
      { text: request.prompt },
      { timeoutMs: request.timeoutMs, ...(this.now === undefined ? {} : { now: this.now }) },
    );
    this.turn = turn;
    this.unsubscribeTurn = turn.subscribe((event) => this.forward(event));
    for (const event of turn.history) this.forward(event);
    void turn.ended.then(() => {
      if (this.turn === turn) this.turn = null;
    });
    return { sessionId: thread.threadId, turnId: turn.turnId };
  }

  private async startDeepseek(request: HarnessStartRequest): Promise<HarnessStartResult> {
    const sessionOptions = {
      identity: this.identity,
      cwd: this.workspace.cwd,
      ...(this.model === null
        ? {}
        : { model: { configId: this.modelConfigId, value: this.model } }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
    };
    const session: DeepseekSession =
      request.resumeSessionId === null
        ? await openDeepseekSession(this.connection, sessionOptions)
        : await openDeepseekSession(this.connection, sessionOptions, {
            sessionId: request.resumeSessionId,
            identity: this.identity,
            cwd: this.workspace.cwd,
          });

    // The agent tells us at handshake time whether it can resume at all. A
    // declared capability that the peer contradicts is downgraded here rather
    // than trusted, so nobody plans a resume the agent will refuse.
    if (!session.canResume) this.caps = { ...this.caps, "session.resume": false };

    this.announce({ sessionId: session.sessionId, harness: "deepseek-acp" });

    const prompt = startDeepseekPrompt(
      this.connection,
      session,
      { text: request.prompt },
      { timeoutMs: request.timeoutMs, ...(this.now === undefined ? {} : { now: this.now }) },
    );
    this.prompt = prompt;
    this.unsubscribeTurn = prompt.subscribe((event) => this.forward(event));
    for (const event of prompt.history) this.forward(event);
    void prompt.ended.then(() => {
      if (this.prompt === prompt) this.prompt = null;
    });
    return { sessionId: session.sessionId, turnId: null };
  }

  // -- plumbing ------------------------------------------------------------

  private ensureApprovals(): void {
    if (this.approvalsRegistered) return;
    this.approvalsRegistered = true;
    const options =
      this.approvalTimeoutMs === undefined ? {} : { timeoutMs: this.approvalTimeoutMs };
    if (this.kind === "codex") {
      registerCodexApprovals(this.connection, options);
      this.unsubscribeApprovals = onCodexApproval(
        this.connection,
        (request) => {
          const ref: HarnessSessionRef = { sessionId: request.threadId, harness: "codex" };
          this.forward(toCodexApprovalEvent(request, ref));
        },
        options,
      );
      return;
    }
    registerAcpApprovals(this.connection, options);
    this.unsubscribeApprovals = onAcpApproval(
      this.connection,
      (request) => {
        const ref: HarnessSessionRef = { sessionId: request.sessionId, harness: "deepseek-acp" };
        this.forward(toAcpApprovalEvent(request, ref));
      },
      options,
    );
  }

  private announce(ref: HarnessSessionRef): void {
    this.session = ref;
    if (this.sessionAnnounced) return;
    this.sessionAnnounced = true;
    this.emit({ type: "session", at: this.now().toISOString(), session: ref });
  }

  private forward(event: NormalizedEvent): void {
    // Both projections announce their own session; the adapter already did it as
    // soon as the thread/session existed, so the duplicate is dropped rather than
    // handed to the host twice.
    if (event.type === "session") return;
    this.emit(event);
  }

  private emit(event: NormalizedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A throwing subscriber must not stall the native pipe that called us.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed || this.closing) {
      throw new HarnessAdapterError("closed", `${this.kind} adapter is closed`);
    }
  }
}

/**
 * Turn a frozen instance snapshot into the adapter for that instance.
 *
 * Fails loudly and early for the three wiring mistakes that would otherwise
 * surface as a protocol error a minute into a run: an unknown kind, a connection
 * framed for the other harness, and a workspace that is not absolute.
 */
export function buildAdapter(snapshot: AdapterSnapshot, options: BuildAdapterOptions): HarnessAdapter {
  if (!isSupportedKind(snapshot?.kind)) {
    throw new UnknownHarnessKindError(snapshot?.kind, SUPPORTED_KINDS);
  }
  const kind = snapshot.kind;
  const expectedMode = ENVELOPE_MODE[kind];
  if (options.transport.envelopeMode !== expectedMode) {
    throw new TransportMismatchError(kind, expectedMode, options.transport.envelopeMode);
  }
  if (snapshot.enabled === false) {
    throw new InstanceNotDispatchableError(null);
  }
  const healthStatus = snapshot.health?.status;
  if (healthStatus === "unavailable") {
    throw new InstanceNotDispatchableError(snapshot.health?.reasonCode ?? null);
  }
  const workspace = requireWorkspace(options.workspace);

  // A snapshot narrows what this build can do; it never widens it. Flags the
  // snapshot says nothing about keep the build's value, because "not mentioned"
  // is not the same statement as "off" — an instance registered before a
  // capability existed should not silently lose it.
  const build = BUILD_CAPABILITIES[kind];
  const declared = (snapshot.capabilities ?? {}) as Record<string, unknown>;
  const merged: Record<CapabilityFlag, boolean> = { ...build };
  for (const flag of CAPABILITY_FLAGS) {
    if (declared[flag] === false) merged[flag] = false;
  }

  const required = options.require ?? [];
  const missing = missingCapabilities(merged as CapabilitySet, required);
  if (missing.length > 0) throw new CapabilityMissingError(missing);

  const model = options.model !== undefined ? options.model : (snapshot.config?.model ?? null);
  return new InstanceAdapter(
    kind,
    options.transport.connection,
    workspace,
    merged as CapabilitySet,
    {
      instanceId: instanceIdOf(snapshot),
      model,
      modelConfigId: options.modelConfigId ?? DEFAULT_MODEL_CONFIG_ID,
      timeoutMs: options.timeoutMs,
      approvalTimeoutMs: options.approvalTimeoutMs,
      now: options.now ?? (() => new Date()),
    },
  );
}

/** Wrap a projected event for storage. Thin, but keeps the envelope shape in one place. */
export function envelopeFor(runId: string, attemptNo: number, event: NormalizedEvent): HarnessEventEnvelope {
  return { runId, attemptNo, event };
}
