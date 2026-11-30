/**
 * The work-order read side: the list a board renders and the dependency panel
 * behind one card.
 *
 * Two rules shape this module, and both come from the plan's acceptance list.
 *
 * 1. **One snapshot, or the numbers lie.** The list, its watermark and the
 *    dependency counters are read inside a single `REPEATABLE READ`
 *    transaction. A page assembled from three separate reads can show an order
 *    that a concurrent writer has already advanced, and a watermark taken
 *    before the page would let a client resume events from *before* the rows it
 *    just rendered — a gap nobody can see and nobody can replay.
 *
 * 2. **The cursor is a position in a total order, not an offset.** Ordering is
 *    `number ASC`, and `number` is unique per project and never reused (RP-W02
 *    allocates it under the project row lock). An offset would repeat or skip
 *    rows the moment somebody drafts an order between two pages; a number
 *    cursor cannot, because every row it has not shown yet sorts strictly after
 *    it.
 *
 * ## What "owner" means for a work order
 *
 * `work_orders` has no assignee column, and RP-W02 deliberately did not add
 * one: a second "who is responsible" field beside the feature's owner would let
 * the two disagree, and the one people quote in stand-ups is the feature's. So
 * `owner` filters on and reports the owning feature's `ownerId`, and an order
 * with no feature has no owner at all rather than a guessed one.
 *
 * ## What the list does *not* answer
 *
 * Readiness at the artefact level. `blocking` here counts prerequisites that are
 * not `done`; whether a done predecessor actually produced the required,
 * verified artefact is `dependencyReadiness`'s question (RP-W03) and needs the
 * artefact table (RP-W13). Reporting `blocking: 0` therefore means "nothing is
 * obviously waiting", never "safe to dispatch" — the dispatcher re-checks.
 */

import type { Pool, PoolClient, QueryResult } from "pg";

import { apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { readEventWatermark } from "../events/project-log.ts";
import { assertUuid, WORK_ORDER_TYPES } from "./draft.ts";
import { readDependencies } from "./replace-dependencies.ts";
import { WORK_ORDER_STATES } from "@rotaryphone/domain";

/** Reading the list is reading the plan. */
export const WORK_ORDER_LIST_PERMISSION: ProjectPermission = "workOrder.read";

export const DEFAULT_WORK_ORDER_PAGE_SIZE = 20;
export const MAX_WORK_ORDER_PAGE_SIZE = 100;

/** The columns the board needs; the body (`goal`, `scope`) stays behind the detail read. */
const SUMMARY_COLUMNS = `w.id, w.project_id, w.number, w.work_order_key, w.type, w.title,
       w.state, w.mode, w.feature_id, w.generation, w.version, w.published_revision,
       w.created_by, w.created_at, w.updated_at,
       f.feature_key, f.owner_id,
       COALESCE(dep.prerequisites, 0)::int AS prerequisites,
       COALESCE(dep.blocking, 0)::int AS blocking`;

export interface WorkOrderSummary {
  id: string;
  projectId: string;
  number: number;
  key: string;
  type: string;
  title: string;
  state: string;
  mode: string;
  featureId: string | null;
  /** `FEAT-042` of the owning feature, or null for an order with no feature. */
  featureKey: string | null;
  /** The owning feature's owner; null means unowned, not unknown. */
  ownerId: string | null;
  generation: number;
  version: number;
  publishedRevision: number | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Declared prerequisites. */
  prerequisites: number;
  /** Prerequisites that are not `done` yet. */
  blocking: number;
}

export interface WorkOrderPage {
  workOrders: readonly WorkOrderSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Highest event seq at the moment the page was read. */
  eventWatermark: string;
}

export interface WorkOrderListQuery {
  state?: string;
  /** One state or a comma-separated set: `queued,running`. */
  states?: string;
  type?: string;
  /** One type or a comma-separated set: `development,test`. */
  types?: string;
  featureId?: string;
  owner?: string;
  limit?: unknown;
  cursor?: string;
}

export interface WorkOrderQueryDeps extends ProjectGuardDeps {
  newId?: () => string;
}

interface SummaryRow {
  id: string;
  project_id: string;
  number: number;
  work_order_key: string;
  type: string;
  title: string;
  state: string;
  mode: string;
  feature_id: string | null;
  generation: number;
  version: number;
  published_revision: number | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  feature_key: string | null;
  owner_id: string | null;
  prerequisites: number;
  blocking: number;
}

function toSummary(row: SummaryRow): WorkOrderSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: row.work_order_key,
    type: row.type,
    title: row.title,
    state: row.state,
    mode: row.mode,
    featureId: row.feature_id,
    featureKey: row.feature_key,
    ownerId: row.owner_id,
    generation: row.generation,
    version: row.version,
    publishedRevision: row.published_revision,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    prerequisites: row.prerequisites,
    blocking: row.blocking,
  };
}

function normaliseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_WORK_ORDER_PAGE_SIZE;
  const limit = typeof raw === "string" ? Number(raw) : raw;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  if (limit > MAX_WORK_ORDER_PAGE_SIZE) {
    throw apiError.validation(`limit 不得超过 ${MAX_WORK_ORDER_PAGE_SIZE}`, { field: "limit" });
  }
  return limit;
}

/**
 * A cursor is the `number` of the last row shown.
 *
 * It is opaque for the same reason the project cursor is: a hand-built cursor
 * survives exactly until the ordering changes. Decimal text is used rather than
 * base64 so a malformed value fails loudly instead of decoding to garbage.
 */
export function encodeWorkOrderCursor(number: number): string {
  return Buffer.from(`wo:${number}`, "utf8").toString("base64url");
}

export function decodeWorkOrderCursor(raw: string): number {
  if (typeof raw !== "string" || raw === "") {
    throw apiError.validation("游标不能为空", { field: "cursor" });
  }
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const match = /^wo:(\d+)$/.exec(decoded);
  if (match === null) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  const number = Number(match[1]);
  if (!Number.isInteger(number) || number < 1) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  return number;
}

/**
 * Splits a `a,b` filter into its members, rejecting unknown values.
 *
 * An unknown state is a client error rather than an empty page: "no work orders
 * are `runing`" and "there is nothing to do" look identical on a board, and the
 * typo would survive until somebody noticed the column was always empty.
 */
function splitFilter<T extends string>(
  raw: string | undefined,
  known: readonly T[],
  field: string,
  label: string,
): T[] | null {
  if (raw === undefined) return null;
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  const out: T[] = [];
  for (const part of parts) {
    if (!(known as readonly string[]).includes(part)) {
      throw apiError.validation(`未知的${label}：${part}`, { field, value: part, known });
    }
    if (!out.includes(part as T)) out.push(part as T);
  }
  return out;
}

interface BuiltQuery {
  sql: string;
  params: unknown[];
}

function buildListQuery(
  projectId: string,
  query: WorkOrderListQuery,
  limit: number,
  cursor: number | null,
): BuiltQuery {
  const params: unknown[] = [projectId];
  const clauses = ["w.project_id = $1"];

  const states = splitFilter(query.states ?? query.state, WORK_ORDER_STATES, "states", "状态");
  if (states !== null) {
    params.push(states);
    clauses.push(`w.state = ANY($${params.length}::text[])`);
  }

  const types = splitFilter(query.types ?? query.type, WORK_ORDER_TYPES, "types", "工单类型");
  if (types !== null) {
    params.push(types);
    clauses.push(`w.type = ANY($${params.length}::text[])`);
  }

  if (query.featureId !== undefined && query.featureId !== "") {
    params.push(assertUuid(query.featureId, "featureId"));
    clauses.push(`w.feature_id = $${params.length}::uuid`);
  }

  if (query.owner !== undefined) {
    if (typeof query.owner !== "string" || query.owner.trim() === "") {
      throw apiError.validation("owner 不能为空", { field: "owner" });
    }
    params.push(query.owner.trim());
    // Matched on the joined feature, so an order without a feature can never
    // match an owner filter — it has nobody to match.
    clauses.push(`f.owner_id = $${params.length}`);
  }

  if (cursor !== null) {
    params.push(cursor);
    clauses.push(`w.number > $${params.length}::int`);
  }

  params.push(limit + 1);

  return {
    sql: `SELECT ${SUMMARY_COLUMNS}
            FROM work_orders w
            LEFT JOIN features f ON f.project_id = w.project_id AND f.id = w.feature_id
            LEFT JOIN LATERAL (
              SELECT count(*)::int AS prerequisites,
                     count(*) FILTER (WHERE p.state IS DISTINCT FROM 'done')::int AS blocking
                FROM work_order_dependencies d
                LEFT JOIN work_orders p ON p.project_id = d.project_id AND p.id = d.depends_on_id
               WHERE d.project_id = w.project_id AND d.work_order_id = w.id
            ) dep ON true
           WHERE ${clauses.join(" AND ")}
           ORDER BY w.number ASC
           LIMIT $${params.length}`,
    params,
  };
}

/**
 * Runs `fn` against one connection in a repeatable-read snapshot.
 *
 * Read-only, so there is nothing to commit that could conflict; the explicit
 * `COMMIT` keeps the connection from inheriting an open transaction when it
 * goes back to the pool.
 */
async function withSnapshot<T>(pool: Pick<Pool, "connect">, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * One page of work orders, plus the event watermark it was read at.
 *
 * `hasMore` is decided by fetching one extra row, so an exactly-full last page
 * reports `hasMore: false` instead of handing out a cursor that yields nothing.
 */
export async function listWorkOrderPage(
  deps: WorkOrderQueryDeps,
  principal: Principal,
  projectId: string,
  query: WorkOrderListQuery = {},
): Promise<WorkOrderPage> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_LIST_PERMISSION);
  const limit = normaliseLimit(query.limit);
  const cursor = query.cursor === undefined ? null : decodeWorkOrderCursor(query.cursor);
  const built = buildListQuery(projectId, query, limit, cursor);

  return withSnapshot(deps.pool, async (client) => {
    const { rows } = await client.query<SummaryRow>(built.sql, built.params);
    const watermark = await readEventWatermark(client, projectId);

    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const last = page.at(-1);

    return {
      workOrders: page.map(toSummary),
      nextCursor: hasMore && last !== undefined ? encodeWorkOrderCursor(last.number) : null,
      hasMore,
      eventWatermark: watermark,
    };
  });
}

/** A predecessor as the dependency panel shows it. */
export interface DependencyNode {
  workOrderId: string;
  key: string;
  title: string;
  type: string;
  state: string;
  ownerId: string | null;
  /** True when this order is `done`, i.e. it no longer blocks on its own state. */
  finished: boolean;
  /** Artefacts this dependent requires from it. */
  requiredArtifacts: readonly string[];
}

export interface WorkOrderDependenciesView {
  workOrderId: string;
  key: string;
  state: string;
  /** What this order waits for. */
  prerequisites: readonly DependencyNode[];
  /** What waits for this order. */
  dependents: readonly DependencyNode[];
  /** True when nothing that this order declares is still unfinished. */
  unblocked: boolean;
  eventWatermark: string;
}

/**
 * The dependency panel for one order: both directions, with enough identity to
 * render without a second round trip per row.
 *
 * Both directions are returned because a board needs them for opposite reasons:
 * prerequisites explain why a card is `blocked`, and dependents explain why
 * finishing it matters. Only the declared edges are returned — the transitive
 * closure is `transitivePrerequisites`'s job in the domain layer, where the
 * caller can decide how far to walk.
 */
export async function readWorkOrderDependencies(
  deps: WorkOrderQueryDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<WorkOrderDependenciesView> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_LIST_PERMISSION);
  const orderId = assertUuid(workOrderId, "workOrderId");

  return withSnapshot(deps.pool, async (client) => {
    const anchor = await client.query<{ id: string; work_order_key: string; state: string }>(
      `SELECT id, work_order_key, state FROM work_orders WHERE project_id = $1 AND id = $2::uuid`,
      [projectId, orderId],
    );
    const self = anchor.rows[0];
    if (self === undefined) {
      throw apiError.notFound("工单不存在或无权访问");
    }

    const [incoming, outgoing] = await Promise.all([
      client.query<EdgeRow>(
        `SELECT d.depends_on_id AS other_id, d.required_artifacts, o.work_order_key, o.title, o.type, o.state,
                f.owner_id
           FROM work_order_dependencies d
           JOIN work_orders o ON o.project_id = d.project_id AND o.id = d.depends_on_id
           LEFT JOIN features f ON f.project_id = o.project_id AND f.id = o.feature_id
          WHERE d.project_id = $1 AND d.work_order_id = $2::uuid
          ORDER BY o.number`,
        [projectId, orderId],
      ),
      client.query<EdgeRow>(
        `SELECT d.work_order_id AS other_id, d.required_artifacts, o.work_order_key, o.title, o.type, o.state,
                f.owner_id
           FROM work_order_dependencies d
           JOIN work_orders o ON o.project_id = d.project_id AND o.id = d.work_order_id
           LEFT JOIN features f ON f.project_id = o.project_id AND f.id = o.feature_id
          WHERE d.project_id = $1 AND d.depends_on_id = $2::uuid
          ORDER BY o.number`,
        [projectId, orderId],
      ),
    ]);

    const watermark = await readEventWatermark(client, projectId);
    const prerequisites = incoming.rows.map(toNode);
    const dependents = outgoing.rows.map(toNode);

    return {
      workOrderId: self.id,
      key: self.work_order_key,
      state: self.state,
      prerequisites,
      dependents,
      unblocked: prerequisites.every((node) => node.finished),
      eventWatermark: watermark,
    };
  });
}

interface EdgeRow {
  other_id: string;
  required_artifacts: string[];
  work_order_key: string;
  title: string;
  type: string;
  state: string;
  owner_id: string | null;
}

function toNode(row: EdgeRow): DependencyNode {
  return {
    workOrderId: row.other_id,
    key: row.work_order_key,
    title: row.title,
    type: row.type,
    state: row.state,
    ownerId: row.owner_id,
    finished: row.state === "done",
    requiredArtifacts: Array.isArray(row.required_artifacts) ? row.required_artifacts : [],
  };
}

/**
 * The dependency graph of a whole project, for the board's "what is blocking
 * what" overlay.
 *
 * Deliberately small: an edge list, not a readiness verdict per node. Computing
 * verdicts for every order would issue a query per predecessor through
 * `readArtifacts`, and a project with a thousand edges would turn one page load
 * into a thousand round trips.
 */
export async function readProjectDependencyGraph(
  deps: WorkOrderQueryDeps,
  principal: Principal,
  projectId: string,
): Promise<{ edges: { workOrderId: string; dependsOnId: string }[]; eventWatermark: string }> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_LIST_PERMISSION);
  return withSnapshot(deps.pool, async (client) => {
    const { rows } = await client.query<{ work_order_id: string; depends_on_id: string }>(
      `SELECT work_order_id, depends_on_id FROM work_order_dependencies
        WHERE project_id = $1
        ORDER BY work_order_id, depends_on_id`,
      [projectId],
    );
    const watermark = await readEventWatermark(client, projectId);
    return {
      edges: rows.map((row) => ({ workOrderId: row.work_order_id, dependsOnId: row.depends_on_id })),
      eventWatermark: watermark,
    };
  });
}

/**
 * Re-exported so a caller that already holds a page can ask the full readiness
 * question for the one card it opened, without importing two modules.
 */
export { readDependencies };

/** Kept for callers that only want to know whether the table is populated. */
export async function countWorkOrders(
  deps: WorkOrderQueryDeps,
  principal: Principal,
  projectId: string,
): Promise<number> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_LIST_PERMISSION);
  const result: QueryResult<{ total: string }> = await deps.pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM work_orders WHERE project_id = $1`,
    [projectId],
  );
  return Number(result.rows[0]?.total ?? "0");
}
