/**
 * Project membership: who may act, in what role, and the audit trail of both.
 *
 * Three rules shape this module:
 *
 * 1. **A service is never a member.** Membership is the list of people who act in
 *    a project; a service acts *for* a project through an integration binding
 *    (RP-F11) and a grant, never by being listed next to a person. Anything that
 *    tries to put a service into `project_members` is refused here, because
 *    letting it in would silently create the human/service conversion the whole
 *    authorization model forbids.
 *
 * 2. **Ownership cannot be emptied, only transferred.** Transfer is promote then
 *    demote, in one transaction; it is a deliberate operation, not something a
 *    racing request can produce. Demoting the sole owner — which is how "remove
 *    the last owner" arrives — fails with CONFLICT (409) and changes nothing.
 *
 * 3. **One version guards the whole member list.** `project_members` has no
 *    version of its own, so the project row's `version` is the aggregate version:
 *    every membership change bumps it, and `expectedVersion` is checked against
 *    it. Two editors opening the member screen therefore cannot silently
 *    overwrite each other, and the same token is what the project read side
 *    (RP-F12) shows.
 *
 * Lock order: this module takes the `projects` row lock (via `FOR UPDATE`, and
 * again inside `appendProjectEvent`). Project-wide order is capacity row →
 * project → work order → run, so a caller may take this lock after the capacity
 * lock but must never call these functions while holding a work-order or run
 * lock.
 */

import type { Pool } from "pg";

import { apiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { PROJECT_ROLES, type ProjectRole } from "./create.ts";
import {
  normalizeRole,
  requireProjectRole,
  type ProjectGuardDeps,
  type ProjectPermission,
} from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";

/** One row of the member list, as the API returns it. */
export interface ProjectMember {
  memberId: string;
  role: ProjectRole;
  grantedBy: string;
  grantedAt: string;
}

export interface MembershipList {
  projectId: string;
  /** The project aggregate version, i.e. the token to send back as `expectedVersion`. */
  version: number;
  members: readonly ProjectMember[];
}

/**
 * The guard inputs are the membership inputs: member maintenance authorizes
 * through exactly the same path as every other project action, so a service
 * grant or integration binding supplied to a route must be visible here too.
 */
export type MembershipDeps = ProjectGuardDeps;

/** Body of `PUT /members/{id}`. */
export interface UpdateMemberInput {
  role: string;
  expectedVersion: number;
}

export interface RemoveMemberInput {
  expectedVersion: number;
}

const MAX_MEMBER_ID_LENGTH = 200;

/** Member ids are identity references, not free text: reject control characters. */
export function assertMemberId(raw: string): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("成员标识不能为空", { field: "memberId" });
  }
  if (raw.length > MAX_MEMBER_ID_LENGTH) {
    throw apiError.validation(`成员标识不得超过 ${MAX_MEMBER_ID_LENGTH} 个字符`, { field: "memberId" });
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(raw)) {
    throw apiError.validation("成员标识包含不可见控制字符", { field: "memberId" });
  }
  return raw.trim();
}

/**
 * A principal kind that cannot be a member. Services are refused with a pointer
 * to the mechanism that actually grants them access, so the error explains the
 * model instead of just saying "no".
 */
export function assertHumanMember(kindHint: string | undefined): void {
  if (kindHint === undefined) return;
  if (kindHint === "human") return;
  if (kindHint === "coordinator" || kindHint === "runner") {
    throw apiError.validation(
      "服务身份不能登记为项目成员；服务的访问范围由集成仓库授权（RP-F11）配置",
      { field: "kind" },
    );
  }
  throw apiError.validation(`未知的身份类型：${kindHint}`, { field: "kind" });
}

function assertExpectedVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return value;
}

async function readProjectVersion(
  query: Pick<Pool, "query">,
  projectId: string,
): Promise<number | null> {
  const { rows } = await query.query<{ version: number }>(
    "SELECT version FROM projects WHERE id = $1",
    [projectId],
  );
  const version = rows[0]?.version;
  return version === undefined ? null : version;
}

/**
 * The member list.
 *
 * Reading needs `project.read`; a principal from another project gets NOT_FOUND,
 * which is the same answer a nonexistent project gets, so the member list cannot
 * be used to discover that a project exists.
 */
export async function listMembers(
  deps: MembershipDeps,
  principal: Principal,
  projectId: string,
): Promise<MembershipList> {
  await requireProjectRole(deps, principal, projectId, "project.read");

  const version = await readProjectVersion(deps.pool, projectId);
  if (version === null) throw apiError.notFound("项目不存在或无权访问");

  const { rows } = await deps.pool.query<{
    member_id: string;
    role: string;
    granted_by: string;
    granted_at: Date | string;
  }>(
    `SELECT member_id, role, granted_by, granted_at
       FROM project_members
      WHERE project_id = $1
      ORDER BY granted_at ASC, member_id ASC`,
    [projectId],
  );

  return {
    projectId,
    version,
    members: rows.map((row) => ({
      memberId: row.member_id,
      role: (PROJECT_ROLES as readonly string[]).includes(row.role)
        ? (row.role as ProjectRole)
        : "viewer",
      grantedBy: row.granted_by,
      grantedAt: new Date(row.granted_at).toISOString(),
    })),
  };
}

interface MemberRow {
  role: string;
  granted_by: string;
}

async function countOwners(tx: { query: Pool["query"] }, projectId: string): Promise<number> {
  const { rows } = await tx.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM project_members WHERE project_id = $1 AND role = 'owner'",
    [projectId],
  );
  return Number(rows[0]?.count ?? "0");
}

/**
 * Grants, re-roles or transfers a member.
 *
 * `role` accepts the stored vocabulary and its aliases (`editor` → `author`,
 * `reviewer` → `admin`, `reader` → `viewer`). Promoting someone to `owner` while
 * another owner exists is a transfer: the previous owner is demoted to `admin`
 * in the same transaction, because the database allows exactly one owner and a
 * half-applied transfer would leave the project with none.
 *
 * Answer codes: unknown project or member → NOT_FOUND (404); caller from another
 * project → FORBIDDEN (403, decided by the guard); stale version → STALE_VERSION
 * (409); demoting the sole owner → CONFLICT (409).
 */
export async function updateMember(
  deps: MembershipDeps,
  principal: Principal,
  projectId: string,
  memberId: string,
  input: UpdateMemberInput,
  kindHint?: string,
): Promise<ProjectMember> {
  await requireProjectRole(deps, principal, projectId, "project.manageMembers");
  const target = assertMemberId(memberId);
  assertHumanMember(kindHint);
  const role = normalizeRole(input.role);
  const expectedVersion = assertExpectedVersion(input.expectedVersion);

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");

    // Locking the project row serializes every membership edit for this project,
    // which is what makes the version check below meaningful.
    const locked = await client.query<{ version: number }>(
      "SELECT version FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    );
    const current = locked.rows[0]?.version;
    if (current === undefined) throw apiError.notFound("项目不存在或无权访问");
    if (current !== expectedVersion) {
      throw apiError.staleVersion(`项目成员已变更（当前版本 ${current}），请刷新后重试`);
    }

    const existing = await client.query<MemberRow>(
      "SELECT role, granted_by FROM project_members WHERE project_id = $1 AND member_id = $2",
      [projectId, target],
    );
    const previous = existing.rows[0];

    // "Remove the last owner": the caller is demoting the only owner and nobody
    // else holds the seat. Refuse before writing anything.
    if (previous !== undefined && previous.role === "owner" && role !== "owner") {
      const owners = await countOwners(client, projectId);
      if (owners <= 1) {
        throw apiError.conflict("项目必须保留至少一名负责人；请先把负责人转交给其他成员");
      }
    }

    if (role === "owner" && previous?.role !== "owner") {
      // Transfer: the single-owner index means the seat must be vacated first, and
      // doing it in this transaction means the project is never ownerless.
      await client.query(
        "UPDATE project_members SET role = 'admin' WHERE project_id = $1 AND role = 'owner' AND member_id <> $2",
        [projectId, target],
      );
    }

    const saved = await client.query<{
      member_id: string;
      role: string;
      granted_by: string;
      granted_at: Date | string;
    }>(
      `INSERT INTO project_members (project_id, member_id, role, granted_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, member_id)
       DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, granted_at = now()
       RETURNING member_id, role, granted_by, granted_at`,
      [projectId, target, role, principal.id],
    );
    const row = saved.rows[0];
    if (row === undefined) throw new Error("membership upsert returned no row");

    const bumped = await client.query<{ version: number }>(
      "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
      [projectId],
    );
    const version = bumped.rows[0]?.version;
    if (version === undefined) throw new Error("project version bump returned no row");

    await appendProjectEvent(client, {
      projectId,
      type: "member.granted",
      resourceId: target,
      version,
      summary: { memberId: target, role, previousRole: previous?.role ?? null },
    });

    await client.query("COMMIT");
    return {
      memberId: row.member_id,
      role: (PROJECT_ROLES as readonly string[]).includes(row.role) ? (row.role as ProjectRole) : role,
      grantedBy: row.granted_by,
      grantedAt: new Date(row.granted_at).toISOString(),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // The connection may already be gone; the original error is what matters.
    });
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Revokes a membership.
 *
 * Revocation is immediate for new requests: the guard reads `project_members`
 * on every authorization decision, so the very next request from the removed
 * member is answered NOT_FOUND. Removing the sole owner is refused for the same
 * reason as demoting them.
 */
export async function removeMember(
  deps: MembershipDeps,
  principal: Principal,
  projectId: string,
  memberId: string,
  input: RemoveMemberInput,
): Promise<{ removed: boolean; version: number }> {
  await requireProjectRole(deps, principal, projectId, "project.manageMembers");
  const target = assertMemberId(memberId);
  const expectedVersion = assertExpectedVersion(input.expectedVersion);

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query<{ version: number }>(
      "SELECT version FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    );
    const current = locked.rows[0]?.version;
    if (current === undefined) throw apiError.notFound("项目不存在或无权访问");
    if (current !== expectedVersion) {
      throw apiError.staleVersion(`项目成员已变更（当前版本 ${current}），请刷新后重试`);
    }

    const existing = await client.query<MemberRow>(
      "SELECT role, granted_by FROM project_members WHERE project_id = $1 AND member_id = $2",
      [projectId, target],
    );
    const previous = existing.rows[0];
    if (previous === undefined) throw apiError.notFound("成员不存在或已撤销");

    if (previous.role === "owner") {
      const owners = await countOwners(client, projectId);
      if (owners <= 1) {
        throw apiError.conflict("项目必须保留至少一名负责人；请先把负责人转交给其他成员");
      }
    }

    await client.query("DELETE FROM project_members WHERE project_id = $1 AND member_id = $2", [
      projectId,
      target,
    ]);

    const bumped = await client.query<{ version: number }>(
      "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
      [projectId],
    );
    const version = bumped.rows[0]?.version;
    if (version === undefined) throw new Error("project version bump returned no row");

    await appendProjectEvent(client, {
      projectId,
      type: "member.revoked",
      resourceId: target,
      version,
      summary: { memberId: target, previousRole: previous.role },
    });

    await client.query("COMMIT");
    return { removed: true, version };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // The original error is what matters.
    });
    throw error;
  } finally {
    client.release();
  }
}

/** The permission a caller needs to read the member list. */
export const MEMBER_READ_PERMISSION: ProjectPermission = "project.read";
/** The permission a caller needs to change the member list. */
export const MEMBER_WRITE_PERMISSION: ProjectPermission = "project.manageMembers";
