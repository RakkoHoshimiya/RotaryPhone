/**
 * Freezing a published package revision.
 *
 * Publication (RP-W05) answers "what did we agree this work order says". Freeze
 * answers a different question: "may anyone start new work against it". They are
 * deliberately separate commands because they happen for different reasons at
 * different times — a defect is found in the call sites three weeks after
 * publication, and the fix is not "republish", it is "stop handing this out".
 *
 * Four rules shape this module.
 *
 * 1. **A freeze never edits a publication.** The published row keeps its id, its
 *    revision and its hash, which is the whole point of the freeze being a
 *    separate table: the text a run was dispatched under must stay readable, byte
 *    for byte, after the revision is closed. Freeze therefore writes exactly one
 *    row and never touches `package_publications`.
 *
 * 2. **A freeze never stops a run.** Existing runs are someone else's job — RP-Q05
 *    cancels, RP-I* reviews. This module records the work order states it saw so
 *    "we knew about the running orders" is evidence rather than an assertion, and
 *    then leaves every workflow row alone. Nothing here moves an order to
 *    `canceled`, and nothing here touches `runs`.
 *
 * 3. **Dispatch and claim share one predicate.** `assertOrderNotFrozen` is the
 *    single function RP-Q01 (dispatch) and RP-Q02 (claim) call. If the two paths
 *    each wrote their own "is it frozen" query, the day one of them forgot the
 *    `published_revision` join, frozen work would start flowing again through
 *    whichever door was left open.
 *
 * 4. **Freezing is idempotent per revision, not per request.** One revision gets
 *    one freeze, ever. Asking again with the same reason replays; asking with a
 *    different reason is a conflict, because two reasons for one revision is
 *    exactly the ambiguity an audit trail exists to avoid.
 *
 * What this module does not do:
 *
 * - It does not decide whether the freeze is justified. Any holder of the
 *   dispatch permission may close a revision; the reason is recorded, not judged.
 * - It does not unpublish, supersede or rewrite the package. A frozen revision
 *   is still `published`; it is simply no longer dispatchable.
 * - It does not look at runs. It reads work order states and stops there.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { WorkOrderState } from "@rotaryphone/domain";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps, ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { PACKAGE_READ_PERMISSION, PACKAGE_WRITE_PERMISSION } from "./draft.ts";
import { verifyStoredSnapshot } from "./publish.ts";
import type { PublicationSnapshot } from "./publish.ts";

/**
 * Closing a revision is a dispatch-control action, not an edit.
 *
 * It is deliberately *not* `workOrder.write` (the permission that publishes):
 * an author who may draft packages should not be able to stop every runner in
 * the project, and an operator who can stop dispatch should not need write
 * access to the package text to do it.
 */
export const FREEZE_PERMISSION: ProjectPermission = "workOrder.dispatch";

export const MAX_FREEZE_REASON_LENGTH = 500;

/**
 * Work order states that mean "something is happening here, or is about to".
 * Recorded at freeze time so a later reader can tell which orders were already
 * in flight; never used to change them.
 */
export const ACTIVE_RUN_STATES: readonly WorkOrderState[] = [
  "queued",
  "running",
  "waiting_input",
  "canceling",
] as const;

const ACTIVE: ReadonlySet<string> = new Set(ACTIVE_RUN_STATES);

export interface PackageFreeze {
  id: string;
  projectId: string;
  packageId: string;
  revision: number;
  /** The publication hash observed at freeze time. */
  sha256: string;
  reason: string;
  frozenBy: string;
  frozenAt: string;
  /** Work order states at freeze time, keyed by work order id. */
  states: Readonly<Record<string, string>>;
  /** Orders that were queued/running/waiting_input/canceling when the freeze landed. */
  activeIds: readonly string[];
}

export interface FreezePackageInput {
  reason: string;
  /** Expected `task_packages.version`. */
  expectedVersion: number;
  commandKey?: string;
}

export interface FreezePackageResult {
  freeze: PackageFreeze;
  /** Work orders already in flight. Listed, not stopped. */
  activeIds: readonly string[];
  /** True when this call returned an existing freeze instead of writing one. */
  reused: boolean;
  /** True when the caller's freeze was already in place with the same reason. */
  alreadyFrozen: boolean;
}

export interface FreezeDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

/** Anything that can run a query — a pooled connection or a transaction. */
export type FreezeReader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FREEZE_COLUMNS = `
  id, project_id, package_id, revision, sha256, reason, frozen_by, frozen_at, states
`;

interface FreezeRow {
  id: string;
  project_id: string;
  package_id: string;
  revision: number;
  sha256: string;
  reason: string;
  frozen_by: string;
  frozen_at: Date;
  states: Record<string, string>;
}

interface PackageRow {
  id: string;
  feature_id: string;
  kind: string;
  state: string;
  revision: number;
  version: number;
}

interface OrderRow {
  id: string;
  number: number;
  work_order_key: string;
  state: string;
  published_revision: number | null;
}

interface PublicationRow {
  revision: number;
  sha256: string;
  snapshot: unknown;
}

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法标识：${String(raw).slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

function assertRevisionNo(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation(`修订号必须是正整数：${String(raw).slice(0, 40)}`, { field: "revision" });
  }
  return raw;
}

function assertExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation(`expectedVersion 必须是正整数：${String(raw).slice(0, 40)}`, {
      field: "expectedVersion",
    });
  }
  return raw;
}

function assertReason(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("reason 必须是字符串：冻结需要写明为什么停止新派工", { field: "reason" });
  }
  const reason = raw.trim();
  if (reason === "") {
    throw apiError.validation("reason 不能为空：冻结是给人看的决定，必须写明理由", { field: "reason" });
  }
  if (reason.length > MAX_FREEZE_REASON_LENGTH) {
    throw apiError.validation(`reason 不能超过 ${MAX_FREEZE_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  return reason;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

function toFreeze(row: FreezeRow): PackageFreeze {
  const states: Record<string, string> = {};
  for (const [key, value] of Object.entries(row.states ?? {})) {
    if (typeof value === "string") states[key] = value;
  }
  return {
    id: row.id,
    projectId: row.project_id,
    packageId: row.package_id,
    revision: row.revision,
    sha256: row.sha256,
    reason: row.reason,
    frozenBy: row.frozen_by,
    frozenAt: row.frozen_at.toISOString(),
    states,
    activeIds: Object.entries(states)
      .filter(([, state]) => ACTIVE.has(state))
      .map(([id]) => id)
      .sort(),
  };
}

async function readPackageForUpdate(
  client: PoolClient,
  projectId: string,
  packageId: string,
): Promise<PackageRow> {
  const rows = await client.query<PackageRow>(
    `SELECT id, feature_id, kind, state, revision, version
       FROM task_packages
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, packageId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw apiError.notFound("任务包不存在或无权访问");
  return row;
}

async function readPublicationForRevision(
  client: PoolClient,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<PublicationRow> {
  const rows = await client.query<PublicationRow>(
    `SELECT revision, sha256, snapshot
       FROM package_publications
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [projectId, packageId, revision],
  );
  const row = rows.rows[0];
  if (row === undefined) {
    throw apiError.notFound(`任务包没有第 ${revision} 版发布记录：只能冻结已发布的修订`);
  }
  return row;
}

async function readPackageOrders(
  client: PoolClient,
  projectId: string,
  packageId: string,
): Promise<OrderRow[]> {
  const rows = await client.query<OrderRow>(
    `SELECT o.id, o.number, o.work_order_key, o.state, o.published_revision
       FROM task_package_items i
       JOIN work_orders o ON o.project_id = i.project_id AND o.id = i.work_order_id
      WHERE i.project_id = $1 AND i.package_id = $2
      ORDER BY i.ordinal`,
    [projectId, packageId],
  );
  return rows.rows;
}

async function readFreezeRow(
  reader: FreezeReader,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<FreezeRow | null> {
  const rows = await reader.query<FreezeRow>(
    `SELECT ${FREEZE_COLUMNS}
       FROM package_freezes
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [projectId, packageId, revision],
  );
  return rows.rows[0] ?? null;
}

/**
 * Freeze one published revision.
 *
 * `expectedVersion` is `task_packages.version`, the same optimistic token publish
 * and draft editing use, so a page showing revision 1 cannot freeze revision 2 by
 * accident after someone else published.
 */
export async function freezePackageRevision(
  deps: FreezeDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  revision: number,
  input: FreezePackageInput,
): Promise<FreezePackageResult> {
  await requireProjectRole(deps, principal, projectId, FREEZE_PERMISSION);

  const id = assertUuid(packageId, "packageId");
  const rev = assertRevisionNo(revision);
  const reason = assertReason(input?.reason);
  const expectedVersion = assertExpectedVersion(input?.expectedVersion);
  const commandKey = assertCommandKey(input?.commandKey);
  const newId = deps.newId ?? (() => randomUUID());
  const now = (deps.now ?? (() => new Date()))();

  return withTransaction(deps.pool, async (client) => {
    const write = async (): Promise<FreezePackageResult> => {
      const pkg = await readPackageForUpdate(client, projectId, id);

      if (pkg.version !== expectedVersion) {
        throw new ApiError(
          "STALE_VERSION",
          `任务包已被修改（当前版本 ${pkg.version}，本次基于 ${expectedVersion}）；请刷新后再冻结`,
          { currentVersion: pkg.version, expectedVersion, packageId: id },
        );
      }

      const publication = await readPublicationForRevision(client, projectId, id, rev);
      // A freeze is a statement about a specific text; refuse to make it if the
      // stored text no longer hashes to what the publication recorded.
      verifyStoredSnapshot({
        snapshot: publication.snapshot as PublicationSnapshot,
        sha256: publication.sha256,
      });

      const existing = await readFreezeRow(client, projectId, id, rev);
      if (existing !== null) {
        if (existing.reason === reason) {
          // Same decision, asked twice: replay rather than write a second row.
          return {
            freeze: toFreeze(existing),
            activeIds: toFreeze(existing).activeIds,
            reused: true,
            alreadyFrozen: true,
          };
        }
        throw new ApiError(
          "CONFLICT",
          `该修订已冻结，理由不同：${existing.reason}`,
          {
            field: "revision",
            packageId: id,
            revision: rev,
            frozenBy: existing.frozen_by,
            frozenAt: existing.frozen_at.toISOString(),
            reason: existing.reason,
          },
        );
      }

      const orders = await readPackageOrders(client, projectId, id);
      const states: Record<string, string> = {};
      for (const order of orders) states[order.id] = order.state;

      const freezeId = newId();
      const inserted = await client.query<FreezeRow>(
        `INSERT INTO package_freezes
           (id, project_id, package_id, revision, sha256, reason, frozen_by, frozen_at, states)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         RETURNING ${FREEZE_COLUMNS}`,
        [
          freezeId,
          projectId,
          id,
          rev,
          publication.sha256,
          reason,
          principal.id,
          now,
          JSON.stringify(states),
        ],
      );
      const row = inserted.rows[0];
      if (row === undefined) throw apiError.internal("刚写入的冻结记录无法读回");

      const bumped = await client.query<{ version: number }>(
        `UPDATE task_packages
            SET version = version + 1, updated_at = $3
          WHERE project_id = $1 AND id = $2
        RETURNING version`,
        [projectId, id, now],
      );
      const version = bumped.rows[0]?.version ?? pkg.version + 1;

      await appendProjectEvent(client, {
        projectId,
        type: "package.frozen",
        resourceId: id,
        version,
        summary: {
          revision: rev,
          sha256: publication.sha256,
          reason,
          active: Object.values(states).filter((state) => ACTIVE.has(state)).length,
        },
      });

      const freeze = toFreeze(row);
      return { freeze, activeIds: freeze.activeIds, reused: false, alreadyFrozen: false };
    };

    if (commandKey === undefined) return write();

    const fingerprint = hashRequest(
      canonicalJson({ projectId, packageId: id, revision: rev, expectedVersion, reason }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "package.freeze", resourceId: id },
      commandKey,
      fingerprint,
      write,
    );
    return outcome.value;
  });
}

/** The freeze of one revision, or null when it is still dispatchable. */
export async function readFreeze(
  deps: FreezeDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<PackageFreeze | null> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const id = assertUuid(packageId, "packageId");
  const row = await readFreezeRow(deps.pool, projectId, id, assertRevisionNo(revision));
  return row === null ? null : toFreeze(row);
}

/** Every freeze in a package, newest first. */
export async function listFreezes(
  deps: FreezeDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
): Promise<PackageFreeze[]> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const id = assertUuid(packageId, "packageId");
  const rows = await deps.pool.query<FreezeRow>(
    `SELECT ${FREEZE_COLUMNS}
       FROM package_freezes
      WHERE project_id = $1 AND package_id = $2
      ORDER BY revision DESC`,
    [projectId, id],
  );
  return rows.rows.map(toFreeze);
}

/**
 * Is this exact revision frozen? The cheap half of the shared predicate, for
 * callers that already hold the package id and revision.
 */
export async function isRevisionFrozen(
  reader: FreezeReader,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<boolean> {
  const rows = await reader.query<{ id: string }>(
    `SELECT id FROM package_freezes
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [projectId, packageId, revision],
  );
  return rows.rows.length > 0;
}

/**
 * The shared dispatch/claim predicate.
 *
 * RP-Q01 calls this before writing a run and RP-Q02 calls it before signing a
 * lease. Both pass a transaction client so the check happens under the same lock
 * order as the write it guards.
 */
export async function assertRevisionNotFrozen(
  reader: FreezeReader,
  scope: { projectId: string; packageId: string; revision: number },
): Promise<void> {
  const rows = await reader.query<FreezeRow>(
    `SELECT ${FREEZE_COLUMNS}
       FROM package_freezes
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [scope.projectId, scope.packageId, scope.revision],
  );
  const row = rows.rows[0];
  if (row === undefined) return;
  throw new ApiError(
    "CONFLICT",
    `任务包第 ${row.revision} 版已于 ${row.frozen_at.toISOString()} 被 ${row.frozen_by} 冻结：${row.reason}`,
    {
      field: "packageId",
      packageId: row.package_id,
      revision: row.revision,
      frozenBy: row.frozen_by,
      frozenAt: row.frozen_at.toISOString(),
      reason: row.reason,
    },
  );
}

/**
 * The same predicate for a work order, resolving the revision through the
 * pointer the order was published under.
 *
 * This is the form RP-Q01 and RP-Q02 use in practice: they have an order, not a
 * (package, revision) pair. Returns the freeze that blocks it, or null.
 */
export async function frozenOrderBlocker(
  reader: FreezeReader,
  projectId: string,
  workOrderId: string,
): Promise<PackageFreeze | null> {
  const rows = await reader.query<FreezeRow>(
    `SELECT f.id, f.project_id, f.package_id, f.revision, f.sha256, f.reason,
            f.frozen_by, f.frozen_at, f.states
       FROM work_orders wo
       JOIN package_publications p
         ON p.project_id = wo.project_id AND p.revision = wo.published_revision
       JOIN task_package_items i
         ON i.project_id = p.project_id AND i.package_id = p.package_id AND i.work_order_id = wo.id
       JOIN package_freezes f
         ON f.project_id = p.project_id AND f.package_id = p.package_id AND f.revision = p.revision
      WHERE wo.project_id = $1 AND wo.id = $2
      ORDER BY f.frozen_at DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  const row = rows.rows[0];
  return row === undefined ? null : toFreeze(row);
}

/** Frozen counterpart of `frozenOrderBlocker`, throwing the shared conflict. */
export async function assertOrderNotFrozen(
  reader: FreezeReader,
  projectId: string,
  workOrderId: string,
): Promise<void> {
  const blocker = await frozenOrderBlocker(reader, projectId, workOrderId);
  if (blocker === null) return;
  throw new ApiError(
    "CONFLICT",
    `工单所属任务包第 ${blocker.revision} 版已被冻结：${blocker.reason}`,
    {
      field: "workOrderId",
      workOrderId,
      packageId: blocker.packageId,
      revision: blocker.revision,
      frozenBy: blocker.frozenBy,
      frozenAt: blocker.frozenAt,
      reason: blocker.reason,
    },
  );
}

/** Permission used by the freeze endpoint, re-exported for the router. */
export const PACKAGE_FREEZE_PERMISSION: ProjectPermission = FREEZE_PERMISSION;

/** Re-exported so a caller can render the button without importing draft.ts. */
export const PACKAGE_WRITE: ProjectPermission = PACKAGE_WRITE_PERMISSION;
