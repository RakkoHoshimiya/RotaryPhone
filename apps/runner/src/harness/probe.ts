/**
 * Instance probing.
 *
 * A probe answers one question — "would a dispatch to this instance work right
 * now?" — without dispatching anything. That distinction is the whole point of
 * the ticket: every probe runs in its own throwaway workspace, against its own
 * throwaway process, and never opens a work order, a run or a turn. A probe that
 * needed a real run to answer would be a run.
 *
 * Three rules are load-bearing:
 *
 * 1. **A missing capability is not a failure.** `buildAdapter` throws when a
 *    required flag is absent, which is right at dispatch time and wrong here: the
 *    probe exists precisely to discover what is absent. So it reports
 *    `missingCapabilities` and keeps going.
 *
 * 2. **Nothing is learned from a timeout.** A probe that could not finish keeps
 *    the instance `unknown` rather than `unavailable`. Marking a healthy harness
 *    unavailable because one probe hung would take an instance out of rotation on
 *    no evidence at all — and the next probe is seconds away.
 *
 * 3. **The result is redacted and hashed, never raw.** Probe results travel to
 *    the control plane and into an audit trail; the frozen instance config carries
 *    credential references and environment names. The result therefore reports a
 *    `configHash` (so a result can be tied to the configuration it probed) and
 *    never the config itself.
 */

import { createHash } from "node:crypto";

import type { CapabilityFlag, CapabilitySet, HarnessKind } from "@rotaryphone/contracts";
import { CAPABILITY_FLAGS, capabilities } from "@rotaryphone/contracts";

import type { EnvelopeMode, HarnessConnection } from "./jsonl.ts";
import type { AdapterSnapshot } from "./registry.ts";
import { ENVELOPE_MODE, SUPPORTED_KINDS } from "./registry.ts";
import { openCodexThread } from "./codex/thread.ts";
import type { CodexIdentity } from "./codex/thread.ts";
import { ensureDeepseekHandshake, openDeepseekSession } from "./deepseek/session.ts";
import type { DeepseekIdentity } from "./deepseek/session.ts";

/** Health statuses the probe can conclude. Mirrors the catalog's vocabulary. */
export const PROBE_STATUSES = ["ready", "degraded", "unknown", "unavailable"] as const;
export type ProbeStatus = (typeof PROBE_STATUSES)[number];

/**
 * Reason codes the probe can report.
 *
 * A subset of `HEALTH_REASON_CODES` on purpose: the catalog also knows
 * `CONCURRENCY_EXHAUSTED` (a dispatch-time fact, not an instance fact) and
 * `PROBE_STALE` (a statement about the result's age, which only the reader can
 * make). Reporting either from inside a fresh probe would be a lie.
 */
export const PROBE_REASON_CODES = [
  "INSTALL_MISSING",
  "VERSION_MISMATCH",
  "PROTOCOL_INCOMPATIBLE",
  "AUTH_MISSING",
  "MODEL_UNLISTED",
  "WORKSPACE_FAILED",
  "CAPABILITY_MISSING",
] as const;
export type ProbeReasonCode = (typeof PROBE_REASON_CODES)[number];

/** Probe-local failure, finer-grained than the persisted reason code. */
export const PROBE_FAILURES = [
  "invalid-instance",
  "unsupported-kind",
  "disabled",
  "workspace-failed",
  "install-missing",
  "timeout",
  "version-mismatch",
  "protocol-incompatible",
  "auth-missing",
  "model-unlisted",
  "capability-missing",
  "malformed",
] as const;
export type ProbeFailure = (typeof PROBE_FAILURES)[number];

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
export const MAX_PROBE_NONCE_LENGTH = 128;

/**
 * Nonces are echoed back in the result and stored beside it, so they must be
 * inert: printable ASCII, no separators that a log or a label would split on.
 */
const NONCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The capability baseline this build establishes for each kind.
 *
 * Duplicated from the registry rather than imported because the registry keeps
 * that table private; `probe reports the registry's capability baseline` in the
 * test file compares the two, so a drift between them fails a build instead of
 * quietly making every probe report a different answer than a dispatch would.
 */
const PROBE_BASELINE: Readonly<Record<HarnessKind, CapabilitySet>> = {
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

/** What the caller must supply: somewhere safe to run, and something to talk to. */
export interface ProbeWorkspace {
  /** Absolute, empty, probe-owned directory. */
  cwd: string;
  /** CODEX_HOME or the dsh profile home; part of the identity, never shared. */
  homeRef: string;
  /** Removes the directory. Called exactly once, whatever the outcome. */
  dispose?(): Promise<void> | void;
}

export interface ProbeTransport {
  connection: HarnessConnection;
  envelopeMode: EnvelopeMode;
  /** Kills the process and its streams. Called exactly once. */
  close?(): Promise<void> | void;
}

export interface ProbeHost {
  openWorkspace(snapshot: AdapterSnapshot, nonce: string): Promise<ProbeWorkspace>;
  openTransport(
    snapshot: AdapterSnapshot,
    workspace: ProbeWorkspace,
    nonce: string,
  ): Promise<ProbeTransport>;
}

export interface ProbeOptions {
  host: ProbeHost;
  /** Budget for the whole probe: workspace, process, handshake, cleanup. */
  timeoutMs?: number;
  /** Version the operator pinned; a different one is a mismatch, not a surprise. */
  requireVersion?: string;
  /** ACP `configId` that carries the model. Both harnesses call it `model`. */
  modelConfigId?: string;
  now?: () => Date;
}

export interface ProbeVersion {
  /** `codex` / `deepseek-acp`, echoed so a result is readable on its own. */
  harness: string;
  /** Version the agent reported about itself; null when it said nothing. */
  agent: string | null;
}

export interface ProbeProtocol {
  mode: EnvelopeMode;
  /** ACP protocol version, or the app-server's fixed 1. */
  version: number;
}

export const PROBE_AUTH_STATES = ["verified", "missing", "unknown"] as const;
export type ProbeAuthState = (typeof PROBE_AUTH_STATES)[number];

export interface ProbeAuth {
  state: ProbeAuthState;
  /** Why, in words that contain no credential material. */
  detail: string | null;
}

export interface ProbeModel {
  /** What the instance config pinned, whether or not it worked. */
  requested: string | null;
  /** What the session actually runs, when the agent said so. */
  effective: string | null;
  /** True when the agent refused the requested model. */
  unlisted: boolean;
}

export interface ProbeCleanup {
  workspace: boolean;
  transport: boolean;
}

export interface ProbeResult {
  probeId: string;
  instanceId: string;
  kind: string;
  configVersion: number | null;
  /** sha256 over the frozen config, kind and declared capabilities. */
  configHash: string;
  status: ProbeStatus;
  reasonCode: ProbeReasonCode | null;
  failure: ProbeFailure | null;
  version: ProbeVersion;
  protocol: ProbeProtocol;
  auth: ProbeAuth;
  model: ProbeModel;
  /** Observed: the build baseline narrowed by the snapshot's own declarations. */
  capabilities: CapabilitySet;
  /** Flags the snapshot declares off, or that the agent refused. */
  missingCapabilities: readonly CapabilityFlag[];
  message: string;
  probedAt: string;
  durationMs: number;
  cleaned: ProbeCleanup;
  /** Safe, redacted facts. Never the config. */
  detail: Readonly<Record<string, unknown>>;
}

/** Raised by the internal budget; never escapes `probe`. */
class ProbeTimeout extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeTimeout";
  }
}

/** Sorted-key JSON, so the same config always hashes the same. */
function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (seen.has(value as object)) throw new TypeError("probe config contains a cycle");
  seen.add(value as object);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry, seen)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(",")}}`;
}

const REDACTED = "[redacted]";
const SECRET_KEY = /token|secret|password|passwd|credential|apikey|api_key|authorization/i;
const SECRET_SHAPE = /^(eyJ[\w-]*\.[\w-]*|sk-[\w-]+|gh[pousr]_[\w]+|glpat-[\w-]+|xox[bp]-[\w-]+)$/;

/**
 * Strip anything that could be a credential.
 *
 * Two passes are needed and neither is redundant: a field named `credentialRef`
 * holds a *reference* (safe by design, but its value is whatever an operator
 * typed), and a field named `env` holds names whose *values* never appear here at
 * all. Anything shaped like a bearer token is removed even under an innocent key,
 * because the cheapest way to leak a token is to paste one into a `detail`.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return SECRET_SHAPE.test(value) ? REDACTED : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => redact(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : redact(entry, depth + 1);
  }
  return out;
}

export function assertProbeNonce(nonce: unknown): string {
  if (typeof nonce !== "string" || nonce.trim() === "") {
    throw new TypeError("probe nonce must be a non-empty string");
  }
  if (nonce.length > MAX_PROBE_NONCE_LENGTH || !NONCE_PATTERN.test(nonce)) {
    throw new TypeError(
      `probe nonce ${JSON.stringify(nonce)} must match ${NONCE_PATTERN} (printable ASCII, no separators)`,
    );
  }
  return nonce;
}

/** Everything about the frozen configuration that a result must be tied to. */
export function probeConfigHash(snapshot: AdapterSnapshot): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        instanceId: instanceIdOf(snapshot),
        kind: snapshot.kind,
        configVersion: snapshot.configVersion ?? null,
        config: snapshot.config ?? null,
        capabilities: snapshot.capabilities ?? null,
      }),
      "utf8",
    )
    .digest("hex");
}

function instanceIdOf(snapshot: AdapterSnapshot): string {
  const raw = typeof snapshot.instanceId === "string" && snapshot.instanceId !== ""
    ? snapshot.instanceId
    : (snapshot as { id?: unknown }).id;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new TypeError("probe snapshot has no instance id");
  }
  return raw;
}

function isSupportedKind(value: unknown): value is HarnessKind {
  return typeof value === "string" && (SUPPORTED_KINDS as readonly string[]).includes(value);
}

/**
 * The observed capability set.
 *
 * Start from the build baseline, then let the snapshot narrow it. A flag the
 * snapshot says nothing about keeps the baseline value: "not mentioned" is not
 * the same statement as "off", and an instance registered before a capability
 * existed must not lose it here.
 */
export function observedCapabilities(
  kind: HarnessKind,
  declared: Partial<CapabilitySet> | null | undefined,
): CapabilitySet {
  const merged: Record<CapabilityFlag, boolean> = { ...PROBE_BASELINE[kind] };
  const source = (declared ?? {}) as Record<string, unknown>;
  for (const flag of CAPABILITY_FLAGS) {
    if (source[flag] === false) merged[flag] = false;
  }
  return merged as CapabilitySet;
}

function agentVersionFrom(userAgent: string | null): string | null {
  if (userAgent === null) return null;
  const match = /\/(\d+[\w.+-]*)$/.exec(userAgent);
  return match === null ? userAgent : match[1]!;
}

interface Classified {
  failure: ProbeFailure;
  reasonCode: ProbeReasonCode | null;
  status: ProbeStatus;
  auth: ProbeAuthState;
  message: string;
}

const AUTH_HINT = /unauthori[sz]ed|unauthenticated|not logged in|missing.*(credential|token|api key)|auth(entication)? (failed|required)|401/i;

/**
 * Map a native error onto the vocabulary the catalog and the UI already speak.
 *
 * The classification is what makes "missing auth" and "missing cancel capability"
 * different answers rather than one generic red status: the first is fixed by an
 * operator logging the harness in, the second by choosing another instance or
 * accepting manual intervention. Collapsing them wastes an operator's afternoon.
 */
export function classifyProbeError(kind: string, error: unknown): Classified {
  const record = (error ?? {}) as { name?: unknown; reason?: unknown; code?: unknown; message?: unknown };
  const name = typeof record.name === "string" ? record.name : "";
  const reason = typeof record.reason === "string" ? record.reason : "";
  const code = typeof record.code === "number" ? record.code : null;
  const message = typeof record.message === "string" ? record.message : String(error);

  if (name === "JsonlTimeoutError" || reason === "timeout" || reason === "handshake-timeout") {
    // Nothing was learned. Not a verdict on the instance.
    return { failure: "timeout", reasonCode: null, status: "unknown", auth: "unknown", message: "探测超时，未能得到任何结论" };
  }
  if (name === "JsonlClosedError" || reason === "closed" || reason === "handshake-closed") {
    return {
      failure: "malformed",
      reasonCode: null,
      status: "unknown",
      auth: "unknown",
      message: "探测进程在应答前退出，未能得到任何结论",
    };
  }
  if (reason === "version-incompatible" || reason === "version-mismatch") {
    return {
      failure: "version-mismatch",
      reasonCode: "VERSION_MISMATCH",
      status: "unavailable",
      auth: "unknown",
      message: "原生协议版本与本机客户端不兼容",
    };
  }
  if (reason === "model-unsupported") {
    return {
      failure: "model-unlisted",
      reasonCode: "MODEL_UNLISTED",
      status: "degraded",
      auth: "verified",
      message: "实例不接受配置里固定的模型",
    };
  }
  if (reason === "invalid-cwd" || reason === "workspace-mismatch" || reason === "invalid-workspace") {
    return {
      failure: "workspace-failed",
      reasonCode: "WORKSPACE_FAILED",
      status: "unavailable",
      auth: "unknown",
      message: "探测工作区不可用",
    };
  }
  if (AUTH_HINT.test(message) || code === -32001) {
    return {
      failure: "auth-missing",
      reasonCode: "AUTH_MISSING",
      status: "unavailable",
      auth: "missing",
      message: "实例缺少可用凭据或未登录",
    };
  }
  if (name === "CodexHandshakeError" || reason.startsWith("handshake-") || reason === "rejected") {
    return {
      failure: "protocol-incompatible",
      reasonCode: "PROTOCOL_INCOMPATIBLE",
      status: "unavailable",
      auth: "unknown",
      message: "原生接口拒绝了握手",
    };
  }
  if (/ENOENT|not found|no such file|spawn/i.test(message)) {
    return {
      failure: "install-missing",
      reasonCode: "INSTALL_MISSING",
      status: "unavailable",
      auth: "unknown",
      message: "实例的可执行文件未安装",
    };
  }
  return {
    failure: "malformed",
    reasonCode: null,
    status: "unknown",
    auth: "unknown",
    message: `探测失败：${message.slice(0, 200)}`,
  };
}

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) throw new ProbeTimeout(`${label} budget is ${ms}ms`);
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout(`${label} exceeded ${ms}ms`)), ms);
    timer.unref?.();
  });
  // The loser of the race must not surface as an unhandled rejection when the
  // connection dies after we already gave up on it.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, budget]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface Opened {
  version: ProbeVersion;
  protocol: ProbeProtocol;
  auth: ProbeAuthState;
  model: string | null;
  detail: Record<string, unknown>;
}

async function openNative(
  kind: HarnessKind,
  snapshot: AdapterSnapshot,
  workspace: ProbeWorkspace,
  transport: ProbeTransport,
  timeoutMs: number,
  modelConfigId: string,
): Promise<Opened> {
  const model = snapshot.config?.model ?? null;

  if (kind === "codex") {
    const identity: CodexIdentity = { instanceId: instanceIdOf(snapshot), homeRef: workspace.homeRef };
    const thread = await withTimeout(
      openCodexThread(transport.connection, {
        identity,
        cwd: workspace.cwd,
        ...(model === null ? {} : { model }),
        timeoutMs,
      }),
      timeoutMs,
      "codex probe handshake",
    );
    return {
      version: { harness: kind, agent: agentVersionFrom(thread.userAgent) },
      protocol: { mode: "codex", version: 1 },
      auth: "verified",
      model,
      detail: { userAgent: thread.userAgent, resumed: thread.resumed },
    };
  }

  const identity: DeepseekIdentity = { instanceId: instanceIdOf(snapshot), homeRef: workspace.homeRef };
  // Handshake first so a protocol mismatch is reported as itself rather than as
  // a session error two frames later.
  const handshake = await withTimeout(
    ensureDeepseekHandshake(transport.connection, { identity, cwd: workspace.cwd, timeoutMs }),
    timeoutMs,
    "acp probe handshake",
  );
  const session = await withTimeout(
    openDeepseekSession(transport.connection, {
      identity,
      cwd: workspace.cwd,
      timeoutMs,
      ...(model === null ? {} : { model: { configId: modelConfigId, value: model } }),
    }),
    timeoutMs,
    "acp probe session",
  );
  return {
    version: { harness: kind, agent: handshake.agentInfo?.version ?? null },
    protocol: { mode: "acp", version: session.protocolVersion },
    auth: "verified",
    model: session.model,
    detail: {
      agent: handshake.agentInfo?.name ?? null,
      canResume: handshake.canResume,
      loadSession: handshake.loadSession,
      resumed: session.resumed,
    },
  };
}

/**
 * Probe one instance.
 *
 * Never throws for an instance-side problem: a probe whose failure mode is an
 * exception cannot report that failure into the health column. It throws only for
 * programming errors (a bad nonce, a snapshot with no id).
 */
export async function probe(
  snapshot: AdapterSnapshot,
  probeNonce: string,
  options: ProbeOptions,
): Promise<ProbeResult> {
  const nonce = assertProbeNonce(probeNonce);
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const modelConfigId = options.modelConfigId ?? "model";

  const instanceId = instanceIdOf(snapshot);
  const baseDetail: Record<string, unknown> = {
    enabled: snapshot.enabled !== false,
    configVersion: snapshot.configVersion ?? null,
  };

  const finish = (
    partial: Omit<ProbeResult, "probeId" | "instanceId" | "kind" | "configVersion" | "configHash" | "probedAt" | "durationMs" | "cleaned">,
    cleaned: ProbeCleanup,
  ): ProbeResult => ({
    probeId: nonce,
    instanceId,
    kind: typeof snapshot.kind === "string" ? snapshot.kind : String(snapshot.kind),
    configVersion: snapshot.configVersion ?? null,
    configHash: probeConfigHash(snapshot),
    probedAt: startedAt.toISOString(),
    durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
    cleaned,
    ...partial,
  });

  const unknownVerdict = {
    version: { harness: String(snapshot.kind), agent: null } as ProbeVersion,
    protocol: { mode: (ENVELOPE_MODE as Record<string, EnvelopeMode>)[String(snapshot.kind)] ?? "codex", version: -1 } as ProbeProtocol,
    auth: { state: "unknown" as ProbeAuthState, detail: null },
    model: { requested: snapshot.config?.model ?? null, effective: null, unlisted: false } as ProbeModel,
    capabilities: capabilities(),
    missingCapabilities: [] as readonly CapabilityFlag[],
    detail: baseDetail,
  };

  if (!isSupportedKind(snapshot?.kind)) {
    return finish(
      {
        ...unknownVerdict,
        status: "unavailable",
        reasonCode: null,
        failure: "unsupported-kind",
        message: `本机构建不支持 harness 类型 ${JSON.stringify(snapshot?.kind)}`,
      },
      { workspace: true, transport: true },
    );
  }
  const kind = snapshot.kind;
  const observed = observedCapabilities(kind, snapshot.capabilities);
  const declaredOff = CAPABILITY_FLAGS.filter((flag) => observed[flag] === false);

  if (snapshot.enabled === false) {
    return finish(
      {
        ...unknownVerdict,
        capabilities: observed,
        missingCapabilities: declaredOff,
        status: "unavailable",
        reasonCode: null,
        failure: "disabled",
        message: "实例已被停用，探测不会启动它",
      },
      { workspace: true, transport: true },
    );
  }

  let workspace: ProbeWorkspace | null = null;
  let transport: ProbeTransport | null = null;
  const cleaned: ProbeCleanup = { workspace: false, transport: false };

  try {
    try {
      workspace = await withTimeout(options.host.openWorkspace(snapshot, nonce), timeoutMs, "probe workspace");
    } catch (error) {
      const classified = classifyProbeError(kind, error);
      return finish(
        {
          ...unknownVerdict,
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: classified.status === "unknown" ? "unavailable" : classified.status,
          reasonCode: "WORKSPACE_FAILED",
          failure: "workspace-failed",
          message: `探测工作区未能建立：${classified.message}`,
        },
        cleaned,
      );
    }
    // The workspace must be absolute and private. A relative cwd would inherit
    // whatever the runner happened to have; a shared home would read the instance's
    // real session store and could resume somebody's business run.
    if (typeof workspace.cwd !== "string" || !workspace.cwd.startsWith("/")) {
      return finish(
        {
          ...unknownVerdict,
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: "unavailable",
          reasonCode: "WORKSPACE_FAILED",
          failure: "workspace-failed",
          message: "探测工作区必须是绝对路径",
        },
        cleaned,
      );
    }
    if (typeof workspace.homeRef !== "string" || workspace.homeRef.trim() === "") {
      return finish(
        {
          ...unknownVerdict,
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: "unavailable",
          reasonCode: "WORKSPACE_FAILED",
          failure: "workspace-failed",
          message: "探测工作区必须指明独立的 home",
        },
        cleaned,
      );
    }

    try {
      transport = await withTimeout(
        options.host.openTransport(snapshot, workspace, nonce),
        timeoutMs,
        "probe transport",
      );
    } catch (error) {
      const classified = classifyProbeError(kind, error);
      return finish(
        {
          ...unknownVerdict,
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: "unavailable",
          reasonCode: /ENOENT|not found|spawn/i.test(String((error as Error)?.message ?? ""))
            ? "INSTALL_MISSING"
            : "PROTOCOL_INCOMPATIBLE",
          failure: classified.failure === "malformed" ? "install-missing" : classified.failure,
          message: `探测进程未能启动：${classified.message}`,
        },
        cleaned,
      );
    }

    if (transport.envelopeMode !== ENVELOPE_MODE[kind]) {
      return finish(
        {
          ...unknownVerdict,
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: "unavailable",
          reasonCode: "PROTOCOL_INCOMPATIBLE",
          failure: "protocol-incompatible",
          message: `harness ${kind} 需要 "${ENVELOPE_MODE[kind]}" 帧，实际得到 "${transport.envelopeMode}"`,
        },
        cleaned,
      );
    }

    const opened = await openNative(kind, snapshot, workspace, transport, timeoutMs, modelConfigId);

    if (
      options.requireVersion !== undefined &&
      opened.version.agent !== null &&
      opened.version.agent !== options.requireVersion
    ) {
      return finish(
        {
          version: opened.version,
          protocol: opened.protocol,
          auth: { state: opened.auth, detail: null },
          model: { requested: snapshot.config?.model ?? null, effective: opened.model, unlisted: false },
          capabilities: observed,
          missingCapabilities: declaredOff,
          status: "unavailable",
          reasonCode: "VERSION_MISMATCH",
          failure: "version-mismatch",
          message: `实例报告版本 ${opened.version.agent}，要求 ${options.requireVersion}`,
          detail: redact({ ...baseDetail, ...opened.detail }) as Record<string, unknown>,
        },
        cleaned,
      );
    }

    const missing: readonly CapabilityFlag[] = declaredOff;
    const status: ProbeStatus = missing.length > 0 ? "degraded" : "ready";
    return finish(
      {
        version: opened.version,
        protocol: opened.protocol,
        auth: { state: opened.auth, detail: null },
        model: {
          requested: snapshot.config?.model ?? null,
          effective: opened.model,
          unlisted: false,
        },
        capabilities: observed,
        missingCapabilities: missing,
        status,
        reasonCode: status === "degraded" ? "CAPABILITY_MISSING" : null,
        failure: status === "degraded" ? "capability-missing" : null,
        message:
          status === "degraded"
            ? `实例可握手，但缺少能力：${missing.join("、")}`
            : "实例可握手、可鉴权、模型可用",
        detail: redact({ ...baseDetail, ...opened.detail }) as Record<string, unknown>,
      },
      cleaned,
    );
  } catch (error) {
    const classified = classifyProbeError(kind, error);
    return finish(
      {
        ...unknownVerdict,
        capabilities: observed,
        missingCapabilities: declaredOff,
        status: classified.status,
        reasonCode: classified.reasonCode,
        failure: classified.failure,
        auth: { state: classified.auth, detail: classified.auth === "missing" ? "缺少凭据或未登录" : null },
        message: classified.message,
        detail: redact({ ...baseDetail, error: classified.failure }) as Record<string, unknown>,
      },
      cleaned,
    );
  } finally {
    // Cleanup is unconditional and ordered: the process first, so it cannot keep
    // writing into a directory that is about to disappear.
    if (transport !== null) {
      try {
        await transport.close?.();
        cleaned.transport = true;
      } catch {
        cleaned.transport = false;
      }
    } else {
      cleaned.transport = true;
    }
    if (workspace !== null) {
      try {
        await workspace.dispose?.();
        cleaned.workspace = true;
      } catch {
        cleaned.workspace = false;
      }
    } else {
      cleaned.workspace = true;
    }
  }
}

/** Bind a host once; the returned function is the `probe(snapshot, nonce)` shape. */
export function createProbe(
  options: ProbeOptions,
): (snapshot: AdapterSnapshot, probeNonce: string) => Promise<ProbeResult> {
  return (snapshot, probeNonce) => probe(snapshot, probeNonce, options);
}

/**
 * Recompute a result's hash from the snapshot it claims to describe.
 *
 * H12 stores results next to a config version; comparing hashes is how it refuses
 * to let a result from an old configuration overwrite the health of a new one.
 */
export function verifyProbeConfigHash(result: ProbeResult, snapshot: AdapterSnapshot): boolean {
  return result.configHash === probeConfigHash(snapshot);
}
