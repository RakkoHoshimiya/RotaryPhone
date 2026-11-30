/**
 * The watchdog: the part of a job that is still there when the runner is not.
 *
 * Everything here exists because of one uncomfortable fact: the process that
 * started the container is the process most likely to die without telling
 * anyone. `kill -9`, an OOM kill, a node that lost power — in every one of
 * those cases the container keeps running, holding a slot, spending money, and
 * (if it is doing what it was asked) editing a worktree. A control plane that
 * only learns about a dead runner from the runner's own last message never
 * learns at all.
 *
 * So the deadline lives on disk, not in memory:
 *
 * 1. **Register before you start.** `register` writes `{jobId, runId, fence,
 *    deadline}` to `<watchDir>/<jobId>.json` and fsyncs it *before* the caller
 *    is allowed to create the container. If the host dies one instruction
 *    later, the next watchdog sweep still knows a job was about to exist.
 *
 * 2. **The watchdog is a different process, and it says so.** `startWatchdog`
 *    spawns a detached child; the child writes a heartbeat file every sweep.
 *    `watchdogAlive(dir, now)` is how anyone else asks "is somebody actually
 *    watching?", because a watchdog that died is indistinguishable from a job
 *    that is fine — right up until the job is not fine.
 *
 * 3. **Identity, never a PID.** A host PID is reused within seconds on a busy
 *    machine. Killing "the process that used to be ours" is how a supervisor
 *    takes down the build of some unrelated project. The watchdog therefore
 *    addresses the *container* (`runId` + `fence` labels, see `oci.ts`), and
 *    only ever consults the recorded PID to decide whether signalling it would
 *    be safe — and to report that it declined.
 *
 * 4. **An exit proof is a fact, and a fact needs a source.** A job that is
 *    `running`, `created`, or `unknown` has no exit code, and no amount of
 *    waiting turns "I could not see it" into "it exited with 0". `stopAndVerify`
 *    returns a proof or a named refusal; there is no third outcome where a
 *    proof is quietly synthesised.
 *
 * The control plane's half of this is RP-Q06: `held` proofs and slot release
 * are its decisions, not ours. We report; we do not adjudicate.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { open, readFile, readdir, rename, rm, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

export const WATCHDOG_VERSION = 1;

export const WATCHDOG_FAILURES = [
  "invalid-input",
  "not-registered",
  "stale-fence",
  "io-failed",
  "not-watching",
  "spawn-failed",
] as const;

export type WatchdogFailure = (typeof WATCHDOG_FAILURES)[number];

export class WatchdogError extends Error {
  readonly reason: WatchdogFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: WatchdogFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "WatchdogError";
    this.reason = reason;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* identities and limits                                               */
/* ------------------------------------------------------------------ */

export const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REASON_LENGTH = 500;

/** How long a stop may spend waiting for a graceful exit before it is forced. */
export const DEFAULT_GRACE_MS = 10_000;
/** How often the wait loop looks at the container. */
export const DEFAULT_POLL_MS = 250;
/** A single sweep never spends longer than this on one job. */
export const MAX_STOP_MS = 120_000;
/** The heartbeat is considered live for this long after it was written. */
export const HEARTBEAT_TTL_MS = 30_000;
/** How often the detached loop wakes up. */
export const DEFAULT_SWEEP_MS = 1_000;
/** A renewal may never move a deadline further out than this. */
export const MAX_DEADLINE_AHEAD_MS = 24 * 60 * 60 * 1000;
/** PIDs recorded at register time are excused for clock granularity. */
const PID_START_TOLERANCE_MS = 2_000;

export const WATCH_STATES = ["armed", "expiring", "stopped", "unverified"] as const;
export type WatchState = (typeof WATCH_STATES)[number];

/**
 * Why a stop could not produce a proof.
 *
 * These are deliberately distinct: `no-container` means the job never existed or
 * already vanished; `state-unknown` means it exists but the runtime will not say
 * what it is doing; `still-running` means we asked and it refused to die;
 * `never-started` means it was created but never ran, so there is no exit to
 * report. Collapsing them into one "failed" would make the control plane's
 * reaping decision impossible to justify.
 */
export const EXIT_REFUSALS = [
  "no-container",
  "never-started",
  "state-unknown",
  "still-running",
  "pid-reuse-suspected",
] as const;

export type ExitRefusal = (typeof EXIT_REFUSALS)[number];

/* ------------------------------------------------------------------ */
/* the durable record                                                  */
/* ------------------------------------------------------------------ */

export interface WatchRecord {
  readonly version: number;
  readonly jobId: string;
  readonly runId: string;
  readonly fence: number;
  /** The instant this job must be gone by, ISO-8601 UTC. */
  readonly deadline: string;
  readonly registeredAt: string;
  readonly renewedAt: string;
  readonly containerId: string | null;
  /** Recorded only to detect reuse; never used as the thing to kill. */
  readonly hostPid: number | null;
  /** When the record was first seen overdue, or null while it is still armed. */
  readonly stopRequestedAt: string | null;
  readonly state: WatchState;
  /** Set when a sweep could not prove the exit; the reason is the refusal code. */
  readonly unverifiedReason: string | null;
}

export interface RegisterInput {
  jobId: string;
  runId: string;
  fence: number;
  deadline: Date | string;
  containerId?: string | null;
  hostPid?: number | null;
  /** Re-registering an existing job is an error unless this is set. */
  replace?: boolean;
}

export interface RenewInput {
  jobId: string;
  fence: number;
  deadline: Date | string;
}

/* ------------------------------------------------------------------ */
/* ports                                                               */
/* ------------------------------------------------------------------ */

export interface WatchFs {
  readFile(path: string): Promise<string>;
  writeFileAtomic(path: string, body: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  list(dir: string): Promise<string[]>;
  mkdir(dir: string): Promise<void>;
  /** Returns null instead of throwing when the path is absent. */
  mtimeMs(path: string): Promise<number | null>;
}

export interface ContainerFacts {
  containerId: string | null;
  status: "running" | "exited" | "created" | "unknown";
  exitCode: number | null;
  hostPid: number | null;
}

export interface PidOwner {
  pid: number;
  /** When the process now holding this PID started. */
  startedAt: Date | string;
}

export interface WatchHost {
  /** Container facts by job id, or null when no container exists. */
  inspect(jobId: string): Promise<ContainerFacts | null>;
  /** Ask the runtime to terminate with its configured grace period. */
  requestStop(jobId: string): Promise<void>;
  /** Terminate the container's process tree, no grace. */
  kill(jobId: string): Promise<void>;
  /** Who holds this host PID *now* — null when nobody does. */
  pidOwner(pid: number): Promise<PidOwner | null>;
  /** Last-resort signal, used only after the PID is proven still ours. */
  signalPid?(pid: number): Promise<void>;
}

export interface WatchDeps {
  fs: WatchFs;
  host: WatchHost;
  dir: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  graceMs?: number;
  pollMs?: number;
  maxStopMs?: number;
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

function clockOf(deps: WatchDeps): () => Date {
  return deps.now ?? (() => new Date());
}

function nowIso(deps: WatchDeps): string {
  const now = clockOf(deps)();
  if (Number.isNaN(now.getTime())) {
    throw new WatchdogError("invalid-input", "时钟给出了一个无法解析的时刻");
  }
  return now.toISOString();
}

function asIso(value: Date | string, field: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new WatchdogError("invalid-input", `${field} 不是一个可解析的时间`, { field });
  }
  return date.toISOString();
}

function assertJobId(raw: unknown): string {
  if (typeof raw !== "string" || !JOB_ID_PATTERN.test(raw)) {
    throw new WatchdogError("invalid-input", "jobId 必须是 1–64 位字母数字与 . _ -", { field: "jobId" });
  }
  return raw;
}

function assertPositiveInt(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new WatchdogError("invalid-input", `${field} 必须是正整数`, { field });
  }
  return raw;
}

function assertNonNegativeInt(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new WatchdogError("invalid-input", `${field} 必须是非负整数`, { field });
  }
  return raw;
}

/** A watch record is read by a *different process*, so it is untrusted input. */
export function parseWatchRecord(raw: string, path: string): WatchRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WatchdogError("io-failed", `看守记录不是 JSON：${path}`, { path });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WatchdogError("io-failed", `看守记录不是对象：${path}`, { path });
  }
  const record = value as Record<string, unknown>;
  if (record.version !== WATCHDOG_VERSION) {
    throw new WatchdogError("io-failed", `看守记录版本不认识：${String(record.version)}`, {
      path,
      expected: WATCHDOG_VERSION,
    });
  }
  const state = record.state;
  if (typeof state !== "string" || !(WATCH_STATES as readonly string[]).includes(state)) {
    throw new WatchdogError("io-failed", `看守记录状态不认识：${String(state)}`, { path });
  }
  const jobId = typeof record.jobId === "string" ? record.jobId : "";
  if (!JOB_ID_PATTERN.test(jobId)) {
    throw new WatchdogError("io-failed", `看守记录的 jobId 不合法：${jobId}`, { path });
  }
  return {
    version: WATCHDOG_VERSION,
    jobId,
    runId: String(record.runId ?? ""),
    fence: typeof record.fence === "number" ? record.fence : Number(record.fence),
    deadline: asIso(String(record.deadline ?? ""), "deadline"),
    registeredAt: asIso(String(record.registeredAt ?? ""), "registeredAt"),
    renewedAt: asIso(String(record.renewedAt ?? record.registeredAt ?? ""), "renewedAt"),
    containerId: typeof record.containerId === "string" ? record.containerId : null,
    hostPid: typeof record.hostPid === "number" && Number.isSafeInteger(record.hostPid) && record.hostPid > 0
      ? record.hostPid
      : null,
    stopRequestedAt:
      typeof record.stopRequestedAt === "string" ? asIso(record.stopRequestedAt, "stopRequestedAt") : null,
    state: state as WatchState,
    unverifiedReason: typeof record.unverifiedReason === "string" ? record.unverifiedReason : null,
  };
}

export function watchPath(dir: string, jobId: string): string {
  return join(dir, `${assertJobId(jobId)}.json`);
}

export function heartbeatPath(dir: string): string {
  return join(dir, "watchdog.heartbeat");
}

/* ------------------------------------------------------------------ */
/* register / renew / read                                             */
/* ------------------------------------------------------------------ */

async function writeRecord(deps: WatchDeps, record: WatchRecord): Promise<void> {
  await deps.fs.mkdir(deps.dir);
  const target = watchPath(deps.dir, record.jobId);
  const temporary = `${target}.tmp`;
  try {
    await deps.fs.writeFileAtomic(temporary, `${JSON.stringify(record, null, 2)}\n`);
    await deps.fs.rename(temporary, target);
  } catch (error) {
    await deps.fs.remove(temporary).catch(() => undefined);
    throw new WatchdogError("io-failed", `看守记录写不下去：${(error as Error).message}`, {
      jobId: record.jobId,
    });
  }
}

/**
 * Record a deadline before the container exists.
 *
 * The order matters and is the whole point: a container that exists with no
 * record is a container nobody will ever stop.
 */
export async function register(deps: WatchDeps, input: RegisterInput): Promise<WatchRecord> {
  const jobId = assertJobId(input.jobId);
  const fence = assertPositiveInt(input.fence, "fence");
  const deadline = asIso(input.deadline, "deadline");
  const hostPid =
    input.hostPid === undefined || input.hostPid === null
      ? null
      : assertPositiveInt(input.hostPid, "hostPid");
  const containerId =
    input.containerId === undefined || input.containerId === null
      ? null
      : typeof input.containerId === "string" && input.containerId.trim() !== ""
        ? input.containerId.trim()
        : null;
  if (typeof input.runId !== "string" || input.runId.trim() === "") {
    throw new WatchdogError("invalid-input", "runId 不能为空", { field: "runId" });
  }

  const at = nowIso(deps);
  const existing = await readWatch(deps, jobId);
  if (existing !== null && input.replace !== true) {
    // Re-registering the same job with a *newer* fence is a re-dispatch and is
    // expected; the same fence twice is a caller that lost track.
    if (existing.fence === fence) {
      throw new WatchdogError("invalid-input", `作业 ${jobId} 已经登记过（fence ${fence}）`, {
        jobId,
        fence,
        registeredAt: existing.registeredAt,
      });
    }
    if (existing.fence > fence) {
      throw new WatchdogError("stale-fence", `作业 ${jobId} 已经有更新的尝试（fence ${existing.fence}）`, {
        jobId,
        registered: existing.fence,
        incoming: fence,
      });
    }
  }

  const record: WatchRecord = {
    version: WATCHDOG_VERSION,
    jobId,
    runId: input.runId.trim(),
    fence,
    deadline,
    registeredAt: at,
    renewedAt: at,
    containerId,
    hostPid,
    stopRequestedAt: null,
    state: "armed",
    unverifiedReason: null,
  };
  await writeRecord(deps, record);
  return record;
}

/**
 * Push the deadline out.
 *
 * Only forwards. A renewal that shortens a deadline is indistinguishable from a
 * clock that jumped, and silently killing a healthy job because somebody's
 * arithmetic was off is worse than refusing: a caller that genuinely wants it
 * gone says `stop`, which is a different verb.
 */
export async function renew(deps: WatchDeps, input: RenewInput): Promise<WatchRecord> {
  const jobId = assertJobId(input.jobId);
  const fence = assertPositiveInt(input.fence, "fence");
  const deadline = asIso(input.deadline, "deadline");

  const existing = await readWatch(deps, jobId);
  if (existing === null) {
    throw new WatchdogError("not-registered", `作业 ${jobId} 没有登记过`, { jobId });
  }
  if (existing.fence !== fence) {
    throw new WatchdogError("stale-fence", `作业 ${jobId} 的租约属于另一次尝试`, {
      jobId,
      registered: existing.fence,
      incoming: fence,
    });
  }
  if (existing.state === "stopped") {
    throw new WatchdogError("invalid-input", `作业 ${jobId} 已经停止，不能再续期`, { jobId });
  }
  if (new Date(deadline).getTime() < new Date(existing.deadline).getTime()) {
    throw new WatchdogError(
      "invalid-input",
      `续期只能往后推（现有 ${existing.deadline}，收到 ${deadline}）；要提前结束请调用 stop`,
      { jobId, registered: existing.deadline, incoming: deadline },
    );
  }

  const at = nowIso(deps);
  if (new Date(deadline).getTime() - new Date(at).getTime() > MAX_DEADLINE_AHEAD_MS) {
    throw new WatchdogError("invalid-input", "续期不能把期限推到一天以后", { jobId, deadline });
  }

  const record: WatchRecord = {
    ...existing,
    deadline,
    renewedAt: at,
    // A renewal revives an armed watch that had already been seen overdue; the
    // stop request is dropped because the deadline it belonged to is gone.
    state: existing.state === "expiring" ? "armed" : existing.state,
    stopRequestedAt: existing.state === "expiring" ? null : existing.stopRequestedAt,
  };
  await writeRecord(deps, record);
  return record;
}

export async function readWatch(deps: WatchDeps, jobId: string): Promise<WatchRecord | null> {
  const path = watchPath(deps.dir, jobId);
  let body: string;
  try {
    body = await deps.fs.readFile(path);
  } catch {
    return null;
  }
  return parseWatchRecord(body, path);
}

export async function listWatches(deps: WatchDeps): Promise<WatchRecord[]> {
  let names: string[];
  try {
    names = await deps.fs.list(deps.dir);
  } catch {
    return [];
  }
  const records: WatchRecord[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const jobId = name.slice(0, -".json".length);
    if (!JOB_ID_PATTERN.test(jobId)) continue;
    // One unreadable record must not blind the sweep to every other job. The
    // corrupt file is left in place on purpose: it is the only trace left of
    // whatever was holding that job, and deleting it would hide the evidence
    // while also releasing nothing.
    try {
      const record = await readWatch(deps, jobId);
      if (record !== null) records.push(record);
    } catch {
      continue;
    }
  }
  return records;
}

export async function forget(deps: WatchDeps, jobId: string): Promise<void> {
  await deps.fs.remove(watchPath(deps.dir, assertJobId(jobId))).catch(() => undefined);
}

/* ------------------------------------------------------------------ */
/* the sweep                                                           */
/* ------------------------------------------------------------------ */

export interface ExitProof {
  readonly jobId: string;
  readonly runId: string;
  readonly fence: number;
  readonly containerId: string;
  readonly status: "exited";
  readonly exitCode: number;
  /** The host watched the container exit; nothing else may claim this source. */
  readonly source: "supervisor-observed";
  readonly observedAt: string;
  readonly forced: boolean;
  readonly graceUsedMs: number;
  /** True when a stop signal was declined because the PID had been reused. */
  readonly pidSuspected: boolean;
}

export interface StopRefusal {
  readonly jobId: string;
  readonly runId: string;
  readonly fence: number;
  readonly reason: ExitRefusal;
  readonly detail: string;
  readonly observedAt: string;
}

export type StopVerdict =
  | { readonly ok: true; readonly proof: ExitProof }
  | { readonly ok: false; readonly refusal: StopRefusal };

export interface StopInput {
  readonly jobId: string;
  /** Why this stop is happening, for the audit line. */
  readonly reason?: string;
}

function refusal(
  record: { jobId: string; runId: string; fence: number },
  reason: ExitRefusal,
  detail: string,
  observedAt: string,
): StopVerdict {
  return {
    ok: false,
    refusal: {
      jobId: record.jobId,
      runId: record.runId,
      fence: record.fence,
      reason,
      detail: detail.slice(0, MAX_REASON_LENGTH),
      observedAt,
    },
  };
}

/**
 * Is the recorded PID still the process we recorded?
 *
 * `startedAt` is the discriminator. A PID that exists with a later start time is
 * somebody else's process, and signalling it would take down a stranger.
 */
async function pidStillOurs(
  deps: WatchDeps,
  record: WatchRecord,
): Promise<{ ours: boolean; owner: PidOwner | null }> {
  if (record.hostPid === null) return { ours: false, owner: null };
  const owner = await deps.host.pidOwner(record.hostPid).catch(() => null);
  if (owner === null) return { ours: false, owner: null };
  const started = new Date(owner.startedAt).getTime();
  if (Number.isNaN(started)) return { ours: false, owner };
  const registered = new Date(record.registeredAt).getTime();
  // Started *after* we recorded it (beyond clock granularity) ⇒ recycled.
  return { ours: started <= registered + PID_START_TOLERANCE_MS, owner };
}

/**
 * Stop the job and come back with a proof, or with a reason there is none.
 *
 * The order is: ask nicely, wait a bounded time, then force. "Bounded" is the
 * operative word — an unbounded wait here means one wedged container blocks the
 * sweep that is supposed to be stopping everything else.
 */
export async function stopAndVerify(deps: WatchDeps, input: StopInput): Promise<StopVerdict> {
  const jobId = assertJobId(input.jobId);
  const record = await readWatch(deps, jobId);
  if (record === null) {
    throw new WatchdogError("not-registered", `作业 ${jobId} 没有登记过，不能凭记忆去杀它`, { jobId });
  }
  if (record.state === "stopped") {
    // Already settled: re-derive the proof from the container rather than
    // pretending, because a second stop must not invent a second exit.
    return verifyOnly(deps, record);
  }

  const startedAt = clockOf(deps)();
  const observedAt = startedAt.toISOString();

  const first = await deps.host.inspect(jobId).catch(() => null);
  if (first === null) {
    await markUnverified(deps, record, "no-container");
    return refusal(record, "no-container", "运行时里没有这个作业的容器，无从取得退出码", observedAt);
  }
  if (first.status === "exited") {
    return settle(deps, record, first, { forced: false, graceUsedMs: 0, pidSuspected: false });
  }
  if (first.status === "created") {
    // Created but never started: there is no exit to prove. Report it as such
    // instead of calling a container that never ran "exited with 0".
    await deps.host.kill(jobId).catch(() => undefined);
    await markUnverified(deps, record, "never-started");
    return refusal(record, "never-started", "容器只被创建过，没有运行过，因此没有退出码", observedAt);
  }
  if (first.status === "unknown") {
    await markUnverified(deps, record, "state-unknown");
    return refusal(record, "state-unknown", "运行时说不出这个容器的状态，不能据此出具退出证明", observedAt);
  }

  await markExpiring(deps, record, observedAt);

  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const maxStopMs = deps.maxStopMs ?? MAX_STOP_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  await deps.host.requestStop(jobId).catch(() => undefined);

  let facts = first;
  let elapsed = 0;
  while (elapsed < Math.min(graceMs, maxStopMs)) {
    await sleep(pollMs);
    elapsed += pollMs;
    facts = (await deps.host.inspect(jobId).catch(() => null)) ?? facts;
    if (facts.status === "exited") {
      return settle(deps, record, facts, { forced: false, graceUsedMs: elapsed, pidSuspected: false });
    }
    // A container that has become unreadable mid-wait is not going to become
    // readable by waiting longer; the force path will take it from here.
    if (facts.status === "unknown") break;
    if (clockOf(deps)().getTime() > startedAt.getTime() + Math.min(graceMs, maxStopMs)) break;
  }

  // Grace is over. Before forcing, look at the recorded PID: if it now belongs
  // to a process that started after we registered, signalling it would kill a
  // stranger. The container kill below is identity-based and safe either way.
  const pid = await pidStillOurs(deps, record);
  let pidSuspected = false;
  if (!pid.ours) {
    pidSuspected = record.hostPid !== null;
    if (pidSuspected && pid.owner === null) {
      // The PID is gone entirely — that is not a reuse, it is just gone.
      pidSuspected = false;
    }
  } else if (deps.host.signalPid !== undefined && record.hostPid !== null) {
    await deps.host.signalPid(record.hostPid).catch(() => undefined);
  }

  await deps.host.kill(jobId).catch(() => undefined);

  // One more look, without waiting again: either it is gone or it is not.
  const after = await deps.host.inspect(jobId).catch(() => null);
  if (after === null) {
    await markUnverified(deps, record, "no-container");
    return refusal(record, "no-container", "强制终止后容器消失了，读不到退出码", nowIso(deps));
  }
  if (after.status === "exited") {
    return settle(deps, record, after, { forced: true, graceUsedMs: elapsed, pidSuspected });
  }
  await markUnverified(deps, record, "still-running");
  return refusal(
    record,
    "still-running",
    `宽限期（${Math.min(graceMs, maxStopMs)} ms）用尽，强制终止后容器仍在运行`,
    nowIso(deps),
  );
}

/** Only when the exit is already a fact: read it, do not manufacture it. */
async function verifyOnly(deps: WatchDeps, record: WatchRecord): Promise<StopVerdict> {
  const observedAt = nowIso(deps);
  const facts = await deps.host.inspect(record.jobId).catch(() => null);
  if (facts === null) {
    return refusal(record, "no-container", "容器已经不在了，此前的退出证明仍然有效", observedAt);
  }
  if (facts.status !== "exited") {
    return refusal(record, "state-unknown", `容器当前是 ${facts.status}，不是一次退出`, observedAt);
  }
  return settle(deps, record, facts, { forced: false, graceUsedMs: 0, pidSuspected: false });
}

async function settle(
  deps: WatchDeps,
  record: WatchRecord,
  facts: ContainerFacts,
  extra: { forced: boolean; graceUsedMs: number; pidSuspected: boolean },
): Promise<StopVerdict> {
  const observedAt = nowIso(deps);
  const exitCode = facts.exitCode;
  if (exitCode === null || !Number.isSafeInteger(exitCode) || exitCode < 0) {
    // Exited, but with no readable code. The control plane cannot tell a crash
    // from a clean run on this, and guessing 0 is the one answer that is always
    // wrong when the job actually failed.
    await markUnverified(deps, record, "state-unknown");
    return refusal(
      record,
      "state-unknown",
      `容器已退出，但拿不到退出码（${String(facts.exitCode)}）`,
      observedAt,
    );
  }
  if (facts.containerId === null) {
    await markUnverified(deps, record, "state-unknown");
    return refusal(record, "state-unknown", "容器已退出，但没有容器 id 可写进证明", observedAt);
  }

  const proof: ExitProof = {
    jobId: record.jobId,
    runId: record.runId,
    fence: record.fence,
    containerId: facts.containerId,
    status: "exited",
    exitCode,
    source: "supervisor-observed",
    observedAt,
    forced: extra.forced,
    graceUsedMs: extra.graceUsedMs,
    pidSuspected: extra.pidSuspected,
  };
  await writeRecord(deps, {
    ...record,
    state: "stopped",
    stopRequestedAt: record.stopRequestedAt ?? observedAt,
    unverifiedReason: null,
  });
  return { ok: true, proof };
}

async function markExpiring(deps: WatchDeps, record: WatchRecord, at: string): Promise<void> {
  await writeRecord(deps, {
    ...record,
    state: "expiring",
    stopRequestedAt: record.stopRequestedAt ?? at,
  }).catch(() => undefined);
}

async function markUnverified(deps: WatchDeps, record: WatchRecord, reason: ExitRefusal): Promise<void> {
  await writeRecord(deps, {
    ...record,
    state: "unverified",
    stopRequestedAt: record.stopRequestedAt ?? nowIso(deps),
    unverifiedReason: reason,
  }).catch(() => undefined);
}

/* ------------------------------------------------------------------ */
/* one sweep                                                           */
/* ------------------------------------------------------------------ */

export interface SweepOutcome {
  readonly observedAt: string;
  readonly due: readonly string[];
  readonly proofs: readonly ExitProof[];
  readonly refusals: readonly StopRefusal[];
  readonly failures: readonly { jobId: string; reason: WatchdogFailure; message: string }[];
}

/**
 * One pass: stop everything whose deadline has passed.
 *
 * `expiring` records are re-tried too. A sweep that crashed halfway leaves a job
 * in `expiring` with no verdict, and the next sweep must pick it up rather than
 * assuming somebody else did.
 */
export async function sweep(deps: WatchDeps): Promise<SweepOutcome> {
  const now = clockOf(deps)();
  const observedAt = now.toISOString();
  const due: string[] = [];
  const proofs: ExitProof[] = [];
  const refusals: StopRefusal[] = [];
  const failures: { jobId: string; reason: WatchdogFailure; message: string }[] = [];

  for (const record of await listWatches(deps)) {
    const overdue = new Date(record.deadline).getTime() <= now.getTime();
    const retry = record.state === "expiring" || record.state === "unverified";
    if (!overdue && !retry) continue;
    if (record.state === "stopped") continue;
    due.push(record.jobId);
    try {
      const verdict = await stopAndVerify(deps, { jobId: record.jobId, reason: "deadline" });
      if (verdict.ok) proofs.push(verdict.proof);
      else refusals.push(verdict.refusal);
    } catch (error) {
      const reason = error instanceof WatchdogError ? error.reason : "io-failed";
      failures.push({ jobId: record.jobId, reason, message: (error as Error).message });
    }
  }

  return { observedAt, due, proofs, refusals, failures };
}

/* ------------------------------------------------------------------ */
/* is anybody actually watching                                        */
/* ------------------------------------------------------------------ */

export interface Heartbeat {
  readonly version: number;
  readonly pid: number;
  readonly at: string;
  readonly sweeps: number;
}

export async function writeHeartbeat(
  deps: WatchDeps,
  input: { pid: number; sweeps: number },
): Promise<void> {
  await deps.fs.mkdir(deps.dir);
  const body = JSON.stringify(
    { version: WATCHDOG_VERSION, pid: input.pid, at: nowIso(deps), sweeps: input.sweeps },
    null,
    2,
  );
  const target = heartbeatPath(deps.dir);
  await deps.fs.writeFileAtomic(`${target}.tmp`, `${body}\n`);
  await deps.fs.rename(`${target}.tmp`, target);
}

export async function readHeartbeat(deps: WatchDeps): Promise<Heartbeat | null> {
  try {
    const raw = await deps.fs.readFile(heartbeatPath(deps.dir));
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.at !== "string" || typeof value.pid !== "number") return null;
    return {
      version: typeof value.version === "number" ? value.version : 0,
      pid: value.pid,
      at: asIso(value.at, "at"),
      sweeps: typeof value.sweeps === "number" ? value.sweeps : 0,
    };
  } catch {
    return null;
  }
}

/**
 * A watchdog that died is indistinguishable from a job that is fine.
 *
 * This is the one question the rest of the system has to be able to ask, and it
 * has to answer `false` when nobody is watching — including when the heartbeat
 * file exists but is stale, which is exactly what a crashed watchdog leaves
 * behind.
 */
export async function watchdogAlive(
  deps: WatchDeps,
  options: { ttlMs?: number } = {},
): Promise<{ alive: boolean; heartbeat: Heartbeat | null; ageMs: number | null }> {
  const heartbeat = await readHeartbeat(deps);
  if (heartbeat === null) return { alive: false, heartbeat: null, ageMs: null };
  const age = clockOf(deps)().getTime() - new Date(heartbeat.at).getTime();
  if (Number.isNaN(age)) return { alive: false, heartbeat, ageMs: null };
  const ttl = options.ttlMs ?? HEARTBEAT_TTL_MS;
  return { alive: age >= 0 && age <= ttl, heartbeat, ageMs: age };
}

/* ------------------------------------------------------------------ */
/* the detached process                                                */
/* ------------------------------------------------------------------ */

export interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly detached: true;
  readonly stdio: "ignore";
  readonly env: Record<string, string>;
}

export type Spawner = (spec: SpawnSpec) => { pid?: number | undefined };

export type StartWatchdogResult =
  | { readonly ok: true; readonly pid: number | null; readonly spawn: SpawnSpec }
  | { readonly ok: false; readonly reason: "spawn-failed"; readonly detail: string; readonly spawn: SpawnSpec };

/**
 * Start the watcher as its own process.
 *
 * `detached` is not a style choice: a child that dies with its parent is a
 * watchdog that dies exactly when it is needed. `stdio: "ignore"` likewise —
 * inheriting a closed pipe would send SIGPIPE to the child the moment the
 * runner dies.
 */
export async function startWatchdog(
  deps: WatchDeps,
  options: { spawner?: Spawner; entry?: string; env?: Record<string, string> } = {},
): Promise<StartWatchdogResult> {
  const spawner = options.spawner ?? ((spec: SpawnSpec) => nodeSpawn(spec.command, spec.args as string[], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...spec.env },
  }));
  const spec: SpawnSpec = {
    command: process.execPath,
    args: [options.entry ?? "watchdog.js", "--watch-dir", deps.dir],
    detached: true,
    stdio: "ignore",
    env: { ROTARYPHONE_WATCH_DIR: deps.dir, ...(options.env ?? {}) },
  };
  try {
    await deps.fs.mkdir(deps.dir);
    const child = spawner(spec);
    return { ok: true, pid: typeof child.pid === "number" ? child.pid : null, spawn: spec };
  } catch (error) {
    // The caller must be able to record "nobody is watching" and let the control
    // plane's own reaping (RP-Q06) carry the job. Pretending we started one
    // would leave a job with a deadline and no one to enforce it.
    return { ok: false, reason: "spawn-failed", detail: (error as Error).message, spawn: spec };
  }
}

/* ------------------------------------------------------------------ */
/* default ports                                                       */
/* ------------------------------------------------------------------ */

/** Writes through a temp file and fsyncs it, so a crash cannot leave half a record. */
export async function defaultWatchFs(): Promise<WatchFs> {
  return {
    async readFile(path) {
      return readFile(path, "utf8");
    },
    async writeFileAtomic(path, body) {
      const handle = await open(path, "w");
      try {
        await handle.writeFile(body, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async rename(from, to) {
      await rename(from, to);
    },
    async remove(path) {
      await rm(path, { force: true });
    },
    async list(dir) {
      return readdir(dir);
    },
    async mkdir(dir) {
      await mkdir(dir, { recursive: true });
    },
    async mtimeMs(path) {
      try {
        return (await stat(path)).mtimeMs;
      } catch {
        return null;
      }
    },
  };
}
