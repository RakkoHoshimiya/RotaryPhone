/**
 * Task package drafts: choosing which work orders travel together.
 *
 * ## The package selects; it does not copy
 *
 * A package holds work-order *ids*. Snapshotting the order's fields into the
 * package would create a second truth that goes stale the moment someone fixes
 * a typo in the original — and it would still claim to be the frozen record.
 * Freezing is a publication concern (RP-W05), and that is the first moment a
 * snapshot has a reason to exist.
 *
 * ## The kind is a promise about the contents
 *
 * `planning` assembles design orders only: a plan that "also includes the
 * development order" is really a delivery package wearing the wrong label, and
 * the label is what decides whether publication has to wait for an approved
 * implementation card. `delivery` and `change` assemble work that produces
 * something. The check therefore runs over the *types of the selected orders*,
 * re-read inside the transaction, not over the client's claim about them.
 *
 * `change` additionally has to stay inside an approved scope, but that scope
 * only exists once a delivery has been approved (RP-W07). Until then the draft
 * is accepted and reported as `requiresApproval`, so the door is not silently
 * locked; the constraint is stated where it can actually be enforced.
 */

import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";

/** Assembling work orders is editing the plan of work. */
export const PACKAGE_WRITE_PERMISSION: ProjectPermission = "workOrder.write";
/** Reading a package is reading the work it contains. */
export const PACKAGE_READ_PERMISSION: ProjectPermission = "package.read";

export const PACKAGE_KINDS = ["planning", "delivery", "change"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];

export const PACKAGE_STATES = ["draft", "published", "superseded"] as const;
export type PackageState = (typeof PACKAGE_STATES)[number];

export const MAX_PACKAGE_ITEMS = 50;

/**
 * Which work-order types each kind may contain.
 *
 * `planning` is the narrow one: it exists to answer "how will we build this",
 * and only design orders do that.
 */
export const KINDS_ACCEPT: Readonly<Record<PackageKind, readonly string[]>> = {
  planning: ["design"],
  delivery: ["development", "test", "acceptance"],
  change: ["development", "test", "acceptance"],
};

/** Kinds whose contents are bounded by an approval taken elsewhere. */
export const KINDS_REQUIRING_APPROVAL: readonly PackageKind[] = ["change"];

export interface PackageItem {
  workOrderId: string;
  ordinal: number;
  /** Read through to the work order; the package does not own these. */
  key: string | null;
  type: string | null;
  title: string | null;
}

export interface TaskPackage {
  id: string;
  projectId: string;
  featureId: string;
  kind: PackageKind;
  state: PackageState;
  revision: number;
  version: number;
  /** True when publication must wait for an approval recorded elsewhere. */
  requiresApproval: boolean;
  items: PackageItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CreatePackageInput {
  featureId: string;
  kind: string;
  workOrderIds: readonly string[];
  commandKey: string;
}

export interface UpdatePackageDraftInput {
  featureId?: string;
  kind?: string;
  workOrderIds?: readonly string[];
  expectedVersion: number;
  commandKey: string;
}

export interface PackageDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PACKAGE_COLUMNS = `
  id, project_id, feature_id, kind, state, revision, version, created_at, updated_at
`;

interface PackageRow {
  id: string;
  project_id: string;
  feature_id: string;
  kind: string;
  state: string;
  revision: number;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface ItemRow {
  work_order_id: string;
  ordinal: number;
  work_order_key: string | null;
  type: string | null;
  title: string | null;
}

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法标识：${String(raw).slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

export function isPackageKind(value: unknown): value is PackageKind {
  return typeof value === "string" && (PACKAGE_KINDS as readonly string[]).includes(value);
}

export function isPackageState(value: unknown): value is PackageState {
  return typeof value === "string" && (PACKAGE_STATES as readonly string[]).includes(value);
}

function assertKind(raw: unknown): PackageKind {
  if (!isPackageKind(raw)) {
    throw apiError.validation(`kind 只能是 ${PACKAGE_KINDS.join(" / ")}`, {
      field: "kind",
      allowed: PACKAGE_KINDS,
    });
  }
  return raw;
}

/**
 * Normalise the selection.
 *
 * A duplicate is refused rather than collapsed: "I picked this order twice" is
 * a mistake in the request, and silently deduplicating it would hide the
 * mistake while still charging the user for a package they did not describe.
 * Order is preserved because it is the reading order of the plan.
 */
function assertSelection(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw apiError.validation("workOrderIds 必须是数组", { field: "workOrderIds" });
  }
  if (raw.length === 0) {
    throw apiError.validation("任务包至少要选一个工单", { field: "workOrderIds" });
  }
  if (raw.length > MAX_PACKAGE_ITEMS) {
    throw apiError.validation(`任务包最多 ${MAX_PACKAGE_ITEMS} 个工单`, { field: "workOrderIds" });
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [index, entry] of raw.entries()) {
    const id = assertUuid(entry, `workOrderIds[${index}]`);
    if (seen.has(id)) {
      throw apiError.validation(`工单被重复选择：${id}`, { field: `workOrderIds[${index}]` });
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * The kind/contents check, run against what the database says the orders are.
 *
 * The error names every offending order at once: a caller fixing a mixed
 * selection should not have to submit repeatedly to discover them one by one.
 */
function assertKindMatches(kind: PackageKind, orders: { id: string; type: string }[]): void {
  const accepted = KINDS_ACCEPT[kind];
  const offending = orders.filter((order) => !accepted.includes(order.type));
  if (offending.length === 0) return;
  throw new ApiError(
    "VALIDATION_FAILED",
    kind === "planning"
      ? "planning 任务包只能包含设计工单；设计完成后再单独建立执行任务包"
      : `${kind} 任务包不能包含设计工单；请把设计工单放进 planning 任务包`,
    {
      field: "workOrderIds",
      accepted,
      offending: offending.map((order) => ({ workOrderId: order.id, type: order.type })),
    },
  );
}

async function readPackage(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
): Promise<TaskPackage> {
  const rows = await client.query<PackageRow>(
    `SELECT ${PACKAGE_COLUMNS} FROM task_packages WHERE project_id = $1 AND id = $2`,
    [projectId, packageId],
  );
  const row = rows.rows[0];
  if (row === undefined) {
    throw apiError.notFound("任务包不存在或无权访问");
  }
  const items = await client.query<ItemRow>(
    `SELECT i.work_order_id, i.ordinal, w.work_order_key, w.type, w.title
       FROM task_package_items i
       LEFT JOIN work_orders w ON w.project_id = i.project_id AND w.id = i.work_order_id
      WHERE i.package_id = $1
      ORDER BY i.ordinal`,
    [packageId],
  );
  return toTaskPackage(row, items.rows.map(toPackageItem));
}

/** One item row → the shape a package carries. Shared by the single and list paths. */
function toPackageItem(item: ItemRow): PackageItem {
  return {
    workOrderId: item.work_order_id,
    ordinal: item.ordinal,
    key: item.work_order_key,
    type: item.type,
    title: item.title,
  };
}

/**
 * 行 + 条目 → 对外的任务包。
 *
 * 抽出来是因为批量读（`listPackages`）与单条读（`readPackage`）必须给出**完全
 * 一样**的形状；各写一份迟早会在某个字段上分叉。
 */
function toTaskPackage(row: PackageRow, items: readonly PackageItem[]): TaskPackage {
  return {
    id: row.id,
    projectId: row.project_id,
    featureId: row.feature_id,
    kind: row.kind as PackageKind,
    state: row.state as PackageState,
    revision: row.revision,
    version: row.version,
    requiresApproval: KINDS_REQUIRING_APPROVAL.includes(row.kind as PackageKind),
    items: [...items],
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Check every selected order exists in this project, belongs to the feature,
 * and survives the kind rule.
 *
 * One query, so the checks cannot disagree with each other. A cross-project or
 * unknown id is reported as not found: the caller supplied the selection, so
 * naming the offender reveals nothing it did not already know.
 */
async function assertSelectionBelongs(
  client: Pick<PoolClient, "query">,
  projectId: string,
  featureId: string,
  kind: PackageKind,
  workOrderIds: readonly string[],
): Promise<void> {
  const rows = await client.query<{ id: string; type: string; feature_id: string | null }>(
    `SELECT id, type, feature_id FROM work_orders WHERE project_id = $1 AND id = ANY($2::uuid[])`,
    [projectId, [...workOrderIds]],
  );
  const found = new Map(rows.rows.map((row) => [row.id, row]));
  const missing = workOrderIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new ApiError("NOT_FOUND", `任务包里的工单不存在或不属于本项目：${missing.join(", ")}`, {
      field: "workOrderIds",
      missing,
    });
  }

  const foreign = workOrderIds.filter((id) => found.get(id)?.feature_id !== featureId);
  if (foreign.length > 0) {
    throw new ApiError("VALIDATION_FAILED", "任务包里的工单不属于所选功能；一个任务包只能装同一功能的工单", {
      field: "workOrderIds",
      foreign,
    });
  }

  assertKindMatches(
    kind,
    workOrderIds.map((id) => ({ id, type: found.get(id)?.type ?? "" })),
  );
}

async function replaceItems(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
  workOrderIds: readonly string[],
): Promise<void> {
  await client.query("DELETE FROM task_package_items WHERE package_id = $1", [packageId]);
  for (const [ordinal, workOrderId] of workOrderIds.entries()) {
    await client.query(
      `INSERT INTO task_package_items (project_id, package_id, work_order_id, ordinal)
       VALUES ($1, $2, $3, $4)`,
      [projectId, packageId, workOrderId, ordinal],
    );
  }
}

/** Create a package draft for one feature. */
export async function createPackage(
  deps: PackageDeps,
  principal: Principal,
  projectId: string,
  input: CreatePackageInput,
): Promise<TaskPackage> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_WRITE_PERMISSION);

  const featureId = assertUuid(input?.featureId, "featureId");
  const kind = assertKind(input.kind);
  const workOrderIds = assertSelection(input.workOrderIds);
  if (typeof input.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }

  const newId = deps.newId ?? (() => randomUUID());
  const now = (deps.now ?? (() => new Date()))();

  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(canonicalJson({ projectId, featureId, kind, workOrderIds }));
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "package.create" },
      input.commandKey,
      fingerprint,
      async () => {
        const feature = await client.query("SELECT id FROM features WHERE project_id = $1 AND id = $2", [
          projectId,
          featureId,
        ]);
        if (feature.rowCount === 0) {
          throw apiError.notFound("功能不存在或无权访问");
        }

        await assertSelectionBelongs(client, projectId, featureId, kind, workOrderIds);

        // The partial unique index is the real guard; catching this early turns
        // it into the sentence a person can act on ("there is already a draft").
        const existing = await client.query<{ id: string }>(
          "SELECT id FROM task_packages WHERE project_id = $1 AND feature_id = $2 AND kind = $3 AND state = 'draft'",
          [projectId, featureId, kind],
        );
        if ((existing.rowCount ?? 0) > 0) {
          throw new ApiError(
            "CONFLICT",
            `该功能已有 ${kind} 任务包草稿；请编辑现有草稿，或先发布它再新建`,
            { packageId: existing.rows[0]?.id },
          );
        }

        const id = newId();
        await client.query(
          `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, version, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'draft', 0, 1, $5, $6, $6)`,
          [id, projectId, featureId, kind, principal.id, now],
        );
        await replaceItems(client, projectId, id, workOrderIds);

        const touched = await client.query<{ version: number }>(
          "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
          [projectId],
        );
        await appendProjectEvent(client, {
          projectId,
          type: "package.drafted",
          resourceId: id,
          version: touched.rows[0]?.version ?? 1,
          summary: { kind, items: workOrderIds.length },
        });

        return readPackage(client, projectId, id);
      },
    );
    return outcome.value;
  });
}

/**
 * Edit a draft.
 *
 * The package row is locked before the version is compared, so two editors who
 * both read version 3 cannot both write version 4: the second one waits, then
 * sees 4 and is told to reload. Lock order is package → project, matching
 * creation.
 */
export async function updatePackageDraft(
  deps: PackageDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  input: UpdatePackageDraftInput,
): Promise<TaskPackage> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_WRITE_PERMISSION);

  const id = assertUuid(packageId, "packageId");
  if (!Number.isInteger(input?.expectedVersion) || input.expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  if (typeof input.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  const featureGiven = input.featureId !== undefined;
  const kindGiven = input.kind !== undefined;
  const selectionGiven = input.workOrderIds !== undefined;
  if (!featureGiven && !kindGiven && !selectionGiven) {
    throw apiError.validation("没有需要更新的字段", { field: "expectedVersion" });
  }

  const now = (deps.now ?? (() => new Date()))();

  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({
        projectId,
        packageId: id,
        featureId: featureGiven ? input.featureId : null,
        kind: kindGiven ? input.kind : null,
        workOrderIds: selectionGiven ? input.workOrderIds : null,
        expectedVersion: input.expectedVersion,
      }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "package.updateDraft", resourceId: id },
      input.commandKey,
      fingerprint,
      async () => {
        const locked = await client.query<PackageRow>(
          `SELECT ${PACKAGE_COLUMNS} FROM task_packages WHERE project_id = $1 AND id = $2 FOR UPDATE`,
          [projectId, id],
        );
        const current = locked.rows[0];
        if (current === undefined) {
          throw apiError.notFound("任务包不存在或无权访问");
        }
        if (current.state !== "draft") {
          throw new ApiError(
            "CONFLICT",
            `任务包已发布（修订 ${current.revision}），草稿已冻结；修改需要新建变更任务包`,
            { packageId: id, state: current.state },
          );
        }
        if (current.version !== input.expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `任务包草稿已被修改（当前版本 ${current.version}），请刷新后重试`,
            { currentVersion: current.version, packageId: id },
          );
        }

        const featureId = featureGiven ? assertUuid(input.featureId, "featureId") : current.feature_id;
        const kind = kindGiven ? assertKind(input.kind) : (current.kind as PackageKind);

        const selection = selectionGiven
          ? assertSelection(input.workOrderIds)
          : (
              await client.query<{ work_order_id: string }>(
                "SELECT work_order_id FROM task_package_items WHERE package_id = $1 ORDER BY ordinal",
                [id],
              )
            ).rows.map((row) => row.work_order_id);

        if (featureGiven) {
          const feature = await client.query("SELECT id FROM features WHERE project_id = $1 AND id = $2", [
            projectId,
            featureId,
          ]);
          if (feature.rowCount === 0) {
            throw apiError.notFound("功能不存在或无权访问");
          }
        }
        // Always re-checked: changing the kind changes what the existing
        // selection is allowed to contain, so a kind-only edit can still be
        // invalid.
        await assertSelectionBelongs(client, projectId, featureId, kind, selection);

        const next = await client.query<{ version: number }>(
          `UPDATE task_packages
              SET feature_id = $3, kind = $4, version = version + 1, updated_at = $5
            WHERE project_id = $1 AND id = $2
          RETURNING version`,
          [projectId, id, featureId, kind, now],
        );
        if (selectionGiven) {
          await replaceItems(client, projectId, id, selection);
        }

        const touched = await client.query<{ version: number }>(
          "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
          [projectId],
        );
        await appendProjectEvent(client, {
          projectId,
          type: "package.draft_updated",
          resourceId: id,
          version: touched.rows[0]?.version ?? 1,
          summary: { kind, items: selection.length, packageVersion: next.rows[0]?.version ?? 2 },
        });

        return readPackage(client, projectId, id);
      },
    );
    return outcome.value;
  });
}

/** Read a package by id. */
export async function getPackage(
  deps: PackageDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
): Promise<TaskPackage> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  return readPackage(deps.pool, projectId, assertUuid(packageId, "packageId"));
}

/** Every package of a feature. */
export async function listPackages(
  deps: PackageDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
): Promise<TaskPackage[]> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const feature = assertUuid(featureId, "featureId");

  // 两次查询，不是 2N+1。
  //
  // 原来是先查 id 列表，再对每个 id 调 `readPackage`（它自己又查两次包和条目）：
  // 一个功能有 20 个包就是 41 次往返。这些包属于同一个功能、同一个项目，
  // 没有必须逐条读的理由。
  const packages = await deps.pool.query<PackageRow>(
    `SELECT ${PACKAGE_COLUMNS} FROM task_packages
      WHERE project_id = $1 AND feature_id = $2
      ORDER BY created_at, id`,
    [projectId, feature],
  );
  if (packages.rows.length === 0) return [];

  const ids = packages.rows.map((row) => row.id);
  const items = await deps.pool.query<ItemRow & { package_id: string }>(
    `SELECT i.package_id, i.work_order_id, i.ordinal, w.work_order_key, w.type, w.title
       FROM task_package_items i
       LEFT JOIN work_orders w ON w.project_id = i.project_id AND w.id = i.work_order_id
      WHERE i.project_id = $1 AND i.package_id = ANY($2::uuid[])
      ORDER BY i.package_id, i.ordinal`,
    [projectId, ids],
  );

  const itemsByPackage = new Map<string, PackageItem[]>();
  for (const item of items.rows) {
    const list = itemsByPackage.get(item.package_id) ?? [];
    list.push({
      workOrderId: item.work_order_id,
      ordinal: item.ordinal,
      key: item.work_order_key,
      type: item.type,
      title: item.title,
    });
    itemsByPackage.set(item.package_id, list);
  }

  return packages.rows.map((row) => toTaskPackage(row, itemsByPackage.get(row.id) ?? []));
}
