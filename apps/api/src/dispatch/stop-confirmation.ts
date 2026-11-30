/**
 * 退出证明：唯一能释放运行槽位的入口。
 *
 * ## 这个模块要解决的问题
 *
 * 取消（RP-Q05）写下的是意图，不是结果。控制面说「停」之后，容器还在跑，
 * 槽位因此必须继续占着——否则下一张工单会和一只幽灵容器抢同一台机器。
 * 真正让座位空出来的是**退出证明**：宿主/受信 supervisor 给出的原生退出
 * 状态与退出码。
 *
 * 所以这里的判定不是「运行被取消了没有」，而是「它到底退出了没有，以及
 * 那个退出是哪一次尝试的」。
 *
 * ## 四条规则
 *
 * 1. **没有退出码就不是证明。** `status='exited'` 但 `exitCode` 为空、
 *    或者证据只来自 Runner 自述，一律记 `held`：状态不动、容量不还。
 *    「大概停了」不是可以拿去卖座位的结论。
 * 2. **一个 attempt 只结一次账。** `(run_id, attempt)` 唯一。runner 会重传
 *    （网络抖动、看门狗与工作进程各报一次），第二次上报只把 `attempts` 加一，
 *    返回第一条记录，不释放第二次槽位。
 * 3. **held 也要落库。** 「退出未知」是「这台机器现在到底在跑什么」的答案，
 *    也是 RP-Q06 对账要读的输入。只写确定的那一半，等于把最需要解释的情况丢掉。
 * 4. **旧运行不能覆盖当前工单。** 证明通过 `run_id` 定位，状态推进却要落在
 *    工单上。一份迟到的、属于旧 run 的证明只能结束它自己；如果工单现在挂着
 *    的是另一条 run，工单状态一个字都不动。
 *
 * ## 本模块不做的事
 *
 * - 不接受人调用：人没有 run，也没有容器的观察点。
 * - 不判断「该不该停」——那是 RP-Q05 的决定，本模块只收结果。
 * - 不扫租约过期（RP-Q06 的 `markExpired`），也不做重新领取。
 * - 不推进 `generation`（重发布才推进代次）。
 */

import type { Pool, PoolClient } from "pg";
import { ApiError, apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { WORK_ORDER_READ_PERMISSION } from "../work-orders/draft.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import { assertTransition, IllegalTransitionError, type WorkOrderState } from "@rotaryphone/domain";

/** 退出证明只对 Runner 开放。 */
export const STOP_REPORTER_KIND = "runner";

/** 原生 inspect 能报的四种状态，照抄，不做推断。 */
export const EXIT_STATUSES = ["exited", "running", "created", "unknown"] as const;
export type ExitStatus = (typeof EXIT_STATUSES)[number];

/**
 * 证据来源。前两种能支撑「已退出」的结论，第三种只是 runner 的自述：
 * 它仍然要被记下来（对账时有用），但不能用来释放槽位。
 */
export const EXIT_SOURCES = [
  "native-oci-exit",
  "supervisor-observed",
  "runner-reported",
] as const;
export type ExitSource = (typeof EXIT_SOURCES)[number];

/** 能支撑 definitive 结论的来源。 */
export const DEFINITIVE_SOURCES: readonly ExitSource[] = ["native-oci-exit", "supervisor-observed"];

export const PROOF_DISPOSITIONS = ["released", "held"] as const;
export type ProofDisposition = (typeof PROOF_DISPOSITIONS)[number];

export const HELD_REASONS = [
  "exit-code-missing",
  "status-not-exited",
  "source-not-definitive",
  "run-already-terminal",
] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

/** 会被拒绝、并且不会改动任何状态的证明形态。 */
export const STOP_REFUSAL_REASONS = [
  "never-claimed",
  "fence-mismatch",
  "proof-conflict",
] as const;
export type StopRefusalReason = (typeof STOP_REFUSAL_REASONS)[number];

export const RUN_STOPPED_EVENT = "run.stopped" as const;

/** 仍在占槽位的 run 状态。 */
const SLOT_HOLDING_RUN_STATES: ReadonlySet<string> = new Set([
  "claimed",
  "running",
  "stopping",
]);

/** 已经账清、不该再动的 run 状态。 */
const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(["finished", "lost", "canceled"]);

/** 工单上还能挂 run 的状态。 */
const ACTIVE_ORDER_STATES: readonly WorkOrderState[] = [
  "queued",
  "running",
  "waiting_input",
  "canceling",
];

export const MAX_JOB_ID_LENGTH = 64;
export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_CONTAINER_ID_LENGTH = 128;
export const MAX_PROOF_REASON_LENGTH = 500;
export const DEFAULT_PROOF_PAGE_SIZE = 20;
export const MAX_PROOF_PAGE_SIZE = 100;

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FENCE_PATTERN = /^[0-9]{1,32}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ExitProofInput {
  /** 容器的稳定标识。同一 attempt 的两次上报必须是同一个。 */
  jobId: string;
  status: ExitStatus | string;
  /** 原生退出码。为 `null` 时证明只能是 `held`。 */
  exitCode: number | null;
  source: ExitSource | string;
  /** 宿主观察到的退出时刻；省略时用 `now`。 */
  observedAt?: string;
  containerId?: string | null;
  /** 报告者的 worker 标识。与领取时写在租约上的那个必须一致。 */
  workerId: string;
  /** 领取时签发的 fence。字符串或正整数都收。 */
  fence: string | number;
}

export interface StopConfirmation {
  proofId: string;
  projectId: string;
  runId: string;
  workOrderId: string;
  attempt: number;
  jobId: string;
  status: ExitStatus;
  exitCode: number | null;
  source: ExitSource;
  disposition: ProofDisposition;
  /** `held` 时说明为什么还不能结账；`released` 时为 null。 */
  reason: HeldReason | null;
  runStateBefore: string;
  runStateAfter: string;
  orderStateBefore: string;
  orderStateAfter: string;
  /** 这次调用是否真的关掉了活动租约。重传恒为 false。 */
  leaseReleased: boolean;
  /** 同一份证明被上报过的次数（含本次）。 */
  attempts: number;
  observedAt: string;
  recordedAt: string;
  /** True when this call returned an earlier settlement rather than adding one. */
  replayed: boolean;
}

export interface ExitProofRecord extends StopConfirmation {
  workerId: string;
  fence: string;
  containerId: string | null;
  proofKey: string;
  recordedBy: string;
}

export interface StopConfirmationDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  newId?: () => string;
  now?: () => Date;
}

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  instance_id: string;
  state: string;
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
}

interface ProofRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  worker_id: string;
  fence: string;
  job_id: string;
  container_id: string | null;
  status: string;
  exit_code: number | null;
  source: string;
  observed_at: Date;
  disposition: string;
  reason: string | null;
  run_state_before: string;
  run_state_after: string;
  order_state_before: string;
  order_state_after: string;
  lease_released: boolean;
  attempts: number;
  proof_key: string;
  recorded_by: string;
  recorded_at: Date;
}

/* ------------------------------------------------------------------ */
/* input                                                               */
/* ------------------------------------------------------------------ */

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
    throw apiError.validation(
      `status 只能是 ${EXIT_STATUSES.join(" / ")}`,
      { field: "status", allowed: [...EXIT_STATUSES] },
    );
  }
  return raw as ExitStatus;
}

function assertSource(raw: unknown): ExitSource {
  if (typeof raw !== "string" || !(EXIT_SOURCES as readonly string[]).includes(raw)) {
    throw apiError.validation(
      `source 只能是 ${EXIT_SOURCES.join(" / ")}`,
      { field: "source", allowed: [...EXIT_SOURCES] },
    );
  }
  return raw as ExitSource;
}

function assertExitCode(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw apiError.validation("exitCode 必须是整数或 null", { field: "exitCode" });
  }
  // 退出码是 POSIX 的低 8 位；超出这个范围的值说明上报方拿错了字段。
  if (raw < 0 || raw > 255) {
    throw apiError.validation("exitCode 必须在 0 到 255 之间", { field: "exitCode" });
  }
  return raw;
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

function assertFence(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (FENCE_PATTERN.test(trimmed)) return trimmed;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  throw apiError.validation("fence 必须是正整数", { field: "fence" });
}

function assertContainerId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("containerId 必须是字符串或 null", { field: "containerId" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_CONTAINER_ID_LENGTH) {
    throw apiError.validation(`containerId 最多 ${MAX_CONTAINER_ID_LENGTH} 个字符`, {
      field: "containerId",
    });
  }
  return trimmed;
}

function assertObservedAt(raw: unknown, fallback: Date): Date {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") {
    throw apiError.validation("observedAt 必须是 ISO 时间戳", { field: "observedAt" });
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation("observedAt 必须是有效的 ISO 时间戳", { field: "observedAt" });
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* decisions                                                           */
/* ------------------------------------------------------------------ */

/**
 * The one place that decides whether a proof settles the account.
 *
 * Kept as a pure function so the rule can be read (and tested) without a
 * database: a proof is definitive only when something outside this system says
 * the container exited *and* with what code.
 */
export function judgeProof(input: {
  status: ExitStatus;
  exitCode: number | null;
  source: ExitSource;
  runState: string;
}): { disposition: ProofDisposition; reason: HeldReason | null } {
  if (TERMINAL_RUN_STATES.has(input.runState)) {
    return { disposition: "held", reason: "run-already-terminal" };
  }
  if (input.status !== "exited") {
    return { disposition: "held", reason: "status-not-exited" };
  }
  if (input.exitCode === null) {
    return { disposition: "held", reason: "exit-code-missing" };
  }
  if (!DEFINITIVE_SOURCES.includes(input.source)) {
    return { disposition: "held", reason: "source-not-definitive" };
  }
  return { disposition: "released", reason: null };
}

/* ------------------------------------------------------------------ */
/* locks and reads                                                     */
/* ------------------------------------------------------------------ */

async function lockCapacity(client: PoolClient): Promise<void> {
  // 释放座位也要排在这把锁后面：领取在「数活动租约」时读的是同一个数，
  // 不锁的话「刚释放 + 刚领取」会在两个事务里都看到旧值。
  await client.query("SELECT max_runs FROM runner_capacity WHERE id = true FOR UPDATE");
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

async function readRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, instance_id, state
       FROM runs
      WHERE id = $1
      FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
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

async function readLatestLease(client: PoolClient, runId: string): Promise<LeaseRow | null> {
  const result = await client.query<LeaseRow>(
    `SELECT id, attempt, fence, worker_id, state
       FROM run_leases
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function readProofForAttempt(
  client: PoolClient,
  runId: string,
  attempt: number,
): Promise<ProofRow | null> {
  const result = await client.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS}
       FROM run_exit_proofs
      WHERE run_id = $1 AND attempt = $2`,
    [runId, attempt],
  );
  return result.rows[0] ?? null;
}

/**
 * The run the work order currently has hanging off it.
 *
 * Used for rule 4: a proof may only move the order when the order is still
 * looking at *this* run. If it already moved on, the proof ends its own run and
 * stops there.
 */
async function readCurrentRunId(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<string | null> {
  const result = await client.query<{ id: string }>(
    `SELECT id
       FROM runs
      WHERE project_id = $1 AND work_order_id = $2
        AND state IN ('queued', 'claimed', 'running', 'stopping')
      ORDER BY queue_seq DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  return result.rows[0]?.id ?? null;
}

/* ------------------------------------------------------------------ */
/* write path                                                          */
/* ------------------------------------------------------------------ */

/**
 * Record the exit of a run and, when the proof is definitive, release its slot.
 *
 * Order of work inside the transaction: capacity, project, order, run. The
 * capacity lock comes first because the slot being freed is counted against it,
 * and every claim (RP-Q02) takes the same lock before counting.
 */
export async function confirmStop(
  deps: StopConfirmationDeps,
  principal: Principal,
  runId: string,
  input: ExitProofInput,
): Promise<StopConfirmation> {
  if (principal.kind !== STOP_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 能上报退出证明；人和协调层都没有容器的观察点");
  }

  const id = assertUuid(runId, "runId");
  const jobId = assertJobId(input.jobId);
  const status = assertStatus(input.status);
  const source = assertSource(input.source);
  const exitCode = assertExitCode(input.exitCode);
  const workerId = assertWorkerId(input.workerId);
  const fence = assertFence(input.fence);
  const containerId = assertContainerId(input.containerId);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const observedAt = assertObservedAt(input.observedAt, now);
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  return withTransaction(deps.pool, async (client) => {
    await lockCapacity(client);

    const run = await readRun(client, id);
    if (run === null) throw apiError.notFound("运行不存在");

    await lockProject(client, run.project_id);

    const order = await lockOrder(client, run.project_id, run.work_order_id);
    if (order === null) throw apiError.internal("运行指向的工单不存在；数据不一致");

    const lease = await readLatestLease(client, id);
    if (lease === null) {
      throw new ApiError("CONFLICT", "这条运行从未被领取过，没有容器可以退出", {
        runId: id,
        reason: "never-claimed" satisfies StopRefusalReason,
      });
    }
    if (lease.fence !== fence) {
      throw new ApiError(
        "CONFLICT",
        `这条运行当前的有效 fence 是第 ${lease.attempt} 次尝试签发的，与你上报的不一致`,
        { runId: id, attempt: lease.attempt, reason: "fence-mismatch" satisfies StopRefusalReason },
      );
    }
    if (lease.worker_id !== workerId) {
      // 同一个 fence 只会签给一个 worker；换了 worker 说明这是另一个进程在
      // 替别人的容器报退出，那不能用来结账。
      throw new ApiError("CONFLICT", "上报者不是这条运行的领取方，不能结算它的退出", {
        runId: id,
        attempt: lease.attempt,
        reason: "fence-mismatch" satisfies StopRefusalReason,
      });
    }

    const attempt = lease.attempt;
    // 指纹只覆盖「这份证据说了什么」，不含 `observedAt`：重传时 runner 会
    // 重新看一眼容器，观察时刻自然往后挪。把它算进指纹，就等于把每一次
    // 网络重试都判成「两份矛盾的证明」，运行会永远卡在 stopping 上。
    const proofKey = hashRequest(
      canonicalJson({
        runId: id,
        attempt,
        jobId,
        status,
        exitCode,
        source,
        containerId,
      }),
    );

    const existing = await readProofForAttempt(client, id, attempt);
    if (existing !== null) {
      if (existing.proof_key !== proofKey) {
        // 同一次尝试的两份不同证明：谁对谁错控制面判不了，不能拿其中一份
        // 去释放槽位。计数在事务外补（见 catch），等 RP-Q06 用受信身份对账。
        throw new ApiError(
          "CONFLICT",
          "同一次尝试已经收到过一份不同的退出证明，控制面无法判定哪一份为真；请等待对账",
          { runId: id, attempt, reason: "proof-conflict" satisfies StopRefusalReason },
        );
      }
      const bumped = await client.query<{ attempts: number }>(
        "UPDATE run_exit_proofs SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts",
        [existing.id],
      );
      return {
        ...toProof(existing),
        attempts: bumped.rows[0]?.attempts ?? existing.attempts + 1,
        replayed: true,
        // 重传永远不再释放一次：`lease_released` 记的是当初那一次的结果。
        leaseReleased: false,
      };
    }

    const verdict = judgeProof({ status, exitCode, source, runState: run.state });
    const disposition = verdict.disposition;

    let leaseReleased = false;
    let runStateAfter = run.state;
    let orderStateAfter: WorkOrderState = order.state;

    if (disposition === "released") {
      // 规则 4 的读必须发生在改 run 之前：先把 run 推到 canceled/finished，
      // 再问「工单现在挂的是哪条 run」就永远查不到它自己了。
      const currentRunId = await readCurrentRunId(client, run.project_id, run.work_order_id);
      const ownsOrder = currentRunId === id && ACTIVE_ORDER_STATES.includes(order.state);

      const closed = await client.query(
        `UPDATE run_leases
            SET state = 'released', closed_at = $2
          WHERE run_id = $1 AND fence = $3 AND state = 'active'`,
        [id, now, fence],
      );
      leaseReleased = (closed.rowCount ?? 0) > 0;

      // stopping → canceled（这次退出是被取消的），否则 → finished（自然结束，
      // 结单路径由 RP-R05 继续）。
      runStateAfter = run.state === "stopping" ? "canceled" : "finished";
      if (runStateAfter === "canceled") {
        await client.query(
          `UPDATE runs
              SET state = 'canceled',
                  canceled_at = COALESCE(canceled_at, $2),
                  stopped_at = $2,
                  exit_observed_at = $3
            WHERE id = $1`,
          [id, now, observedAt],
        );
      } else {
        await client.query(
          `UPDATE runs
              SET state = 'finished',
                  stopped_at = $2,
                  exit_observed_at = $3
            WHERE id = $1`,
          [id, now, observedAt],
        );
      }

      // 规则 4：只有工单现在挂的还是这一条 run，才允许推进工单状态。
      if (ownsOrder && order.state === "canceling") {
        orderStateAfter = transitionOrExplain("canceling", "confirm_exit", order.mode, order.id);
        await client.query(
          `UPDATE work_orders
              SET state = $3, version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2`,
          [run.project_id, order.id, orderStateAfter],
        );
      }
    }

    const proofId = newId();
    await client.query(
      `INSERT INTO run_exit_proofs (
         id, project_id, run_id, work_order_id, attempt,
         worker_id, fence, job_id, container_id,
         status, exit_code, source, observed_at,
         disposition, reason,
         run_state_before, run_state_after,
         order_state_before, order_state_after,
         lease_released, proof_key, recorded_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15,
         $16, $17,
         $18, $19,
         $20, $21, $22
       )`,
      [
        proofId,
        run.project_id,
        id,
        run.work_order_id,
        attempt,
        workerId,
        fence,
        jobId,
        containerId,
        status,
        exitCode,
        source,
        observedAt,
        disposition,
        verdict.reason,
        run.state,
        runStateAfter,
        order.state,
        orderStateAfter,
        leaseReleased,
        proofKey,
        principal.id,
      ],
    );

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_STOPPED_EVENT,
      resourceId: id,
      version: orderStateAfter === order.state ? order.version : order.version + 1,
      summary: {
        runId: id,
        workOrderId: run.work_order_id,
        attempt,
        jobId,
        status,
        exitCode,
        source,
        disposition,
        reason: verdict.reason,
        leaseReleased,
        runState: runStateAfter,
        workOrderState: orderStateAfter,
      },
    });

    const row = await readProofForAttempt(client, id, attempt);
    if (row === null) throw apiError.internal("刚写入的退出证明无法读回");

    return { ...toProof(row), replayed: false };
  }).catch(async (error: unknown) => {
    // 冲突计数必须在事务**外**补：在事务里加一然后抛出，回滚会把这一笔也
    // 抹掉，于是「同一 attempt 收到过两份矛盾证明」这件事在库里留不下任何
    // 痕迹，RP-Q06 也就无从对账。这里另开一条语句把计数补上再原样抛出。
    if (
      error instanceof ApiError &&
      error.code === "CONFLICT" &&
      (error.details as { reason?: string } | undefined)?.reason === "proof-conflict"
    ) {
      await deps.pool
        .query(
          "UPDATE run_exit_proofs SET attempts = attempts + 1 WHERE run_id = $1 AND attempt = $2",
          [id, (error.details as { attempt?: number }).attempt ?? -1],
        )
        .catch(() => undefined);
    }
    throw error;
  });
}

function transitionOrExplain(
  from: WorkOrderState,
  event: "confirm_exit",
  mode: string,
  workOrderId: string,
): WorkOrderState {
  try {
    const result = assertTransition({
      from,
      event,
      mode: mode === "manual" ? "manual" : "agent",
      actorKind: "system",
    });
    return result.next;
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${from}，无法确认退出：${error.reason}`,
        { workOrderId, state: from, event, reason: error.reason },
      );
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* reads                                                               */
/* ------------------------------------------------------------------ */

const PROOF_COLUMNS = `id, project_id, run_id, work_order_id, attempt,
  worker_id, fence, job_id, container_id,
  status, exit_code, source, observed_at,
  disposition, reason,
  run_state_before, run_state_after,
  order_state_before, order_state_after,
  lease_released, attempts, proof_key, recorded_by, recorded_at`;

function toProof(row: ProofRow): ExitProofRecord {
  return {
    proofId: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    jobId: row.job_id,
    status: row.status as ExitStatus,
    exitCode: row.exit_code,
    source: row.source as ExitSource,
    disposition: row.disposition as ProofDisposition,
    reason: (row.reason as HeldReason | null) ?? null,
    runStateBefore: row.run_state_before,
    runStateAfter: row.run_state_after,
    orderStateBefore: row.order_state_before,
    orderStateAfter: row.order_state_after,
    leaseReleased: row.lease_released,
    attempts: row.attempts,
    observedAt: row.observed_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    workerId: row.worker_id,
    fence: row.fence,
    containerId: row.container_id,
    proofKey: row.proof_key,
    recordedBy: row.recorded_by,
    replayed: false,
  };
}

/** 最新一份退出证明；没有就是 `null`（还不是「没退出」）。 */
export async function readExitProof(
  deps: StopConfirmationDeps,
  principal: Principal,
  runId: string,
): Promise<ExitProofRecord | null> {
  if (principal.kind !== STOP_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 能读退出证明");
  }
  const id = assertUuid(runId, "runId");
  const result = await deps.pool.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS}
       FROM run_exit_proofs
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row === undefined ? null : toProof(row);
}

export interface ListProofsOptions {
  projectId?: string;
  disposition?: ProofDisposition;
  limit?: number;
}

/** 项目内的退出证明，最新在前。人可读（`workOrder.read`）。 */
export async function listExitProofs(
  deps: StopConfirmationDeps,
  principal: Principal,
  projectId: string,
  options: ListProofsOptions = {},
): Promise<readonly ExitProofRecord[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const limit = options.limit ?? DEFAULT_PROOF_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROOF_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_PROOF_PAGE_SIZE} 之间的整数`, {
      field: "limit",
    });
  }
  if (
    options.disposition !== undefined &&
    !(PROOF_DISPOSITIONS as readonly string[]).includes(options.disposition)
  ) {
    throw apiError.validation(
      `disposition 只能是 ${PROOF_DISPOSITIONS.join(" / ")}`,
      { field: "disposition" },
    );
  }

  const values: unknown[] = [projectId];
  let where = "project_id = $1";
  if (options.disposition !== undefined) {
    values.push(options.disposition);
    where += ` AND disposition = $${values.length}`;
  }
  values.push(limit);

  const result = await deps.pool.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS}
       FROM run_exit_proofs
      WHERE ${where}
      ORDER BY recorded_at DESC
      LIMIT $${values.length}`,
    values,
  );
  return result.rows.map(toProof);
}

/**
 * 还没结账的证明。RP-Q06 的对账就靠这一份：`held` 的行是「容器状态不明」
 * 的清单，每一条都要有后续结论。
 */
export async function readHeldProofs(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  options: { projectId?: string; limit?: number } = {},
): Promise<readonly ExitProofRecord[]> {
  const limit = options.limit ?? DEFAULT_PROOF_PAGE_SIZE;
  const values: unknown[] = [];
  let where = "disposition = 'held'";
  if (options.projectId !== undefined) {
    values.push(options.projectId);
    where += ` AND project_id = $${values.length}`;
  }
  values.push(limit);
  const result = await reader.query<ProofRow>(
    `SELECT ${PROOF_COLUMNS}
       FROM run_exit_proofs
      WHERE ${where}
      ORDER BY recorded_at ASC
      LIMIT $${values.length}`,
    values,
  );
  return result.rows.map(toProof);
}

/** 某条 run 是否已被确证退出。派工与对账都读它。 */
export async function hasStoppedProof(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_exit_proofs
        WHERE run_id = $1 AND disposition = 'released'
     ) AS present`,
    [runId],
  );
  return result.rows[0]?.present === true;
}

/**
 * 一条 run 现在的账目状态：谁占着座、有没有确证退出、是不是还在等。
 *
 * 给容量报表和 RP-Q06 用；不写任何东西。
 */
export interface RunSettlement {
  runId: string;
  state: string;
  attempt: number | null;
  fence: string | null;
  leaseState: string | null;
  leaseUntil: string | null;
  disposition: ProofDisposition | null;
  heldReason: HeldReason | null;
}

export async function readRunSettlement(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<RunSettlement | null> {
  const runResult = await reader.query<{ id: string; state: string }>(
    "SELECT id, state FROM runs WHERE id = $1",
    [runId],
  );
  const run = runResult.rows[0];
  if (run === undefined) return null;

  const leaseResult = await reader.query<{
    attempt: number;
    fence: string;
    state: string;
    lease_until: Date;
  }>(
    `SELECT attempt, fence, state, lease_until
       FROM run_leases
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1`,
    [runId],
  );
  const lease = leaseResult.rows[0];

  const proofResult = await reader.query<{
    disposition: string;
    reason: string | null;
  }>(
    `SELECT disposition, reason
       FROM run_exit_proofs
      WHERE run_id = $1
      ORDER BY attempt DESC, recorded_at DESC
      LIMIT 1`,
    [runId],
  );
  const proof = proofResult.rows[0];

  return {
    runId: run.id,
    state: run.state,
    attempt: lease?.attempt ?? null,
    fence: lease?.fence ?? null,
    leaseState: lease?.state ?? null,
    leaseUntil: lease === undefined ? null : lease.lease_until.toISOString(),
    disposition: (proof?.disposition as ProofDisposition | undefined) ?? null,
    heldReason: (proof?.reason as HeldReason | null | undefined) ?? null,
  };
}

/** 还没结账、且仍在占座的 run 数——容量报表的一行。 */
export async function countUnsettledRuns(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
): Promise<number> {
  const result = await reader.query<{ total: string }>(
    `SELECT count(*)::text AS total
       FROM runs r
      WHERE r.project_id = $1
        AND r.state IN ('claimed', 'running', 'stopping')
        AND NOT EXISTS (
          SELECT 1 FROM run_exit_proofs p
           WHERE p.run_id = r.id AND p.disposition = 'released'
        )`,
    [projectId],
  );
  return Number(result.rows[0]?.total ?? "0");
}

/** 供测试与报表：`SLOT_HOLDING_RUN_STATES` 的只读副本。 */
export function holdsSlot(state: string): boolean {
  return SLOT_HOLDING_RUN_STATES.has(state);
}
