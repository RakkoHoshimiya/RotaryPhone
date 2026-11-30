/**
 * Feature registration and editing.
 *
 * A feature is the product-facing unit: "the schedule page shows undated
 * items". It carries a stable, human-quotable key (`FEAT-042`) that ends up in
 * documents, acceptance criteria (`AC-042-01`), commit messages and tickets, so
 * the key has to be decided once, in the same transaction that creates the row,
 * and never change afterwards.
 *
 * Four rules hold the module together.
 *
 * 1. **Numbers are allocated under the project row lock, after the lock.** A
 *    sequence object hands out numbers before the transaction commits, so two
 *    creators can commit out of order: `FEAT-042` lands first, the document that
 *    already quotes `FEAT-041` lands second, and the quoted keys now point at the
 *    wrong rows. Taking `MAX(number) + 1` while holding `SELECT … FOR UPDATE` on
 *    the project row makes number order equal commit order. It also serialises
 *    the parent-chain walk below, which is the only way that walk can be trusted.
 *
 * 2. **A parent chain must not cycle.** PostgreSQL foreign keys reject dangling
 *    and self references, not cycles, so `A → B → A` would insert cleanly and
 *    every later "walk up to the root" would hang. The chain is walked inside the
 *    same locked transaction as the write, so a concurrent re-parent cannot slip
 *    a cycle in between the check and the insert.
 *
 * 3. **Milestone and parent must belong to this project.** A feature pointing at
 *    another project's milestone is invisible to every reader that filters by
 *    project, and it can only arise from a race or a bug. Checked here for a
 *    named-field 422, and enforced by composite foreign keys in the migration so
 *    the state is unrepresentable rather than merely rejected on the happy path.
 *
 * 4. **Updates are compare-and-set on `version`, and `number`/`key` are never
 *    written.** Renumbering would silently repoint every document that quotes the
 *    key, so the update statement simply does not mention those columns.
 */

import type { PoolClient, QueryResult } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";

/** Reading features is reading the plan. */
export const FEATURE_READ_PERMISSION: ProjectPermission = "feature.read";
/** Creating and editing a feature is authoring the plan. */
export const FEATURE_WRITE_PERMISSION: ProjectPermission = "feature.write";

/** Longest parent chain accepted. Deeper than any product tree, short enough to walk under a lock. */
export const MAX_PARENT_DEPTH = 64;

export interface Feature {
  id: string;
  projectId: string;
  /** Monotonic per project, never reused. */
  number: number;
  /** `FEAT-042`. Immutable. */
  key: string;
  title: string;
  summary: string;
  milestoneId: string | null;
  ownerId: string;
  parentId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateFeatureInput {
  title: string;
  ownerId: string;
  summary?: string;
  milestoneId?: string | null;
  parentId?: string | null;
}

export interface UpdateFeatureInput {
  expectedVersion: number;
  title?: string;
  summary?: string;
  milestoneId?: string | null;
  ownerId?: string;
  parentId?: string | null;
}

export interface FeatureDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface ParentRow {
  parent_id: string | null;
}

interface FeatureRow {
  id: string;
  project_id: string;
  number: number;
  feature_key: string;
  title: string;
  summary: string;
  milestone_id: string | null;
  owner_id: string;
  parent_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const FEATURE_COLUMNS = `
  id, project_id, number, feature_key, title, summary,
  milestone_id, owner_id, parent_id, version, created_at, updated_at
`;

function toFeature(row: FeatureRow): Feature {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: row.feature_key,
    title: row.title,
    summary: row.summary,
    milestoneId: row.milestone_id,
    ownerId: row.owner_id,
    parentId: row.parent_id,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** `FEAT-` plus the number padded to three digits: `FEAT-042`, `FEAT-1042`. */
export function formatFeatureKey(number: number): string {
  if (!Number.isInteger(number) || number < 1) {
    throw new TypeError(`feature number must be a positive integer, got ${String(number)}`);
  }
  return `FEAT-${String(number).padStart(3, "0")}`;
}

export function assertFeatureTitle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("功能标题必须是字符串", { field: "title" });
  }
  const title = raw.trim();
  if (title === "") throw apiError.validation("功能标题不能为空", { field: "title" });
  if (title.length > 200) {
    throw apiError.validation("功能标题不能超过 200 个字符", { field: "title" });
  }
  return title;
}

export function assertFeatureSummary(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw apiError.validation("需求摘要必须是字符串", { field: "summary" });
  }
  // The summary is a list-friendly abstract, not a place to paste a
  // specification; the requirement itself belongs in a document (RP-D03).
  if (raw.length > 2000) {
    throw apiError.validation("需求摘要不能超过 2000 个字符", { field: "summary" });
  }
  return raw.trim();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.trim().toLowerCase();
}

export function assertOwnerId(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("功能负责人不能为空", { field: "ownerId" });
  }
  const ownerId = raw.trim();
  if (ownerId.length > 200) {
    throw apiError.validation("功能负责人标识过长", { field: "ownerId" });
  }
  return ownerId;
}

async function assertMember(client: PoolClient, projectId: string, memberId: string): Promise<void> {
  const found = await client.query("SELECT 1 FROM project_members WHERE project_id = $1 AND member_id = $2", [
    projectId,
    memberId,
  ]);
  if (found.rowCount === 0) {
    throw apiError.validation("功能负责人必须是本项目的成员", { field: "ownerId" });
  }
}

async function assertMilestoneInProject(
  client: PoolClient,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const found = await client.query("SELECT 1 FROM milestones WHERE project_id = $1 AND id = $2::uuid", [
    projectId,
    milestoneId,
  ]);
  if (found.rowCount === 0) {
    // Deliberately a validation error rather than 404: the caller named a field,
    // and the useful answer is "that milestone is not in this project", not
    // "something was not found".
    throw apiError.validation("里程碑必须是本项目的里程碑", { field: "milestoneId" });
  }
}

/**
 * Walk `parentId` up to the root and refuse if `selfId` appears on the way.
 *
 * Both ends matter. A cycle that includes the edited row (`A → B → A`) is the
 * obvious one; a cycle that does not include it (`A → B → C → B`) would still
 * make every later traversal from `A` hang, so any repeat along the chain is
 * refused, and the walk is bounded so pre-existing bad data cannot spin.
 */
async function assertNoCycle(
  client: PoolClient,
  projectId: string,
  selfId: string | null,
  parentId: string | null,
): Promise<void> {
  if (parentId === null) return;
  if (selfId !== null && parentId === selfId) {
    throw apiError.validation("功能不能把自己设为父功能", { field: "parentId" });
  }

  const seen = new Set<string>();
  let cursor: string | null = parentId;
  let depth = 0;
  while (cursor !== null) {
    if (selfId !== null && cursor === selfId) {
      throw apiError.validation("父功能链不能指回当前功能，请检查后再保存", { field: "parentId" });
    }
    if (seen.has(cursor)) {
      throw apiError.validation("父功能链已存在循环，无法保存", { field: "parentId" });
    }
    seen.add(cursor);
    if (++depth > MAX_PARENT_DEPTH) {
      throw apiError.validation(`父功能层级超过 ${MAX_PARENT_DEPTH} 层，请检查后再保存`, {
        field: "parentId",
      });
    }

    const row: QueryResult<ParentRow> = await client.query<ParentRow>(
      "SELECT parent_id FROM features WHERE project_id = $1 AND id = $2::uuid",
      [projectId, cursor],
    );
    const found: ParentRow | undefined = row.rows[0];
    if (!found) {
      throw apiError.validation("父功能必须是本项目的功能", { field: "parentId" });
    }
    cursor = found.parent_id;
  }
}

/**
 * Serialise writers on one project.
 *
 * Two things depend on this lock, and both need it before they read anything:
 * the feature number (read after the lock, so number order equals commit order —
 * see the module comment) and the parent-chain walk (walked after the lock, so a
 * concurrent re-parent cannot slip a cycle in between the check and the insert).
 * Every writer takes it first, in the same order, so they cannot interleave and
 * cannot deadlock against each other.
 */
async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const locked = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (locked.rowCount === 0) {
    throw apiError.notFound("项目不存在或无权访问");
  }
}

async function nextFeatureNumber(client: PoolClient, projectId: string): Promise<number> {
  const next = await client.query<{ number: number }>(
    "SELECT COALESCE(MAX(number), 0) + 1 AS number FROM features WHERE project_id = $1",
    [projectId],
  );
  return next.rows[0]?.number ?? 1;
}

export async function createFeature(
  deps: FeatureDeps,
  principal: Principal,
  projectId: string,
  input: CreateFeatureInput,
): Promise<Feature> {
  await requireProjectRole(deps, principal, projectId, FEATURE_WRITE_PERMISSION);

  const title = assertFeatureTitle(input.title);
  const summary = assertFeatureSummary(input.summary);
  const ownerId = assertOwnerId(input.ownerId);
  const milestoneId = input.milestoneId === undefined || input.milestoneId === null
    ? null
    : assertUuid(input.milestoneId, "milestoneId");
  const parentId = input.parentId === undefined || input.parentId === null
    ? null
    : assertUuid(input.parentId, "parentId");

  const id = (deps.newId ?? (() => crypto.randomUUID()))();
  const now = (deps.now ?? (() => new Date()))();

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await lockProject(client, projectId);
    const number = await nextFeatureNumber(client, projectId);

    await assertMember(client, projectId, ownerId);
    if (milestoneId !== null) await assertMilestoneInProject(client, projectId, milestoneId);
    await assertNoCycle(client, projectId, null, parentId);

    const inserted = await client.query<FeatureRow>(
      `INSERT INTO features
         (id, project_id, number, feature_key, title, summary, milestone_id, owner_id,
          parent_id, version, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid, $8, $9::uuid, 1, $10, $11, $11)
       RETURNING ${FEATURE_COLUMNS}`,
      [
        id,
        projectId,
        number,
        formatFeatureKey(number),
        title,
        summary,
        milestoneId,
        ownerId,
        parentId,
        principal.id,
        now,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw apiError.internal("功能创建后未能读回");

    await appendProjectEvent(client, {
      projectId,
      type: "feature.created",
      resourceId: row.id,
      version: row.version,
      summary: {
        featureId: row.id,
        key: row.feature_key,
        title: row.title,
        ownerId: row.owner_id,
        milestoneId: row.milestone_id,
        parentId: row.parent_id,
      },
    });

    await client.query("COMMIT");
    return toFeature(row);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function updateFeature(
  deps: FeatureDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  input: UpdateFeatureInput,
): Promise<Feature> {
  await requireProjectRole(deps, principal, projectId, FEATURE_WRITE_PERMISSION);

  const expectedVersion = input.expectedVersion;
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }

  const title = input.title === undefined ? undefined : assertFeatureTitle(input.title);
  const summary = input.summary === undefined ? undefined : assertFeatureSummary(input.summary);
  const ownerId = input.ownerId === undefined ? undefined : assertOwnerId(input.ownerId);
  const milestoneGiven = input.milestoneId !== undefined;
  const milestoneId = milestoneGiven
    ? input.milestoneId === null
      ? null
      : assertUuid(input.milestoneId, "milestoneId")
    : undefined;
  const parentGiven = input.parentId !== undefined;
  const parentId = parentGiven
    ? input.parentId === null
      ? null
      : assertUuid(input.parentId, "parentId")
    : undefined;

  if (
    title === undefined &&
    summary === undefined &&
    ownerId === undefined &&
    milestoneId === undefined &&
    parentId === undefined
  ) {
    throw apiError.validation("没有需要更新的字段", { field: "expectedVersion" });
  }

  const now = (deps.now ?? (() => new Date()))();
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    // The same lock order as creation: project row first, then the feature row.
    // Anything else would deadlock against a concurrent create in this project.
    await lockProject(client, projectId);

    const locked = await client.query<FeatureRow>(
      `SELECT ${FEATURE_COLUMNS} FROM features WHERE project_id = $1 AND id = $2::uuid FOR UPDATE`,
      [projectId, featureId],
    );
    const current = locked.rows[0];
    if (!current) throw apiError.notFound("功能不存在或无权访问");
    if (current.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `功能已被修改（当前版本 ${current.version}），请刷新后重试`,
        { currentVersion: current.version, key: current.feature_key },
      );
    }

    if (ownerId !== undefined && ownerId !== current.owner_id) {
      await assertMember(client, projectId, ownerId);
    }
    if (milestoneId !== undefined && milestoneId !== null) {
      await assertMilestoneInProject(client, projectId, milestoneId);
    }
    if (parentGiven) {
      await assertNoCycle(client, projectId, current.id, parentId ?? null);
    }

    const updated = await client.query<FeatureRow>(
      `UPDATE features
          SET title = $3,
              summary = $4,
              milestone_id = $5::uuid,
              owner_id = $6,
              parent_id = $7::uuid,
              version = version + 1,
              updated_at = $8
        WHERE project_id = $1 AND id = $2::uuid
        RETURNING ${FEATURE_COLUMNS}`,
      [
        projectId,
        featureId,
        title ?? current.title,
        summary ?? current.summary,
        milestoneId === undefined ? current.milestone_id : milestoneId,
        ownerId ?? current.owner_id,
        parentId === undefined ? current.parent_id : parentId,
        now,
      ],
    );
    const row = updated.rows[0];
    if (!row) throw apiError.internal("功能更新后未能读回");

    await appendProjectEvent(client, {
      projectId,
      type: "feature.updated",
      resourceId: row.id,
      version: row.version,
      summary: {
        featureId: row.id,
        key: row.feature_key,
        title: row.title,
        ownerId: row.owner_id,
        milestoneId: row.milestone_id,
        parentId: row.parent_id,
      },
    });

    await client.query("COMMIT");
    return toFeature(row);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
