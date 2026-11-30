import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { requireKind } from "../auth/principal.ts";

/**
 * Creating a project is the one operation that is not scoped to a project path,
 * so it is also the one place the API decides who exists at all. Only people may
 * create projects: a coordinator or runner credential that could conjure a
 * project would be a privilege escalation that no later check would catch.
 */

export const PROJECT_ROLES = ["owner", "admin", "author", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export interface CreateProjectInput {
  slug: string;
  name: string;
  timeZone?: string;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  timeZone: string;
  version: number;
  createdAt: string;
}

export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
/** Slug rules live here and in the CHECK constraints; the two must agree. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const NAME_MAX = 120;
const SLUG_MAX = 63;

/**
 * Validate the requested IANA zone by asking the runtime rather than by keeping
 * a copy of the tz database. `Intl` throws a RangeError for an unknown zone,
 * which is exactly the signal needed; a hand-maintained list would drift.
 */
export function assertTimeZone(value: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
  } catch {
    throw apiError.validation(`未知的 IANA 时区：${value}`, { field: "timeZone" });
  }
  return value;
}

export function normalizeSlug(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("slug 必须是字符串", { field: "slug" });
  }
  // Trim and lowercase instead of rejecting case: a person typing the project
  // name should not have to know that URLs are case sensitive.
  const slug = raw.trim().toLowerCase();
  if (slug.length === 0) {
    throw apiError.validation("slug 不能为空", { field: "slug" });
  }
  if (slug.length > SLUG_MAX) {
    throw apiError.validation(`slug 最长为 ${SLUG_MAX} 个字符`, { field: "slug" });
  }
  if (!SLUG_PATTERN.test(slug) || slug.includes("--")) {
    throw apiError.validation("slug 只能包含小写字母、数字与单个连字符，且首尾须为字母或数字", {
      field: "slug",
    });
  }
  // These read as routes or files in almost every deployment; allowing them
  // makes a project unreachable in at least one of the two.
  if (slug === "api" || slug === "health" || slug === "assets" || slug === "static") {
    throw apiError.validation(`slug 不能使用保留字：${slug}`, { field: "slug" });
  }
  return slug;
}

export function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("name 必须是字符串", { field: "name" });
  }
  const name = raw.trim();
  if (name.length === 0) {
    throw apiError.validation("name 不能为空", { field: "name" });
  }
  if (name.length > NAME_MAX) {
    throw apiError.validation(`name 最长为 ${NAME_MAX} 个字符`, { field: "name" });
  }
  return name;
}

export interface CreateProjectDeps {
  pool: Pool;
  /** Injected so a test can pin ids and the clock. */
  newId?: () => string;
  now?: () => Date;
}

/**
 * Create the project and its initial owner in one transaction.
 *
 * The two inserts must not be separable: a project with no owner would be
 * visible to nobody and fixable by nothing, so a failure to grant ownership has
 * to take the project down with it.
 */
export async function createProject(
  principal: Principal,
  input: CreateProjectInput,
  deps: CreateProjectDeps,
): Promise<Project> {
  // Rejects service credentials before any parsing: who is asking outranks what
  // was asked for.
  requireKind(principal, ["human"]);

  const slug = normalizeSlug(input.slug);
  const name = normalizeName(input.name);
  const timeZone = assertTimeZone(input.timeZone ?? DEFAULT_TIME_ZONE);

  const id = (deps.newId ?? randomUUID)();
  const now = (deps.now ?? (() => new Date()))();
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query<{
      id: string;
      slug: string;
      name: string;
      time_zone: string;
      version: number;
      created_at: Date;
    }>(
      `INSERT INTO projects (id, slug, name, time_zone, version, created_by, created_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6)
       RETURNING id, slug, name, time_zone, version, created_at`,
      [id, slug, name, timeZone, principal.id, now],
    );

    await client.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by, granted_at)
       VALUES ($1, $2, 'owner', $3, $4)`,
      [id, principal.id, principal.id, now],
    );

    await client.query("COMMIT");
    const row = inserted.rows[0];
    if (!row) throw apiError.internal("项目创建后未能读回");
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      timeZone: row.time_zone,
      version: row.version,
      createdAt: row.created_at.toISOString(),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw translateSlugConflict(error, slug);
  } finally {
    client.release();
  }
}

/**
 * A duplicate slug must surface as 409, not as a 500 leaking a constraint name.
 * The `23505` code is PostgreSQL's unique violation; the constraint name is
 * checked so an unexpected unique violation is not silently rewritten.
 */
export function translateSlugConflict(error: unknown, slug: string): unknown {
  const code = (error as { code?: unknown }).code;
  const constraint = (error as { constraint?: unknown }).constraint;
  if (code === "23505" && constraint === "projects_slug_key") {
    return apiError.conflict(`项目标识已被占用：${slug}`);
  }
  return error;
}
