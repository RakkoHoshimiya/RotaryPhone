/**
 * Scheduling inputs: what a human tells the scheduler, as opposed to what the
 * scheduler derives.
 *
 * The forecast (RP-P03) is a pure function over tasks, edges, slots and "now".
 * Everything it cannot know — how long a task really takes, which date the owner
 * has committed to, which resource it may use, and the earliest moment a
 * dispatcher may start it — arrives through this module.
 *
 * Four rules keep the split honest.
 *
 * 1. **Changing a forecast never changes dispatch.** A new estimate or a moved
 *    plan date updates the prediction only. `notBefore` is the one field that
 *    holds dispatch back, and it is only set when it is named explicitly. If
 *    editing a plan could silently block a ready order, nobody would dare edit
 *    the plan.
 *
 * 2. **The whole project shares one version.** `expectedVersion` is checked
 *    against `schedule_input_state`, not against individual rows. A schedule
 *    patch is reviewed as a single decision ("push these five into next week"),
 *    and per-row versions would let half of it apply while the other half
 *    reported a conflict whose cause the operator cannot see.
 *
 * 3. **Clearing a date is recorded.** Setting `planned_start` back to NULL
 *    leaves no trace in the current-value row, so every field change also
 *    appends a row to `schedule_input_changes`. "Who unplanned this, and when"
 *    must survive the value being gone.
 *
 * 4. **Resources are namespaced by kind and validated against the project.**
 *    A human resource must be a member of this project; naming someone from
 *    another project would put work on a person who cannot even see it.
 */

import { randomUUID } from "node:crypto";

import type { PoolClient, QueryResult } from "pg";

import { formatLocalDate, parseLocalDate } from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";

/** Reading the schedule is reading the plan. */
export const SCHEDULE_INPUT_READ_PERMISSION: ProjectPermission = "schedule.read";
/** Editing estimates and dates is editing the schedule. */
export const SCHEDULE_INPUT_WRITE_PERMISSION: ProjectPermission = "schedule.write";

export const RESOURCE_KINDS = ["human", "harness"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Upper bound on a single estimate; beyond this the number is a typo, not a plan. */
export const MAX_ESTIMATE_HOURS = 10_000;

export const SCHEDULE_INPUT_FIELDS = ["estimate_hours", "planned_start", "not_before", "resource"] as const;
export type ScheduleInputField = (typeof SCHEDULE_INPUT_FIELDS)[number];

export interface ScheduleResource {
  kind: ResourceKind;
  id: string;
}

export interface ScheduleInput {
  workOrderId: string;
  estimateHours: number | null;
  /** Calendar date `YYYY-MM-DD`, or null when the order is not planned. */
  plannedStart: string | null;
  /** Earliest instant a dispatcher may start the order (ISO 8601). */
  notBefore: string | null;
  resource: ScheduleResource | null;
  version: number;
  updatedAt: string;
}

export interface ProjectScheduleInputs {
  projectId: string;
  version: number;
  inputs: ScheduleInput[];
}

export interface ScheduleDateOverride {
  plannedStart?: string | null;
  notBefore?: string | null;
}

export interface PatchScheduleInputsInput {
  expectedVersion: number;
  /** Hours per work order; `null` clears the estimate. */
  estimates?: Record<string, number | null>;
  /** Dates per work order; `null` clears. */
  dateOverrides?: Record<string, ScheduleDateOverride>;
  /** Resource per work order; `null` releases the slot. */
  resources?: Record<string, ScheduleResource | null>;
  commandKey: string;
}

export interface ScheduleInputDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface InputRow {
  work_order_id: string;
  estimate_hours: string | null;
  planned_start: string | null;
  not_before: Date | null;
  resource_kind: string | null;
  resource_id: string | null;
  version: number;
  updated_at: Date;
}

const INPUT_COLUMNS = `work_order_id,
        estimate_hours::text AS estimate_hours,
        to_char(planned_start, 'YYYY-MM-DD') AS planned_start,
        not_before,
        resource_kind,
        resource_id,
        version,
        updated_at`;

function toScheduleInput(row: InputRow): ScheduleInput {
  const kind = row.resource_kind;
  return {
    workOrderId: row.work_order_id,
    estimateHours: row.estimate_hours === null ? null : Number(row.estimate_hours),
    plannedStart: row.planned_start,
    notBefore: row.not_before === null ? null : row.not_before.toISOString(),
    resource:
      kind !== null && row.resource_id !== null && kind !== ""
        ? { kind: kind as ResourceKind, id: row.resource_id }
        : null,
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * A planned start is a calendar date, validated by round-trip.
 *
 * `new Date("2026-02-30")` rolls forward to March 2 instead of complaining, so
 * every date that reaches a column goes through the domain parser first.
 */
function assertPlannedStart(raw: unknown, field: string): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是 YYYY-MM-DD 日期或 null`, { field });
  }
  const text = raw.trim();
  if (text === "") {
    throw apiError.validation(`${field} 不能是空串；清空请显式传 null`, { field });
  }
  try {
    // The domain parser returns parts, not text, so the canonical form is
    // rebuilt here: this is what lands in a `date` column, and it must be the
    // same string the caller would read back.
    return formatLocalDate(parseLocalDate(text, field));
  } catch (error) {
    throw apiError.validation((error as Error).message, { field });
  }
}

function assertNotBefore(raw: unknown, field: string): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是 ISO 8601 时刻或 null`, { field });
  }
  const text = raw.trim();
  if (text === "") {
    throw apiError.validation(`${field} 不能是空串；清空请显式传 null`, { field });
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation(`${field} 不是可解析的时刻：${text}`, { field });
  }
  return parsed.toISOString();
}

function assertEstimate(raw: unknown, field: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw apiError.validation(`${field} 必须是数字或 null`, { field });
  }
  // Zero is rejected along with negatives: a task that takes no time still holds
  // a slot, and "0.5 rounds to 0" would quietly delete a task from the forecast.
  if (raw <= 0) {
    throw apiError.validation(`${field} 必须大于 0 小时；无法估算时请传 null 表示未排期`, { field });
  }
  if (raw > MAX_ESTIMATE_HOURS) {
    throw apiError.validation(`${field} 不能超过 ${MAX_ESTIMATE_HOURS} 小时`, { field });
  }
  return Math.round(raw * 100) / 100;
}

function assertResource(raw: unknown, field: string): ScheduleResource | null {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是 {kind,id} 或 null`, { field });
  }
  const candidate = raw as { kind?: unknown; id?: unknown };
  const kind = candidate.kind;
  if (typeof kind !== "string" || !(RESOURCE_KINDS as readonly string[]).includes(kind)) {
    throw apiError.validation(`${field}.kind 必须是 human 或 harness`, { field: `${field}.kind` });
  }
  const id = candidate.id;
  if (typeof id !== "string" || id.trim() === "") {
    throw apiError.validation(`${field}.id 不能为空`, { field: `${field}.id` });
  }
  if (id.length > 200) {
    throw apiError.validation(`${field}.id 不能超过 200 个字符`, { field: `${field}.id` });
  }
  return { kind: kind as ResourceKind, id: id.trim() };
}

function assertExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw apiError.validation("expectedVersion 必须是非负整数", { field: "expectedVersion" });
  }
  return raw;
}

/** Every patch must name at least one work order, otherwise it is a no-op write. */
function collectTouchedWoIds(input: PatchScheduleInputsInput): string[] {
  const ids = new Set<string>([
    ...Object.keys(input.estimates ?? {}),
    ...Object.keys(input.dateOverrides ?? {}),
    ...Object.keys(input.resources ?? {}),
  ]);
  return [...ids].sort();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(raw: string, field: string): string {
  if (!UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法的工单标识：${raw.slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const project = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (project.rowCount === 0) {
    throw apiError.notFound("项目不存在或无权访问");
  }
}

/**
 * Read the aggregate version, creating the row on first write.
 *
 * `INSERT … ON CONFLICT DO NOTHING` followed by a locking read keeps two
 * concurrent first-time patches from both believing they are at version 0.
 */
async function lockState(client: PoolClient, projectId: string, principalId: string): Promise<number> {
  await client.query(
    `INSERT INTO schedule_input_state (project_id, version, updated_by, updated_at)
     VALUES ($1, 0, $2, now())
     ON CONFLICT (project_id) DO NOTHING`,
    [projectId, principalId],
  );
  const row = await client.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1 FOR UPDATE",
    [projectId],
  );
  return row.rows[0]?.version ?? 0;
}

async function assertWorkOrders(client: PoolClient, projectId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const found = await client.query<{ id: string }>(
    "SELECT id FROM work_orders WHERE project_id = $1 AND id = ANY($2::uuid[])",
    [projectId, ids],
  );
  const known = new Set(found.rows.map((row) => row.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    // One message naming every unknown id: a client fixing them one per round
    // trip would never see the whole picture.
    throw apiError.notFound(`工单不存在或不属于本项目：${missing.join(", ")}`);
  }
}

/**
 * A human resource has to be a member of *this* project.
 *
 * Harness resources are machine-level (RP-H01) and shared across projects, so
 * only the shape is checked here.
 */
async function assertResourcesBelong(
  client: Pick<PoolClient, "query">,
  projectId: string,
  resources: readonly ScheduleResource[],
): Promise<void> {
  const humans = [...new Set(resources.filter((resource) => resource.kind === "human").map((resource) => resource.id))];
  if (humans.length === 0) return;
  const found = await client.query<{ member_id: string }>(
    "SELECT member_id FROM project_members WHERE project_id = $1 AND member_id = ANY($2::text[])",
    [projectId, humans],
  );
  const members = new Set(found.rows.map((row) => row.member_id));
  const outsiders = humans.filter((id) => !members.has(id));
  if (outsiders.length > 0) {
    throw apiError.validation(
      `资源必须是本项目成员；以下成员不属于该项目：${outsiders.join(", ")}`,
      { field: "resources", outsiders },
    );
  }
}

interface DesiredInput {
  estimateHours?: number | null;
  plannedStart?: string | null;
  notBefore?: string | null;
  resource?: ScheduleResource | null;
}

async function readCurrent(client: PoolClient, projectId: string, workOrderId: string): Promise<InputRow | null> {
  const result: QueryResult<InputRow> = await client.query<InputRow>(
    `SELECT ${INPUT_COLUMNS} FROM schedule_inputs WHERE project_id = $1 AND work_order_id = $2`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

function fieldTexts(row: InputRow | null): Record<ScheduleInputField, string | null> {
  if (row === null) {
    return { estimate_hours: null, planned_start: null, not_before: null, resource: null };
  }
  const estimate = row.estimate_hours === null ? null : String(Number(row.estimate_hours));
  const notBefore = row.not_before === null ? null : row.not_before.toISOString();
  const resource = row.resource_kind === null ? null : `${row.resource_kind}:${row.resource_id ?? ""}`;
  return {
    estimate_hours: estimate,
    planned_start: row.planned_start,
    not_before: notBefore,
    resource,
  };
}

function desiredTexts(desired: DesiredInput, current: Record<ScheduleInputField, string | null>): Record<ScheduleInputField, string | null> {
  const estimate =
    desired.estimateHours === undefined
      ? current.estimate_hours
      : desired.estimateHours === null
        ? null
        : String(desired.estimateHours);
  const planned =
    desired.plannedStart === undefined ? current.planned_start : desired.plannedStart;
  const notBefore = desired.notBefore === undefined ? current.not_before : desired.notBefore;
  const resource =
    desired.resource === undefined
      ? current.resource
      : desired.resource === null
        ? null
        : `${desired.resource.kind}:${desired.resource.id}`;
  return { estimate_hours: estimate, planned_start: planned, not_before: notBefore, resource };
}

/**
 * Apply one schedule patch.
 *
 * Everything happens in a single transaction: the project lock, the state
 * version check, the row upserts, the change log and the project events. A
 * partially applied schedule would leave the forecast reporting dates nobody
 * agreed to.
 */
export async function patchScheduleInputs(
  deps: ScheduleInputDeps,
  principal: Principal,
  projectId: string,
  input: PatchScheduleInputsInput,
): Promise<ProjectScheduleInputs> {
  await requireProjectRole(deps, principal, projectId, SCHEDULE_INPUT_WRITE_PERMISSION);

  const expectedVersion = assertExpectedVersion(input?.expectedVersion);
  if (typeof input?.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  const touched = collectTouchedWoIds(input);
  if (touched.length === 0) {
    throw apiError.validation("排期输入补丁至少要修改一个工单", { field: "expectedVersion" });
  }
  const ids = touched.map((id) => assertUuid(id, `workOrderId(${id.slice(0, 36)})`));

  const desired = new Map<string, DesiredInput>();
  for (const [rawId, rawEstimate] of Object.entries(input.estimates ?? {})) {
    const id = rawId.toLowerCase();
    const entry = desired.get(id) ?? {};
    entry.estimateHours = assertEstimate(rawEstimate, `estimates.${rawId}`);
    desired.set(id, entry);
  }
  for (const [rawId, override] of Object.entries(input.dateOverrides ?? {})) {
    const id = rawId.toLowerCase();
    if (override === null || typeof override !== "object" || Array.isArray(override)) {
      throw apiError.validation(`dateOverrides.${rawId} 必须是对象`, { field: `dateOverrides.${rawId}` });
    }
    const entry = desired.get(id) ?? {};
    if ("plannedStart" in override) {
      entry.plannedStart = assertPlannedStart(override.plannedStart, `dateOverrides.${rawId}.plannedStart`);
    }
    if ("notBefore" in override) {
      // Kept strictly separate from `plannedStart`: a plan date never holds back
      // dispatch, only an explicitly named `notBefore` does.
      entry.notBefore = assertNotBefore(override.notBefore, `dateOverrides.${rawId}.notBefore`);
    }
    if (!("plannedStart" in override) && !("notBefore" in override)) {
      throw apiError.validation(
        `dateOverrides.${rawId} 必须给出 plannedStart 或 notBefore`,
        { field: `dateOverrides.${rawId}` },
      );
    }
    desired.set(id, entry);
  }
  for (const [rawId, rawResource] of Object.entries(input.resources ?? {})) {
    const id = rawId.toLowerCase();
    const entry = desired.get(id) ?? {};
    entry.resource = assertResource(rawResource, `resources.${rawId}`);
    desired.set(id, entry);
  }

  const resources = [...desired.values()]
    .map((entry) => entry.resource)
    .filter((resource): resource is ScheduleResource => resource !== undefined && resource !== null);
  await assertResourcesBelong(deps.pool, projectId, resources);

  const now = (deps.now ?? (() => new Date()))();
  const newId = deps.newId ?? (() => randomUUID());

  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({
        projectId,
        expectedVersion,
        estimates: input.estimates ?? {},
        dateOverrides: input.dateOverrides ?? {},
        resources: input.resources ?? {},
      }),
    );
    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "schedule.updateInputs",
        resourceId: projectId,
      },
      input.commandKey,
      fingerprint,
      async () => {
        await lockProject(client, projectId);
        const currentVersion = await lockState(client, projectId, principal.id);
        if (currentVersion !== expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `排期输入已被修改（当前版本 ${currentVersion}，期望 ${expectedVersion}），请刷新后重试`,
            { currentVersion, expectedVersion },
          );
        }

        await assertWorkOrders(client, projectId, ids);

        const nextVersion = currentVersion + 1;
        const changed: { workOrderId: string; field: ScheduleInputField; before: string | null; after: string | null }[] = [];

        for (const workOrderId of ids) {
          const entry = desired.get(workOrderId);
          if (entry === undefined) continue;
          const row = await readCurrent(client, projectId, workOrderId);
          const before = fieldTexts(row);
          const after = desiredTexts(entry, before);

          const estimate = after.estimate_hours === null ? null : Number(after.estimate_hours);
          const planned = after.planned_start;
          const notBefore = after.not_before === null ? null : new Date(after.not_before);
          const resourceKind = after.resource === null ? null : (after.resource.split(":")[0] as ResourceKind);
          const resourceId = after.resource === null ? null : after.resource.slice(after.resource.indexOf(":") + 1);

          if (row === null) {
            await client.query(
              `INSERT INTO schedule_inputs
                 (project_id, work_order_id, estimate_hours, planned_start, not_before,
                  resource_kind, resource_id, version, updated_by, updated_at)
               VALUES ($1, $2, $3, $4::date, $5::timestamptz, $6, $7, 1, $8, $9)`,
              [projectId, workOrderId, estimate, planned, notBefore, resourceKind, resourceId, principal.id, now],
            );
          } else {
            await client.query(
              `UPDATE schedule_inputs
                  SET estimate_hours = $3,
                      planned_start = $4::date,
                      not_before = $5::timestamptz,
                      resource_kind = $6,
                      resource_id = $7,
                      version = version + 1,
                      updated_by = $8,
                      updated_at = $9
                WHERE project_id = $1 AND work_order_id = $2`,
              [projectId, workOrderId, estimate, planned, notBefore, resourceKind, resourceId, principal.id, now],
            );
          }

          for (const field of SCHEDULE_INPUT_FIELDS) {
            if (before[field] !== after[field]) {
              changed.push({ workOrderId, field, before: before[field], after: after[field] });
            }
          }
        }

        for (const item of changed) {
          await client.query(
            `INSERT INTO schedule_input_changes
               (id, project_id, work_order_id, field, old_value, new_value, version, changed_by, changed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [newId(), projectId, item.workOrderId, item.field, item.before, item.after, nextVersion, principal.id, now],
          );
        }

        await client.query(
          `UPDATE schedule_input_state
              SET version = $2, updated_by = $3, updated_at = $4
            WHERE project_id = $1`,
          [projectId, nextVersion, principal.id, now],
        );

        await appendProjectEvent(client, {
          projectId,
          type: "schedule.inputs_updated",
          resourceId: projectId,
          version: nextVersion,
          summary: {
            scheduleVersion: nextVersion,
            workOrders: ids.length,
            changes: changed.length,
          },
        });

        const rows = await client.query<InputRow>(
          `SELECT ${INPUT_COLUMNS} FROM schedule_inputs
            WHERE project_id = $1
            ORDER BY planned_start NULLS LAST, work_order_id`,
          [projectId],
        );
        return {
          projectId,
          version: nextVersion,
          inputs: rows.rows.map(toScheduleInput),
        } satisfies ProjectScheduleInputs;
      },
    );
    return outcome.value;
  });
}

/** Read the current inputs for a project. */
export async function readScheduleInputs(
  deps: ScheduleInputDeps,
  principal: Principal,
  projectId: string,
): Promise<ProjectScheduleInputs> {
  await requireProjectRole(deps, principal, projectId, SCHEDULE_INPUT_READ_PERMISSION);
  const state = await deps.pool.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1",
    [projectId],
  );
  const rows = await deps.pool.query<InputRow>(
    `SELECT ${INPUT_COLUMNS} FROM schedule_inputs
      WHERE project_id = $1
      ORDER BY planned_start NULLS LAST, work_order_id`,
    [projectId],
  );
  return {
    projectId,
    version: state.rows[0]?.version ?? 0,
    inputs: rows.rows.map(toScheduleInput),
  };
}

export interface ScheduleChange {
  workOrderId: string;
  field: ScheduleInputField;
  oldValue: string | null;
  newValue: string | null;
  version: number;
  changedBy: string;
  changedAt: string;
}

/**
 * The change log for one work order, newest first.
 *
 * This is what makes "the date was cleared" a reviewable fact rather than an
 * absence: the cleared row is still there, with `newValue: null`.
 */
export async function scheduleInputHistory(
  deps: ScheduleInputDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: { limit?: number } = {},
): Promise<ScheduleChange[]> {
  await requireProjectRole(deps, principal, projectId, SCHEDULE_INPUT_READ_PERMISSION);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const rows = await deps.pool.query<{
    work_order_id: string;
    field: string;
    old_value: string | null;
    new_value: string | null;
    version: number;
    changed_by: string;
    changed_at: Date;
  }>(
    `SELECT work_order_id, field, old_value, new_value, version, changed_by, changed_at
       FROM schedule_input_changes
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY changed_at DESC, version DESC
      LIMIT $3`,
    [projectId, workOrderId.toLowerCase(), limit],
  );
  return rows.rows.map((row) => ({
    workOrderId: row.work_order_id,
    field: row.field as ScheduleInputField,
    oldValue: row.old_value,
    newValue: row.new_value,
    version: row.version,
    changedBy: row.changed_by,
    changedAt: row.changed_at.toISOString(),
  }));
}

/** What the forecast needs for one work order, with "unknown" made explicit. */
export interface ForecastInput {
  workOrderId: string;
  estimateHours: number | null;
  plannedStart: string | null;
  notBefore: string | null;
  resource: ScheduleResource | null;
  /** True when the order has no estimate yet and the scheduler must say so. */
  unscheduled: boolean;
}

/**
 * Project one work order's inputs into the forecast's vocabulary.
 *
 * `unscheduled` is not derived from the estimate being small; it is the explicit
 * statement "we do not know", which the forecast reports as a reason instead of
 * fabricating a duration.
 */
export function toForecastInput(input: ScheduleInput): ForecastInput {
  return {
    workOrderId: input.workOrderId,
    estimateHours: input.estimateHours,
    plannedStart: input.plannedStart,
    notBefore: input.notBefore,
    resource: input.resource,
    unscheduled: input.estimateHours === null,
  };
}
