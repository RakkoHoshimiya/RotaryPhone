/**
 * 有界自动尝试与人工重试。
 *
 * 一次失败之后，接下来发生什么由「失败到底发生在哪一步」决定，而不是由
 * 「调用方想不想再试一次」决定。这个模块只做这一件事：**给「再试一次」一个
 * 有证据的门**。
 *
 * ## 为什么区分「自动新 attempt」和「人工新 generation」
 *
 * 自动重试只敢发生在原生会话建立**之前**。那时的作业只是一个被领取的排队项：
 * 容器可能起来过、可能立刻退出，但**没有任何任务输入被交给原生会话**，所以再领
 * 一次不可能让同一段工作被做两遍。这类重试由控制面自己发起（watchdog 发现进程
 * 没上来），次数上界是 2。
 *
 * 人工重试发生在原生会话**结束之后**。此时机器上已经有上下文（会话、工作树、
 * 未提交的改动），「再跑一次」不再是重放同一个动作，而是对一个新的代次重新派工。
 * 所以人工重试只把工单从 `blocked` / `failed` 推回 `ready`，由人再显式派工——
 * 它**不**复用旧 run，也**不**自动把任务文本重发出去。
 *
 * 把两者合成一个「重试」按钮的后果是：一个已经跑了一半的作业，会因为点击一次
 * 按钮而丢掉所有上下文与历史报告。RP-R05 存下来的结单候选、RP-R04 存下来的
 * 进度报告都按 `(run_id, attempt)` 分代，跨代复用会让它们对不上号。
 *
 * ## 为什么「投递未知」挡住重试
 *
 * RP-Q11 的 `run_inbox_messages.delivery_state = 'unknown'` 表示「答复发出去了，
 * 但我们不知道原生会话收没收到」。在这条记录被对账关闭之前，重试可能让同一个
 * 「允许执行」被消费两次。库里 054 的注释写死了这一点：`unknown` 是终态，只能由
 * 对账关闭，绝不自动重发。这里把同一条规则用在重试上。
 *
 * ## 为什么「退出未证实」挡住重试
 *
 * RP-Q06 的 `lost` / `held` 表示「租约没了，但没人证明容器停了」。此时重试会让
 * 两个容器对着同一个工作树写。所以人工重试要求：最近一条 run 要么从未存在，
 * 要么有一条 `disposition = 'released'` 的退出证明，要么它就是 `canceled` 且
 * 有取消记录（取消的账是清楚的，只是没跑完）。
 *
 * ## 锁序
 *
 * 与本仓库其余派工路径一致：`capacity → project → work order → run`。本模块
 * 只碰 project / order / run 三级，先锁 project 再锁 order，最后才动 run，
 * 因为 `appendProjectEvent` 自己也会拿项目行锁。
 */

import type { Pool, PoolClient } from "pg";

import { assertTransition, IllegalTransitionError } from "@rotaryphone/domain";
import type { WorkOrderState } from "@rotaryphone/domain";

import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps, ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { WORK_ORDER_READ_PERMISSION } from "../work-orders/draft.ts";

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

/**
 * 重试是调度侧的动作。
 *
 * 与取消同理：`workOrder.write` 让能改一段文字的人也能把作业从机器上换下来。
 * 重试改变的是「接下来跑什么」，不是「这段文字说什么」。
 */
export const RETRY_PERMISSION: ProjectPermission = "workOrder.dispatch";

/** 人工重试只从这两个状态出发——它们是状态机里唯一有 `resume` 事件的状态。 */
export const RETRYABLE_STATES = ["blocked", "failed"] as const;

/** 自动重试的次数上界（含第一次领取）。 */
export const AUTO_RETRY_LIMIT = 2;

export const MAX_RETRY_REASON_LENGTH = 500;
export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_COMMAND_KEY_LENGTH = 200;

/** 人工重试被拒的六个原因，全部以 `details.reason` 出现。 */
export const RETRY_REFUSALS = [
  /** 工单不处于 blocked / failed，没有需要重试的东西。 */
  "not-retryable",
  /** 还有一条活动 run 占着。 */
  "active-run",
  /** 上一次 run 的退出没有被证实（lost / held / 没有证明）。 */
  "exit-unconfirmed",
  /** 有一条投递状态未知的答复，重跑可能重复消费一次授权。 */
  "delivery-unknown",
  /** 自动尝试已经用完。 */
  "retry-limit-reached",
  /** 原生会话已经建立过，上下文在机器里，必须人工新派工而不是自动重放。 */
  "native-session-open",
] as const;
export type RetryRefusal = (typeof RETRY_REFUSALS)[number];

/** 自动重试被拒的原因。 */
export const AUTO_RETRY_REFUSALS = [
  /** 这条 run 不在可以重新入队的生命周期里。 */
  "not-claimable",
  /** 已经建立过原生会话：重跑等于重发任务。 */
  "native-session-open",
  /** 没有 definitive 的释放证明。 */
  "exit-unconfirmed",
  /** 有投递未知的答复。 */
  "delivery-unknown",
  /** 取消意图已提交，重排等于违抗取消。 */
  "stop-was-requested",
  /** 尝试次数到顶。 */
  "retry-limit-reached",
] as const;
export type AutoRetryRefusal = (typeof AUTO_RETRY_REFUSALS)[number];

export const RETRY_EVENT = "work_order.retry_requested" as const;
export const AUTO_RETRY_EVENT = "run.auto_retry" as const;

/** 只有这两个来源的退出证明能作为「旧作业确实停了」的依据。 */
export const RETRY_TRUSTED_SOURCES = ["native-oci-exit", "supervisor-observed"] as const;

/** 有活动 run 的状态。 */
const ACTIVE_RUN_STATES = ["queued", "claimed", "running", "stopping"] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface RetryInput {
  readonly expectedVersion: number;
  readonly reason: string;
  readonly commandKey?: string;
}

/** 旧作业的退出是怎么被证实的——附在结果与事件里，方便直接对账。 */
export interface RetryEvidence {
  readonly proofId: string;
  readonly attempt: number;
  readonly source: string;
  readonly exitCode: number | null;
  readonly observedAt: string | null;
}

export interface RetryResult {
  readonly workOrderId: string;
  readonly workOrderKey: string;
  readonly retriedFrom: WorkOrderState;
  readonly workOrderState: WorkOrderState;
  readonly version: number;
  /** 上一次 run；工单从未派工过时为 null。 */
  readonly previousRunId: string | null;
  readonly previousAttempt: number | null;
  readonly previousRunState: string | null;
  /** 退出证据；无 run 或从未领取时为 null。 */
  readonly evidence: RetryEvidence | null;
  readonly reason: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly replayed: boolean;
}

export interface RetryDeps extends ProjectGuardDeps {
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export interface ReadRetryOptions {
  readonly limit?: number;
}

export interface RetryRecord {
  readonly eventId: string;
  readonly seq: number;
  readonly workOrderId: string;
  readonly retriedFrom: string;
  readonly retriedTo: string;
  readonly previousRunId: string | null;
  readonly previousAttempt: number | null;
  readonly previousRunState: string | null;
  readonly proofId: string | null;
  readonly reason: string;
  readonly requestedBy: string;
  readonly recordedAt: string;
}

/* ---- 自动重试 ---------------------------------------------------- */

export interface AutoRetryInput {
  readonly runId: string;
  /** 上限，默认 2；调用方可以调低，不能调高过 `AUTO_RETRY_LIMIT`。 */
  readonly maxAttempts?: number;
  readonly reason?: string;
  readonly commandKey?: string;
}

export interface AutoRetryOutcome {
  readonly runId: string;
  readonly projectId: string;
  readonly workOrderId: string;
  readonly requeued: boolean;
  /** 被放弃的那次尝试的编号。 */
  readonly attempt: number | null;
  /** 重新入队后，下一次领取会拿到的编号。 */
  readonly nextAttempt: number | null;
  readonly attemptsUsed: number;
  readonly maxAttempts: number;
  readonly refusal: AutoRetryRefusal | null;
  readonly evidence: RetryEvidence | null;
  readonly reason: string;
  readonly observedAt: string;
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

function assertExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("expectedVersion 必须是大于等于 1 的整数", {
      field: "expectedVersion",
    });
  }
  return raw;
}

function assertReason(raw: unknown, required: boolean): string {
  if (raw === undefined || raw === null) {
    if (required) throw apiError.validation("重试必须说明理由", { field: "reason" });
    return "";
  }
  if (typeof raw !== "string") {
    throw apiError.validation("reason 必须是字符串", { field: "reason" });
  }
  const trimmed = raw.trim();
  if (trimmed === "" && required) {
    throw apiError.validation("重试必须说明理由", { field: "reason" });
  }
  if (trimmed.length > MAX_RETRY_REASON_LENGTH) {
    throw apiError.validation(`理由最多 ${MAX_RETRY_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  return trimmed;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw apiError.validation("commandKey 必须是字符串", { field: "commandKey" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > MAX_COMMAND_KEY_LENGTH) {
    throw apiError.validation(`commandKey 最多 ${MAX_COMMAND_KEY_LENGTH} 个字符`, {
      field: "commandKey",
    });
  }
  return trimmed;
}

/* ================================================================== */
/* 行类型与投影                                                        */
/* ================================================================== */

interface OrderRow {
  id: string;
  work_order_key: string;
  state: WorkOrderState;
  mode: string;
  generation: number;
  version: number;
}

interface RunRow {
  id: string;
  state: string;
  attempt: number | null;
  stop_requested_at: string | null;
  reconcile_state: string | null;
}

interface ProofRow {
  id: string;
  attempt: number;
  source: string;
  exit_code: number | null;
  observed_at: string | null;
}

interface LeaseCountRow {
  attempts: string;
  latest: string | null;
}

function toEvidence(row: ProofRow | null | undefined): RetryEvidence | null {
  if (row === undefined || row === null) return null;
  return {
    proofId: row.id,
    attempt: row.attempt,
    source: row.source,
    exitCode: row.exit_code,
    observedAt: row.observed_at,
  };
}

/* ================================================================== */
/* 读路径（给别的模块用的判定）                                         */
/* ================================================================== */

/**
 * 这条工单现在能不能被人工重试？
 *
 * 不吃 principal，供 V03（完成判定）与 U17（界面）直接调用。
 */
export async function retryAvailability(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  workOrderId: string,
): Promise<{ retryable: boolean; blockers: readonly RetryRefusal[] }> {
  const orderResult = await reader.query<{ state: WorkOrderState }>(
    "SELECT state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const order = orderResult.rows[0];
  if (order === undefined) return { retryable: false, blockers: ["not-retryable"] };

  const blockers: RetryRefusal[] = [];
  if (!(RETRYABLE_STATES as readonly string[]).includes(order.state)) {
    blockers.push("not-retryable");
  }

  const active = await reader.query<{ state: string }>(
    `SELECT state FROM runs
      WHERE work_order_id = $1 AND state = ANY($2::text[])
      LIMIT 1`,
    [workOrderId, [...ACTIVE_RUN_STATES]],
  );
  if (active.rows[0] !== undefined) blockers.push("active-run");

  const latest = await readLatestRun(reader, workOrderId);
  if (latest !== null) {
    if (await hasUnknownDelivery(reader, latest.id)) blockers.push("delivery-unknown");
    // 取消过的 run 有账可查，不算「退出未证实」——与 retryWorkOrder 的判定保持一致。
    if (latest.state !== "canceled" && !(await exitConfirmed(reader, latest.id, latest.attempt))) {
      blockers.push("exit-unconfirmed");
    }
  }

  return { retryable: blockers.length === 0, blockers };
}

/** 工单是否曾经失败过——供界面决定要不要显示重试入口。 */
export async function wasEverRetryable(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  workOrderId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM project_events
        WHERE resource_id = $1 AND type = $2
     ) AS present`,
    [workOrderId, RETRY_EVENT],
  );
  return result.rows[0]?.present === true;
}

export async function readLatestRun(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  workOrderId: string,
): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    `SELECT id, state, stop_requested_at, reconcile_state
       FROM runs
      WHERE work_order_id = $1
      ORDER BY queue_seq DESC
      LIMIT 1`,
    [workOrderId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;

  const attempt = await latestAttempt(reader, row.id);
  return { ...row, attempt };
}

export async function latestAttempt(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<number | null> {
  const result = await reader.query<{ latest: string | null }>(
    "SELECT max(attempt)::text AS latest FROM run_leases WHERE run_id = $1",
    [runId],
  );
  const raw = result.rows[0]?.latest ?? null;
  return raw === null ? null : Number(raw);
}

export async function countAttempts(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<number> {
  const result = await reader.query<LeaseCountRow>(
    "SELECT count(*)::text AS attempts, max(attempt)::text AS latest FROM run_leases WHERE run_id = $1",
    [runId],
  );
  const raw = result.rows[0]?.attempts ?? "0";
  return Number(raw);
}

/**
 * 这条 run 的最后一次尝试是否**确实**停下来了？
 *
 * 三种可以接受的答案：从没被领取过（没有作业）、有一条受信来源的 released
 * 退出证明、或者是被取消且取消记录在案。其余一律算「未证实」。
 */
export async function exitConfirmed(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  attempt: number | null,
): Promise<boolean> {
  if (attempt === null) return true;

  const proof = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_exit_proofs
        WHERE run_id = $1 AND attempt = $2
          AND disposition = 'released'
          AND source = ANY($3::text[])
     ) AS present`,
    [runId, attempt, [...RETRY_TRUSTED_SOURCES]],
  );
  if (proof.rows[0]?.present === true) return true;

  const stop = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_stop_requests
        WHERE run_id = $1 AND order_state_after = 'canceled'
     ) AS present`,
    [runId],
  );
  return stop.rows[0]?.present === true;
}

/**
 * 有一条答复「发出去了，但不知道对方收没收到」？
 *
 * 这类记录只能由对账关闭。在它关闭之前重跑，可能让一次「允许」被消费两次。
 */
export async function hasUnknownDelivery(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_inbox_messages
        WHERE run_id = $1 AND delivery_state = 'unknown'
     ) AS present`,
    [runId],
  );
  return result.rows[0]?.present === true;
}

/** 这条 run 的某次尝试有没有建立过原生会话。 */
export async function hasNativeSession(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  attempt: number | null,
): Promise<boolean> {
  if (attempt === null) return false;
  const result = await reader.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM run_sessions WHERE run_id = $1 AND attempt = $2) AS present",
    [runId, attempt],
  );
  return result.rows[0]?.present === true;
}

async function readReleasedProof(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  attempt: number | null,
): Promise<ProofRow | null> {
  if (attempt === null) return null;
  const result = await reader.query<ProofRow>(
    `SELECT id, attempt, source, exit_code, observed_at
       FROM run_exit_proofs
      WHERE run_id = $1 AND attempt = $2 AND disposition = 'released'
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [runId, attempt],
  );
  return result.rows[0] ?? null;
}

/* ================================================================== */
/* 人工重试                                                            */
/* ================================================================== */

/**
 * 让一个卡住或失败的工单重新回到 `ready`，由人显式再派工。
 *
 * 事务里的顺序：项目锁 → 工单锁 → 判定 → 推进状态 → 记事件。所有拒因都在写入
 * 之前给出，所以被拒的调用不会在库里留下半条记录。
 */
export async function retryWorkOrder(
  deps: RetryDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: RetryInput,
): Promise<RetryResult> {
  await requireProjectRole(deps, principal, projectId, RETRY_PERMISSION);

  const project = assertUuid(projectId, "projectId");
  const orderId = assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const reason = assertReason(input.reason, true);
  const commandKey = assertCommandKey(input.commandKey);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const requestedAt = now.toISOString();

  const requestHash = hashRequest(
    canonicalJson({ projectId: project, workOrderId: orderId, expectedVersion, reason }),
  );

  const write = async (client: PoolClient): Promise<RetryResult> => {
    await lockProject(client, project);

    const order = await lockOrder(client, project, orderId);
    if (order === null) throw apiError.notFound("工单不存在或无权访问");

    // ---- 判定 -------------------------------------------------------
    if (!(RETRYABLE_STATES as readonly string[]).includes(order.state)) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${order.state}，没有可以重试的执行；只有卡住或失败的工单能重试`,
        {
          workOrderId: orderId,
          state: order.state,
          allowed: [...RETRYABLE_STATES],
          reason: "not-retryable",
        },
      );
    }

    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId: orderId },
      );
    }

    const active = await client.query<{ state: string }>(
      `SELECT state FROM runs
        WHERE project_id = $1 AND work_order_id = $2 AND state = ANY($3::text[])
        LIMIT 1`,
      [project, orderId, [...ACTIVE_RUN_STATES]],
    );
    if (active.rows[0] !== undefined) {
      throw new ApiError("CONFLICT", "这条工单还有一条执行没结束，先等它停下来", {
        workOrderId: orderId,
        runState: active.rows[0].state,
        reason: "active-run",
      });
    }

    const latest = await readLatestRun(client, orderId);
    let evidence: RetryEvidence | null = null;

    if (latest !== null) {
      // 「取消」是有账可查的失败：工单被取消时运行被明确收尾，不需要退出证明。
      const canceledByRequest = latest.state === "canceled";

      if (await hasUnknownDelivery(client, latest.id)) {
        throw new ApiError(
          "CONFLICT",
          "这条执行有一次答复的投递状态未知，重跑可能让同一次授权被消费两次；先对账再重试",
          { workOrderId: orderId, runId: latest.id, reason: "delivery-unknown" },
        );
      }

      if (!canceledByRequest && !(await exitConfirmed(client, latest.id, latest.attempt))) {
        const detail =
          latest.reconcile_state === "held"
            ? "上一次执行的租约已过期，但退出没有被证实（held）；在证实之前重跑会让两个容器写同一份工作树"
            : latest.reconcile_state === "lost"
              ? "上一次执行的退出记录不可信（lost）"
              : "上一次执行的退出没有被证实";
        throw new ApiError("CONFLICT", detail, {
          workOrderId: orderId,
          runId: latest.id,
          runState: latest.state,
          attempt: latest.attempt,
          reason: "exit-unconfirmed",
        });
      }

      // 人工重试不复用旧 run，但要把旧 run 的事实带出来：后面读报告、读进度、
      // 读结单候选都按 runId 分代，调用方需要知道「从哪一代接着看」。
      evidence = toEvidence(await readReleasedProof(client, latest.id, latest.attempt));
    }

    // ---- 推进 -------------------------------------------------------
    const next = transitionOrExplain(order.state, "resume", order.mode, order.work_order_key);
    await client.query(
      `UPDATE work_orders
          SET state = $3, version = version + 1, updated_at = now()
        WHERE project_id = $1 AND id = $2`,
      [project, orderId, next],
    );
    const nextVersion = order.version + 1;

    await appendProjectEvent(client, {
      projectId: project,
      type: RETRY_EVENT,
      resourceId: orderId,
      version: nextVersion,
      summary: {
        workOrderId: orderId,
        workOrderKey: order.work_order_key,
        retriedFrom: order.state,
        retriedTo: next,
        previousRunId: latest?.id ?? null,
        previousAttempt: latest?.attempt ?? null,
        previousRunState: latest?.state ?? null,
        proofId: evidence?.proofId ?? null,
        exitSource: evidence?.source ?? null,
        exitCode: evidence?.exitCode ?? null,
        generation: order.generation,
        reason,
        requestedBy: principal.id,
        requestedAt,
      },
    });

    return {
      workOrderId: orderId,
      workOrderKey: order.work_order_key,
      retriedFrom: order.state,
      workOrderState: next,
      version: nextVersion,
      previousRunId: latest?.id ?? null,
      previousAttempt: latest?.attempt ?? null,
      previousRunState: latest?.state ?? null,
      evidence,
      reason,
      requestedBy: principal.id,
      requestedAt,
      replayed: false,
    };
  };

  return withTransaction(deps.pool, async (client) => {
    if (commandKey === undefined) return write(client);
    const outcome = await withReceipt(
      client,
      {
        projectId: project,
        principalId: principal.id,
        operation: "workOrder.retry",
        resourceId: orderId,
      },
      commandKey,
      requestHash,
      () => write(client),
    );
    return { ...outcome.value, replayed: outcome.replayed };
  });
}

/* ================================================================== */
/* 自动重试（原生会话建立之前）                                         */
/* ================================================================== */

/**
 * 在原生会话建立之前，把一个「领了但没起来」的 run 放回队列。
 *
 * 三个条件缺一不可：
 *
 *  1. 这条 run 的最后一次尝试**确实结束了**——有受信来源的 released 退出证明。
 *     没有证明就没有重排；「租约过期」不是「容器停了」（RP-Q06）。
 *  2. 那次尝试**从未建立原生会话**。建立过就说明任务输入已经交出去了，重排
 *     等于重发，而重发不是重试。
 *  3. 尝试次数还没到上界。每一次重排都会让下一次领取拿到 `attempt + 1`，
 *     所以这个上界是硬的：它数的是租约，不是调用次数。
 *
 * 不做的事：不推进 generation（那是重新发布的事），不动工单状态（它还在
 * `queued`… 若是 `running` 就说明已经起过了，条件 2 会先挡住）。
 */
export async function retryBeforeNativeStart(
  deps: RetryDeps,
  principal: Principal,
  input: AutoRetryInput,
): Promise<AutoRetryOutcome> {
  const runId = assertUuid(input.runId, "runId");
  const maxAttempts = normalizeMaxAttempts(input.maxAttempts);
  const reason = assertReason(input.reason, false) || "原生会话未建立，按上界自动重排";
  const commandKey = assertCommandKey(input.commandKey);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const observedAt = now.toISOString();

  const requestHash = hashRequest(canonicalJson({ runId, maxAttempts, reason }));

  // 项目 id 先在事务外读一次：收据的作用域需要它，而读它不需要任何锁。
  const located = await deps.pool.query<{ project_id: string; work_order_id: string }>(
    "SELECT project_id, work_order_id FROM runs WHERE id = $1",
    [runId],
  );
  const located0 = located.rows[0];

  const write = async (client: PoolClient): Promise<AutoRetryOutcome> => {
    const run0 = await client.query<{ project_id: string; work_order_id: string }>(
      "SELECT project_id, work_order_id FROM runs WHERE id = $1",
      [runId],
    );
    const row0 = run0.rows[0];
    if (row0 === undefined) throw apiError.notFound("执行不存在或无权访问");

    await lockProject(client, row0.project_id);
    const run = await lockRun(client, runId);
    if (run === null) throw apiError.notFound("执行不存在或无权访问");

    if (!(await isCallerForProject(deps, principal, row0.project_id))) {
      throw apiError.forbidden("当前身份无权为这个项目重排执行");
    }

    const attempt = await latestAttempt(client, run.id);
    const attemptsUsed = await countAttempts(client, run.id);
    const evidence = toEvidence(await readReleasedProof(client, run.id, attempt));

    const refuse = (refusal: AutoRetryRefusal, detail: string): AutoRetryOutcome => ({
      runId: run.id,
      projectId: row0.project_id,
      workOrderId: row0.work_order_id,
      requeued: false,
      attempt,
      nextAttempt: null,
      attemptsUsed,
      maxAttempts,
      refusal,
      evidence,
      reason,
      observedAt,
    });

    // 1. 取消意图优先于重试。取消就是要它别跑，重排等于违抗取消。
    if (run.state === "stopping" || run.stop_requested_at !== null) {
      return refuse("stop-was-requested", "取消意图已提交，重排等于违抗取消");
    }

    // 2. 生命周期：只有被领取过、并且已经停下来的 run 能被放回队列。
    if (!REQUEUEABLE_RUN_STATES.includes(run.state)) {
      return refuse("not-claimable", `run 处于 ${run.state}，不在可重排的生命周期里`);
    }

    // 3. 原生会话建立过就不能自动重排——任务输入已经交出去了。
    if (await hasNativeSession(client, run.id, attempt)) {
      return refuse("native-session-open", "这次尝试已经建立过原生会话，重跑等于重发任务");
    }

    // 4. 必须确实停了。
    if (!(await exitConfirmed(client, run.id, attempt))) {
      return refuse("exit-unconfirmed", "没有受信来源的退出证明，不能断定容器已经停下");
    }

    // 5. 投递未知的答复还没对账。
    if (await hasUnknownDelivery(client, run.id)) {
      return refuse("delivery-unknown", "有一次答复的投递状态未知；先对账，再重排");
    }

    // 6. 上界。
    if (attemptsUsed >= maxAttempts) {
      return refuse("retry-limit-reached", `已经用完 ${maxAttempts} 次尝试`);
    }

    // ---- 重排 -------------------------------------------------------
    // 清掉上一次尝试的收尾字段，但**不动**历史：退出证明、会话、对账记录都按
    // (run_id, attempt) 各自成行，重新领取会拿到 attempt + 1，不会覆盖它们。
    await client.query(
      `UPDATE runs
          SET state = 'queued',
              stop_requested_at = NULL,
              stop_requested_by = NULL,
              canceled_at = NULL,
              stopped_at = NULL,
              exit_observed_at = NULL,
              reconcile_state = NULL,
              reconciled_at = NULL
        WHERE id = $1`,
      [run.id],
    );

    await appendProjectEvent(client, {
      projectId: row0.project_id,
      type: AUTO_RETRY_EVENT,
      resourceId: run.id,
      version: 1,
      summary: {
        runId: run.id,
        workOrderId: row0.work_order_id,
        abandonedAttempt: attempt ?? 0,
        attemptsUsed,
        maxAttempts,
        previousRunState: run.state,
        proofId: evidence?.proofId ?? null,
        exitSource: evidence?.source ?? null,
        exitCode: evidence?.exitCode ?? null,
        reason,
        requestedBy: principal.id,
        observedAt,
      },
    });

    return {
      runId: run.id,
      projectId: row0.project_id,
      workOrderId: row0.work_order_id,
      requeued: true,
      attempt,
      nextAttempt: (attempt ?? 0) + 1,
      attemptsUsed,
      maxAttempts,
      refusal: null,
      evidence,
      reason,
      observedAt,
    };
  };

  return withTransaction(deps.pool, async (client) => {
    if (commandKey === undefined) return write(client);
    const outcome = await withReceipt(
      client,
      {
        projectId: located0?.project_id ?? runId,
        principalId: principal.id,
        operation: "run.autoRetry",
        resourceId: runId,
      },
      commandKey,
      requestHash,
      () => write(client),
    );
    return outcome.value;
  });
}

/** 可以被放回队列的 run 状态：它跑过了，但已经停下。 */
const REQUEUEABLE_RUN_STATES: readonly string[] = ["claimed", "running", "finished", "canceled", "lost"];

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

export async function listRetries(
  deps: RetryDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: ReadRetryOptions = {},
): Promise<{ workOrderId: string; retries: readonly RetryRecord[] }> {
  const project = assertUuid(projectId, "projectId");
  const orderId = assertUuid(workOrderId, "workOrderId");
  if ((principal.kind as string) !== "human") {
    // 「谁要求重试」是人的审计记录，服务身份没有对应的语义。
    throw apiError.forbidden("只有人能读重试记录");
  }
  await requireProjectRole(deps, principal, project, WORK_ORDER_READ_PERMISSION);

  const limit = normalizePageLimit(options.limit);
  const result = await deps.pool.query<{
    seq: string;
    summary: Record<string, unknown>;
    recorded_at: string;
  }>(
    `SELECT seq::text AS seq, summary, recorded_at
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq DESC
      LIMIT $4`,
    [project, orderId, RETRY_EVENT, limit],
  );

  return {
    workOrderId: orderId,
    retries: result.rows.map((row) => {
      const summary = row.summary ?? {};
      const text = (key: string): string =>
        typeof summary[key] === "string" ? (summary[key] as string) : "";
      const num = (key: string): number | null =>
        typeof summary[key] === "number" ? (summary[key] as number) : null;
      return {
        // 时间线的身份是 (project_id, seq)：这张表没有单列主键，
        // 而 seq 在项目内单调且永不重用，正好当作「第几次重试」的锚点。
        eventId: `${project}:${row.seq}`,
        seq: Number(row.seq),
        workOrderId: orderId,
        retriedFrom: text("retriedFrom"),
        retriedTo: text("retriedTo"),
        previousRunId: text("previousRunId") || null,
        previousAttempt: num("previousAttempt"),
        previousRunState: text("previousRunState") || null,
        proofId: text("proofId") || null,
        reason: text("reason"),
        requestedBy: text("requestedBy"),
        recordedAt: row.recorded_at,
      };
    }),
  };
}

/* ================================================================== */
/* 内部                                                                */
/* ================================================================== */

function normalizeMaxAttempts(raw: unknown): number {
  if (raw === undefined || raw === null) return AUTO_RETRY_LIMIT;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("maxAttempts 必须是大于等于 1 的整数", { field: "maxAttempts" });
  }
  if (raw > AUTO_RETRY_LIMIT) {
    throw apiError.validation(`自动重试最多 ${AUTO_RETRY_LIMIT} 次`, { field: "maxAttempts" });
  }
  return raw;
}

function normalizePageLimit(raw: unknown, fallback = 20, max = 100): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是大于等于 1 的整数", { field: "limit" });
  }
  return Math.min(raw, max);
}

function transitionOrExplain(
  from: WorkOrderState,
  event: "resume",
  mode: string,
  workOrderKey: string,
): WorkOrderState {
  try {
    const executionMode = mode === "manual" ? "manual" : "agent";
    return assertTransition({ from, event, mode: executionMode, actorKind: "human" }).next;
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw new ApiError(
        "CONFLICT",
        `工单 ${workOrderKey} 当前处于 ${from}，无法重试：${error.reason}`,
        { state: from, event, transitionReason: error.reason },
      );
    }
    throw error;
  }
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  if (result.rows[0] === undefined) throw apiError.notFound("项目不存在或无权访问");
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    `SELECT id, work_order_key, state, mode, generation, version
       FROM work_orders
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, state, NULL::int AS attempt, stop_requested_at::text AS stop_requested_at,
            reconcile_state
       FROM runs
      WHERE id = $1
      FOR UPDATE`,
    [runId],
  );
  const row = result.rows[0];
  return row ?? null;
}

/**
 * 这个身份能不能为这个项目重排？
 *
 * 人和服务走同一张授权表：人看项目角色，服务看服务授权。这里刻意不「放行
 * 服务身份」——watchdog 与协调进程都持有项目授权，而一台不该碰这个项目的
 * runner 也持有同一套 runner 凭据，差别只有授权表里那一行。
 */
async function isCallerForProject(
  deps: RetryDeps,
  principal: Principal,
  projectId: string,
): Promise<boolean> {
  try {
    await requireProjectRole(deps, principal, projectId, RETRY_PERMISSION);
    return true;
  } catch {
    return false;
  }
}
