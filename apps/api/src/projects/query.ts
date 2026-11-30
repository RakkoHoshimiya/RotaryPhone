import type { Pool } from "pg";

import { apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { PROJECT_ROLES, type ProjectRole } from "./create.ts";
import { readEventWatermark } from "../events/project-log.ts";

/**
 * The project read side: the list a person lands on after signing in, and the
 * one project a page is scoped to.
 *
 * Two properties matter more than the shape of the response:
 *
 * 1. **The list is the authorization result, not a table scan with a filter.**
 *    It is built from `project_members` for the calling principal, so a project
 *    the caller cannot see is never selected and cannot be leaked by a later
 *    bug in a `WHERE` clause. A service credential gets an empty list rather
 *    than an error, because having no projects is a true answer.
 *
 * 2. **The cursor is a position in a total order, not an offset.** Ordering is
 *    `(created_at DESC, id DESC)` and the cursor carries both columns, so
 *    pagination through a list that is being written to neither repeats nor
 *    skips the rows that already existed. An offset would do both as soon as
 *    one project is created between two pages.
 */

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  timeZone: string;
  /** The project aggregate version, i.e. the token a write sends back. */
  version: number;
  createdAt: string;
  /** The caller's role in this project. Null means "listed through some other path". */
  role: ProjectRole | null;
  /** Highest committed event seq; the client subscribes with this as `after`. */
  eventWatermark: string;
}

export interface ProjectListPage {
  projects: readonly ProjectSummary[];
  /** Opaque cursor for the next page; null when the list is exhausted. */
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ProjectDetail extends ProjectSummary {
  ownerId: string | null;
  memberCount: number;
}

export interface ProjectQueryDeps {
  pool: Pool;
}

export const DEFAULT_PROJECT_PAGE_SIZE = 20;
export const MAX_PROJECT_PAGE_SIZE = 100;

interface Cursor {
  createdAt: string;
  id: string;
}

/**
 * The cursor is base64url of `<createdAt ISO>|<id>`.
 *
 * It is opaque on purpose: making it readable would invite clients to build one
 * by hand, and hand-built cursors are how a "stable" cursor stops being stable
 * the day the ordering changes. A malformed cursor is a client error, not a
 * silent restart from the beginning — restarting would duplicate rows without
 * telling anyone.
 */
export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`, "utf8").toString("base64url");
}

export function decodeCursor(raw: string): Cursor {
  if (typeof raw !== "string" || raw === "") {
    throw apiError.validation("游标不能为空", { field: "cursor" });
  }
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  const separator = decoded.lastIndexOf("|");
  if (separator <= 0) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  const createdAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (id === "" || Number.isNaN(Date.parse(createdAt))) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  // Round-tripping through `Date` would silently truncate microseconds, so the
  // text form is kept as-is; PostgreSQL parses it back with full precision.
  return { createdAt, id };
}

function normalizeLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_PROJECT_PAGE_SIZE;
  const limit = typeof raw === "string" ? Number(raw) : raw;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  if (limit > MAX_PROJECT_PAGE_SIZE) {
    throw apiError.validation(`limit 不得超过 ${MAX_PROJECT_PAGE_SIZE}`, { field: "limit" });
  }
  return limit;
}

interface ListRow {
  id: string;
  slug: string;
  name: string;
  time_zone: string;
  version: number;
  created_at: Date;
  /**
   * `created_at` with full microsecond precision. `pg` hands back a JS `Date`,
   * which is millisecond resolution, so a cursor built from it would round down
   * and skip every row created in the same millisecond. The cast keeps the exact
   * instant PostgreSQL compared with.
   */
  created_at_text: string;
  role: string;
}

function toRole(raw: string): ProjectRole | null {
  return (PROJECT_ROLES as readonly string[]).includes(raw) ? (raw as ProjectRole) : "viewer";
}

/**
 * Lists the projects this principal is a member of, newest first.
 *
 * The watermark is fetched per project with a correlated subquery instead of a
 * join: `MAX(seq)` is an index-only lookup on `(project_id, seq)` and a join
 * would multiply rows before the aggregate. A project with no events returns
 * `"0"`, which is a valid `after` for the SSE endpoint.
 */
export async function listProjects(
  deps: ProjectQueryDeps,
  principal: Principal,
  options: { limit?: unknown; cursor?: string } = {},
): Promise<ProjectListPage> {
  const limit = normalizeLimit(options.limit);
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);

  // A principal that is not a person never has memberships. Answering an empty
  // page keeps the shape of the response identical for every caller, instead of
  // teaching clients that services get a different payload.
  if (principal.kind !== "human") {
    return { projects: [], nextCursor: null, hasMore: false };
  }

  // One extra row decides `hasMore` without a second round trip.
  const params: unknown[] = [principal.id, limit + 1];
  let cursorClause = "";
  if (cursor !== null) {
    params.push(cursor.createdAt, cursor.id);
    cursorClause = "AND (p.created_at, p.id) < ($3::timestamptz, $4::uuid)";
  }

  const { rows } = await deps.pool.query<ListRow>(
    `SELECT p.id, p.slug, p.name, p.time_zone, p.version, p.created_at,
            p.created_at::text AS created_at_text, m.role
       FROM project_members m
       JOIN projects p ON p.id = m.project_id
      WHERE m.member_id = $1
        ${cursorClause}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT $2`,
    params,
  );

  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = page.at(-1);
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ createdAt: last.created_at_text, id: last.id })
      : null;

  const watermarks = await readWatermarks(
    deps.pool,
    page.map((row) => row.id),
  );

  return {
    projects: page.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      timeZone: row.time_zone,
      version: row.version,
      createdAt: row.created_at.toISOString(),
      role: toRole(row.role),
      eventWatermark: watermarks.get(row.id) ?? "0",
    })),
    nextCursor,
    hasMore,
  };
}

async function readWatermarks(pool: Pool, projectIds: readonly string[]): Promise<Map<string, string>> {
  if (projectIds.length === 0) return new Map();
  const { rows } = await pool.query<{ project_id: string; high: string | null }>(
    `SELECT project_id, MAX(seq)::text AS high
       FROM project_events
      WHERE project_id = ANY($1::uuid[])
      GROUP BY project_id`,
    [projectIds],
  );
  return new Map(rows.map((row) => [row.project_id, row.high ?? "0"]));
}

interface DetailRow extends ListRow {
  owner_id: string | null;
  member_count: string;
}

/**
 * One project, or NOT_FOUND.
 *
 * "Not a member" and "does not exist" are the same answer, and they have to be:
 * a distinguishable 403 would turn this endpoint into a existence oracle for
 * project ids. The membership join below makes the distinction unexpressible in
 * the first place — a non-member's query returns no rows.
 */
export async function getProject(
  deps: ProjectQueryDeps,
  principal: Principal,
  projectId: string,
): Promise<ProjectDetail> {
  if (principal.kind !== "human") throw apiError.notFound("项目不存在或无权访问");
  if (typeof projectId !== "string" || projectId.trim() === "") {
    throw apiError.validation("项目标识不能为空", { field: "projectId" });
  }

  const { rows } = await deps.pool.query<DetailRow>(
    `SELECT p.id, p.slug, p.name, p.time_zone, p.version, p.created_at,
            p.created_at::text AS created_at_text, m.role,
            (SELECT owner.member_id FROM project_members owner
              WHERE owner.project_id = p.id AND owner.role = 'owner' LIMIT 1) AS owner_id,
            (SELECT count(*)::text FROM project_members mm WHERE mm.project_id = p.id) AS member_count
       FROM project_members m
       JOIN projects p ON p.id = m.project_id
      WHERE m.member_id = $1 AND p.id = $2::uuid`,
    [principal.id, projectId],
  );

  const row = rows[0];
  if (row === undefined) throw apiError.notFound("项目不存在或无权访问");

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    timeZone: row.time_zone,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    role: toRole(row.role),
    eventWatermark: await readEventWatermark(deps.pool, row.id),
    ownerId: row.owner_id,
    memberCount: Number(row.member_count),
  };
}
