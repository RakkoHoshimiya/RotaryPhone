/**
 * Claiming: turning one queued run into one lease held by one worker.
 *
 * ## Why the capacity check is a lock, not a count
 *
 * "Never exceed the host's slots" cannot be delivered by counting active leases
 * and then inserting one: two runners reaching that code path at the same time
 * both see `n < max` and both insert. The only place the answer stops changing
 * is behind a lock on the capacity row, so every claim takes that row with
 * `FOR UPDATE` *first* and counts only afterwards. The cost is that claims
 * serialize; the benefit is that the number is true.
 *
 * ## Why the order lock and the run lock are both taken
 *
 * A run row alone says "this order was dispatched". It does not say the order is
 * still where the dispatch left it. Re-reading the work order with
 * `FOR UPDATE SKIP LOCKED` does two things at once: a concurrent dispatcher or
 * canceller holding that row makes this candidate *skip* rather than block, and
 * the state read afterwards is the state that will still hold when the lease is
 * written.
 *
 * The locks are taken in the deployment-wide order — `capacity → instance →
 * project → work order → run` — which is the same prefix RP-Q01 uses
 * (`capacity → project → order → run`). Taking the order before the project
 * here would be the classic ABBA shape: a dispatch holds the project and wants
 * the order, a claim would hold the order and want the project, and the pair
 * deadlocks under load rather than under test.
 *
 * ## Why refusals are recorded instead of thrown
 *
 * "The queue is not moving" is the operator's real symptom, and a runner that
 * silently walks past a frozen package produces exactly that with no diagnosis.
 * Each refusal is written to `run_claim_rejections` keyed by (run, code) with a
 * counter, so the same stuck run shows up once with `attempts = 12` rather than
 * twelve times. A successful claim deletes the record: it is the queue's current
 * state, not a log.
 *
 * ## What a claim deliberately does not do
 *
 *   * It does not start containers. Creating the job is the runner's job; the
 *     control plane only says which bytes and which commit.
 *   * It does not mark the work order `running`. Native confirmation is RP-Q04's
 *     business, and a run that claims but never starts must stay distinguishable
 *     from one that is actually executing.
 *   * It does not expire leases. An expiring clock is not evidence that a
 *     container died; that judgement is RP-Q06's, and releasing the slot follows
 *     it.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import type { ProjectPermission, ServiceGrant } from "../auth/project-guard.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { withTransaction } from "../db/pool.ts";
import { verifyRunSpec, type RunSpec } from "./enqueue.ts";

/** The claim endpoint is a runner's door. A person or the coordinator has none. */
export const CLAIM_REPORTER_KIND = "runner";

/** The event written on every successful claim. */
export const RUN_CLAIMED_EVENT = "run.claimed";

/** How long a lease is good for. The runner renews; see RP-Q03. */
export const LEASE_TTL_SECONDS = 60;

/** The host-wide slot budget the migration seeds, used when the row is missing. */
export const DEFAULT_HOST_CAPACITY = 2;

/** How many instance names or ids one claim may present. */
export const MAX_CLAIM_INSTANCES = 16;

/** How far down the queue one claim looks before giving up for this round. */
export const CLAIM_SCAN_LIMIT = 8;

export const MAX_WORKER_ID_LENGTH = 200;

/** Owner tokens are shown once; only this prefix and the hash are stored. */
export const OWNER_PREFIX = "own_";

/** The state a run must be in to be claimable, and the state it moves to. */
export const CLAIMABLE_RUN_STATE = "queued";
export const CLAIMED_RUN_STATE = "claimed";

/**
 * Claiming is deciding who executes work that a dispatcher already authorized.
 * It is the same right a dispatcher needs, not the right to edit the order.
 */
export const CLAIM_EXECUTE_PERMISSION: ProjectPermission = "workOrder.dispatch";

/**
 * The closed set of reasons a claim was refused. Every one of them is shown to
 * the operator, so a new reason must be added here rather than invented inline.
 */
export const CLAIM_REJECTION_CODES = [
  "instance-unavailable",
  "package-frozen",
  "project-revoked",
  "order-not-queued",
  "spec-invalid",
] as const;

export type ClaimRejectionCode = (typeof CLAIM_REJECTION_CODES)[number];

/** Why a claim came back empty. Distinct values because the fix differs. */
export const CLAIM_MISS_REASONS = ["capacity", "no-instance", "instance-busy", "empty"] as const;

export type ClaimMissReason = (typeof CLAIM_MISS_REASONS)[number];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REJECTION_SET: ReadonlySet<string> = new Set(CLAIM_REJECTION_CODES);
const MISS_SET: ReadonlySet<string> = new Set(CLAIM_MISS_REASONS);

/** The instruction the runner is authorized to execute, plus its lease. */
export interface RunClaim {
  runId: string;
  projectId: string;
  workOrderId: string;
  instanceId: string;
  workerId: string;
  /** Which attempt at this run this lease is. First claim is 1. */
  attempt: number;
  /** The short-lived proof of ownership. Shown once, never stored in clear. */
  owner: string;
  /** The fence every later heartbeat must present. Decimal string, as `bigint`. */
  fence: string;
  leaseUntil: string;
  issuedAt: string;
  specHash: string;
  spec: RunSpec;
}

/** A candidate that was examined and refused, as the operator will see it. */
export interface ClaimRejection {
  runId: string;
  code: ClaimRejectionCode;
  detail: string | null;
}

export interface ClaimOutcome {
  claim: RunClaim | null;
  /** Null exactly when `claim` is non-null. */
  reason: ClaimMissReason | null;
  /** Refusals recorded during this round; empty when a claim succeeded. */
  rejected: readonly ClaimRejection[];
}

export interface ClaimInput {
  /** Instance ids or names this worker is willing (and able) to run. */
  instances: readonly string[];
  workerId: string;
}

export interface ClaimDeps {
  pool: Pool;
  /**
   * The deployment's service grants. When present, a run is only claimable while
   * its project still has an enabled grant that carries the execute permission —
   * that is what "撤销授权后无法领取" means in one query. When absent, the
   * deployment runs without a grant registry and the check is skipped.
   */
  services?: readonly ServiceGrant[];
  now?: () => Date;
  /** Deterministic seams for tests; production uses the cryptographic defaults. */
  randomOwner?: () => string;
  randomFence?: () => string;
}

interface CapacityRow {
  max_runs: number;
}

interface InstanceRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  config_version: number;
  status: string | null;
  reason_code: string | null;
  concurrency: string | null;
}

interface CandidateRow {
  id: string;
  project_id: string;
  work_order_id: string;
  instance_id: string;
  instance_config_version: number;
  package_id: string;
  publication_revision: number;
  queue_seq: string;
  spec: RunSpec;
  spec_hash: string;
}

interface LockedRunRow extends CandidateRow {
  state: string;
}

interface Instance {
  id: string;
  name: string;
  enabled: boolean;
  status: string | null;
  reasonCode: string | null;
  concurrency: number;
}

function assertWorkerId(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("workerId 不能为空", { field: "workerId" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WORKER_ID_LENGTH) {
    throw apiError.validation(`workerId 最多 ${MAX_WORKER_ID_LENGTH} 个字符`, { field: "workerId" });
  }
  return trimmed;
}

function assertInstances(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw apiError.validation("instances 至少要包含一个实例 id 或名称", { field: "instances" });
  }
  if (raw.length > MAX_CLAIM_INSTANCES) {
    throw apiError.validation(`instances 最多 ${MAX_CLAIM_INSTANCES} 项`, { field: "instances" });
  }
  const tokens: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw apiError.validation("instances 的每一项都必须是非空字符串", { field: "instances" });
    }
    const token = entry.trim();
    if (token.length > 63 && !UUID_PATTERN.test(token)) {
      throw apiError.validation("instances 的每一项必须是实例 id 或名称", { field: "instances" });
    }
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

/** 48 random bits, always at least 1. Small enough to stay a JS-safe integer. */
export function mintFence(): string {
  const raw = randomBytes(6);
  const value = raw.readUIntBE(0, 6);
  return String((value % 2 ** 47) + 1);
}

/** The owner token. Returned once; the database only ever sees its hash. */
export function mintOwner(): string {
  return `${OWNER_PREFIX}${randomBytes(32).toString("hex")}`;
}

export function hashOwner(owner: string): string {
  return createHash("sha256").update(owner, "utf8").digest("hex");
}

/** True when `owner` is the token behind `ownerHash`. Used by every later call. */
export function verifyOwner(owner: string, ownerHash: string): boolean {
  return hashOwner(owner) === ownerHash;
}

async function lockCapacity(client: PoolClient): Promise<number> {
  const result = await client.query<CapacityRow>(
    "SELECT max_runs FROM runner_capacity WHERE id = true FOR UPDATE",
  );
  const row = result.rows[0];
  return row === undefined ? DEFAULT_HOST_CAPACITY : row.max_runs;
}

async function countActiveLeases(client: PoolClient, instanceId: string | null): Promise<number> {
  const result =
    instanceId === null
      ? await client.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM run_leases WHERE state = 'active'",
        )
      : await client.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM run_leases WHERE state = 'active' AND instance_id = $1",
          [instanceId],
        );
  return Number(result.rows[0]?.n ?? "0");
}

/**
 * Resolve the presented tokens to instance rows and lock them.
 *
 * Locked in `id` order regardless of the order presented, so two workers naming
 * the same two instances in opposite orders cannot deadlock on each other.
 */
async function lockInstances(client: PoolClient, tokens: readonly string[]): Promise<Instance[]> {
  const result = await client.query<InstanceRow>(
    `SELECT i.id, i.name, i.kind, i.enabled, i.config_version,
            h.status, h.reason_code,
            v.config ->> 'concurrency' AS concurrency
       FROM harness_instances i
       LEFT JOIN harness_instance_health h ON h.instance_id = i.id
       LEFT JOIN harness_instance_versions v
              ON v.instance_id = i.id AND v.version = i.config_version
      WHERE i.id::text = ANY($1::text[]) OR i.name = ANY($1::text[])
      ORDER BY i.id
      FOR UPDATE OF i`,
    [[...tokens]],
  );
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    status: row.status,
    reasonCode: row.reason_code,
    concurrency:
      row.concurrency === null || !Number.isInteger(Number(row.concurrency))
        ? 1
        : Math.max(1, Number(row.concurrency)),
  }));
}

/** Queued runs on the usable instances, in queue order. */
async function readCandidates(
  client: PoolClient,
  instanceIds: readonly string[],
): Promise<CandidateRow[]> {
  const result = await client.query<CandidateRow>(
    `SELECT id, project_id, work_order_id, instance_id, instance_config_version,
            package_id, publication_revision, queue_seq, spec, spec_hash
       FROM runs
      WHERE state = $1 AND instance_id = ANY($2::uuid[])
      ORDER BY queue_seq ASC
      LIMIT $3`,
    [CLAIMABLE_RUN_STATE, [...instanceIds], CLAIM_SCAN_LIMIT],
  );
  return result.rows;
}

/**
 * Lock the order behind a run, or report that someone else holds it.
 *
 * `SKIP LOCKED` is what turns "another dispatcher is mid-flight" into "try the
 * next candidate" instead of a claim that waits behind an unrelated transaction.
 */
/** Serialises against every dispatch, cancel and event append in this project. */
async function lockProject(client: PoolClient, projectId: string): Promise<boolean> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  return result.rowCount !== 0;
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<{ state: string } | null> {
  const result = await client.query<{ state: string }>(
    `SELECT state FROM work_orders
      WHERE project_id = $1 AND id = $2
      FOR UPDATE SKIP LOCKED`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<LockedRunRow | null> {
  const result = await client.query<LockedRunRow>(
    `SELECT id, project_id, work_order_id, instance_id, instance_config_version,
            package_id, publication_revision, queue_seq, spec, spec_hash, state
       FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function isFrozen(
  client: PoolClient,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<{ frozen: boolean; reason: string | null; frozenAt: Date | null }> {
  const result = await client.query<{ reason: string; frozen_at: Date }>(
    `SELECT reason, frozen_at FROM package_freezes
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [projectId, packageId, revision],
  );
  const row = result.rows[0];
  return row === undefined
    ? { frozen: false, reason: null, frozenAt: null }
    : { frozen: true, reason: row.reason, frozenAt: row.frozen_at };
}

/** Does this project still grant the runner the right to execute? */
function grantAllows(
  services: readonly ServiceGrant[] | undefined,
  principal: Principal,
  projectId: string,
): boolean {
  if (services === undefined) return true;
  const grant = services.find(
    (candidate) => candidate.serviceId === principal.id && candidate.projectId === projectId,
  );
  return grant !== undefined && grant.enabled && grant.permissions.includes(CLAIM_EXECUTE_PERMISSION);
}

async function nextAttempt(client: PoolClient, runId: string): Promise<number> {
  const result = await client.query<{ n: string }>(
    "SELECT (COALESCE(MAX(attempt), 0) + 1)::text AS n FROM run_leases WHERE run_id = $1",
    [runId],
  );
  return Number(result.rows[0]?.n ?? "1");
}

async function recordRejection(
  client: PoolClient,
  projectId: string,
  runId: string,
  code: ClaimRejectionCode,
  detail: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO run_claim_rejections (run_id, project_id, code, detail)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (run_id, code) DO UPDATE
        SET attempts = run_claim_rejections.attempts + 1,
            detail = EXCLUDED.detail,
            last_seen_at = now()`,
    [runId, projectId, code, detail === null ? null : detail.slice(0, 500)],
  );
}

async function clearRejections(client: PoolClient, runId: string): Promise<void> {
  await client.query("DELETE FROM run_claim_rejections WHERE run_id = $1", [runId]);
}

/**
 * Claim one run, or report why there is nothing to hand out.
 *
 * The four empty answers are deliberately different: `capacity` means the host
 * is full (wait), `no-instance` means every named instance is disabled or
 * unhealthy (fix the instance), `instance-busy` means they are all holding their
 * slots (wait on a specific machine), `empty` means the queue has nothing for
 * these instances (normal).
 */
export async function claimRun(
  deps: ClaimDeps,
  principal: Principal,
  input: ClaimInput,
): Promise<ClaimOutcome> {
  if (principal.kind !== CLAIM_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以领取运行");
  }
  const workerId = assertWorkerId(input.workerId);
  const tokens = assertInstances(input.instances);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const randomOwner = deps.randomOwner ?? mintOwner;
  const randomFence = deps.randomFence ?? mintFence;

  return withTransaction(deps.pool, async (client) => {
    // 1. The host gate. Everything below is only true because this lock is held.
    //
    // It is read here rather than returned on, because the four empty answers are
    // only distinguishable *after* the queue has been looked at: "the host is
    // full" and "there was nothing to hand out anyway" are different messages to
    // an operator waiting for work to start, and answering `capacity` when the
    // queue is simply empty sends them to fix the wrong thing.
    const capacity = await lockCapacity(client);
    const hostLoad = await countActiveLeases(client, null);
    const hostFull = hostLoad >= capacity;

    // 2. The instances this worker offers, in a deadlock-free order.
    const resolved = await lockInstances(client, tokens);
    const ready = resolved.filter(
      (instance) => instance.enabled && instance.status === "ready",
    );
    if (ready.length === 0) {
      return { claim: null, reason: "no-instance", rejected: [] };
    }

    // Instances with room right now. The queue is scanned across every *ready*
    // instance so that "full" and "empty" stay distinguishable below.
    const hasRoom = new Map<string, boolean>();
    for (const instance of ready) {
      const load = await countActiveLeases(client, instance.id);
      hasRoom.set(instance.id, load < instance.concurrency);
    }

    // 3. Queue order, then order lock first and run lock second.
    const candidates = await readCandidates(
      client,
      ready.map((instance) => instance.id),
    );
    if (candidates.length === 0) {
      return { claim: null, reason: hostFull ? "capacity" : "empty", rejected: [] };
    }
    if (!ready.some((instance) => hasRoom.get(instance.id) === true)) {
      return { claim: null, reason: "instance-busy", rejected: [] };
    }
    if (hostFull) {
      return { claim: null, reason: "capacity", rejected: [] };
    }

    const byId = new Map(ready.map((instance) => [instance.id, instance]));
    const rejected: ClaimRejection[] = [];

    for (const candidate of candidates) {
      if (hasRoom.get(candidate.instance_id) !== true) continue; // that machine is full
      if (!(await lockProject(client, candidate.project_id))) continue; // project vanished
      const order = await lockOrder(client, candidate.project_id, candidate.work_order_id);
      if (order === null) continue; // someone holds the order; try the next one

      const run = await lockRun(client, candidate.id);
      if (run === null || run.state !== CLAIMABLE_RUN_STATE) continue;

      if (order.state !== "queued") {
        await recordRejection(
          client,
          run.project_id,
          run.id,
          "order-not-queued",
          `工单当前处于 ${order.state}`,
        );
        rejected.push({ runId: run.id, code: "order-not-queued", detail: `工单当前处于 ${order.state}` });
        continue;
      }

      if (!grantAllows(deps.services, principal, run.project_id)) {
        await recordRejection(
          client,
          run.project_id,
          run.id,
          "project-revoked",
          "该项目对当前 Runner 的服务授权已撤销或停用",
        );
        rejected.push({
          runId: run.id,
          code: "project-revoked",
          detail: "该项目对当前 Runner 的服务授权已撤销或停用",
        });
        continue;
      }

      const instance = byId.get(run.instance_id);
      if (instance === undefined) {
        // The instance was usable a moment ago; it is not any more.
        await recordRejection(client, run.project_id, run.id, "instance-unavailable", "实例已不可用");
        rejected.push({ runId: run.id, code: "instance-unavailable", detail: "实例已不可用" });
        continue;
      }

      const frozen = await isFrozen(client, run.project_id, run.package_id, run.publication_revision);
      if (frozen.frozen) {
        const detail = `任务包第 ${run.publication_revision} 版已被冻结：${frozen.reason ?? "未说明理由"}`;
        await recordRejection(client, run.project_id, run.id, "package-frozen", detail);
        rejected.push({ runId: run.id, code: "package-frozen", detail });
        continue;
      }

      let spec: RunSpec;
      try {
        spec = verifyRunSpec({ spec: run.spec, specHash: run.spec_hash });
      } catch {
        await recordRejection(
          client,
          run.project_id,
          run.id,
          "spec-invalid",
          "派工规格与记录的哈希不一致",
        );
        rejected.push({
          runId: run.id,
          code: "spec-invalid",
          detail: "派工规格与记录的哈希不一致",
        });
        continue;
      }

      // 4. Everything still holds: take the slot.
      const attempt = await nextAttempt(client, run.id);
      const owner = randomOwner();
      const fence = randomFence();
      const leaseUntil = new Date(now.getTime() + LEASE_TTL_SECONDS * 1000);

      await client.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10)`,
        [
          randomUUID(),
          run.project_id,
          run.id,
          run.instance_id,
          attempt,
          workerId,
          hashOwner(owner),
          fence,
          now,
          leaseUntil,
        ],
      );

      const claimed = await client.query<{ state: string }>(
        `UPDATE runs SET state = $2
          WHERE id = $1 AND state = $3
          RETURNING state`,
        [run.id, CLAIMED_RUN_STATE, CLAIMABLE_RUN_STATE],
      );
      if (claimed.rowCount === 0) {
        // Someone else moved it between the lock and here. Should be impossible
        // while we hold the row lock, but a lost claim is better than a wrong one.
        throw apiError.conflict("这条运行刚被其他 Runner 领走，请重试");
      }

      await clearRejections(client, run.id);

      await appendProjectEvent(client, {
        projectId: run.project_id,
        type: RUN_CLAIMED_EVENT,
        resourceId: run.id,
        version: 1,
        summary: {
          runId: run.id,
          workOrderId: run.work_order_id,
          instanceId: run.instance_id,
          workerId,
          attempt,
          fence,
          leaseUntil: leaseUntil.toISOString(),
        },
      });

      return {
        claim: {
          runId: run.id,
          projectId: run.project_id,
          workOrderId: run.work_order_id,
          instanceId: run.instance_id,
          workerId,
          attempt,
          owner,
          fence,
          issuedAt: now.toISOString(),
          leaseUntil: leaseUntil.toISOString(),
          specHash: run.spec_hash,
          spec,
        },
        reason: null,
        rejected,
      };
    }

    return { claim: null, reason: "empty", rejected };
  });
}

/** The lease a run currently holds, if any. */
export interface ActiveLease {
  leaseId: string;
  projectId: string;
  runId: string;
  instanceId: string;
  attempt: number;
  workerId: string;
  fence: string;
  issuedAt: string;
  leaseUntil: string;
  /** True when `leaseUntil` has already passed at `now`. */
  expired: boolean;
}

interface LeaseRow {
  id: string;
  project_id: string;
  run_id: string;
  instance_id: string;
  attempt: number;
  worker_id: string;
  fence: string;
  issued_at: Date;
  lease_until: Date;
}

/**
 * Reads are exposed without a project guard on purpose: a runner has no project
 * membership, and the caller (RP-Q03's heartbeat) has already proved ownership
 * with the owner token. The run id alone is not a credential.
 */
export async function activeLeaseForRun(
  pool: Pick<Pool, "query">,
  runId: string,
  now: Date = new Date(),
): Promise<ActiveLease | null> {
  const result = await pool.query<LeaseRow>(
    `SELECT id, project_id, run_id, instance_id, attempt, worker_id, fence, issued_at, lease_until
       FROM run_leases
      WHERE run_id = $1 AND state = 'active'`,
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    leaseId: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    instanceId: row.instance_id,
    attempt: row.attempt,
    workerId: row.worker_id,
    fence: row.fence,
    issuedAt: row.issued_at.toISOString(),
    leaseUntil: row.lease_until.toISOString(),
    expired: row.lease_until.getTime() <= now.getTime(),
  };
}

/** Every active lease, newest first — the operator's "who holds what". */
export async function listActiveLeases(pool: Pick<Pool, "query">): Promise<ActiveLease[]> {
  const result = await pool.query<LeaseRow>(
    `SELECT id, project_id, run_id, instance_id, attempt, worker_id, fence, issued_at, lease_until
       FROM run_leases
      WHERE state = 'active'
      ORDER BY issued_at DESC`,
  );
  return result.rows.map((row) => ({
    leaseId: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    instanceId: row.instance_id,
    attempt: row.attempt,
    workerId: row.worker_id,
    fence: row.fence,
    issuedAt: row.issued_at.toISOString(),
    leaseUntil: row.lease_until.toISOString(),
    expired: row.lease_until.getTime() <= Date.now(),
  }));
}

/** The refusals currently recorded for the queue, newest first. */
export interface ClaimRejectionRecord {
  runId: string;
  projectId: string;
  code: string;
  detail: string | null;
  attempts: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

export async function listClaimRejections(
  pool: Pick<Pool, "query">,
  options: { projectId?: string; limit?: number } = {},
): Promise<ClaimRejectionRecord[]> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw apiError.validation("limit 必须是 1 到 500 之间的整数", { field: "limit" });
  }
  const result =
    options.projectId === undefined
      ? await pool.query<{
          run_id: string;
          project_id: string;
          code: string;
          detail: string | null;
          attempts: number;
          first_seen_at: Date;
          last_seen_at: Date;
        }>(
          `SELECT run_id, project_id, code, detail, attempts, first_seen_at, last_seen_at
             FROM run_claim_rejections ORDER BY last_seen_at DESC LIMIT $1`,
          [limit],
        )
      : await pool.query<{
          run_id: string;
          project_id: string;
          code: string;
          detail: string | null;
          attempts: number;
          first_seen_at: Date;
          last_seen_at: Date;
        }>(
          `SELECT run_id, project_id, code, detail, attempts, first_seen_at, last_seen_at
             FROM run_claim_rejections WHERE project_id = $1
            ORDER BY last_seen_at DESC LIMIT $2`,
          [options.projectId, limit],
        );
  return result.rows.map((row) => ({
    runId: row.run_id,
    projectId: row.project_id,
    code: row.code,
    detail: row.detail,
    attempts: row.attempts,
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
  }));
}

/** Exposed so a caller can check a recorded code without re-typing the list. */
export function isClaimRejectionCode(value: string): value is ClaimRejectionCode {
  return REJECTION_SET.has(value);
}

export function isClaimMissReason(value: string): value is ClaimMissReason {
  return MISS_SET.has(value);
}
