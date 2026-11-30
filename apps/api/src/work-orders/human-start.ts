/**
 * Starting a work order that a person executes.
 *
 * Agent orders begin in one place: dispatch (RP-Q01) hands the published text to
 * a runner, the runner claims it (RP-Q02) and the run's own confirmation moves
 * the order to `running`. A manual order has no runner, no lease and no machine,
 * so without this command the `ready → running` edge would be unreachable and the
 * state machine would silently lose a whole mode of work.
 *
 * Five rules shape this module.
 *
 * 1. **The only door for `mode = manual`.** The domain refuses `start` on a
 *    `ready` order when `mode` is `agent` ("queued orders start only on native
 *    confirmation"), and dispatch refuses manual orders. This module closes the
 *    loop: it refuses anything that is not manual, so the two doors are
 *    disjoint and neither can be used to bypass the other.
 *
 * 2. **A person starts it, not a service.** The principal must be a human. A
 *    runner holding `workOrder.human` through a misconfigured grant would
 *    otherwise be able to type a human's start into the record, and the audit
 *    trail would name a process as the person who began the work.
 *
 * 3. **Starting is not progress and not completion.** RP-W11 records deliberate
 *    progress, RP-W12 submits the outcome for review. This module writes the
 *    start instant and nothing else: no summary, no evidence, no `review`, no
 *    `done`. An order that is started and abandoned stays `running` until a
 *    person says otherwise — which is exactly what "still running" should mean.
 *
 * 4. **No instance slot is consumed.** Nothing here reads or writes the harness
 *    catalog; a project with zero registered instances can start human work. The
 *    acceptance check "人工作业不占实例槽" is enforced by the absence of a touch,
 *    so the test asserts "no selection row appeared" rather than a count.
 *
 * 5. **The start instant is the event, not a second column.** `work_orders` has
 *    no `actual_start`: adding one would duplicate a fact already recorded in the
 *    timeline, and the two copies would eventually disagree after a rework. The
 *    event is written in the same transaction as the state change, is
 *    append-only, and its `recorded_at` is the start time the audit reads back.
 *
 * What this module does not do:
 *
 * - It does not assign a person. There is no assignee column (RP-W02 decided
 *   that); the order belongs to the owner of its feature, and the starter is
 *   whoever pressed the button — both are in the event.
 * - It does not check whether the human is "allowed to do the work". The
 *   project role decides that; this module only insists the actor is a person.
 * - It does not stop a human from starting work whose package was frozen. That
 *   check is shared with dispatch (`assertOrderNotFrozen`) so a freeze closes
 *   every door at once.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { assertTransition } from "@rotaryphone/domain";
import type { WorkOrderState } from "@rotaryphone/domain";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { assertOrderNotFrozen } from "../packages/freeze.ts";
import { WORK_ORDER_READ_PERMISSION } from "./draft.ts";

/**
 * Starting your own manual work.
 *
 * Deliberately `workOrder.human` and not `workOrder.dispatch`: dispatch decides
 * where work goes, this decides that a person picks up work already assigned to
 * the human track. An author holds `workOrder.human` and not `workOrder.dispatch`
 * — they may begin their own manual order but may not push anything out.
 */
export const HUMAN_START_PERMISSION = "workOrder.human" as const;

/** The only state a human may start from. */
export const HUMAN_STARTABLE_STATES: readonly WorkOrderState[] = ["ready"];

/** Where a started order lands. Spelled out so the test can assert it once. */
export const HUMAN_STARTED_STATE: WorkOrderState = "running";

export const HUMAN_START_EVENT = "work_order.human_started" as const;

/** Reason text limit mirrors the other human commands; there is no free-text here. */
export const MAX_HUMAN_START_NOTE_LENGTH = 500;

export interface HumanStartInput {
  /**
   * Version the caller read. A stale value means someone else already moved the
   * order — including "somebody already started it".
   */
  expectedVersion: number;
  /** Optional note kept in the event, for "started late because X". */
  note?: string;
  /**
   * Idempotency key. Optional here because a start is naturally idempotent at
   * the state level: the second attempt sees `running` and is refused. Supplying
   * a key turns a network retry into a replay instead of a refusal.
   */
  commandKey?: string;
}

export interface HumanStartDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

/** What a reader sees after the fact: who started it, and when. */
export interface HumanStartRecord {
  workOrderId: string;
  startedAt: string;
  startedBy: string;
  /** `published_revision` at the moment of the start, for reproducibility. */
  publishedRevision: number | null;
  fromState: string;
  toState: string;
  note: string | null;
  /** Timeline position, so a caller can order starts against other events. */
  eventSeq: string;
}

export interface HumanStartResult {
  workOrderId: string;
  fromState: string;
  toState: string;
  version: number;
  startedAt: string;
  startedBy: string;
  /** True when the same command key was replayed rather than executed twice. */
  replayed: boolean;
}

interface OrderRow {
  id: string;
  state: string;
  mode: string;
  version: number;
  work_order_key: string;
  published_revision: number | null;
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

function assertUuid(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  ) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertExpectedVersion(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return raw as number;
}

function assertNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("note 必须是字符串", { field: "note" });
  }
  const text = raw.trim();
  if (text.length > MAX_HUMAN_START_NOTE_LENGTH) {
    throw apiError.validation(`note 不能超过 ${MAX_HUMAN_START_NOTE_LENGTH} 个字符`, { field: "note" });
  }
  return text.length === 0 ? null : text;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

/**
 * Starts a manual work order.
 *
 * Refusals, and why each is a different shape:
 * - service principal → 403: the record would name a process as the starter.
 * - `mode = agent` → 422: wrong track, not a conflict with what is happening.
 * - not `ready` (already running / canceled / done) → 409 with the state, since
 *   the order is fine and the moment is wrong.
 * - stale `expectedVersion` → 409 carrying the current version.
 * - unpublished (`published_revision IS NULL`) → 422: there is no agreed text
 *   to execute, so starting would produce work nobody can compare against.
 * - frozen package → 409, reusing the shared predicate from RP-W07.
 * - unfinished prerequisites → 409 `DEPENDENCY_NOT_READY`.
 */
export async function startHumanWorkOrder(
  deps: HumanStartDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: HumanStartInput,
): Promise<HumanStartResult> {
  await requireProjectRole(deps, principal, projectId, HUMAN_START_PERMISSION);
  if (principal.kind !== "human") {
    throw apiError.forbidden("人工开工只能由本人发起，受托服务不能代签");
  }
  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const note = assertNote(input.note);
  const commandKey = assertCommandKey(input.commandKey);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }
  const startedAt = now.toISOString();

  const requestHash = hashRequest(
    canonicalJson({ projectId, workOrderId, expectedVersion, note }),
  );

  const run = async (client: PoolClient): Promise<HumanStartResult> => {
    const locked = await client.query<OrderRow>(
      `SELECT id, state, mode, version, work_order_key, published_revision
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [projectId, workOrderId],
    );
    const order = locked.rows[0];
    if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

    if (order.mode !== "manual") {
      throw apiError.validation("自动执行的工单由调度派工，不能人工开工", { field: "mode" });
    }
    if (order.published_revision === null) {
      throw apiError.validation("工单尚未发布，没有可执行的文本", { field: "publishedRevision" });
    }
    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId },
      );
    }
    if (!HUMAN_STARTABLE_STATES.includes(order.state as WorkOrderState)) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${order.state}，不能人工开工`,
        { workOrderId, state: order.state, startable: [...HUMAN_STARTABLE_STATES] },
      );
    }

    // The domain decides whether this edge exists at all. Routing through it
    // means a future change to the table cannot leave this module behind.
    let next: WorkOrderState;
    try {
      const result = assertTransition({
        from: order.state as WorkOrderState,
        event: "start",
        mode: "manual",
        actorKind: "human",
      });
      next = result.next;
    } catch (error) {
      throw apiError.validation(
        `状态机不允许从 ${order.state} 人工开工：${(error as Error).message}`,
        { field: "state" },
      );
    }
    if (next !== HUMAN_STARTED_STATE) {
      throw apiError.internal(`状态机给出的人工开工目标是 ${next}，期望 ${HUMAN_STARTED_STATE}`);
    }

    // Same predicate dispatch and claim use, so a freeze closes every door.
    await assertOrderNotFrozen(client, projectId, workOrderId);

    const blocked = await client.query<{ number: number; state: string }>(
      `SELECT w.number, w.state
         FROM work_order_dependencies d
         JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.depends_on_id
        WHERE d.project_id = $1 AND d.work_order_id = $2 AND w.state <> 'done'
        ORDER BY w.number`,
      [projectId, workOrderId],
    );
    if (blocked.rows.length > 0) {
      throw new ApiError(
        "DEPENDENCY_NOT_READY",
        `前置工单尚未完成：${blocked.rows.map((r) => `WO-${String(r.number).padStart(3, "0")}`).join("、")}`,
        {
          workOrderId,
          prerequisites: blocked.rows.map((r) => ({ number: r.number, state: r.state })),
        },
      );
    }

    await client.query(
      `UPDATE work_orders
          SET state = $3, version = version + 1, updated_at = now()
        WHERE project_id = $1 AND id = $2`,
      [projectId, workOrderId, next],
    );
    const nextVersion = order.version + 1;

    await appendProjectEvent(client, {
      projectId,
      type: HUMAN_START_EVENT,
      resourceId: workOrderId,
      version: nextVersion,
      // This event is the durable record of the start, not a pointer to one:
      // there is no `actual_start` column to read instead.
      summary: {
        workOrderId,
        key: order.work_order_key,
        fromState: order.state,
        toState: next,
        mode: order.mode,
        startedBy: principal.id,
        startedAt,
        publishedRevision: order.published_revision,
        note,
      },
    });

    return {
      workOrderId,
      fromState: order.state,
      toState: next,
      version: nextVersion,
      startedAt,
      startedBy: principal.id,
      replayed: false,
    };
  };

  if (commandKey === undefined) {
    return withTransaction(deps.pool, run);
  }
  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "workOrder.humanStart",
        resourceId: workOrderId,
      },
      commandKey,
      requestHash,
      () => run(client),
    );
    // A replayed receipt hands back the first outcome; the flag is the only
    // honest way to tell "this started now" from "this started a minute ago".
    return { ...outcome.value, replayed: outcome.replayed };
  });
}

/**
 * The start record for one order, or `null` if no person has started it.
 *
 * Reads the timeline rather than a denormalised column: a rework that sends the
 * order back to `ready` does not erase the fact that someone once started it.
 */
export async function readHumanStart(
  deps: HumanStartDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<HumanStartRecord | null> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const { rows } = await deps.pool.query<{
    seq: string;
    summary: Record<string, unknown>;
  }>(
    `SELECT seq, summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, workOrderId, HUMAN_START_EVENT],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return toRecord(row.seq, row.summary, workOrderId);
}

/** Every start recorded for one order, oldest first — the rework history. */
export async function listHumanStarts(
  deps: HumanStartDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<readonly HumanStartRecord[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const { rows } = await deps.pool.query<{
    seq: string;
    summary: Record<string, unknown>;
  }>(
    `SELECT seq, summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq`,
    [projectId, workOrderId, HUMAN_START_EVENT],
  );
  return rows.map((row) => toRecord(row.seq, row.summary, workOrderId));
}

/**
 * True when the order is manual and has never been started.
 *
 * Exported because the UI (RP-U33) needs to decide whether to show the button
 * without duplicating "which states count as startable".
 */
export async function humanStartAvailable(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<boolean> {
  const { rows } = await reader.query<{ state: string; mode: string }>(
    `SELECT state, mode FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  if (row === undefined) return false;
  return row.mode === "manual" && HUMAN_STARTABLE_STATES.includes(row.state as WorkOrderState);
}

function toRecord(
  seq: string,
  summary: Record<string, unknown>,
  workOrderId: string,
): HumanStartRecord {
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const startedAt = text(summary["startedAt"]);
  const published = summary["publishedRevision"];
  return {
    workOrderId,
    startedAt: startedAt === "" ? new Date(0).toISOString() : startedAt,
    startedBy: text(summary["startedBy"]),
    publishedRevision: typeof published === "number" ? published : null,
    fromState: text(summary["fromState"]),
    toState: text(summary["toState"]),
    note: text(summary["note"]) === "" ? null : text(summary["note"]),
    eventSeq: seq,
  };
}

/** Kept for callers that only need a fresh id for a related record. */
export function newHumanStartId(deps: HumanStartDeps): string {
  return (deps.newId ?? (() => randomUUID()))();
}
