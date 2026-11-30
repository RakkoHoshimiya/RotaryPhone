/**
 * 租约过期与运行对账：把「我不知道」变成一个能被别的模块读到的词。
 *
 * ## 这个模块要解决的问题
 *
 * RP-Q03 的租约是**有期限的授权**：一分钟没有人续，那个 owner 就再也不许
 * 写这条 run。但授权失效只说明「它不能再说话」，不说明「容器已经停了」。
 * 容器可能还在跑、还在改工作区、还在花钱。所以过期之后还有一个必须回答的
 * 问题：**这次尝试到底是活着、死了、还是我们看不见？**
 *
 * 这就是对账：由**受信的 supervisor** 给出宿主侧的观察，控制面据此把这次
 * 尝试结账——要么确认退出（座位归还、run 记 `lost`、工单回到 `blocked`），
 * 要么保持 `held`（座位继续占着，谁也不能拿它派活）。
 *
 * ## 四条规则
 *
 * 1. **到期不还座位，只让旧 fence 闭嘴。** 撤销租约会让 `run_leases` 里那条
 *    `active` 行消失，而容量统计（RP-Q02 的 `countActiveLeases`）数的正是
 *    `active` 行。撤销之后座位会「自己空出来」，下一张工单就会和一只幽灵
 *    容器共用同一台机器。所以这里**不撤销**：租约留在 `active` 上，只是窗口
 *    已过、`requireLease` 一律报 `expired`；座位照着原样占着，直到有证据。
 *    051 的注释把这件事写死了：「租约过期不会自动释放名额，转 lost 是
 *    RP-Q06 的职责」。
 *
 * 2. **结账的证据只认 supervisor 的观察。** `runner-reported` 是那个已经
 *    死掉的 worker 最后说的话——它恰恰是最不可信的那一句。所以结账路径只收
 *    `native-oci-exit` / `supervisor-observed`，其余一律 403 并指回 RP-Q12
 *    的活体通道。
 *
 * 3. **身份是 job 标签 + fence + worker，不是进程号。** 忙机器上进程号几秒
 *    就会被复用。第一次报上来的 `jobId` 成为这条尝试的锚点（也可以直接用
 *    `jobIdForAttempt` 算出的规范值），之后每一份证明都必须对得上；fence 必须
 *    是被过期掉的那一张；worker 若给出就必须与租约上的一致。
 *
 * 4. **结过一次账的尝试不再改判。** 同一 `(run, attempt)` 出了 `released`，
 *    后面再来的 `held` 只返回既成事实，不把 run 拖回 `held`、不把工单拖回
 *    `running`。重复证明只加 `attempts` 计数。
 *
 * ## 本模块不做的事
 *
 * - 不推进新的尝试：过期之后要不要再来一次是 RP-Q07 的决定。
 * - 不取消：`markExpired` 只标记，不改工单的意图（RP-Q05 的领地）。
 * - 不相信进程号，也不去杀进程：那是 RP-G05 看门狗的活。
 */

import type { Pool, PoolClient } from "pg";
import { ApiError, apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import { WORK_ORDER_READ_PERMISSION } from "../work-orders/draft.ts";
import {
  assertTransition,
  IllegalTransitionError,
  type WorkOrderState,
} from "@rotaryphone/domain";
import {
  DEFINITIVE_SOURCES,
  EXIT_SOURCES,
  EXIT_STATUSES,
  type ExitSource,
  type ExitStatus,
} from "./stop-confirmation.ts";

/** 发起扫描的是协调进程；上报观察的是 runner 宿主上的 supervisor。 */
export const RECONCILE_SWEEPER_KIND = "coordinator";
export const RECONCILE_REPORTER_KIND = "runner";

/** 座位还占着的 run 状态。别的状态要么还没起，要么已经结过账。 */
export const SLOT_HOLDING_RUN_STATES: ReadonlySet<string> = new Set([
  "claimed",
  "running",
  "stopping",
]);

/** 对账的两个结论。`held` 占着座位，`released` 归还座位。 */
export const RECONCILE_DECISIONS = ["held", "released"] as const;
export type ReconcileDecision = (typeof RECONCILE_DECISIONS)[number];

/**
 * 结论的理由。`held` 三个、`released` 一个，与迁移 073 的
 * `run_reconciliations_reason_matches_decision` 一一对应。
 */
export const RECONCILE_REASONS = [
  "lease-expired",
  "state-unknown",
  "not-yet-exited",
  "exit-confirmed",
] as const;
export type ReconcileReason = (typeof RECONCILE_REASONS)[number];

/** 会被拒绝、并且不改动任何状态的对账请求。 */
export const RECONCILE_REFUSALS = [
  "never-claimed",
  "run-terminal",
  "untrusted-source",
  "fence-mismatch",
  "worker-mismatch",
  "job-mismatch",
  "lease-still-live",
] as const;
export type ReconcileRefusal = (typeof RECONCILE_REFUSALS)[number];

/** 一条 run 被对账（无论结论）时写进时间线的事件。 */
export const RUN_RECONCILED_EVENT = "run.reconciled" as const;

/** 扫描一次最多处理多少条到期租约；剩下的下一轮再来。 */
export const DEFAULT_SWEEP_LIMIT = 100;
export const MAX_SWEEP_LIMIT = 500;

/** 读账本的分页。 */
export const DEFAULT_RECONCILE_PAGE_SIZE = 20;
export const MAX_RECONCILE_PAGE_SIZE = 100;

export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_CONTAINER_ID_LENGTH = 128;
export const MAX_JOB_ID_LENGTH = 64;

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FENCE_PATTERN = /^[0-9]{1,32}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 规范 job 标签：由 run 与 attempt 决定，稳定、可重算、不含时间与随机数。
 *
 * `job.<run 前 16 位十六进制>.<attempt>`——形状满足 oci.ts 的
 * `JOB_ID_PATTERN`，也满足容器名 `rotaryphone-job-<jobId>` 的长度上限。
 */
export function jobIdForAttempt(runId: string, attempt: number): string {
  const hex = runId.replace(/-/g, "").toLowerCase().slice(0, 16);
  return `job.${hex}.${attempt}`;
}

/** 只有带来源的宿主观察能结账；runner 的自述不行。 */
export function isTrustedProofSource(source: string): boolean {
  return (DEFINITIVE_SOURCES as readonly string[]).includes(source);
}

export interface SupervisorProof {
  /** 容器的稳定标签。必须是这条尝试的锚点，或首次上报的那个。 */
  jobId: string;
  /** 原生 inspect 报的状态，照抄。 */
  status: ExitStatus | string;
  /** 原生退出码。`exited` 却没有退出码时无法结账，转 `held`。 */
  exitCode: number | null;
  source: ExitSource | string;
  /** 被过期掉的那张租约签发的 fence。 */
  fence: string | number;
  /** 上报观察的 worker。给出就必须与租约上的一致。 */
  workerId?: string;
  containerId?: string | null;
  /** 宿主观察到的时刻；省略时用 `now`。 */
  observedAt?: string;
  /** 看门狗曾怀疑过 PID 被复用——只记录，不参与判定。 */
  pidSuspected?: boolean;
}

export interface ReconciliationRecord {
  id: string;
  projectId: string;
  runId: string;
  workOrderId: string;
  attempt: number;
  fence: string | null;
  workerId: string | null;
  decision: ReconcileDecision;
  reason: ReconcileReason;
  previousRunState: string;
  nextRunState: string;
  previousOrderState: WorkOrderState;
  nextOrderState: WorkOrderState;
  /** 这次决定是否真的把座位还了回去。重放恒为 false。 */
  leaseReleased: boolean;
  proofId: string | null;
  proofKey: string | null;
  jobId: string | null;
  containerId: string | null;
  observedAt: string;
  recordedBy: string;
  /** 同一份决定被重复上报的次数（含本次）。 */
  attempts: number;
  recordedAt: string;
}

/** 扫描结果：这一轮看见了什么、改了什么、跳过了什么。 */
export interface ExpireSweep {
  observedAt: string;
  /** 到期且仍在占座、被扫到的租约数。 */
  scanned: number;
  /** 第一次被标成 `held` 的 run。 */
  held: readonly ReconciliationRecord[];
  /** 早就标过、这一轮只是把计数加一的。 */
  replayed: readonly ReconciliationRecord[];
  /** run 在这期间已经被别人结账或推进了，跳过。 */
  skipped: readonly string[];
}

export interface ReconcileOutcome {
  reconciliation: ReconciliationRecord;
  /** true 表示这次调用只回放了既成结论，没有改动任何状态。 */
  replayed: boolean;
  runStateBefore: string;
  runStateAfter: string;
  orderStateBefore: WorkOrderState;
  orderStateAfter: WorkOrderState;
}

export interface ReconcileDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  newId?: () => string;
  now?: () => Date;
}

export interface SweepOptions {
  limit?: number;
}

export interface HeldRun {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number | null;
  fence: string | null;
  workerId: string | null;
  leaseUntil: string | null;
  runState: string;
  orderState: WorkOrderState;
  reconcileState: string | null;
  reconciledAt: string | null;
}

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
  reconcile_state: string | null;
}

interface OrderRow {
  id: string;
  state: WorkOrderState;
  mode: string;
  version: number;
}

interface LeaseRow {
  id: string;
  attempt: number;
  fence: string;
  worker_id: string;
  state: string;
  lease_until: Date;
}

interface ExpiredRow {
  lease_id: string;
  run_id: string;
  project_id: string;
  work_order_id: string;
  attempt: number;
  fence: string;
  worker_id: string;
  lease_until: Date;
  run_state: string;
}

interface ReconcileRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  fence: string | null;
  worker_id: string | null;
  decision: string;
  reason: string;
  previous_run_state: string;
  next_run_state: string;
  previous_order_state: string;
  next_order_state: string;
  lease_released: boolean;
  proof_id: string | null;
  proof_key: string | null;
  job_id: string | null;
  container_id: string | null;
  observed_at: Date;
  recorded_by: string;
  attempts: number;
  recorded_at: Date;
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertJobId(raw: unknown): string {
  if (typeof raw !== "string" || !JOB_ID_PATTERN.test(raw)) {
    throw apiError.validation(
      `jobId 必须是 1 到 ${MAX_JOB_ID_LENGTH} 个字母、数字、点、下划线或连字符，且以字母或数字开头`,
      { field: "jobId" },
    );
  }
  return raw;
}

function assertStatus(raw: unknown): ExitStatus {
  if (typeof raw !== "string" || !(EXIT_STATUSES as readonly string[]).includes(raw)) {
    throw apiError.validation(`status 必须是 ${EXIT_STATUSES.join("、")} 之一`, {
      field: "status",
      allowed: [...EXIT_STATUSES],
    });
  }
  return raw as ExitStatus;
}

function assertSource(raw: unknown): ExitSource {
  if (typeof raw !== "string" || !(EXIT_SOURCES as readonly string[]).includes(raw)) {
    throw apiError.validation(`source 必须是 ${EXIT_SOURCES.join("、")} 之一`, {
      field: "source",
      allowed: [...EXIT_SOURCES],
    });
  }
  return raw as ExitSource;
}

function assertExitCode(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 255) {
    throw apiError.validation("exitCode 必须是 0 到 255 之间的整数，或留空", { field: "exitCode" });
  }
  return raw;
}

function assertWorkerId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("workerId 必须是字符串", { field: "workerId" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_WORKER_ID_LENGTH) {
    throw apiError.validation(`workerId 不能超过 ${MAX_WORKER_ID_LENGTH} 个字符`, {
      field: "workerId",
    });
  }
  return trimmed;
}

function assertFence(raw: unknown): string {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw apiError.validation("fence 必须是正整数", { field: "fence" });
    }
    return String(raw);
  }
  if (typeof raw === "string" && FENCE_PATTERN.test(raw)) {
    // 去掉前导零，让 "007" 与 "7" 是同一张 fence。
    const value = BigInt(raw);
    if (value <= 0n) {
      throw apiError.validation("fence 必须是正整数", { field: "fence" });
    }
    return String(value);
  }
  throw apiError.validation("fence 必须是正整数或它的字符串形式", { field: "fence" });
}

function assertContainerId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("containerId 必须是字符串", { field: "containerId" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_CONTAINER_ID_LENGTH) {
    throw apiError.validation(`containerId 不能超过 ${MAX_CONTAINER_ID_LENGTH} 个字符`, {
      field: "containerId",
    });
  }
  return trimmed;
}

function asDate(raw: string | undefined, fallback: Date, field: string): Date {
  if (raw === undefined) return fallback;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation(`${field} 不是有效的时间点`, { field });
  }
  return parsed;
}

function transitionOrExplain(
  from: WorkOrderState,
  event: "block" | "mark_unknown",
  mode: string,
  workOrderId: string,
): WorkOrderState {
  try {
    return assertTransition({
      from,
      event,
      mode: mode === "manual" ? "manual" : "agent",
      actorKind: "system",
    }).next;
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw apiError.internal(
        `工单 ${workOrderId} 无法从 ${from} 因 ${event} 转入 ${error.reason}`,
      );
    }
    throw error;
  }
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

const RECONCILE_COLUMNS = `id, project_id, run_id, work_order_id, attempt, fence::text AS fence,
       worker_id, decision, reason, previous_run_state, next_run_state,
       previous_order_state, next_order_state, lease_released, proof_id,
       proof_key, job_id, container_id, observed_at, recorded_by, attempts, recorded_at`;

function toRecord(row: ReconcileRow): ReconciliationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    fence: row.fence,
    workerId: row.worker_id,
    decision: row.decision as ReconcileDecision,
    reason: row.reason as ReconcileReason,
    previousRunState: row.previous_run_state,
    nextRunState: row.next_run_state,
    previousOrderState: row.previous_order_state as WorkOrderState,
    nextOrderState: row.next_order_state as WorkOrderState,
    leaseReleased: row.lease_released,
    proofId: row.proof_id,
    proofKey: row.proof_key,
    jobId: row.job_id,
    containerId: row.container_id,
    observedAt: row.observed_at.toISOString(),
    recordedBy: row.recorded_by,
    attempts: row.attempts,
    recordedAt: row.recorded_at.toISOString(),
  };
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    `SELECT id, state, mode, version
       FROM work_orders
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, state, reconcile_state
       FROM runs
      WHERE id = $1
      FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockCapacity(client: PoolClient): Promise<void> {
  // 锁序的第一格。对账要动座位，就必须和派工排在同一把锁后面，
  // 否则「刚算完还有空位」和「刚把一个座位还回去」会互相踩。
  await client.query("SELECT max_runs FROM runner_capacity WHERE id = true FOR UPDATE");
}

async function readLatestLease(client: PoolClient, runId: string): Promise<LeaseRow | null> {
  const result = await client.query<LeaseRow>(
    `SELECT id, attempt, fence::text AS fence, worker_id, state, lease_until
       FROM run_leases
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1
      FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/** 已经结过的账（同一尝试的 released 行）。 */
async function readReleased(
  reader: Reader,
  runId: string,
  attempt: number,
): Promise<ReconcileRow | null> {
  const result = await reader.query<ReconcileRow>(
    `SELECT ${RECONCILE_COLUMNS}
       FROM run_reconciliations
      WHERE run_id = $1 AND attempt = $2 AND decision = 'released'
      LIMIT 1`,
    [runId, attempt],
  );
  return result.rows[0] ?? null;
}

/** 同一结论已经记过吗？重放只加计数。 */
async function bumpReconciliation(
  client: PoolClient,
  runId: string,
  attempt: number,
  decision: ReconcileDecision,
  reason: ReconcileReason,
): Promise<ReconcileRow | null> {
  const result = await client.query<ReconcileRow>(
    `UPDATE run_reconciliations
        SET attempts = attempts + 1
      WHERE run_id = $1 AND attempt = $2 AND decision = $3 AND reason = $4
      RETURNING ${RECONCILE_COLUMNS}`,
    [runId, attempt, decision, reason],
  );
  return result.rows[0] ?? null;
}

/**
 * 这条尝试已经认下的 job 标签。
 *
 * 空集合是有意义的：说明还没有人报告过这只容器，**下一条上报就此成为锚点**。
 * 这不是漏洞而是必然——标签是 supervisor 起的，控制面无法凭空算出它，只能
 * 记下第一次的值然后要求之后每一次都对得上。`jobIdForAttempt` 给的是规范
 * 形状，供 runner 侧自觉采用；控制面不拿它去驳回首报。
 */
export async function jobAnchors(
  reader: Reader,
  runId: string,
  attempt: number,
): Promise<ReadonlySet<string>> {
  const anchors = new Set<string>();
  const fromProofs = await reader.query<{ job_id: string }>(
    "SELECT job_id FROM run_exit_proofs WHERE run_id = $1 AND attempt = $2",
    [runId, attempt],
  );
  for (const row of fromProofs.rows) anchors.add(row.job_id);
  const fromLedger = await reader.query<{ job_id: string | null }>(
    "SELECT job_id FROM run_reconciliations WHERE run_id = $1 AND attempt = $2",
    [runId, attempt],
  );
  for (const row of fromLedger.rows) {
    if (row.job_id !== null) anchors.add(row.job_id);
  }
  return anchors;
}

/** 已经释放过座位的尝试——不管后来发生什么都只回放它。 */
async function readSettledRelease(
  reader: Reader,
  runId: string,
): Promise<ReconcileRow | null> {
  const result = await reader.query<ReconcileRow>(
    `SELECT ${RECONCILE_COLUMNS}
       FROM run_reconciliations
      WHERE run_id = $1 AND decision = 'released'
      ORDER BY recorded_at ASC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/**
 * 该被扫描的租约：窗口已过，run 还占着座位。
 *
 * 只看 `active`——被撤销或释放过的租约早就有人做过决定了。
 */
export async function expiredLeases(
  reader: Reader,
  now: Date,
  limit: number = DEFAULT_SWEEP_LIMIT,
): Promise<readonly ExpiredRow[]> {
  const result = await reader.query<ExpiredRow>(
    `SELECT l.id        AS lease_id,
            l.run_id,
            l.project_id,
            r.work_order_id,
            l.attempt,
            l.fence::text AS fence,
            l.worker_id,
            l.lease_until,
            r.state     AS run_state
       FROM run_leases l
       JOIN runs r ON r.id = l.run_id AND r.project_id = l.project_id
      WHERE l.state = 'active'
        AND l.lease_until <= $1
        AND r.state IN ('claimed', 'running', 'stopping')
      ORDER BY l.lease_until ASC
      LIMIT $2`,
    [now, limit],
  );
  return result.rows;
}

/** 座位还占着、却已经没有活着的 owner——运营最常问的那个清单。 */
export async function listHeldRuns(
  reader: Reader,
  options: { projectId?: string; limit?: number } = {},
): Promise<readonly HeldRun[]> {
  const limit = clampLimit(options.limit);
  const values: unknown[] = [];
  let where = "r.state IN ('claimed', 'running', 'stopping')";
  if (options.projectId !== undefined) {
    values.push(options.projectId);
    where += ` AND r.project_id = $${values.length}`;
  }
  values.push(limit);
  const result = await reader.query<{
    run_id: string;
    project_id: string;
    work_order_id: string;
    attempt: number | null;
    fence: string | null;
    worker_id: string | null;
    lease_until: Date | null;
    run_state: string;
    order_state: string;
    reconcile_state: string | null;
    reconciled_at: Date | null;
  }>(
    `SELECT r.id            AS run_id,
            r.project_id,
            r.work_order_id,
            l.attempt,
            l.fence::text   AS fence,
            l.worker_id,
            l.lease_until,
            r.state         AS run_state,
            o.state         AS order_state,
            r.reconcile_state,
            r.reconciled_at
       FROM runs r
       JOIN work_orders o ON o.project_id = r.project_id AND o.id = r.work_order_id
       LEFT JOIN LATERAL (
            SELECT attempt, fence, worker_id, lease_until
              FROM run_leases
             WHERE run_id = r.id
             ORDER BY attempt DESC
             LIMIT 1
       ) l ON true
      WHERE ${where}
        AND (r.reconcile_state = 'held' OR l.lease_until <= now())
      ORDER BY l.lease_until ASC NULLS FIRST
      LIMIT $${values.length}`,
    values,
  );
  return result.rows.map((row) => ({
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    fence: row.fence,
    workerId: row.worker_id,
    leaseUntil: row.lease_until === null ? null : row.lease_until.toISOString(),
    runState: row.run_state,
    orderState: row.order_state as WorkOrderState,
    reconcileState: row.reconcile_state,
    reconciledAt: row.reconciled_at === null ? null : row.reconciled_at.toISOString(),
  }));
}

/**
 * 座位占用统计：活动租约数 + 已标记 held 但还没有证据的 run 数。
 *
 * 正常情况下第二项与第一项是同一批 run（held 的租约仍然是 `active`）；
 * 分开算是因为「租约被别的路径撤销过、但 run 还挂着 held」这种交叉情况
 * 迟早会出现，而那时候少算一个座位就等于多派一张工单。
 */
export async function occupiedSlots(
  reader: Reader,
  instanceId: string | null = null,
): Promise<number> {
  const result =
    instanceId === null
      ? await reader.query<{ n: string }>(
          `SELECT (
             (SELECT count(*) FROM run_leases WHERE state = 'active')
             + (SELECT count(*) FROM runs r
                 WHERE r.reconcile_state = 'held'
                   AND NOT EXISTS (
                     SELECT 1 FROM run_leases a WHERE a.run_id = r.id AND a.state = 'active'
                   ))
           )::text AS n`,
        )
      : await reader.query<{ n: string }>(
          `SELECT (
             (SELECT count(*) FROM run_leases WHERE state = 'active' AND instance_id = $1)
             + (SELECT count(*) FROM runs r
                 WHERE r.reconcile_state = 'held'
                   AND r.instance_id = $1
                   AND NOT EXISTS (
                     SELECT 1 FROM run_leases a WHERE a.run_id = r.id AND a.state = 'active'
                   ))
           )::text AS n`,
          [instanceId],
        );
  return Number(result.rows[0]?.n ?? "0");
}

/** 这条 run 的对账历史（含重放计数），最新的在前。 */
export async function listReconciliations(
  deps: ReconcileDeps,
  principal: Principal,
  runId: string,
): Promise<readonly ReconciliationRecord[]> {
  const id = assertUuid(runId, "runId");
  const run = await deps.pool.query<{ project_id: string }>(
    "SELECT project_id FROM runs WHERE id = $1",
    [id],
  );
  const projectId = run.rows[0]?.project_id;
  if (projectId === undefined) throw apiError.notFound("运行不存在");
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const result = await deps.pool.query<ReconcileRow>(
    `SELECT ${RECONCILE_COLUMNS}
       FROM run_reconciliations
      WHERE run_id = $1
      ORDER BY recorded_at DESC, attempt DESC`,
    [id],
  );
  return result.rows.map(toRecord);
}

/** 一条 run 最近一次对账结论；没有就返回 null。 */
export async function readReconciliation(
  reader: Reader,
  runId: string,
): Promise<ReconciliationRecord | null> {
  const result = await reader.query<ReconcileRow>(
    `SELECT ${RECONCILE_COLUMNS}
       FROM run_reconciliations
      WHERE run_id = $1
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [runId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toRecord(row);
}

/** 这条 run 是不是正被 `held` 占着，因而不能再派活。 */
export async function runIsHeld(reader: Reader, runId: string): Promise<boolean> {
  const result = await reader.query<{ held: boolean }>(
    "SELECT (reconcile_state = 'held') AS held FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0]?.held === true;
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_SWEEP_LIMIT;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_SWEEP_LIMIT) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_SWEEP_LIMIT} 之间的整数`, { field: "limit" });
  }
  return raw;
}

/* ================================================================== */
/* 扫描到期租约                                                        */
/* ================================================================== */

/**
 * 扫一遍到期租约，把还占着座位的 run 标成 `held`。
 *
 * **不撤销租约、不还座位、不动工单。** 它只回答一个问题：「这台机器上还
 * 有一张没结账的活」。答案写进 `runs.reconcile_state`，因为容量统计、派工
 * 和看板都要读它，而不该让它们各自去 join 账本再自己推。
 *
 * 第二次调用同一批租约只把账本里的 `attempts` 加一——扫描是周期性的，
 * 「看见同一件事」不该写成第二件事。
 */
export async function markExpired(
  deps: ReconcileDeps,
  principal: Principal,
  options: SweepOptions & { now?: Date } = {},
): Promise<ExpireSweep> {
  if (principal.kind !== RECONCILE_SWEEPER_KIND) {
    throw apiError.forbidden("只有协调进程可以扫描过期租约；人和 runner 都不该替它做这个决定");
  }
  const limit = clampLimit(options.limit);
  const now = options.now ?? (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  const due = await expiredLeases(deps.pool, now, limit);
  const held: ReconciliationRecord[] = [];
  const replayed: ReconciliationRecord[] = [];
  const skipped: string[] = [];

  for (const target of due) {
    const outcome = await withTransaction(deps.pool, async (client) => {
      await lockCapacity(client);

      const run = await lockRun(client, target.run_id);
      if (run === null) return { kind: "skipped" as const };
      await lockProject(client, run.project_id);

      const order = await lockOrder(client, run.project_id, run.work_order_id);
      if (order === null) throw apiError.internal("运行指向的工单不存在；数据不一致");

      const lease = await readLatestLease(client, target.run_id);
      if (lease === null || lease.state !== "active" || lease.id !== target.lease_id) {
        // 这期间有人（confirmStop、另一次扫描）动过它。交给下一轮。
        return { kind: "skipped" as const };
      }
      if (lease.lease_until.getTime() > now.getTime()) {
        return { kind: "skipped" as const };
      }
      if (!SLOT_HOLDING_RUN_STATES.has(run.state)) {
        return { kind: "skipped" as const };
      }

      const bumped = await bumpReconciliation(
        client,
        run.id,
        lease.attempt,
        "held",
        "lease-expired",
      );
      if (bumped !== null) {
        return { kind: "replayed" as const, record: toRecord(bumped) };
      }

      const id = newId();
      const inserted = await client.query<ReconcileRow>(
        `INSERT INTO run_reconciliations (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id,
           decision, reason,
           previous_run_state, next_run_state,
           previous_order_state, next_order_state,
           lease_released, observed_at, recorded_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           'held', 'lease-expired',
           $8, $8,
           $9, $9,
           false, $10, $11
         )
         RETURNING ${RECONCILE_COLUMNS}`,
        [
          id,
          run.project_id,
          run.id,
          run.work_order_id,
          lease.attempt,
          lease.fence,
          lease.worker_id,
          run.state,
          order.state,
          now,
          principal.id,
        ],
      );

      await client.query(
        "UPDATE runs SET reconcile_state = 'held', reconciled_at = $2 WHERE id = $1",
        [run.id, now],
      );

      await appendProjectEvent(client, {
        projectId: run.project_id,
        type: RUN_RECONCILED_EVENT,
        resourceId: run.id,
        version: order.version,
        summary: {
          runId: run.id,
          workOrderId: run.work_order_id,
          attempt: lease.attempt,
          decision: "held",
          reason: "lease-expired",
          leaseReleased: false,
          runState: run.state,
          workOrderState: order.state,
        },
      });

      const row = inserted.rows[0];
      if (row === undefined) throw apiError.internal("刚写入的对账记录无法读回");
      return { kind: "held" as const, record: toRecord(row) };
    });

    if (outcome.kind === "held") held.push(outcome.record);
    else if (outcome.kind === "replayed") replayed.push(outcome.record);
    else skipped.push(target.run_id);
  }

  return {
    observedAt: now.toISOString(),
    scanned: due.length,
    held,
    replayed,
    skipped,
  };
}

/* ================================================================== */
/* 上报对账结论                                                        */
/* ================================================================== */

/**
 * supervisor 报上来的一份观察，落成一次对账决定。
 *
 * 三条判定顺序（顺序本身就是语义）：
 *
 * 1. `exited` + 有退出码 → `released`：座位归还、run 记 `lost`、工单转 `blocked`。
 * 2. 其余一切（`running` / `created` / `unknown` / `exited` 但没退出码）→ `held`。
 *    「大概停了」不能拿去卖座位。
 * 3. 已经 `released` 过的尝试，再来什么都只回放，不改判。
 */
export async function reportReconciled(
  deps: ReconcileDeps,
  principal: Principal,
  runId: string,
  proof: SupervisorProof,
): Promise<ReconcileOutcome> {
  if (principal.kind !== RECONCILE_REPORTER_KIND) {
    throw apiError.forbidden("只有 runner 宿主上的 supervisor 能上报对账观察");
  }

  const id = assertUuid(runId, "runId");
  const jobId = assertJobId(proof.jobId);
  const status = assertStatus(proof.status);
  const source = assertSource(proof.source);
  const exitCode = assertExitCode(proof.exitCode);
  const workerId = assertWorkerId(proof.workerId);
  const fence = assertFence(proof.fence);
  const containerId = assertContainerId(proof.containerId);

  if (!isTrustedProofSource(source)) {
    throw new ApiError(
      "FORBIDDEN",
      `只有宿主侧的观察（${DEFINITIVE_SOURCES.join("、")}）能结账；runner 的自述请走 RP-Q12 的证明通道`,
      { runId: id, source, reason: "untrusted-source" satisfies ReconcileRefusal },
    );
  }

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const observedAt = asDate(proof.observedAt, now, "observedAt");
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  const decided: ReconcileDecision =
    status === "exited" && exitCode !== null ? "released" : "held";
  const reason: ReconcileReason =
    decided === "released"
      ? "exit-confirmed"
      : status === "running" || status === "created"
        ? "not-yet-exited"
        : "state-unknown";

  // 指纹只覆盖「这份证据说了什么」，不含 observedAt：重传时 supervisor 会
  // 重新看一眼容器，观察时刻自然往后挪。算进去会把每次重传都判成新证据。
  const proofKey = hashRequest(
    canonicalJson({ runId: id, jobId, status, exitCode, source, containerId }),
  );

  return withTransaction(deps.pool, async (client) => {
    await lockCapacity(client);

    const run = await lockRun(client, id);
    if (run === null) throw apiError.notFound("运行不存在");
    await lockProject(client, run.project_id);

    const order = await lockOrder(client, run.project_id, run.work_order_id);
    if (order === null) throw apiError.internal("运行指向的工单不存在；数据不一致");

    // 结过一次账就永远结账：后面来的任何观察都只是回放。
    // 这条判断必须排在「终态」之前——`released` 会把 run 推到 `lost`，
    // 那是终态；先查终态的话，重放会被当成「已经结过账了，别来烦我」，
    // 而工单里要的是「重复证明不重开」。两句话说的是同一件事，但回放要
    // 能拿到原始结论，不能变成一个错误。
    const settledAny = await readSettledRelease(client, run.id);
    if (settledAny !== null) {
      const bumped = await bumpReconciliation(
        client,
        run.id,
        settledAny.attempt,
        settledAny.decision as ReconcileDecision,
        settledAny.reason as ReconcileReason,
      );
      return {
        reconciliation: toRecord(bumped ?? settledAny),
        replayed: true,
        runStateBefore: run.state,
        runStateAfter: run.state,
        orderStateBefore: order.state,
        orderStateAfter: order.state,
      };
    }

    if (!SLOT_HOLDING_RUN_STATES.has(run.state)) {
      throw new ApiError("CONFLICT", `这条运行已经处于 ${run.state}，不需要对账`, {
        runId: id,
        state: run.state,
        reason: "run-terminal" satisfies ReconcileRefusal,
      });
    }

    const lease = await readLatestLease(client, run.id);
    if (lease === null) {
      throw new ApiError("CONFLICT", "这条运行从未被领取过，没有容器需要对账", {
        runId: id,
        reason: "never-claimed" satisfies ReconcileRefusal,
      });
    }

    if (lease.fence !== fence) {
      throw new ApiError(
        "CONFLICT",
        `这条运行当前的有效 fence 是第 ${lease.attempt} 次尝试签发的，与你上报的不一致`,
        { runId: id, attempt: lease.attempt, reason: "fence-mismatch" satisfies ReconcileRefusal },
      );
    }

    if (workerId !== null && lease.worker_id !== workerId) {
      throw new ApiError(
        "CONFLICT",
        "上报者不是这条运行的领取方；换一个 worker 来认领同一只容器不算证据",
        { runId: id, attempt: lease.attempt, reason: "worker-mismatch" satisfies ReconcileRefusal },
      );
    }

    // 空集合说明还没有人报告过这只容器——这一条就是锚点。控制面算不出
    // supervisor 起的标签，所以只能「先记下，之后要求一致」。
    const anchors = await jobAnchors(client, run.id, lease.attempt);
    if (anchors.size > 0 && !anchors.has(jobId)) {
      throw new ApiError(
        "CONFLICT",
        `job 标签 ${jobId} 不属于这条运行的第 ${lease.attempt} 次尝试；证明和 run 对不上`,
        {
          runId: id,
          attempt: lease.attempt,
          expected: [...anchors],
          reason: "job-mismatch" satisfies ReconcileRefusal,
        },
      );
    }

    // 窗口还没过、也没有被标成 held：这条 run 的 owner 现在还能说话，对账
    // 轮不到它。让调用方走 RP-Q12 的活体通道，别在这里抢跑。
    const leaseLive = lease.lease_until.getTime() > now.getTime();
    if (leaseLive && run.reconcile_state !== "held") {
      throw new ApiError(
        "CONFLICT",
        "这张租约还在有效期内；有活着的 owner 时应当由它自己上报退出证明",
        { runId: id, attempt: lease.attempt, leaseUntil: lease.lease_until.toISOString(), reason: "lease-still-live" satisfies ReconcileRefusal },
      );
    }

    const bumped = await bumpReconciliation(client, run.id, lease.attempt, decided, reason);
    if (bumped !== null) {
      return {
        reconciliation: toRecord(bumped),
        replayed: true,
        runStateBefore: run.state,
        runStateAfter: run.state,
        orderStateBefore: order.state,
        orderStateAfter: order.state,
      };
    }

    let leaseReleased = false;
    let runStateAfter = run.state;
    let orderStateAfter = order.state;

    if (decided === "released") {
      // 「工单现在挂的是哪条 run」这一问必须发生在改 run 之前：先把 run
      // 推到 lost，再问同一句话就永远查不到它自己了，`ownsOrder` 恒为 false，
      // 工单会一直显示「在跑」。RP-Q12 在 `readCurrentRunId` 上踩过同一个坑。
      const current = await client.query<{ id: string | null }>(
        `SELECT id FROM runs
          WHERE project_id = $1 AND work_order_id = $2
            AND state IN ('queued','claimed','running','stopping')
          ORDER BY queue_seq DESC
          LIMIT 1`,
        [run.project_id, run.work_order_id],
      );
      const ownsOrder = current.rows[0]?.id === run.id;

      const closed = await client.query(
        `UPDATE run_leases
            SET state = 'released', closed_at = $2
          WHERE id = $1 AND state = 'active'`,
        [lease.id, now],
      );
      leaseReleased = (closed.rowCount ?? 0) > 0;

      runStateAfter = "lost";
      await client.query(
        `UPDATE runs
            SET state = 'lost',
                reconcile_state = 'lost',
                reconciled_at = $2,
                stopped_at = COALESCE(stopped_at, $2),
                exit_observed_at = $3
          WHERE id = $1`,
        [run.id, now, observedAt],
      );

      if (ownsOrder && order.state !== "blocked") {
        const event = order.state === "canceling" ? "mark_unknown" : "block";
        orderStateAfter = transitionOrExplain(order.state, event, order.mode, order.id);
        await client.query(
          `UPDATE work_orders
              SET state = $3, version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2`,
          [run.project_id, order.id, orderStateAfter],
        );
      }
    } else {
      await client.query(
        "UPDATE runs SET reconcile_state = 'held', reconciled_at = $2 WHERE id = $1",
        [run.id, now],
      );
    }

    const inserted = await client.query<ReconcileRow>(
      `INSERT INTO run_reconciliations (
         id, project_id, run_id, work_order_id, attempt, fence, worker_id,
         decision, reason,
         previous_run_state, next_run_state,
         previous_order_state, next_order_state,
         lease_released, proof_key, job_id, container_id,
         observed_at, recorded_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9,
         $10, $11,
         $12, $13,
         $14, $15, $16, $17,
         $18, $19
       )
       RETURNING ${RECONCILE_COLUMNS}`,
      [
        newId(),
        run.project_id,
        run.id,
        run.work_order_id,
        lease.attempt,
        lease.fence,
        lease.worker_id,
        decided,
        reason,
        run.state,
        runStateAfter,
        order.state,
        orderStateAfter,
        leaseReleased,
        proofKey,
        jobId,
        containerId,
        observedAt,
        principal.id,
      ],
    );

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_RECONCILED_EVENT,
      resourceId: run.id,
      version: orderStateAfter === order.state ? order.version : order.version + 1,
      summary: {
        runId: run.id,
        workOrderId: run.work_order_id,
        attempt: lease.attempt,
        decision: decided,
        reason,
        jobId,
        status,
        exitCode,
        leaseReleased,
        runState: runStateAfter,
        workOrderState: orderStateAfter,
      },
    });

    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("刚写入的对账记录无法读回");
    return {
      reconciliation: toRecord(row),
      replayed: false,
      runStateBefore: run.state,
      runStateAfter,
      orderStateBefore: order.state,
      orderStateAfter,
    };
  });
}

/** 一次扫描 + 把每条 held 的当前结论读回来，方便调度循环调用。 */
export async function sweepExpired(
  deps: ReconcileDeps,
  principal: Principal,
  options: SweepOptions & { now?: Date } = {},
): Promise<ExpireSweep> {
  return markExpired(deps, principal, options);
}
