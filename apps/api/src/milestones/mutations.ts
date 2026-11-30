/**
 * Milestone maintenance.
 *
 * A milestone is a dated promise: a title, a calendar day, and the one person
 * accountable for it. Three rules hold the module together.
 *
 * 1. `targetDate` never becomes an instant. It is a `YYYY-MM-DD` string all the
 *    way through, and the read path projects the column with `to_char` instead of
 *    returning the raw `date`. `node-postgres` parses `date` (OID 1082) into a
 *    JS `Date` at the *process's* local midnight, so reading it directly would
 *    move a milestone by a day whenever the API ran in a different zone than the
 *    project — silently, and only for some rows.
 *
 * 2. The owner must be a member of this project. Checked here so the caller gets
 *    a 422 naming the field, and enforced again by a composite foreign key in
 *    `020-milestones.sql` because a concurrent "remove member" can otherwise slip
 *    between the check and the write.
 *
 * 3. Updates are compare-and-set on `version`. A stale editor is told to reload
 *    rather than quietly overwriting someone else's change.
 */

import type { PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";

/** Reading the milestone list is part of reading the schedule. */
export const MILESTONE_READ_PERMISSION: ProjectPermission = "schedule.read";
/**
 * Dating a deliverable is editing the plan, so it uses the schedule write
 * permission rather than inventing a milestone-only one. The plan's own role
 * table groups milestones with features and members under "the owner builds the
 * project", but the roles that may edit a target date are exactly the roles that
 * may edit the schedule — keeping a second, nearly identical write permission
 * would only create two tables that must be kept in sync.
 */
export const MILESTONE_WRITE_PERMISSION: ProjectPermission = "schedule.write";

export interface Milestone {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  /** `YYYY-MM-DD`, or null when the milestone is planned but not yet dated. */
  targetDate: string | null;
  ownerId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface MilestoneList {
  milestones: readonly Milestone[];
}

export interface CreateMilestoneInput {
  title: string;
  targetDate?: string | null;
  ownerId: string;
  /** Optional stable handle; derived from the title when omitted. */
  slug?: string;
}

export interface UpdateMilestoneInput {
  title?: string;
  targetDate?: string | null;
  ownerId?: string;
  expectedVersion: number;
}

export interface MilestoneDeps extends ProjectGuardDeps {
  /** Injected so a test can pin ids and the clock. */
  newId?: () => string;
  now?: () => Date;
}

const TITLE_MAX = 120;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
/** Guard against a pathological loop when every candidate slug is taken. */
const MAX_SLUG_ATTEMPTS = 20;

/**
 * The shape a `date` column must have to be stored: a real calendar day written
 * as `YYYY-MM-DD`.
 *
 * `2026-02-30` is rejected rather than rolled forward to March 2nd, because the
 * caller wrote a day that does not exist and silently moving a deadline is worse
 * than refusing it.
 */
export function assertCalendarDate(raw: unknown, field = "targetDate"): string {
  if (raw === null || raw === undefined) {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是 YYYY-MM-DD 形式的字符串`, { field });
  }
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw apiError.validation(`${field} 必须是 YYYY-MM-DD 形式的字符串`, { field });
  }
  const [year, month, day] = value.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || day === undefined) {
    throw apiError.validation(`${field} 必须是 YYYY-MM-DD 形式的字符串`, { field });
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw apiError.validation(`${field} 不是有效的日历日期：${value}`, { field });
  }
  // Round-trip through UTC: an invalid day (Feb 30) normalises to a different
  // date, and the mismatch is exactly what we want to reject.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw apiError.validation(`${field} 不是有效的日历日期：${value}`, { field });
  }
  return value;
}

/** Accepts `undefined` (leave alone) and `null` (clear the date) alike. */
export function optionalCalendarDate(raw: unknown, field = "targetDate"): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return assertCalendarDate(raw, field);
}

export function assertMilestoneTitle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("里程碑标题必须是字符串", { field: "title" });
  }
  const title = raw.trim();
  if (title.length === 0) {
    throw apiError.validation("里程碑标题不能为空", { field: "title" });
  }
  if (title.length > TITLE_MAX) {
    throw apiError.validation(`里程碑标题最长为 ${TITLE_MAX} 个字符`, { field: "title" });
  }
  return title;
}

export function assertOwnerId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("ownerId 必须是字符串", { field: "ownerId" });
  }
  const ownerId = raw.trim();
  if (ownerId.length === 0) {
    throw apiError.validation("ownerId 不能为空", { field: "ownerId" });
  }
  if (ownerId.length > 200 || /[\u0000-\u001f\u007f]/.test(ownerId)) {
    throw apiError.validation("ownerId 不是有效的主体标识", { field: "ownerId" });
  }
  return ownerId;
}

/**
 * Turn a title into a URL-safe handle, or return "" when the title has nothing
 * usable in it.
 *
 * Titles are routinely Chinese, so a slugifier that only keeps ASCII has to admit
 * when it produced nothing instead of inventing a slug from an empty string.
 */
export function deriveSlug(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length < 2) return "";
  return ascii.slice(0, 48).replace(/-+$/, "");
}

function slugCandidates(base: string, id: string): string[] {
  const root = base === "" ? `m-${id.replace(/-/g, "").slice(0, 12)}` : base;
  const candidates = [root];
  for (let index = 2; index < MAX_SLUG_ATTEMPTS; index += 1) {
    candidates.push(`${root.slice(0, 58)}-${index}`);
  }
  return candidates.filter((candidate) => SLUG_PATTERN.test(candidate));
}

function assertSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug) || slug.includes("--")) {
    throw apiError.validation("slug 只能包含小写字母、数字与单个连字符，且首尾须为字母或数字", {
      field: "slug",
    });
  }
  return slug;
}

interface MilestoneRow {
  id: string;
  project_id: string;
  slug: string;
  title: string;
  /** Already `YYYY-MM-DD` text; see the `to_char` projection below. */
  target_date: string | null;
  owner_id: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

/**
 * Every read of a milestone goes through this projection.
 *
 * `to_char(target_date, 'YYYY-MM-DD')` is not cosmetic: without it `pg` hands back
 * a `Date` at local midnight and the calendar day survives only if the process
 * happens to run in the project's zone.
 */
const MILESTONE_COLUMNS = `
  id, project_id, slug, title,
  to_char(target_date, 'YYYY-MM-DD') AS target_date,
  owner_id, version, created_at, updated_at
`;

function toMilestone(row: MilestoneRow): Milestone {
  return {
    id: row.id,
    projectId: row.project_id,
    slug: row.slug,
    title: row.title,
    targetDate: row.target_date,
    ownerId: row.owner_id,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * The owner has to already be a member of this project.
 *
 * A cross-project owner is the interesting failure: the id exists, the person
 * exists, and the request looks well-formed — it is only wrong because a
 * milestone is a promise made *inside* a project by someone who is in it.
 */
async function assertMember(client: PoolClient, projectId: string, ownerId: string): Promise<void> {
  const found = await client.query<{ role: string }>(
    "SELECT role FROM project_members WHERE project_id = $1 AND member_id = $2",
    [projectId, ownerId],
  );
  if (found.rowCount === 0) {
    throw apiError.validation("里程碑负责人必须是本项目的成员", { field: "ownerId" });
  }
}

/** List a project's milestones: dated ones in order, undated ones last. */
export async function listMilestones(
  deps: MilestoneDeps,
  principal: Principal,
  projectId: string,
): Promise<MilestoneList> {
  await requireProjectRole(deps, principal, projectId, MILESTONE_READ_PERMISSION);
  const result = await deps.pool.query<MilestoneRow>(
    `SELECT ${MILESTONE_COLUMNS}
       FROM milestones
      WHERE project_id = $1
      ORDER BY target_date ASC NULLS LAST, id ASC`,
    [projectId],
  );
  return { milestones: result.rows.map(toMilestone) };
}

export async function getMilestone(
  deps: MilestoneDeps,
  principal: Principal,
  projectId: string,
  milestoneId: string,
): Promise<Milestone> {
  await requireProjectRole(deps, principal, projectId, MILESTONE_READ_PERMISSION);
  const result = await deps.pool.query<MilestoneRow>(
    `SELECT ${MILESTONE_COLUMNS} FROM milestones WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, milestoneId],
  );
  const row = result.rows[0];
  // A milestone in another project is indistinguishable from one that does not
  // exist: 404 hides the difference, which is the point.
  if (!row) throw apiError.notFound("里程碑不存在或无权访问");
  return toMilestone(row);
}

export async function createMilestone(
  deps: MilestoneDeps,
  principal: Principal,
  projectId: string,
  input: CreateMilestoneInput,
): Promise<Milestone> {
  await requireProjectRole(deps, principal, projectId, MILESTONE_WRITE_PERMISSION);

  const title = assertMilestoneTitle(input.title);
  const targetDate = optionalCalendarDate(input.targetDate) ?? null;
  const ownerId = assertOwnerId(input.ownerId);

  const id = (deps.newId ?? (() => crypto.randomUUID()))();
  const now = (deps.now ?? (() => new Date()))();
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await assertMember(client, projectId, ownerId);

    const explicit = input.slug === undefined ? null : assertSlug(input.slug);
    const candidates = explicit === null ? slugCandidates(deriveSlug(title), id) : [explicit];

    let row: MilestoneRow | undefined;
    for (const candidate of candidates) {
      // Each attempt runs under a savepoint. A unique violation aborts the whole
      // transaction in PostgreSQL, so without one the retry below would fail with
      // "current transaction is aborted" instead of trying the next handle.
      await client.query("SAVEPOINT milestone_slug");
      try {
        const inserted = await client.query<MilestoneRow>(
          `INSERT INTO milestones
             (id, project_id, slug, title, target_date, owner_id, version, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5::date, $6, 1, $7, $8, $8)
           RETURNING ${MILESTONE_COLUMNS}`,
          [id, projectId, candidate, title, targetDate, ownerId, principal.id, now],
        );
        await client.query("RELEASE SAVEPOINT milestone_slug");
        row = inserted.rows[0];
        break;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const constraint = (error as { constraint?: unknown }).constraint;
        // Only a slug collision is retried; any other unique violation is a bug
        // worth surfacing rather than papering over with the next candidate.
        if (code === "23505" && constraint === "milestones_project_slug_key" && explicit === null) {
          await client.query("ROLLBACK TO SAVEPOINT milestone_slug");
          continue;
        }
        throw error;
      }
    }
    if (!row) {
      throw apiError.conflict("无法为该里程碑分配唯一标识，请显式提供 slug");
    }

    await appendProjectEvent(client, {
      projectId,
      type: "milestone.created",
      resourceId: row.id,
      version: row.version,
      summary: {
        milestoneId: row.id,
        title: row.title,
        targetDate: row.target_date,
        ownerId: row.owner_id,
      },
    });

    await client.query("COMMIT");
    return toMilestone(row);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Compare-and-set update.
 *
 * The row is locked before its version is compared, so "read the version, then
 * write" is one atomic step: two editors that both start from version 3 cannot
 * both succeed, and the second gets a readable `STALE_VERSION` instead of a
 * silent overwrite.
 */
export async function updateMilestone(
  deps: MilestoneDeps,
  principal: Principal,
  projectId: string,
  milestoneId: string,
  input: UpdateMilestoneInput,
): Promise<Milestone> {
  await requireProjectRole(deps, principal, projectId, MILESTONE_WRITE_PERMISSION);

  const expectedVersion = input.expectedVersion;
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  const title = input.title === undefined ? undefined : assertMilestoneTitle(input.title);
  const targetDate = optionalCalendarDate(input.targetDate);
  const ownerId = input.ownerId === undefined ? undefined : assertOwnerId(input.ownerId);
  if (title === undefined && targetDate === undefined && ownerId === undefined) {
    throw apiError.validation("没有需要更新的字段", { field: "expectedVersion" });
  }

  const now = (deps.now ?? (() => new Date()))();
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query<MilestoneRow>(
      `SELECT ${MILESTONE_COLUMNS}
         FROM milestones
        WHERE project_id = $1 AND id = $2::uuid
        FOR UPDATE`,
      [projectId, milestoneId],
    );
    const current = locked.rows[0];
    if (!current) throw apiError.notFound("里程碑不存在或无权访问");
    if (current.version !== expectedVersion) {
      // A bare message would leave the client with nothing to reconcile against,
      // so the current version travels in `details`.
      throw new ApiError(
        "STALE_VERSION",
        `里程碑已被修改（当前版本 ${current.version}），请刷新后重试`,
        { currentVersion: current.version },
      );
    }

    const nextOwner = ownerId ?? current.owner_id;
    if (ownerId !== undefined && ownerId !== current.owner_id) {
      await assertMember(client, projectId, nextOwner);
    }

    const updated = await client.query<MilestoneRow>(
      `UPDATE milestones
          SET title = $3,
              target_date = $4::date,
              owner_id = $5,
              version = version + 1,
              updated_at = $6
        WHERE project_id = $1 AND id = $2::uuid
        RETURNING ${MILESTONE_COLUMNS}`,
      [
        projectId,
        milestoneId,
        title ?? current.title,
        targetDate === undefined ? current.target_date : targetDate,
        nextOwner,
        now,
      ],
    );
    const row = updated.rows[0];
    if (!row) throw apiError.internal("里程碑更新后未能读回");

    await appendProjectEvent(client, {
      projectId,
      type: "milestone.updated",
      resourceId: row.id,
      version: row.version,
      summary: {
        milestoneId: row.id,
        title: row.title,
        targetDate: row.target_date,
        ownerId: row.owner_id,
      },
    });

    await client.query("COMMIT");
    return toMilestone(row);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
