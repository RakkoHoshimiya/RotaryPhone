/**
 * Recording that one work order no longer carries this work and another one does.
 *
 * ## What a replacement is, and what it is not
 *
 * A replacement is a *relation between two orders*: "A stopped here; B picks it
 * up". It is not a state change on A. A failed or canceled order keeps its
 * state, its closure report, its validation rows and its review — all of that is
 * evidence, and the tables that hold it are append-only on purpose. Reopening A
 * would leave those rows pointing at an order that is "in progress again", and
 * nobody could tell afterwards what the failure had been about.
 *
 * So this module writes exactly three things inside one transaction:
 *
 *   1. one row in `work_order_replacements`, carrying the reason and the
 *      published revision that put B in scope;
 *   2. the rewired edges: everyone who waited on A now waits on B, and B
 *      inherits what A was waiting on;
 *   3. a timeline event, so the move shows up in the project log.
 *
 * Nothing else. A's state, A's version and every evidence table are untouched,
 * and this module never computes progress — the denominator moves at the next
 * published baseline (RP-P05), because the denominator belongs to that baseline
 * and not to a row here.
 *
 * ## Why the approval has to be a document
 *
 * "B is the approved replacement" cannot be a flag somebody sets, or the
 * approval is only the caller's word. It is checked against the publication:
 * `packageRevision` must equal B's `published_revision`, the publication row
 * must exist, its snapshot must list B, and the revision must be *newer* than
 * the one A was published under. That last clause is what makes "the plan was
 * changed" checkable rather than asserted.
 *
 * ## Why the graph is checked, not just the two orders
 *
 * Moving an edge can close a cycle that neither edge looks circular on its own:
 * `C → A` becoming `C → B` closes `B → … → C`. And B inheriting A's
 * prerequisites adds edges nobody typed in this request. So the cycle check runs
 * over the whole graph *after* the rewrite, inside the project row lock — two
 * replacements on different orders are therefore serialised, which is what makes
 * "two concurrent moves cannot jointly create a cycle" true.
 */

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { findCycle } from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";

/** Reading the relations is reading the plan. */
export const REPLACEMENT_READ_PERMISSION: ProjectPermission = "workOrder.read";
/** Recording a replacement rewires the plan. */
export const REPLACEMENT_PERMISSION: ProjectPermission = "workOrder.write";

/**
 * States an order can be replaced *out of*.
 *
 * All four are states where the order has stopped moving on its own: it failed,
 * it was blocked, it finished, or it was called off. The two live cases
 * ("still running", "still queued") are refused separately and with a different
 * message, because "you cannot replace an order that is still working" is a
 * different sentence from "this order is not in a replaceable state".
 */
export const REPLACEABLE_STATES = ["failed", "blocked", "done", "canceled"] as const;
export type ReplaceableState = (typeof REPLACEABLE_STATES)[number];

/**
 * States that mean the order is still doing something.
 *
 * `canceling` counts: the exit has not been confirmed yet, so the work may still
 * be running in a container somewhere, and handing that job to a second order
 * would mean two agents on one task.
 */
export const ACTIVE_STATES = ["queued", "running", "waiting_input", "canceling"] as const;

/** The only state a replacement may enter from. */
export const REPLACEMENT_READY_STATE = "ready";

export const REPLACEMENT_EVENT = "work_order.replaced";

export const MAX_REASON_LENGTH = 500;
export const MAX_MOVED_DEPENDENTS = 50;
export const MAX_ORDERS_IN_SNAPSHOT = 500;
/** How many publications of one feature the revision lookup will scan. */
export const MAX_PUBLICATIONS_SCANNED = 200;

/** Every way this command refuses, as a stable string the UI can branch on. */
export const REPLACE_FAILURES = [
  "invalid-input",
  "original-not-found",
  "replacement-not-found",
  "same-order",
  "original-still-active",
  "not-replaceable",
  "replacement-not-ready",
  "replacement-not-published",
  "revision-mismatch",
  "revision-not-newer",
  "package-mismatch",
  "cycle",
  "already-replaced",
  "too-many-dependents",
] as const;
export type ReplaceFailure = (typeof REPLACE_FAILURES)[number];

export interface ReplacementInput {
  /** Why this work is moving. Free text; a failure reason does not fit a dropdown. */
  reason: string;
  /** The order taking over. Must already be `ready` under an approved revision. */
  replacementId: string;
  /** Which revision of the package approved it. Checked, not trusted. */
  packageRevision: number;
  /** The original order's version, as the caller last saw it. */
  expectedVersion: number;
  commandKey?: string;
}

export interface ReplacementRecord {
  id: string;
  projectId: string;
  originalId: string;
  replacementId: string;
  reason: string;
  publicationId: string;
  packageRevision: number;
  originalVersion: number;
  replacementVersion: number;
  movedDependents: string[];
  recordedBy: string;
  recordedAt: string;
}

export interface ReplacementView {
  replacement: ReplacementRecord;
  /** Orders whose edge moved from the original to the replacement, sorted. */
  movedDependents: string[];
  /** Prerequisites the replacement inherited from the original, sorted. */
  inheritedDependencies: string[];
}

export interface ReplaceResult {
  replacement: ReplacementRecord;
  movedDependents: string[];
  inheritedDependencies: string[];
  /** True when the same command was replayed through its idempotency key. */
  replayed: boolean;
  /** True when an identical replacement was already on record. */
  duplicate: boolean;
}

export interface ReplaceDeps extends ProjectGuardDeps {
  now?: () => Date;
  newId?: () => string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法的标识：${String(raw).slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

function assertReason(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("替代理由不能为空：没有理由的替代事后无法与「悄悄换人」区分", { field: "reason" });
  }
  if (raw.length > MAX_REASON_LENGTH) {
    throw apiError.validation(`替代理由不能超过 ${MAX_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
    throw apiError.validation("替代理由不能包含控制字符", { field: "reason" });
  }
  return raw.trim();
}

function assertPositiveInteger(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation(`${field} 必须是正整数`, { field });
  }
  return raw;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

interface OrderRow {
  id: string;
  number: number;
  work_order_key: string;
  type: string;
  state: string;
  mode: string;
  version: number;
  feature_id: string;
  published_revision: number | null;
}

interface EdgeRow {
  work_order_id: string;
  depends_on_id: string;
  required_artifacts: string[];
}

interface PublicationRow {
  id: string;
  revision: number;
  published_at: Date;
  snapshot: { orders?: { workOrderId?: string }[] } | null;
}

interface ReplacementRow {
  id: string;
  project_id: string;
  original_id: string;
  replacement_id: string;
  reason: string;
  publication_id: string;
  package_revision: number;
  original_version: number;
  replacement_version: number;
  moved_dependents: string[];
  recorded_by: string;
  recorded_at: Date;
}

const REPLACEMENT_COLUMNS = `id, project_id, original_id, replacement_id, reason, publication_id,
  package_revision, original_version, replacement_version, moved_dependents,
  recorded_by, recorded_at`;

function toRecord(row: ReplacementRow): ReplacementRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    originalId: row.original_id,
    replacementId: row.replacement_id,
    reason: row.reason,
    publicationId: row.publication_id,
    packageRevision: row.package_revision,
    originalVersion: row.original_version,
    replacementVersion: row.replacement_version,
    movedDependents: [...row.moved_dependents].sort(),
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at.toISOString(),
  };
}

function isActive(state: string): boolean {
  return (ACTIVE_STATES as readonly string[]).includes(state);
}

function isReplaceable(state: string): boolean {
  return (REPLACEABLE_STATES as readonly string[]).includes(state);
}

/**
 * Record that `replacementId` takes over from `originalId`.
 *
 * Lock order matches the rest of this module family: the original order, then
 * the replacement, then the project. The project row is what serialises two
 * replacements that touch different orders but could still close one cycle.
 */
export async function recordReplacement(
  deps: ReplaceDeps,
  principal: Principal,
  projectId: string,
  originalId: string,
  input: ReplacementInput,
): Promise<ReplaceResult> {
  await requireProjectRole(deps, principal, projectId, REPLACEMENT_PERMISSION);

  const project = assertUuid(projectId, "projectId");
  const original = assertUuid(originalId, "workOrderId");
  const replacement = assertUuid(input?.replacementId, "replacementId");
  const reason = assertReason(input?.reason);
  const packageRevision = assertPositiveInteger(input?.packageRevision, "packageRevision");
  const expectedVersion = assertPositiveInteger(input?.expectedVersion, "expectedVersion");
  const commandKey = assertCommandKey(input?.commandKey);

  if (original === replacement) {
    throw new ApiError("VALIDATION_FAILED", "工单不能替代它自己", {
      field: "replacementId",
      reason: "same-order" satisfies ReplaceFailure,
    });
  }

  const newId = deps.newId ?? (() => randomUUID());
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }

  const requestHash = hashRequest(
    canonicalJson({
      projectId: project,
      originalId: original,
      replacementId: replacement,
      reason,
      packageRevision,
      expectedVersion,
    }),
  );

  const run = async (client: PoolClient): Promise<ReplaceResult> => {
    // --- the original order ------------------------------------------------
    const originalRow = await client.query<OrderRow>(
      `SELECT id, number, work_order_key, type, state, mode, version, feature_id, published_revision
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [project, original],
    );
    const from = originalRow.rows[0];
    if (from === undefined) {
      throw apiError.notFound("被替代的工单不存在或无权访问");
    }
    if (isActive(from.state)) {
      // Deliberately a conflict, not a validation failure: the request is fine,
      // the order is just still busy.
      throw new ApiError("CONFLICT", "这张工单还在进行中，不能把它的工作交给别人；先让它停下来", {
        reason: "original-still-active" satisfies ReplaceFailure,
        state: from.state,
      });
    }
    if (!isReplaceable(from.state)) {
      throw new ApiError("VALIDATION_FAILED", `处于 ${from.state} 的工单不是可替代的来源状态`, {
        field: "workOrderId",
        reason: "not-replaceable" satisfies ReplaceFailure,
        state: from.state,
      });
    }
    if (from.version !== expectedVersion) {
      throw new ApiError("STALE_VERSION", "工单在你读取之后已被修改，请刷新后再决定是否替代", {
        expectedVersion,
        currentVersion: from.version,
      });
    }

    // --- the replacement ---------------------------------------------------
    const replacementRow = await client.query<OrderRow>(
      `SELECT id, number, work_order_key, type, state, mode, version, feature_id, published_revision
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [project, replacement],
    );
    const to = replacementRow.rows[0];
    if (to === undefined) {
      // Reported as missing rather than as a cross-project error: the caller is
      // not allowed to learn which project an id belongs to.
      throw apiError.notFound("替代工单不存在或无权访问");
    }
    if (to.state !== REPLACEMENT_READY_STATE) {
      throw new ApiError("VALIDATION_FAILED", `替代工单处于 ${to.state}，只有已发布、可派工的工单才能接手`, {
        field: "replacementId",
        reason: "replacement-not-ready" satisfies ReplaceFailure,
        state: to.state,
      });
    }
    if (to.published_revision === null) {
      throw new ApiError("VALIDATION_FAILED", "替代工单没有发布修订号：没有批准依据的工作不能接手", {
        field: "replacementId",
        reason: "replacement-not-published" satisfies ReplaceFailure,
      });
    }
    // --- exactly one replacement per original -------------------------------
    //
    // Asked before anything is read about the *replacement's* approval: a second
    // different replacement is refused on its own terms, and the caller should
    // not have to produce a valid approval for a move that is going to be
    // refused anyway. Same replacement twice is not an error — it is the same
    // statement made again, answered with the record that already exists.
    const existing = await client.query<ReplacementRow>(
      `SELECT ${REPLACEMENT_COLUMNS}
         FROM work_order_replacements
        WHERE project_id = $1 AND original_id = $2`,
      [project, original],
    );
    const prior = existing.rows[0];
    if (prior !== undefined) {
      // Same replacement twice is not an error: it is the same statement made
      // again, and the answer is the record that already exists.
      if (prior.replacement_id === replacement && prior.package_revision === packageRevision) {
        return {
          replacement: toRecord(prior),
          movedDependents: [...prior.moved_dependents].sort(),
          inheritedDependencies: [],
          replayed: false,
          duplicate: true,
        };
      }
      throw new ApiError("CONFLICT", "这张工单已经有一个替代单；要再换人，换的是新的替代单本身", {
        reason: "already-replaced" satisfies ReplaceFailure,
        replacementId: prior.replacement_id,
      });
    }

    // The cited revision has to be the one the replacement is published under
    // right now. Comparing the numbers is exact here on purpose: every package
    // numbers its own revisions from 1, so a number alone is ambiguous, and the
    // resolver below therefore also insists the publication really lists the
    // order. A caller citing "revision 1" while the order sits at 2 is reading a
    // plan that has since been amended.
    if (packageRevision !== to.published_revision) {
      throw new ApiError("VALIDATION_FAILED", "替代工单当前所属的发布修订与请求里的 revision 不一致", {
        field: "packageRevision",
        reason: "revision-mismatch" satisfies ReplaceFailure,
        expected: to.published_revision,
      });
    }

    const candidate = await readPublicationThatLists(
      client,
      project,
      to.feature_id,
      packageRevision,
      replacement,
    );
    if (candidate === null) {
      throw new ApiError("VALIDATION_FAILED", "请求里的修订没有把替代工单纳入范围；没有批准的替代不能改写依赖", {
        field: "packageRevision",
        reason: "package-mismatch" satisfies ReplaceFailure,
        replacementId: replacement,
      });
    }

    // And it has to postdate the publication that put the *original* in scope.
    // Comparing publication times rather than revision numbers is deliberate:
    // the two numbers belong to different packages, so "2 > 1" says nothing.
    // Claiming one plan approved both would be exactly the claim this guard
    // exists to reject.
    const originalPublication =
      from.published_revision === null
        ? null
        : await readLatestPublicationListing(client, project, from.feature_id, original);
    if (
      originalPublication !== null &&
      candidate.published_at.getTime() <= originalPublication.published_at.getTime()
    ) {
      throw new ApiError("VALIDATION_FAILED", "替代必须来自更新的发布修订：沿用旧修订等于计划没有变过", {
        field: "packageRevision",
        reason: "revision-not-newer" satisfies ReplaceFailure,
        originalPublishedAt: originalPublication.published_at.toISOString(),
      });
    }

    // --- the project lock: what serialises two moves that could close a cycle
    const locked = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [project]);
    if (locked.rowCount === 0) {
      throw apiError.notFound("项目不存在或无权访问");
    }

    const edges = await client.query<EdgeRow>(
      `SELECT work_order_id, depends_on_id, required_artifacts
         FROM work_order_dependencies
        WHERE project_id = $1`,
      [project],
    );

    const dependents = edges.rows
      .filter((edge) => edge.depends_on_id === original)
      .map((edge) => edge.work_order_id)
      .sort();
    if (dependents.length > MAX_MOVED_DEPENDENTS) {
      throw new ApiError("CONFLICT", `以这张工单为前置的工单太多（${dependents.length}），请先拆分再替代`, {
        reason: "too-many-dependents" satisfies ReplaceFailure,
        count: dependents.length,
      });
    }

    const inherited = edges.rows
      .filter((edge) => edge.work_order_id === original)
      .map((edge) => ({ dependsOnId: edge.depends_on_id, requiredArtifacts: edge.required_artifacts }))
      .sort((left, right) => left.dependsOnId.localeCompare(right.dependsOnId));

    // The graph *after* the move: drop every edge pointing at the original,
    // re-point the dependents at the replacement, and add the replacement's
    // inherited prerequisites. Edges the replacement already had win — they were
    // declared deliberately, and an inherited edge must not overwrite them.
    const existingToReplacement = new Set(
      edges.rows.filter((edge) => edge.work_order_id === replacement).map((edge) => edge.depends_on_id),
    );
    const inheritedAdded: string[] = [];
    const graphAfter: { orderId: string; dependsOnId: string }[] = [];

    for (const edge of edges.rows) {
      if (edge.depends_on_id === original) {
        if (edge.work_order_id === replacement) continue; // the replacement no longer waits on what it replaces
        graphAfter.push({ orderId: edge.work_order_id, dependsOnId: replacement });
        continue;
      }
      graphAfter.push({ orderId: edge.work_order_id, dependsOnId: edge.depends_on_id });
    }
    for (const edge of inherited) {
      if (edge.dependsOnId === replacement) continue; // would be a self edge
      if (edge.dependsOnId === original) continue;
      if (existingToReplacement.has(edge.dependsOnId)) continue;
      // Someone else may already have pushed the same edge in the loop above
      // (when the inherited prerequisite was itself a dependent of the original).
      if (graphAfter.some((row) => row.orderId === replacement && row.dependsOnId === edge.dependsOnId)) {
        continue;
      }
      graphAfter.push({ orderId: replacement, dependsOnId: edge.dependsOnId });
      inheritedAdded.push(edge.dependsOnId);
    }

    const cycle = findCycle(graphAfter);
    if (cycle !== null) {
      throw new ApiError("VALIDATION_FAILED", `替代会形成环：${cycle.join(" → ")}`, {
        field: "replacementId",
        reason: "cycle" satisfies ReplaceFailure,
        cycle,
      });
    }

    // --- write it ----------------------------------------------------------
    const replacementId = newId();
    const inserted = await client.query<ReplacementRow>(
      `INSERT INTO work_order_replacements
         (id, project_id, original_id, replacement_id, reason, publication_id, package_revision,
          original_version, replacement_version, moved_dependents, recorded_by, recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)
       RETURNING ${REPLACEMENT_COLUMNS}`,
      [
        replacementId,
        project,
        original,
        replacement,
        reason,
        candidate.id,
        packageRevision,
        from.version,
        to.version,
        JSON.stringify(dependents),
        principal.id,
        now,
      ],
    );

    // Rewire the dependents. Two statements rather than one UPDATE because the
    // unique key is (order, depends_on): a dependent that already waited on the
    // replacement would collide, and its old edge to the original is redundant.
    await client.query(
      `DELETE FROM work_order_dependencies
        WHERE project_id = $1 AND depends_on_id = $2
          AND work_order_id = ANY($3::uuid[])`,
      [project, original, dependents],
    );
    const alreadyOnReplacement = await client.query<{ work_order_id: string }>(
      `SELECT work_order_id FROM work_order_dependencies
        WHERE project_id = $1 AND depends_on_id = $2 AND work_order_id = ANY($3::uuid[])`,
      [project, replacement, dependents],
    );
    const covered = new Set(alreadyOnReplacement.rows.map((row) => row.work_order_id));
    const moved = dependents.filter((id) => !covered.has(id));
    for (const dependent of moved) {
      await client.query(
        `INSERT INTO work_order_dependencies
           (project_id, work_order_id, depends_on_id, required_artifacts, created_by, created_at)
         VALUES ($1, $2, $3, '[]'::jsonb, $4, $5)`,
        [project, dependent, replacement, principal.id, now],
      );
    }
    // The dependents that were already on the replacement still moved their
    // *edge* in the sense that matters here — they no longer block on the
    // original either — so they are reported, but nothing was inserted.
    if (moved.length > 0) {
      await client.query(
        `UPDATE work_orders
            SET version = version + 1, updated_at = $3
          WHERE project_id = $1 AND id = ANY($2::uuid[])`,
        [project, moved, now],
      );
    }

    // The replacement inherits the original's prerequisites. Without this the
    // successor could start before the things the predecessor was waiting for
    // finished — a silent weakening of the plan that nobody typed in.
    for (const dependsOnId of inheritedAdded) {
      const carried = inherited.find((edge) => edge.dependsOnId === dependsOnId);
      await client.query(
        `INSERT INTO work_order_dependencies
           (project_id, work_order_id, depends_on_id, required_artifacts, created_by, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [project, replacement, dependsOnId, JSON.stringify(carried?.requiredArtifacts ?? []), principal.id, now],
      );
    }
    if (inheritedAdded.length > 0 || dependents.length > 0) {
      await client.query(
        `UPDATE work_orders
            SET version = version + 1, updated_at = $3
          WHERE project_id = $1 AND id = $2`,
        [project, replacement, now],
      );
    }

    const record = toRecord(inserted.rows[0]!);
    await appendProjectEvent(client, {
      projectId: project,
      type: REPLACEMENT_EVENT,
      resourceId: original,
      version: record.originalVersion,
      summary: {
        replacementId: record.replacementId,
        originalId: record.originalId,
        reason: record.reason,
        packageRevision: record.packageRevision,
        publicationId: record.publicationId,
        movedDependents: record.movedDependents.length,
        inheritedDependencies: inheritedAdded.length,
        recordedBy: record.recordedBy,
        recordedAt: record.recordedAt,
      },
    });

    return {
      replacement: record,
      movedDependents: [...dependents].sort(),
      inheritedDependencies: [...inheritedAdded].sort(),
      replayed: false,
      duplicate: false,
    };
  };

  if (commandKey === undefined) {
    return withTransaction(deps.pool, run);
  }
  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      {
        projectId: project,
        principalId: principal.id,
        operation: "workOrder.replacement",
        resourceId: original,
      },
      commandKey,
      requestHash,
      () => run(client),
    );
    return { ...outcome.value, replayed: outcome.replayed };
  });
}

/**
 * The publication of a given revision that lists this order, or `null`.
 *
 * Read from the stored snapshot rather than from `task_package_items`, because
 * the snapshot is what was approved: the items table is editable afterwards and
 * the snapshot is not. The query is scoped by feature, so a revision number
 * borrowed from another feature's package cannot stand in for this one's.
 */
async function readPublicationThatLists(
  client: Pick<PoolClient, "query">,
  projectId: string,
  featureId: string,
  revision: number,
  workOrderId: string,
): Promise<PublicationRow | null> {
  // Scoped to the *feature*, newest first, and then filtered down to the
  // revision the caller named. Two different packages of one feature can carry
  // the same revision number, so "revision 1" is not a unique key — the pair
  // (revision, which publication) is, and only the one that actually lists the
  // order counts as an approval of it.
  const { rows } = await client.query<PublicationRow>(
    `SELECT id, revision, published_at, snapshot
       FROM package_publications
      WHERE project_id = $1 AND feature_id = $2
      ORDER BY published_at DESC
      LIMIT $3`,
    [projectId, featureId, MAX_PUBLICATIONS_SCANNED],
  );
  for (const row of rows) {
    if (row.revision !== revision) continue;
    if (listsOrderIn(row.snapshot, workOrderId)) return row;
  }
  return null;
}

/** The latest publication of the feature that lists `workOrderId`, or `null`. */
async function readLatestPublicationListingFrom(
  reader: Pick<Pool, "query">,
  projectId: string,
  featureId: string,
  workOrderId: string,
): Promise<PublicationRow | null> {
  return readLatestPublicationListing(reader as unknown as Pick<PoolClient, "query">, projectId, featureId, workOrderId);
}

async function readLatestPublicationListing(
  client: Pick<PoolClient, "query">,
  projectId: string,
  featureId: string,
  workOrderId: string,
): Promise<PublicationRow | null> {
  const { rows } = await client.query<PublicationRow>(
    `SELECT id, revision, published_at, snapshot
       FROM package_publications
      WHERE project_id = $1 AND feature_id = $2
      ORDER BY published_at DESC
      LIMIT $3`,
    [projectId, featureId, MAX_PUBLICATIONS_SCANNED],
  );
  for (const row of rows) {
    if (listsOrderIn(row.snapshot, workOrderId)) return row;
  }
  return null;
}

function listsOrderIn(snapshot: PublicationRow["snapshot"], workOrderId: string): boolean {
  const orders = snapshot?.orders;
  if (!Array.isArray(orders)) return false;
  if (orders.length > MAX_ORDERS_IN_SNAPSHOT) return false;
  return orders.some((order) => {
    const id = order?.workOrderId;
    return typeof id === "string" && id.toLowerCase() === workOrderId;
  });
}

/** The replacement recorded for one order, or `null`. */
export async function readReplacement(
  deps: ReplaceDeps,
  principal: Principal,
  projectId: string,
  originalId: string,
): Promise<ReplacementRecord | null> {
  await requireProjectRole(deps, principal, projectId, REPLACEMENT_READ_PERMISSION);
  const { rows } = await deps.pool.query<ReplacementRow>(
    `SELECT ${REPLACEMENT_COLUMNS}
       FROM work_order_replacements
      WHERE project_id = $1 AND original_id = $2`,
    [projectId, originalId],
  );
  return rows[0] === undefined ? null : toRecord(rows[0]);
}

/** Every replacement in a project, newest first. */
export async function listReplacements(
  deps: ReplaceDeps,
  principal: Principal,
  projectId: string,
  options: { limit?: number; replacementId?: string } = {},
): Promise<ReplacementRecord[]> {
  await requireProjectRole(deps, principal, projectId, REPLACEMENT_READ_PERMISSION);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  if (options.replacementId !== undefined) {
    const { rows } = await deps.pool.query<ReplacementRow>(
      `SELECT ${REPLACEMENT_COLUMNS}
         FROM work_order_replacements
        WHERE project_id = $1 AND replacement_id = $2
        ORDER BY recorded_at DESC, id
        LIMIT $3`,
      [projectId, options.replacementId, limit],
    );
    return rows.map(toRecord);
  }
  const { rows } = await deps.pool.query<ReplacementRow>(
    `SELECT ${REPLACEMENT_COLUMNS}
       FROM work_order_replacements
      WHERE project_id = $1
      ORDER BY recorded_at DESC, id
      LIMIT $2`,
    [projectId, limit],
  );
  return rows.map(toRecord);
}

/** The orders that currently wait on one order — the "who would move" preview. */
export async function listDependentsOf(
  deps: ReplaceDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<{ workOrderId: string; state: string }[]> {
  await requireProjectRole(deps, principal, projectId, REPLACEMENT_READ_PERMISSION);
  const { rows } = await deps.pool.query<{ id: string; state: string }>(
    `SELECT w.id, w.state
       FROM work_order_dependencies d
       JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.work_order_id
      WHERE d.project_id = $1 AND d.depends_on_id = $2
      ORDER BY w.number`,
    [projectId, workOrderId],
  );
  return rows.map((row) => ({ workOrderId: row.id, state: row.state }));
}

/**
 * Why this order cannot be replaced right now, or `null` when it can.
 *
 * The UI needs this in order to explain a disabled button; the command itself
 * re-checks everything, because a preview is a hint and not a gate.
 */
export async function replacementAvailable(
  deps: ReplaceDeps,
  principal: Principal,
  projectId: string,
  originalId: string,
): Promise<{ available: boolean; blockers: { code: string; detail: string }[] }> {
  await requireProjectRole(deps, principal, projectId, REPLACEMENT_READ_PERMISSION);
  const blockers: { code: string; detail: string }[] = [];

  const order = await deps.pool.query<{
    state: string;
    published_revision: number | null;
    feature_id: string;
  }>(
    "SELECT state, published_revision, feature_id FROM work_orders WHERE project_id = $1 AND id = $2",
    [projectId, originalId],
  );
  const row = order.rows[0];
  if (row === undefined) {
    return { available: false, blockers: [{ code: "original-not-found", detail: "工单不存在或无权访问" }] };
  }
  if (isActive(row.state)) {
    blockers.push({ code: "original-still-active", detail: `工单处于 ${row.state}，先让它停下来` });
  } else if (!isReplaceable(row.state)) {
    blockers.push({ code: "not-replaceable", detail: `处于 ${row.state} 的工单不能作为替代来源` });
  }

  const featureId = row.feature_id;
  const existing = await deps.pool.query<{ replacement_id: string }>(
    "SELECT replacement_id FROM work_order_replacements WHERE project_id = $1 AND original_id = $2",
    [projectId, originalId],
  );
  if (existing.rows[0] !== undefined) {
    blockers.push({
      code: "already-replaced",
      detail: `已经由 ${existing.rows[0].replacement_id} 接手`,
    });
  }

  if (row.published_revision !== null) {
    // "Is there a newer approved plan?" is answered by publication time, and by
    // the publication that actually *lists* the order — every package numbers
    // its own revisions from 1, so the number alone identifies nothing and a
    // sibling package's revision 1 is not this order's approval.
    const originalPublication = await readLatestPublicationListingFrom(
      deps.pool,
      projectId,
      featureId,
      originalId,
    );
    if (originalPublication === null) {
      blockers.push({
        code: "original-not-published",
        detail: "找不到批准这张工单的发布记录；没有依据就无法判断替代是否更新",
      });
    } else {
      const newer = await deps.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM work_orders w
           JOIN package_publications p
             ON p.project_id = w.project_id
            AND p.feature_id = w.feature_id
            AND p.revision = w.published_revision
           JOIN task_package_items i
             ON i.project_id = p.project_id
            AND i.package_id = p.package_id
            AND i.work_order_id = w.id
          WHERE w.project_id = $1
            AND w.feature_id = $2
            AND w.state = 'ready'
            AND w.id <> $3
            AND p.published_at > $4`,
        [projectId, featureId, originalId, originalPublication.published_at],
      );
      if (Number(newer.rows[0]?.count ?? "0") === 0) {
        blockers.push({
          code: "revision-not-newer",
          detail: "还没有更新的发布修订：替代必须由新一版计划批准",
        });
      }
    }
  }

  return { available: blockers.length === 0, blockers };
}
