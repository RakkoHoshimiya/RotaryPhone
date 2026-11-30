import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResult } from "pg";

import type { CapabilitySet } from "@rotaryphone/contracts";

import { withReceipt, canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { selectInstance } from "../harness/instances.ts";
import type { HarnessInstanceConfig, InstanceSelection } from "../harness/instances.ts";
import { WORK_ORDER_COLUMNS } from "./draft.ts";

/**
 * Choosing the machine a work order will run on.
 *
 * Three separations are load-bearing here and each is enforced somewhere
 * different:
 *
 * * **Selection is not execution.** This module writes `(instance_id,
 *   config_version, model)`. Dispatch (RP-Q01) copies that triple into the run
 *   row; nothing here starts a process or touches the workspace.
 * * **Selection is not permission.** The instance catalog is machine-wide
 *   (RP-H01), so "which instances exist" is answered by platform admins, while
 *   "may this project point this order at that machine" is a project question
 *   answered by the project role below. Neither subsumes the other.
 * * **Selection is not the draft.** The draft is frozen by publication; which
 *   machine runs it is a dispatch decision that stays editable while the order
 *   is still schedulable, and every change is kept as history.
 */

export const HARNESS_SELECTION_PERMISSION = "workOrder.dispatch" as const;

/**
 * States in which reassignment is refused.
 *
 * A running order is bound to the machine actually executing it; changing the
 * row would make the record disagree with the process. `queued` and `canceling`
 * are refused for the same reason from the other side: dispatch has already
 * read the selection, so the new value would apply to nothing and the queue
 * would silently disagree with the order.
 */
export const FROZEN_STATES = ["queued", "running", "waiting_input", "canceling"] as const;

/** Terminal orders keep the machine that produced their evidence. */
export const CLOSED_STATES = ["done", "canceled"] as const;

export const MAX_MODEL_LENGTH = 200;
export const MAX_REASON_LENGTH = 500;

export interface HarnessSelection {
  workOrderId: string;
  instanceId: string;
  instanceName: string;
  kind: string;
  configVersion: number;
  model: string;
  reasoningEffort: string | null;
  version: number;
  selectedBy: string;
  selectedAt: string;
  updatedAt: string;
}

export interface SelectHarnessInput {
  instanceId: string;
  configRevision?: number;
  model?: string;
  reasoningEffort?: string | null;
  expectedVersion: number;
  reason?: string;
  commandKey: string;
}

export interface HarnessSelectionDeps extends ProjectGuardDeps {
  /**
   * Platform administrators, passed straight through to `selectInstance`.
   *
   * Not merged into the project guard on purpose: the catalog is machine-wide
   * and only admins read it, while selection authority is a project role. This
   * struct carries both so a caller cannot accidentally satisfy one without the
   * other.
   */
  admins?: readonly string[];
  newId?: () => string;
  now?: () => Date;
}

export interface HarnessSelectionRecord extends HarnessSelection {
  instance: InstanceSelection;
}

interface OrderRow {
  id: string;
  state: string;
  mode: string;
  version: number;
  work_order_key: string;
}

interface SelectionRow {
  work_order_id: string;
  instance_id: string;
  config_version: number;
  model: string;
  reasoning_effort: string | null;
  version: number;
  selected_by: string;
  selected_at: Date;
  updated_at: Date;
  instance_name: string;
  kind: string;
}

const SELECTION_COLUMNS = `s.work_order_id, s.instance_id, s.config_version, s.model, s.reasoning_effort,
       s.version, s.selected_by, s.selected_at, s.updated_at,
       i.name AS instance_name, i.kind`;

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Resolves the model actually frozen onto the order.
 *
 * An implicit default would be a second source of truth: the operator edits the
 * instance's default model and every already-planned order changes meaning at
 * once. So the resolved value is written down, and only the *absence* of a
 * model is refused rather than papered over.
 */
export function resolveModel(raw: unknown, config: HarnessInstanceConfig): string {
  const candidate = raw === undefined || raw === null ? config.model : raw;
  if (typeof candidate !== "string" || candidate.trim() === "") {
    throw apiError.validation("必须为工单指定模型；实例本身没有默认模型", { field: "model" });
  }
  const model = candidate.trim();
  if (model.length > MAX_MODEL_LENGTH || !MODEL_PATTERN.test(model)) {
    throw apiError.validation(`模型名不合法：${model}`, { field: "model" });
  }
  return model;
}

export function resolveReasoningEffort(raw: unknown, config: HarnessInstanceConfig): string | null {
  const candidate = raw === undefined ? config.reasoningEffort : raw;
  if (candidate === undefined || candidate === null || candidate === "") return null;
  if (typeof candidate !== "string" || !EFFORT_PATTERN.test(candidate)) {
    throw apiError.validation(`推理强度不合法：${String(candidate)}`, { field: "reasoningEffort" });
  }
  return candidate;
}

export function assertReason(reason: unknown): string | null {
  if (reason === undefined || reason === null || reason === "") return null;
  if (typeof reason !== "string") throw apiError.validation("reason 必须是字符串", { field: "reason" });
  const trimmed = reason.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_REASON_LENGTH) {
    throw apiError.validation(`reason 不能超过 ${MAX_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  return trimmed;
}

function toSelection(row: SelectionRow): HarnessSelection {
  return {
    workOrderId: row.work_order_id,
    instanceId: row.instance_id,
    instanceName: row.instance_name,
    kind: row.kind,
    configVersion: row.config_version,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    version: row.version,
    selectedBy: row.selected_by,
    selectedAt: row.selected_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Selects (or re-selects) the harness instance for one work order.
 *
 * Refusals, and why each is a different status:
 * - not schedulable any more (`queued`/`running`/…) → 409: the order is fine,
 *   the moment is wrong.
 * - `mode = manual` → 422: a human-executed order has no machine to choose;
 *   that is a draft-shape mistake, not a conflict with current state.
 * - stale `expectedVersion` → 409 with the current version, so the caller can
 *   retry against what is actually there.
 * - disabled instance / stale `configRevision` / unhealthy instance → whatever
 *   `selectInstance` says, so there is exactly one place that decides whether an
 *   instance is dispatchable.
 */
export async function selectHarness(
  deps: HarnessSelectionDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: SelectHarnessInput,
): Promise<HarnessSelectionRecord> {
  await requireProjectRole(deps, principal, projectId, HARNESS_SELECTION_PERMISSION);
  if (typeof workOrderId !== "string" || workOrderId === "") {
    throw apiError.validation("workOrderId 不能为空", { field: "workOrderId" });
  }
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  if (typeof input.instanceId !== "string" || input.instanceId === "") {
    throw apiError.validation("instanceId 不能为空", { field: "instanceId" });
  }
  if (
    input.configRevision !== undefined &&
    (!Number.isInteger(input.configRevision) || input.configRevision < 1)
  ) {
    throw apiError.validation("configRevision 必须是正整数", { field: "configRevision" });
  }
  const reason = assertReason(input.reason);

  const requestHash = hashRequest(
    canonicalJson({
      projectId,
      workOrderId,
      instanceId: input.instanceId,
      configRevision: input.configRevision ?? null,
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      expectedVersion: input.expectedVersion,
    }),
  );

  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "workOrder.selectHarness", resourceId: workOrderId },
      input.commandKey,
      requestHash,
      async () => {
        // The order row is locked first: two concurrent selections must not both
        // read "this order is still ready" and then write different instances.
        const locked: QueryResult<OrderRow> = await client.query<OrderRow>(
          `SELECT id, state, mode, version, work_order_key
             FROM work_orders
            WHERE project_id = $1 AND id = $2
            FOR UPDATE`,
          [projectId, workOrderId],
        );
        const order = locked.rows[0];
        if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

        if ((FROZEN_STATES as readonly string[]).includes(order.state)) {
          throw new ApiError("CONFLICT", `工单当前处于 ${order.state}，不能更改执行实例`, {
            workOrderId,
            state: order.state,
          });
        }
        if ((CLOSED_STATES as readonly string[]).includes(order.state)) {
          throw new ApiError("CONFLICT", `工单已结束（${order.state}），执行记录保留原实例`, {
            workOrderId,
            state: order.state,
          });
        }
        if (order.mode !== "agent") {
          throw apiError.validation("人工作业不占用执行实例；请先切换为自动执行", { field: "mode" });
        }
        if (order.version !== input.expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
            { currentVersion: order.version, workOrderId },
          );
        }

        // Resolved once, then written down: re-reading the catalog after this
        // point could return a newer config than the one being frozen.
        const instance = await selectInstance(deps, input.instanceId, {
          configVersion: input.configRevision,
        });
        const model = resolveModel(input.model, instance.config);
        const reasoningEffort = resolveReasoningEffort(input.reasoningEffort, instance.config);

        const previous: QueryResult<SelectionRow> = await client.query<SelectionRow>(
          `SELECT ${SELECTION_COLUMNS}
             FROM work_order_harness_selections s
             JOIN harness_instances i ON i.id = s.instance_id
            WHERE s.project_id = $1 AND s.work_order_id = $2`,
          [projectId, workOrderId],
        );
        const prior = previous.rows[0];

        const written: QueryResult<SelectionRow> = await client.query<SelectionRow>(
          `WITH upsert AS (
             INSERT INTO work_order_harness_selections
                    (project_id, work_order_id, instance_id, config_version, model,
                     reasoning_effort, version, selected_by, selected_at, updated_at)
             VALUES ($1, $2, $3::uuid, $4, $5, $6, 1, $7, now(), now())
             ON CONFLICT (work_order_id) DO UPDATE
                SET instance_id = EXCLUDED.instance_id,
                    config_version = EXCLUDED.config_version,
                    model = EXCLUDED.model,
                    reasoning_effort = EXCLUDED.reasoning_effort,
                    version = work_order_harness_selections.version + 1,
                    selected_by = EXCLUDED.selected_by,
                    updated_at = now()
             RETURNING *
           )
           SELECT ${SELECTION_COLUMNS.replaceAll("s.", "upsert.")}
             FROM upsert
             JOIN harness_instances i ON i.id = upsert.instance_id`,
          [
            projectId,
            workOrderId,
            instance.instanceId,
            instance.configVersion,
            model,
            reasoningEffort,
            principal.id,
          ],
        );
        const row = written.rows[0];
        if (row === undefined) throw apiError.internal("保存执行实例选择后无法读回");

        // History is written even when nothing changed in substance: an operator
        // re-confirming the same instance is still a decision someone made at a
        // time, and the absence of a row would read as "nobody looked".
        await client.query(
          `INSERT INTO work_order_harness_history
                  (id, project_id, work_order_id, previous_instance_id, instance_id,
                   previous_config_version, config_version, previous_model, model,
                   reasoning_effort, order_state, reason, actor, recorded_at)
           VALUES ($1::uuid, $2, $3, $4::uuid, $5::uuid, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
          [
            (deps.newId ?? (() => randomUUID()))(),
            projectId,
            workOrderId,
            prior?.instance_id ?? null,
            instance.instanceId,
            prior?.config_version ?? null,
            instance.configVersion,
            prior?.model ?? null,
            model,
            reasoningEffort,
            order.state,
            reason,
            principal.id,
          ],
        );

        await client.query(
          `UPDATE work_orders SET version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2`,
          [projectId, workOrderId],
        );
        const nextVersion = order.version + 1;

        await appendProjectEvent(client, {
          projectId,
          type: "work_order.harness_selected",
          resourceId: workOrderId,
          version: nextVersion,
          // Scalars only: the event log is a notification, not a store. The
          // selection itself is read back from its own table.
          summary: {
            workOrderId,
            instanceId: instance.instanceId,
            configVersion: instance.configVersion,
            model,
            previousInstanceId: prior?.instance_id ?? "",
            orderState: order.state,
          },
        });

        return { ...toSelection(row), instance };
      },
    );
    return outcome.value;
  });
}

/** Reads the current selection, or `null` when the order has none yet. */
export async function readHarnessSelection(
  deps: HarnessSelectionDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<HarnessSelection | null> {
  await requireProjectRole(deps, principal, projectId, "workOrder.read");
  const { rows } = await deps.pool.query<SelectionRow>(
    `SELECT ${SELECTION_COLUMNS}
       FROM work_order_harness_selections s
       JOIN harness_instances i ON i.id = s.instance_id
      WHERE s.project_id = $1 AND s.work_order_id = $2`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  return row === undefined ? null : toSelection(row);
}

export interface HarnessSelectionChange {
  id: string;
  instanceId: string;
  configVersion: number;
  previousInstanceId: string | null;
  previousConfigVersion: number | null;
  model: string;
  previousModel: string | null;
  reasoningEffort: string | null;
  orderState: string;
  reason: string | null;
  actor: string;
  recordedAt: string;
}

/** The audit trail an operator reads after "who moved this order". */
export async function harnessSelectionHistory(
  deps: HarnessSelectionDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<readonly HarnessSelectionChange[]> {
  await requireProjectRole(deps, principal, projectId, "workOrder.read");
  const { rows } = await deps.pool.query<{
    id: string;
    instance_id: string;
    config_version: number;
    previous_instance_id: string | null;
    previous_config_version: number | null;
    model: string;
    previous_model: string | null;
    reasoning_effort: string | null;
    order_state: string;
    reason: string | null;
    actor: string;
    recorded_at: Date;
  }>(
    `SELECT id, instance_id, config_version, previous_instance_id, previous_config_version,
            model, previous_model, reasoning_effort, order_state, reason, actor, recorded_at
       FROM work_order_harness_history
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY recorded_at DESC, id DESC`,
    [projectId, workOrderId],
  );
  return rows.map((row) => ({
    id: row.id,
    instanceId: row.instance_id,
    configVersion: row.config_version,
    previousInstanceId: row.previous_instance_id,
    previousConfigVersion: row.previous_config_version,
    model: row.model,
    previousModel: row.previous_model,
    reasoningEffort: row.reasoning_effort,
    orderState: row.order_state,
    reason: row.reason,
    actor: row.actor,
    recordedAt: row.recorded_at.toISOString(),
  }));
}

/**
 * The selection a dispatch may copy into a run.
 *
 * Separate from `readHarnessSelection` on purpose: dispatch must not fall back
 * to "no selection, pick the default", so a missing selection is an error here
 * rather than `null`.
 */
export async function requireHarnessSelection(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<{ selection: HarnessSelection; capabilities: CapabilitySet }> {
  const { rows } = await client.query<SelectionRow & { capabilities: unknown }>(
    `SELECT ${SELECTION_COLUMNS}, v.capabilities
       FROM work_order_harness_selections s
       JOIN harness_instances i ON i.id = s.instance_id
       JOIN harness_instance_versions v
         ON v.instance_id = s.instance_id AND v.version = s.config_version
      WHERE s.project_id = $1 AND s.work_order_id = $2`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw apiError.dependencyNotReady("工单尚未选择执行实例");
  }
  return { selection: toSelection(row), capabilities: row.capabilities as CapabilitySet };
}
