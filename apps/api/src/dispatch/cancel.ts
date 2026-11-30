/**
 * Cancelling a work order: the request, not the ending.
 *
 * ## Why cancelling an in-flight run does not free its slot
 *
 * The control plane can ask a runner to stop; it cannot reach into the host and
 * kill a container. Everything this module writes is therefore a *request*:
 *
 *   * A run that was never claimed (`queued`) has no process, no lease and no
 *     session. Ending it is a single atomic act, and the order goes straight to
 *     `canceled`.
 *   * A run that was claimed is holding a machine slot. Its state moves to
 *     `stopping` — or, if native confirmation already arrived, the order moves
 *     to `canceling` — and the slot stays occupied until RP-Q12 sees an exit
 *     proof that matches the fence.
 *
 * Freeing a slot on "cancel" would put the next work order on the same machine
 * as a container that may still be writing to its workspace. "Cancelled" and
 * "gone" are different facts, and the schema keeps them apart.
 *
 * ## Why one row per run, with a counter
 *
 * A retrying client, a double-clicked button and two open tabs all arrive here.
 * "How many times was cancel pressed" is not a business fact, so the intent is
 * keyed by `(run_id)` and repeats only bump `attempts`. The command receipt
 * covers the same command key; the counter covers the different key that means
 * the same thing.
 *
 * ## Why the order lock is taken before the run lock
 *
 * The deployment-wide order is `capacity → instance → project → work order →
 * run`. A cancel that took the run first would deadlock against a claim or a
 * dispatch, which take the order (or the project) first. The tests hold a cancel
 * open between claim and start to prove the two paths queue behind each other
 * instead of racing.
 *
 * ## What this module deliberately does not do
 *
 *   * It does not stop the native process. That is RP-G05's watchdog.
 *   * It does not confirm the exit. That is RP-Q12's, and it is the only thing
 *     that releases a slot.
 *   * It does not review. Cancelling from `review` follows RP-W01's review path
 *     (`review --cancel--> canceled`), which is what the state machine already
 *     says.
 */

import type { Pool, PoolClient } from "pg";

import { assertTransition, IllegalTransitionError } from "@rotaryphone/domain";
import type { WorkOrderState } from "@rotaryphone/domain";

import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { WORK_ORDER_READ_PERMISSION } from "../work-orders/draft.ts";

/**
 * Stopping execution is a dispatch-side act, not an edit.
 *
 * An author may rewrite a draft, but taking a running job off a machine is
 * control-plane work: it changes what the fleet is doing rather than what the
 * text says. `workOrder.write` would let anyone who can edit a paragraph also
 * pull the plug on a run.
 */
export const CANCEL_PERMISSION: ProjectPermission = "workOrder.dispatch";

/** The event appended for every accepted cancel. */
export const CANCEL_EVENT = "work_order.cancel_requested" as const;

/** Run states that still occupy the order. */
export const ACTIVE_RUN_STATES = ["queued", "claimed", "running", "stopping"] as const;

/** Run states that hold a machine slot (and therefore must not be freed here). */
export const SLOT_HOLDING_RUN_STATES = ["claimed", "running", "stopping"] as const;

export const MAX_CANCEL_REASON_LENGTH = 500;
export const DEFAULT_CANCEL_PAGE_SIZE = 20;
export const MAX_CANCEL_PAGE_SIZE = 100;

/** How a cancel landed. Each one is a different sentence for the operator. */
export const CANCEL_DISPOSITIONS = [
  /** Queue entry was never claimed: run and order both ended. */
  "canceled-unclaimed",
  /** Claimed run: intent written, slot stays occupied until exit is confirmed. */
  "stop-requested",
  /** No run at all: the order itself was cancelled. */
  "canceled-without-run",
] as const;

export type CancelDisposition = (typeof CANCEL_DISPOSITIONS)[number];

export const CANCEL_DISPOSITION_LABELS: Readonly<Record<CancelDisposition, string>> = {
  "canceled-unclaimed": "排队未领取，已直接取消",
  "stop-requested": "停止请求已受理，等待退出确认",
  "canceled-without-run": "工单已取消（没有运行中的执行）",
};

export interface CancelInput {
  expectedVersion: number;
  reason: string;
  commandKey?: string;
}

export interface CancelResult {
  /** One row per intent; repeats return the same id. */
  requestId: string;
  workOrderId: string;
  disposition: CancelDisposition;
  /** `null` when no run existed at all. */
  runId: string | null;
  runState: string | null;
  runStateBefore: string | null;
  workOrderState: WorkOrderState;
  workOrderStateBefore: WorkOrderState;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  /** Null unless a run is actually in `stopping`. */
  stopRequestedAt: string | null;
  /**
   * True only for `canceled-unclaimed`: the queue entry is gone and no lease is
   * left to wait for. An in-flight cancel is always `false` — the slot is still
   * held, and RP-Q12 releases it on the exit proof.
   */
  leaseReleased: boolean;
  /** How many times this same intent has been requested. */
  attempts: number;
  /** The order version after the call (unchanged on a repeat). */
  version: number;
  /** True when this call merely re-recorded an intent that already existed. */
  alreadyRequested: boolean;
  /** True when the command key replayed an earlier result. */
  replayed: boolean;
}

export interface CancelRequestRecord {
  requestId: string;
  projectId: string;
  workOrderId: string;
  runId: string | null;
  disposition: CancelDisposition;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  runStateBefore: string | null;
  runStateAfter: string | null;
  orderStateBefore: string;
  orderStateAfter: string;
  leaseReleased: boolean;
  attempts: number;
}

export interface CancelDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  newId?: () => string;
  now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function assertReason(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("取消必须说明理由", { field: "reason" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw apiError.validation("取消必须说明理由", { field: "reason" });
  }
  if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
    throw apiError.validation(`理由最多 ${MAX_CANCEL_REASON_LENGTH} 个字符`, { field: "reason" });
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
  if (trimmed.length > 200) {
    throw apiError.validation("commandKey 最多 200 个字符", { field: "commandKey" });
  }
  return trimmed;
}

interface OrderRow {
  id: string;
  state: WorkOrderState;
  mode: string;
  version: number;
  work_order_key: string;
}

interface RunRow {
  id: string;
  state: string;
  stop_requested_at: Date | null;
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    `SELECT id, state, mode, version, work_order_key
       FROM work_orders
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

/**
 * The one active run behind an order, locked.
 *
 * The partial unique index `runs_one_active_per_order` guarantees at most one, so
 * `LIMIT 1` is a fact rather than a coin flip.
 */
async function lockActiveRun(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, state, stop_requested_at
       FROM runs
      WHERE project_id = $1 AND work_order_id = $2
        AND state IN ('queued', 'claimed', 'running', 'stopping')
      ORDER BY queue_seq DESC
      LIMIT 1
      FOR UPDATE`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function readRequestRow(
  client: PoolClient | Pool,
  runId: string | null,
  workOrderId: string,
): Promise<{ id: string; attempts: number } | null> {
  const result =
    runId === null
      ? await client.query<{ id: string; attempts: number }>(
          `SELECT id, attempts FROM run_stop_requests
            WHERE work_order_id = $1 AND run_id IS NULL`,
          [workOrderId],
        )
      : await client.query<{ id: string; attempts: number }>(
          `SELECT id, attempts FROM run_stop_requests WHERE run_id = $1`,
          [runId],
        );
  return result.rows[0] ?? null;
}

/**
 * Ask for a work order to stop.
 *
 * Order of work inside the transaction: project lock, order lock, active-run
 * lock, then write. Every refusal happens before anything is written, except
 * the repeat counter — a repeated request is a real request, it just is not a
 * new fact.
 */
export async function cancelWorkOrder(
  deps: CancelDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: CancelInput,
): Promise<CancelResult> {
  await requireProjectRole(deps, principal, projectId, CANCEL_PERMISSION);

  const project = assertUuid(projectId, "projectId");
  const orderId = assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const reason = assertReason(input.reason);
  const commandKey = assertCommandKey(input.commandKey);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const requestedAt = now.toISOString();

  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  const requestHash = hashRequest(
    canonicalJson({ projectId: project, workOrderId: orderId, expectedVersion, reason }),
  );

  const write = async (client: PoolClient): Promise<CancelResult> => {
    await lockProject(client, project);

    const order = await lockOrder(client, project, orderId);
    if (order === null) throw apiError.notFound("工单不存在或无权访问");

    if (order.state === "done") {
      throw new ApiError("CONFLICT", "工单已完成，没有可以取消的执行", {
        workOrderId: orderId,
        state: order.state,
      });
    }
    if (order.state === "canceled") {
      throw new ApiError("CONFLICT", "工单已经取消过了", {
        workOrderId: orderId,
        state: order.state,
      });
    }

    const run = await lockActiveRun(client, project, orderId);

    // ---------------------------------------------------------------- already
    // Both doors into "we already asked": the run is stopping, or the order is
    // canceling while the run is still holding its slot. Recording a second
    // intent row here would make "cancel pressed twice" look like two events.
    const alreadyStopping =
      (run !== null && run.state === "stopping") || order.state === "canceling";

    if (alreadyStopping) {
      const existing = await readRequestRow(client, run?.id ?? null, orderId);
      if (existing === null) {
        throw apiError.internal("工单已处于停止流程，但没有对应的取消记录；数据不一致");
      }
      const bumped = await client.query<{ attempts: number }>(
        "UPDATE run_stop_requests SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts",
        [existing.id],
      );
      const attempts = bumped.rows[0]?.attempts ?? existing.attempts + 1;
      return {
        requestId: existing.id,
        workOrderId: orderId,
        disposition: run === null ? "canceled-without-run" : "stop-requested",
        runId: run?.id ?? null,
        runState: run?.state ?? null,
        runStateBefore: run?.state ?? null,
        workOrderState: order.state,
        workOrderStateBefore: order.state,
        reason,
        requestedBy: principal.id,
        requestedAt,
        stopRequestedAt: run?.stop_requested_at?.toISOString() ?? null,
        leaseReleased: false,
        attempts,
        version: order.version,
        alreadyRequested: true,
        replayed: false,
      };
    }

    // A repeat is a repeat whatever the caller's version is: the intent already
    // exists, and answering "your version is stale" would hide the fact that the
    // cancel went through. Every other path does check the version.
    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId: orderId },
      );
    }

    // -------------------------------------------------------------- no-run path
    if (run === null) {
      const event = order.state === "draft" ? "discard" : "cancel";
      const next = transitionOrExplain(order.state, event, order.mode, orderId);
      await client.query(
        `UPDATE work_orders
            SET state = $3, version = version + 1, updated_at = now()
          WHERE project_id = $1 AND id = $2`,
        [project, orderId, next],
      );
      const nextVersion = order.version + 1;

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO run_stop_requests
                (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
                 requested_at, run_state_before, run_state_after, order_state_before,
                 order_state_after, lease_released, attempts)
         VALUES ($1, $2, NULL, $3, 'canceled-without-run', $4, $5, $6, NULL, NULL, $7, $8, false, 1)
         RETURNING id`,
        [newId(), project, orderId, reason, principal.id, requestedAt, order.state, next],
      );
      const requestId = inserted.rows[0]?.id;
      if (requestId === undefined) throw apiError.internal("刚写入的取消记录无法读回");

      await appendProjectEvent(client, {
        projectId: project,
        type: CANCEL_EVENT,
        resourceId: orderId,
        version: nextVersion,
        summary: {
          requestId,
          workOrderId: orderId,
          key: order.work_order_key,
          disposition: "canceled-without-run",
          runId: null,
          runState: null,
          orderStateBefore: order.state,
          orderStateAfter: next,
          reason,
          requestedBy: principal.id,
          requestedAt,
          leaseReleased: false,
          attempts: 1,
          stopRequestedAt: null,
        },
      });

      return {
        requestId,
        workOrderId: orderId,
        disposition: "canceled-without-run",
        runId: null,
        runState: null,
        runStateBefore: null,
        workOrderState: next,
        workOrderStateBefore: order.state,
        reason,
        requestedBy: principal.id,
        requestedAt,
        stopRequestedAt: null,
        leaseReleased: false,
        attempts: 1,
        version: nextVersion,
        alreadyRequested: false,
        replayed: false,
      };
    }

    // ------------------------------------------------------- queued, unclaimed
    if (run.state === "queued") {
      // No process, no lease, no session: both halves end in one transaction.
      const next = transitionOrExplain(order.state, "cancel", order.mode, orderId);
      await client.query(
        `UPDATE runs SET state = 'canceled', canceled_at = $2 WHERE id = $1 AND state = 'queued'`,
        [run.id, requestedAt],
      );
      await client.query(
        `UPDATE work_orders
            SET state = $3, version = version + 1, updated_at = now()
          WHERE project_id = $1 AND id = $2`,
        [project, orderId, next],
      );
      const nextVersion = order.version + 1;

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO run_stop_requests
                (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
                 requested_at, run_state_before, run_state_after, order_state_before,
                 order_state_after, lease_released, attempts)
         VALUES ($1, $2, $3, $4, 'canceled-unclaimed', $5, $6, $7, 'queued', 'canceled', $8, $9, true, 1)
         RETURNING id`,
        [newId(), project, run.id, orderId, reason, principal.id, requestedAt, order.state, next],
      );
      const requestId = inserted.rows[0]?.id;
      if (requestId === undefined) throw apiError.internal("刚写入的取消记录无法读回");

      await appendProjectEvent(client, {
        projectId: project,
        type: CANCEL_EVENT,
        resourceId: orderId,
        version: nextVersion,
        summary: {
          requestId,
          workOrderId: orderId,
          key: order.work_order_key,
          disposition: "canceled-unclaimed",
          runId: run.id,
          runState: "canceled",
          orderStateBefore: order.state,
          orderStateAfter: next,
          reason,
          requestedBy: principal.id,
          requestedAt,
          leaseReleased: true,
          attempts: 1,
          stopRequestedAt: null,
        },
      });

      return {
        requestId,
        workOrderId: orderId,
        disposition: "canceled-unclaimed",
        runId: run.id,
        runState: "canceled",
        runStateBefore: "queued",
        workOrderState: next,
        workOrderStateBefore: order.state,
        reason,
        requestedBy: principal.id,
        requestedAt,
        stopRequestedAt: null,
        leaseReleased: true,
        attempts: 1,
        version: nextVersion,
        alreadyRequested: false,
        replayed: false,
      };
    }

    // ---------------------------------------------------- claimed or in flight
    // The slot is occupied. Write the intent, move the run to `stopping`, and move
    // the order along whatever edge the state machine allows from where it is.
    const orderEvent = order.state === "queued" ? "claim_stop" : "stop";
    let nextOrderState: WorkOrderState | null = null;
    if (order.state !== "canceling") {
      nextOrderState = transitionOrExplain(order.state, orderEvent, order.mode, orderId);
    }

    await client.query(
      `UPDATE runs
          SET state = 'stopping',
              stop_requested_at = COALESCE(stop_requested_at, $2),
              stop_requested_by = COALESCE(stop_requested_by, $3)
        WHERE id = $1 AND state IN ('claimed', 'running')`,
      [run.id, requestedAt, principal.id],
    );

    let nextVersion = order.version;
    if (nextOrderState !== null && nextOrderState !== order.state) {
      await client.query(
        `UPDATE work_orders
            SET state = $3, version = version + 1, updated_at = now()
          WHERE project_id = $1 AND id = $2`,
        [project, orderId, nextOrderState],
      );
      nextVersion = order.version + 1;
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO run_stop_requests
              (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
               requested_at, run_state_before, run_state_after, order_state_before,
               order_state_after, lease_released, attempts)
       VALUES ($1, $2, $3, $4, 'stop-requested', $5, $6, $7, $8, 'stopping', $9, $10, false, 1)
       RETURNING id`,
      [
        newId(),
        project,
        run.id,
        orderId,
        reason,
        principal.id,
        requestedAt,
        run.state,
        order.state,
        nextOrderState ?? order.state,
      ],
    );
    const requestId = inserted.rows[0]?.id;
    if (requestId === undefined) throw apiError.internal("刚写入的取消记录无法读回");

    await appendProjectEvent(client, {
      projectId: project,
      type: CANCEL_EVENT,
      resourceId: orderId,
      version: nextVersion,
      summary: {
        requestId,
        workOrderId: orderId,
        key: order.work_order_key,
        disposition: "stop-requested",
        runId: run.id,
        runStateBefore: run.state,
        runStateAfter: "stopping",
        orderStateBefore: order.state,
        orderStateAfter: nextOrderState ?? order.state,
        reason,
        requestedBy: principal.id,
        requestedAt,
        leaseReleased: false,
        attempts: 1,
        stopRequestedAt: requestedAt,
      },
    });

    return {
      requestId,
      workOrderId: orderId,
      disposition: "stop-requested",
      runId: run.id,
      runState: "stopping",
      runStateBefore: run.state,
      workOrderState: nextOrderState ?? order.state,
      workOrderStateBefore: order.state,
      reason,
      requestedBy: principal.id,
      requestedAt,
      stopRequestedAt: requestedAt,
      leaseReleased: false,
      attempts: 1,
      version: nextVersion,
      alreadyRequested: false,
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
        operation: "workOrder.cancel",
        resourceId: orderId,
      },
      commandKey,
      requestHash,
      () => write(client),
    );
    return { ...outcome.value, replayed: outcome.replayed };
  });
}

function transitionOrExplain(
  from: WorkOrderState,
  event: "cancel" | "discard" | "stop" | "claim_stop",
  mode: string,
  workOrderId: string,
): WorkOrderState {
  try {
    const result = assertTransition({
      from,
      event,
      mode: mode === "manual" ? "manual" : "agent",
      actorKind: "human",
    });
    return result.next;
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${from}，无法从这一步取消：${error.reason}`,
        { workOrderId, state: from, event, reason: error.reason },
      );
    }
    throw error;
  }
}

/** The cancel request for one work order, or `null` when nobody asked. */
export async function readCancelRequest(
  deps: CancelDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<CancelRequestRecord | null> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const rows = await deps.pool.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS}
       FROM run_stop_requests
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY requested_at DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  const row = rows.rows[0];
  return row === undefined ? null : toRequest(row);
}

export async function listCancelRequests(
  deps: CancelDeps,
  principal: Principal,
  projectId: string,
  options: { limit?: number } = {},
): Promise<readonly CancelRequestRecord[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const limit = options.limit ?? DEFAULT_CANCEL_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CANCEL_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_CANCEL_PAGE_SIZE} 之间的整数`, {
      field: "limit",
    });
  }
  const rows = await deps.pool.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS}
       FROM run_stop_requests
      WHERE project_id = $1
      ORDER BY requested_at DESC
      LIMIT $2`,
    [projectId, limit],
  );
  return rows.rows.map(toRequest);
}

const REQUEST_COLUMNS = `id, project_id, work_order_id, run_id, disposition, reason,
         requested_by, requested_at, run_state_before, run_state_after,
         order_state_before, order_state_after, lease_released, attempts`;

interface RequestRow {
  id: string;
  project_id: string;
  work_order_id: string;
  run_id: string | null;
  disposition: string;
  reason: string;
  requested_by: string;
  requested_at: Date;
  run_state_before: string | null;
  run_state_after: string | null;
  order_state_before: string;
  order_state_after: string;
  lease_released: boolean;
  attempts: number;
}

function toRequest(row: RequestRow): CancelRequestRecord {
  return {
    requestId: row.id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    runId: row.run_id,
    disposition: row.disposition as CancelDisposition,
    reason: row.reason,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at.toISOString(),
    runStateBefore: row.run_state_before,
    runStateAfter: row.run_state_after,
    orderStateBefore: row.order_state_before,
    orderStateAfter: row.order_state_after,
    leaseReleased: row.lease_released,
    attempts: row.attempts,
  };
}

/**
 * What the operator should be told right now.
 *
 * The three dispositions are not interchangeable in the UI: "queued and
 * cancelled" is finished, "stop requested" is waiting on a machine, and "no run"
 * is a plain order cancellation. RP-U28 renders this string verbatim.
 */
export function describeCancel(
  result: Pick<CancelResult, "disposition" | "runState" | "attempts" | "alreadyRequested">,
): { label: string; waiting: boolean; finished: boolean; repeats: number } {
  const label = CANCEL_DISPOSITION_LABELS[result.disposition];
  const waiting = result.disposition === "stop-requested";
  const finished = result.disposition !== "stop-requested";
  return {
    label,
    waiting,
    finished,
    repeats: Math.max(0, result.attempts - 1),
  };
}
