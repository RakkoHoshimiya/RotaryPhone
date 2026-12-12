/**
 * Drafting work orders: the four types share one row shape, and the type only
 * decides which parts are mandatory.
 *
 * The four types in the plan are design, development, test and acceptance.
 * They are not four tables: a reader asking "what is outstanding on FEAT-042"
 * wants one list, and the difference between them is a policy question ("may a
 * development order ship without saying what it will produce? no"), not a
 * storage question. So there is one `work_orders` table with a `type` column,
 * and the requirements live here where they can carry a message.
 *
 * Three rules hold the module together.
 *
 * 1. **The type decides what is required, and the check runs on the merged
 *    draft.** `PATCH` validates the result of applying the patch, not the patch
 *    itself: otherwise an order could be emptied one field at a time and stay
 *    valid at every step.
 *
 * 2. **Numbers are allocated under the project row lock.** Same reason as
 *    features (RP-D02): `WO-013` must not land before `WO-012`, and the
 *    number is quoted in documents and commit messages.
 *
 * 3. **A published order's draft is frozen.** `published_revision` records the
 *    first publish; once it is set, `PATCH /draft` is refused rather than
 *    quietly changing the inputs a runner may already have read. Changing a
 *    published order is a re-publish (RP-W12), which bumps `generation`.
 *
 * Dispatch-time concerns are deliberately absent: the harness instance is
 * chosen in RP-W06, and every state transition goes through RP-W01's table.
 */

import type { PoolClient, QueryResult } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { withReceipt, hashRequest, canonicalJson } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import type { WorkOrderState, ExecutionMode } from "@rotaryphone/domain";

/** Reading a work order is reading the plan. */
export const WORK_ORDER_READ_PERMISSION: ProjectPermission = "workOrder.read";
/** Creating or editing a draft is authoring the plan. */
export const WORK_ORDER_WRITE_PERMISSION: ProjectPermission = "workOrder.write";

export const WORK_ORDER_TYPES = ["design", "development", "test", "acceptance"] as const;
export type WorkOrderType = (typeof WORK_ORDER_TYPES)[number];

/** Plane text fields are bounded so a ticket cannot become a second document. */
export const MAX_TEXT_LENGTH = 4000;
export const MAX_TITLE_LENGTH = 200;
/** A list longer than this is a document, not a checklist. */
export const MAX_LIST_ITEMS = 20;
export const MAX_ITEM_LENGTH = 500;

/**
 * Which parts each type must state.
 *
 * The plan names one case explicitly — a development order without a
 * deliverable is rejected — and the rest follows the same reasoning: a
 * *deliverable* is what a reviewer will be handed, so every type that produces
 * one must name it. A design order is the exception, because its exploration
 * may legitimately end in "there is nothing to build"; it still has to state a
 * goal, a scope and criteria for judging the exploration.
 */
export const REQUIRED_PARTS: Readonly<Record<WorkOrderType, readonly ("goal" | "scope" | "deliverables" | "criteria")[]>> = {
  design: ["goal", "scope", "criteria"],
  development: ["goal", "scope", "deliverables", "criteria"],
  test: ["goal", "scope", "deliverables", "criteria"],
  acceptance: ["goal", "scope", "deliverables", "criteria"],
};

export const TYPE_LABELS: Readonly<Record<WorkOrderType, string>> = {
  design: "需求设计单",
  development: "开发单",
  test: "测试单",
  acceptance: "验收单",
};

export interface WorkOrder {
  id: string;
  projectId: string;
  /** Monotonic per project, never reused. */
  number: number;
  /** `WO-013`. Immutable. */
  key: string;
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  deliverables: string[];
  criteria: string[];
  inputs: Record<string, unknown>;
  featureId: string;
  state: WorkOrderState;
  mode: ExecutionMode;
  generation: number;
  version: number;
  publishedRevision: number | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkOrderInput {
  type: WorkOrderType | string;
  title: string;
  goal: string;
  scope: string;
  deliverables?: readonly string[];
  criteria?: readonly string[];
  featureId: string;
  mode?: ExecutionMode | string;
  /** Frozen inputs recorded with the draft; re-publishing may replace them. */
  inputs?: Record<string, unknown>;
  commandKey: string;
}

export interface UpdateDraftInput {
  expectedVersion: number;
  title?: string;
  goal?: string;
  scope?: string;
  deliverables?: readonly string[];
  criteria?: readonly string[];
  featureId?: string;
  inputs?: Record<string, unknown>;
  commandKey: string;
}

export interface WorkOrderDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

export const WORK_ORDER_COLUMNS = `id, project_id, number, work_order_key, type, title, goal, scope,
       deliverables, criteria, inputs, feature_id, state, mode, generation, version,
       published_revision, created_by, created_at, updated_at`;

interface WorkOrderRow {
  id: string;
  project_id: string;
  number: number;
  work_order_key: string;
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  deliverables: unknown;
  criteria: unknown;
  inputs: unknown;
  feature_id: string;
  state: WorkOrderState;
  mode: ExecutionMode;
  generation: number;
  version: number;
  published_revision: number | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function toWorkOrder(row: WorkOrderRow): WorkOrder {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: row.work_order_key,
    type: row.type,
    title: row.title,
    goal: row.goal,
    scope: row.scope,
    deliverables: toStringList(row.deliverables),
    criteria: toStringList(row.criteria),
    inputs: (row.inputs ?? {}) as Record<string, unknown>,
    featureId: row.feature_id,
    state: row.state,
    mode: row.mode,
    generation: row.generation,
    version: row.version,
    publishedRevision: row.published_revision,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** `WO-013`. Same padding rule as features so the two keys sort together. */
export function formatWorkOrderKey(number: number): string {
  if (!Number.isInteger(number) || number < 1) {
    throw new TypeError("work order number must be a positive integer");
  }
  return `WO-${String(number).padStart(3, "0")}`;
}

export function isWorkOrderType(value: unknown): value is WorkOrderType {
  return typeof value === "string" && (WORK_ORDER_TYPES as readonly string[]).includes(value);
}

export function assertWorkOrderType(raw: unknown): WorkOrderType {
  if (!isWorkOrderType(raw)) {
    throw apiError.validation(`未知的工单类型：${String(raw)}；允许的是 ${WORK_ORDER_TYPES.join(", ")}`, {
      field: "type",
      allowed: WORK_ORDER_TYPES,
    });
  }
  return raw;
}

function requiredText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  if (value.length > max) {
    throw apiError.validation(`${field} 最长为 ${max} 个字符`, { field });
  }
  return value;
}

/**
 * Normalises one list field.
 *
 * Order is the author's, so it is preserved; duplicates are rejected rather
 * than silently collapsed, because a repeated criterion usually means the same
 * requirement was written twice with different wording and someone should
 * notice.
 */
export function normaliseList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是字符串数组`, { field });
  }
  if (raw.length > MAX_LIST_ITEMS) {
    throw apiError.validation(`${field} 最多 ${MAX_LIST_ITEMS} 项`, { field });
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== "string") {
      throw apiError.validation(`${field}[${index}] 必须是字符串`, { field });
    }
    const value = entry.trim();
    if (value === "") {
      throw apiError.validation(`${field}[${index}] 不能为空`, { field });
    }
    if (value.length > MAX_ITEM_LENGTH) {
      throw apiError.validation(`${field}[${index}] 最长为 ${MAX_ITEM_LENGTH} 个字符`, { field });
    }
    if (seen.has(value)) {
      throw apiError.validation(`${field} 有重复项：${value}`, { field, duplicate: value });
    }
    seen.add(value);
    items.push(value);
  }
  return items;
}

export interface DraftShape {
  type: WorkOrderType;
  title: string;
  goal: string;
  scope: string;
  deliverables: string[];
  criteria: string[];
}

/**
 * Applies the type's requirements to a complete draft.
 *
 * Called on create *and* on every edit, against the merged result — a draft
 * that was valid on create must stay valid at every intermediate save, which
 * is only true if the check sees the whole thing.
 */
export function assertDraftShape(draft: DraftShape): DraftShape {
  const required = REQUIRED_PARTS[draft.type];
  const missing: string[] = [];
  for (const part of required) {
    if (part === "deliverables" && draft.deliverables.length === 0) missing.push("deliverables");
    if (part === "criteria" && draft.criteria.length === 0) missing.push("criteria");
    if (part === "goal" && draft.goal.trim() === "") missing.push("goal");
    if (part === "scope" && draft.scope.trim() === "") missing.push("scope");
  }
  if (missing.length > 0) {
    const label = TYPE_LABELS[draft.type];
    throw apiError.validation(`${label}必须说明 ${missing.join("、")}`, {
      field: missing[0],
      missing,
      type: draft.type,
    });
  }
  return draft;
}

export function assertExecutionMode(raw: unknown): ExecutionMode {
  if (raw === undefined || raw === null) return "agent";
  if (raw !== "agent" && raw !== "manual") {
    throw apiError.validation(`未知的执行模式：${String(raw)}`, { field: "mode", allowed: ["agent", "manual"] });
  }
  return raw;
}

export function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.toLowerCase();
}

export function assertInputs(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("inputs 必须是对象", { field: "inputs" });
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 24) {
    throw apiError.validation("inputs 最多 24 个键", { field: "inputs" });
  }
  for (const [key, value] of entries) {
    if (key.length > 64) {
      throw apiError.validation(`inputs 的键过长：${key.slice(0, 64)}`, { field: "inputs" });
    }
    if (value !== null && typeof value === "object") {
      throw apiError.validation(`inputs.${key} 只能是标量；结构化输入请放进文档修订`, {
        field: "inputs",
      });
    }
  }
  return raw as Record<string, unknown>;
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (result.rowCount === 0) {
    throw apiError.notFound("项目不存在或无权访问");
  }
}

async function nextWorkOrderNumber(client: PoolClient, projectId: string): Promise<number> {
  const result = await client.query<{ next: string }>(
    "SELECT COALESCE(MAX(number), 0) + 1 AS next FROM work_orders WHERE project_id = $1",
    [projectId],
  );
  return Number(result.rows[0]?.next ?? "1");
}

/**
 * The feature must belong to this project.
 *
 * A cross-project feature reference is invisible to every reader that filters
 * by project, so it can only come from a race or a bug; rejected here with a
 * field-level message and again by the composite foreign key.
 */
async function assertFeatureInProject(client: PoolClient, projectId: string, featureId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM features WHERE project_id = $1 AND id = $2",
    [projectId, featureId],
  );
  if (result.rowCount === 0) {
    throw apiError.validation("工单必须挂在本项目的功能下", { field: "featureId" });
  }
}

async function readWorkOrder(client: PoolClient, projectId: string, workOrderId: string): Promise<WorkOrder> {
  const result: QueryResult<WorkOrderRow> = await client.query<WorkOrderRow>(
    `SELECT ${WORK_ORDER_COLUMNS} FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw apiError.notFound("工单不存在或无权访问");
  }
  return toWorkOrder(row);
}

/**
 * Creates a draft work order.
 *
 * The number is taken after the project lock and after every validation has
 * passed, so a rejected request does not consume a number — a project should
 * not show gaps because someone mistyped a title.
 */
export async function createWorkOrder(
  deps: WorkOrderDeps,
  principal: Principal,
  projectId: string,
  input: CreateWorkOrderInput,
): Promise<WorkOrder> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_WRITE_PERMISSION);

  const type = assertWorkOrderType(input.type);
  const featureId = assertUuid(input.featureId, "featureId");
  const mode = assertExecutionMode(input.mode);
  const inputs = assertInputs(input.inputs);
  const requestHash = hashRequest(
    canonicalJson({
      type,
      title: input.title ?? null,
      goal: input.goal ?? null,
      scope: input.scope ?? null,
      deliverables: input.deliverables ?? [],
      criteria: input.criteria ?? [],
      featureId,
      mode,
      inputs,
    }),
  );

  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(client, { projectId, principalId: principal.id, operation: "workOrder.create" }, input.commandKey, requestHash, async () => {
      const draft = assertDraftShape({
        type,
        title: requiredText(input.title, "title", MAX_TITLE_LENGTH),
        goal: requiredText(input.goal, "goal", MAX_TEXT_LENGTH),
        scope: requiredText(input.scope, "scope", MAX_TEXT_LENGTH),
        deliverables: normaliseList(input.deliverables, "deliverables"),
        criteria: normaliseList(input.criteria, "criteria"),
      });

      await lockProject(client, projectId);
      await assertFeatureInProject(client, projectId, featureId);
      const number = await nextWorkOrderNumber(client, projectId);
      const id = deps.newId ? deps.newId() : crypto.randomUUID();
      const key = formatWorkOrderKey(number);
      const now = deps.now ? deps.now() : new Date();

      const inserted: QueryResult<WorkOrderRow> = await client.query<WorkOrderRow>(
        `INSERT INTO work_orders (
           id, project_id, number, work_order_key, type, title, goal, scope,
           deliverables, criteria, inputs, feature_id, state, mode,
           generation, version, published_revision, created_by, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,'draft',$13,1,1,NULL,$14,$15,$15)
         RETURNING ${WORK_ORDER_COLUMNS}`,
        [
          id,
          projectId,
          number,
          key,
          draft.type,
          draft.title,
          draft.goal,
          draft.scope,
          JSON.stringify(draft.deliverables),
          JSON.stringify(draft.criteria),
          JSON.stringify(inputs),
          featureId,
          mode,
          principal.id,
          now,
        ],
      );
      const row = inserted.rows[0];
      if (row === undefined) {
        throw apiError.internal("工单创建后无法读回");
      }

      await client.query("UPDATE projects SET version = version + 1 WHERE id = $1", [projectId]);
      await appendProjectEvent(client, {
        projectId,
        type: "work_order.created",
        resourceId: id,
        version: 1,
        summary: { workOrderId: id, key, type: draft.type, featureId, state: "draft" },
      });
      return toWorkOrder(row);
    });
    return outcome.value;
  });
}

/**
 * Edits a draft.
 *
 * `expectedVersion` is the compare-and-set token. The patch is merged onto the
 * stored draft and *the merged result* is re-validated, so removing the last
 * deliverable of a development order fails even when the request only touched
 * the title — and a caller cannot drain a mandatory field across two saves.
 */
export async function updateDraft(
  deps: WorkOrderDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: UpdateDraftInput,
): Promise<WorkOrder> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_WRITE_PERMISSION);
  const target = assertUuid(workOrderId, "workOrderId");
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }

  const touches = ["title", "goal", "scope", "deliverables", "criteria", "featureId", "inputs"] as const;
  const changed = touches.filter((field) => input[field] !== undefined);
  if (changed.length === 0) {
    throw apiError.validation("没有需要更新的字段", { field: "expectedVersion" });
  }

  const requestHash = hashRequest(
    canonicalJson({
      workOrderId: target,
      expectedVersion: input.expectedVersion,
      title: input.title ?? null,
      goal: input.goal ?? null,
      scope: input.scope ?? null,
      deliverables: input.deliverables ?? null,
      criteria: input.criteria ?? null,
      featureId: input.featureId ?? null,
      inputs: input.inputs ?? null,
    }),
  );

  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "workOrder.updateDraft", resourceId: target },
      input.commandKey,
      requestHash,
      async () => {
        const locked: QueryResult<WorkOrderRow> = await client.query<WorkOrderRow>(
          `SELECT ${WORK_ORDER_COLUMNS} FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE`,
          [projectId, target],
        );
        const current = locked.rows[0];
        if (current === undefined) {
          throw apiError.notFound("工单不存在或无权访问");
        }
        if (current.published_revision !== null) {
          throw new ApiError(
            "CONFLICT",
            `工单已发布（第 ${current.published_revision} 版），草稿字段已冻结；修改已发布内容需要重新发布`,
            { workOrderId: target, publishedRevision: current.published_revision },
          );
        }
        if (current.version !== input.expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `工单已被修改（当前版本 ${current.version}），请刷新后重试`,
            { currentVersion: current.version, workOrderId: target },
          );
        }

        const featureId = input.featureId === undefined ? current.feature_id : assertUuid(input.featureId, "featureId");
        if (featureId !== current.feature_id) {
          await assertFeatureInProject(client, projectId, featureId);
        }

        const draft = assertDraftShape({
          type: current.type,
          title: input.title === undefined ? current.title : requiredText(input.title, "title", MAX_TITLE_LENGTH),
          goal: input.goal === undefined ? current.goal : requiredText(input.goal, "goal", MAX_TEXT_LENGTH),
          scope: input.scope === undefined ? current.scope : requiredText(input.scope, "scope", MAX_TEXT_LENGTH),
          deliverables:
            input.deliverables === undefined
              ? toStringList(current.deliverables)
              : normaliseList(input.deliverables, "deliverables"),
          criteria:
            input.criteria === undefined ? toStringList(current.criteria) : normaliseList(input.criteria, "criteria"),
        });
        const inputs = input.inputs === undefined ? ((current.inputs ?? {}) as Record<string, unknown>) : assertInputs(input.inputs);

        const updated: QueryResult<WorkOrderRow> = await client.query<WorkOrderRow>(
          `UPDATE work_orders
              SET title = $3, goal = $4, scope = $5,
                  deliverables = $6::jsonb, criteria = $7::jsonb, inputs = $8::jsonb,
                  feature_id = $9, version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2
            RETURNING ${WORK_ORDER_COLUMNS}`,
          [
            projectId,
            target,
            draft.title,
            draft.goal,
            draft.scope,
            JSON.stringify(draft.deliverables),
            JSON.stringify(draft.criteria),
            JSON.stringify(inputs),
            featureId,
          ],
        );
        const row = updated.rows[0];
        if (row === undefined) {
          throw apiError.internal("工单更新后无法读回");
        }

        await client.query("UPDATE projects SET version = version + 1 WHERE id = $1", [projectId]);
        await appendProjectEvent(client, {
          projectId,
          type: "work_order.draft_updated",
          resourceId: target,
          version: row.version,
          summary: { workOrderId: target, key: row.work_order_key, changed: changed.join(",") },
        });
        return toWorkOrder(row);
      },
    );
    return outcome.value;
  });
}

export async function getWorkOrder(
  deps: WorkOrderDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<WorkOrder> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const target = assertUuid(workOrderId, "workOrderId");
  const result: QueryResult<WorkOrderRow> = await deps.pool.query<WorkOrderRow>(
    `SELECT ${WORK_ORDER_COLUMNS} FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, target],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw apiError.notFound("工单不存在或无权访问");
  }
  return toWorkOrder(row);
}

/** 一次最多返回多少张工单；见 `listWorkOrders` 里的说明。 */
const LIST_WORK_ORDERS_MAX = 500;

export async function listWorkOrders(
  deps: WorkOrderDeps,
  principal: Principal,
  projectId: string,
  query: { featureId?: string; type?: WorkOrderType | string; state?: WorkOrderState | string } = {},
): Promise<WorkOrder[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const clauses = ["project_id = $1"];
  const params: unknown[] = [projectId];
  if (query.featureId !== undefined) {
    params.push(assertUuid(query.featureId, "featureId"));
    clauses.push(`feature_id = $${params.length}`);
  }
  if (query.type !== undefined) {
    params.push(assertWorkOrderType(query.type));
    clauses.push(`type = $${params.length}`);
  }
  if (query.state !== undefined) {
    if (typeof query.state !== "string" || query.state.trim() === "") {
      throw apiError.validation("state 不能为空", { field: "state" });
    }
    params.push(query.state);
    clauses.push(`state = $${params.length}`);
  }
  // 加一个硬上限。这个函数目前没有 HTTP 路由暴露（只有测试调用），但它是
  // 「按条件列工单」的唯一入口，一旦接线就是一个无界查询：一个跑了半年的项目
  // 有几千张工单，一次全取会把结果集和内存一起撑起来。
  //
  // 上限而不是分页：调用方没有 cursor 的概念，凭空加一个会改变返回类型。
  // 需要翻页的调用方应当用带 cursor 的列表接口，而不是这个。
  params.push(LIST_WORK_ORDERS_MAX);
  const result: QueryResult<WorkOrderRow> = await deps.pool.query<WorkOrderRow>(
    `SELECT ${WORK_ORDER_COLUMNS} FROM work_orders WHERE ${clauses.join(" AND ")}
      ORDER BY number ASC LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(toWorkOrder);
}
