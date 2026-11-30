import type { Pool } from "pg";
import { apiError } from "../http/errors.ts";
import { PROJECT_ROLES, type ProjectRole } from "../projects/create.ts";
import type { Principal } from "./principal.ts";

/**
 * Project-scoped authorization.
 *
 * Two rules shape this module:
 *
 * 1. The guard answers "may this principal act inside this project", never
 *    "may this principal see row X". Callers still filter every entity query by
 *    `project_id`; the guard only proves the project itself is in scope, and it
 *    hands back the authorized principal so a route cannot accidentally fall
 *    back to a client-supplied id.
 * 2. Human roles and service grants never convert into each other. A service
 *    that lists a human permission in its grant is still refused, because the
 *    only thing that can sign off, manage members, or stand in for a person is
 *    a person.
 */

/** Every action the project surface can ask permission for. */
export const PROJECT_PERMISSIONS = [
  "project.read",
  "project.manageMembers",
  "feature.read",
  "feature.write",
  "schedule.read",
  "schedule.write",
  "document.read",
  "document.write",
  "document.review",
  "workOrder.read",
  "workOrder.write",
  "workOrder.dispatch",
  "workOrder.review",
  "workOrder.human",
  "harness.read",
  "harness.manage",
  "package.read",
  "package.publish",
  "event.read",
  "acceptance.sign",
  "integration.request",
  "integration.execute",
  "artifact.uploadHuman",
] as const;

export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number];

/**
 * Permissions that only a person may exercise. A service grant naming one of
 * these is a configuration bug, not a privilege: the grant is ignored rather
 * than honored, so a copy-paste in an admin UI cannot turn a runner into an
 * approver.
 */
export const HUMAN_ONLY_PERMISSIONS = [
  "project.manageMembers",
  "document.review",
  "workOrder.review",
  "acceptance.sign",
  "integration.request",
  "artifact.uploadHuman",
] as const satisfies readonly ProjectPermission[];

const HUMAN_ONLY: ReadonlySet<ProjectPermission> = new Set(HUMAN_ONLY_PERMISSIONS);

/**
 * Permissions that only a trusted service may exercise. The mirror image of the
 * list above: a human asking to execute an integration is asking to be a runner,
 * and that is refused on the identity axis before any role is consulted.
 */
export const SERVICE_ONLY_PERMISSIONS = ["integration.execute"] as const satisfies
  readonly ProjectPermission[];

const SERVICE_ONLY: ReadonlySet<ProjectPermission> = new Set(SERVICE_ONLY_PERMISSIONS);

const READ_ONLY: readonly ProjectPermission[] = [
  "project.read",
  "feature.read",
  "schedule.read",
  "document.read",
  "workOrder.read",
  "harness.read",
  "package.read",
  "event.read",
];

/** Every permission a person can hold, i.e. the table minus the service-only ones. */
const HUMAN_PERMISSIONS: readonly ProjectPermission[] = PROJECT_PERMISSIONS.filter(
  (permission) => !SERVICE_ONLY.has(permission),
);

/**
 * Role → permission table. Read it as "what the role may do", not "what the
 * UI shows": visibility still needs the read permissions, and a write implies
 * nothing about the read that renders the page. Service-only permissions are
 * absent by construction — no human role ever carries them.
 */
export const ROLE_PERMISSIONS: Readonly<Record<ProjectRole, readonly ProjectPermission[]>> = {
  // The project owner is the only role that can re-shape the project itself.
  owner: HUMAN_PERMISSIONS,
  // Administrators run instances and push work out; they cannot re-write who
  // owns the project, and they sign acceptance alongside the owner.
  admin: [
    ...READ_ONLY,
    "feature.write",
    "schedule.write",
    "document.write",
    "document.review",
    "workOrder.write",
    "workOrder.dispatch",
    "workOrder.review",
    "harness.manage",
    "package.publish",
    "acceptance.sign",
    "artifact.uploadHuman",
  ],
  // Authors draft the requirements and the implementation card, so they write
  // documents and schedule inputs but never publish or dispatch. They do attach
  // artifacts to their own human work orders — that is where human evidence
  // comes from, and it is scoped to them by the guard's assignee check.
  author: [
    ...READ_ONLY,
    "feature.write",
    "schedule.write",
    "document.write",
    "workOrder.human",
    "artifact.uploadHuman",
  ],
  // Readers hold the read set and nothing else. This is the row the "reader may
  // not write" acceptance check walks.
  viewer: READ_ONLY,
};

/**
 * The plan names the four profiles owner/editor/reviewer/reader while the
 * schema stores owner/admin/author/viewer. Aliases keep an inbound payload
 * written in the plan's words from silently becoming "unknown role"; the
 * permission table above stays the single source of truth either way.
 */
export const ROLE_ALIASES: Readonly<Record<string, ProjectRole>> = {
  owner: "owner",
  admin: "admin",
  author: "author",
  viewer: "viewer",
  editor: "author",
  reviewer: "admin",
  reader: "viewer",
};

/** A service's authorization inside one project. Never derived from a role. */
export interface ServiceGrant {
  serviceId: string;
  projectId: string;
  permissions: readonly ProjectPermission[];
  /** Repository names the service is trusted to execute against. */
  repositories?: readonly string[];
  /**
   * Disabling a grant must not delete the record: revocation has to be an
   * auditable state change, and the very next request must be refused.
   */
  enabled: boolean;
}

/** Which person may request integration, and which service executes it. */
export interface IntegrationBinding {
  projectId: string;
  repository: string;
  /** The one human allowed to request integration for this repository. */
  operatorId: string;
  /** The service trusted to execute it. */
  serviceId: string;
  enabled: boolean;
}

export interface ProjectGuardDeps {
  pool: Pool;
  services?: readonly ServiceGrant[];
  integrations?: readonly IntegrationBinding[];
}

export interface GuardOptions {
  /** Required for `integration.request` / `integration.execute`. */
  repository?: string;
  /** Required for `artifact.uploadHuman`: the owner of the human work order. */
  humanAssignee?: string;
}

export interface ProjectAccess {
  principal: Principal;
  projectId: string;
  /** Null for services, which have grants rather than roles. */
  role: ProjectRole | null;
  permissions: readonly ProjectPermission[];
  via: "membership" | "service";
}

export interface ProjectGuard {
  requireProjectRole(
    principal: Principal,
    projectId: string,
    permission: ProjectPermission,
    options?: GuardOptions,
  ): Promise<ProjectAccess>;
}

const PERMISSION_SET: ReadonlySet<string> = new Set(PROJECT_PERMISSIONS);

/** Programmer error, not a client error: an unknown permission is a typo. */
export function assertPermission(permission: string): asserts permission is ProjectPermission {
  if (!PERMISSION_SET.has(permission)) {
    throw new TypeError(`unknown project permission: ${permission}`);
  }
}

/** Normalize inbound role text, rejecting anything the table cannot place. */
export function normalizeRole(raw: string): ProjectRole {
  const role = ROLE_ALIASES[raw.trim().toLowerCase()];
  if (role === undefined) {
    throw apiError.validation(`未知的项目角色：${raw}`, { field: "role" });
  }
  return role;
}

export function isProjectRole(value: string): value is ProjectRole {
  return (PROJECT_ROLES as readonly string[]).includes(value);
}

/**
 * Pure decision: does this stored role carry the permission? Services never
 * reach this function — they are answered from a grant, never from a role.
 */
export function roleAllows(role: ProjectRole, permission: ProjectPermission): boolean {
  assertPermission(permission);
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function hasPermission(access: ProjectAccess, permission: ProjectPermission): boolean {
  assertPermission(permission);
  return access.permissions.includes(permission);
}

function findGrant(deps: ProjectGuardDeps, principal: Principal, projectId: string): ServiceGrant | undefined {
  return (deps.services ?? []).find(
    (grant) => grant.serviceId === principal.id && grant.projectId === projectId,
  );
}

function findBinding(
  deps: ProjectGuardDeps,
  projectId: string,
  repository: string | undefined,
): IntegrationBinding | undefined {
  if (repository === undefined) return undefined;
  return (deps.integrations ?? []).find(
    (binding) => binding.projectId === projectId && binding.repository === repository,
  );
}

async function readMembership(pool: Pool, projectId: string, memberId: string): Promise<ProjectRole | null> {
  const { rows } = await pool.query<{ role: string }>(
    "SELECT role FROM project_members WHERE project_id = $1 AND member_id = $2",
    [projectId, memberId],
  );
  const role = rows[0]?.role;
  if (role === undefined) return null;
  // A row whose role the code does not know cannot be trusted to be anything;
  // treat it as no membership rather than guessing a permission set.
  return isProjectRole(role) ? role : null;
}

/**
 * Resolve the principal's standing in `projectId` and require `permission`.
 *
 * A missing membership answers NOT_FOUND rather than FORBIDDEN: telling a
 * stranger that the project exists is itself a disclosure, and the plan's
 * "other projects are invisible" acceptance check reads exactly that way.
 */
export async function requireProjectRole(
  deps: ProjectGuardDeps,
  principal: Principal,
  projectId: string,
  permission: ProjectPermission,
  options: GuardOptions = {},
): Promise<ProjectAccess> {
  assertPermission(permission);

  if (principal.kind === "human") {
    // Identity axis first: a person asking for a service-only action is not
    // "insufficiently privileged", they are the wrong kind of principal, and
    // no membership row can change that.
    if (SERVICE_ONLY.has(permission)) {
      throw apiError.forbidden("该操作只能由受托服务执行");
    }

    const role = await readMembership(deps.pool, projectId, principal.id);
    if (role === null) {
      throw apiError.notFound("项目不存在或无权访问");
    }
    if (!roleAllows(role, permission)) {
      throw apiError.forbidden("当前项目角色无权执行该操作");
    }

    if (permission === "integration.request") {
      const binding = findBinding(deps, projectId, options.repository);
      if (binding === undefined || !binding.enabled || binding.operatorId !== principal.id) {
        throw apiError.forbidden("该仓库未指定当前用户为集成申请操作者");
      }
    }

    if (permission === "artifact.uploadHuman") {
      // A human artifact is attestation evidence: only the person who currently
      // holds the human work order may attach it, or the "human source" label
      // would be worth nothing.
      if (options.humanAssignee !== principal.id) {
        throw apiError.forbidden("只能为本人执行中的人工工单上传制品");
      }
    }

    return {
      principal,
      projectId,
      role,
      permissions: ROLE_PERMISSIONS[role],
      via: "membership",
    };
  }

  // Services (coordinator / runner).
  const grant = findGrant(deps, principal, projectId);
  if (grant === undefined) {
    throw apiError.notFound("项目不存在或无权访问");
  }
  if (!grant.enabled) {
    throw apiError.forbidden("服务授权已禁用");
  }
  if (HUMAN_ONLY.has(permission)) {
    throw apiError.forbidden("服务身份不能代替人执行该操作");
  }
  if (!grant.permissions.includes(permission)) {
    throw apiError.forbidden("服务授权范围不包含该操作");
  }

  if (permission === "integration.execute") {
    const binding = findBinding(deps, projectId, options.repository);
    if (binding === undefined || !binding.enabled || binding.serviceId !== principal.id) {
      throw apiError.forbidden("该仓库未委托当前服务执行集成");
    }
    if (
      options.repository !== undefined &&
      grant.repositories !== undefined &&
      !grant.repositories.includes(options.repository)
    ) {
      throw apiError.forbidden("该仓库不在服务的受托范围内");
    }
  }

  return {
    principal,
    projectId,
    role: null,
    permissions: grant.permissions,
    via: "service",
  };
}

/**
 * Bind the pool and the deployment's grants once, so a route never carries the
 * pool around and never re-reads configuration per call site.
 */
export function createProjectGuard(deps: ProjectGuardDeps): ProjectGuard {
  return {
    requireProjectRole: (principal, projectId, permission, options) =>
      requireProjectRole(deps, principal, projectId, permission, options),
  };
}
