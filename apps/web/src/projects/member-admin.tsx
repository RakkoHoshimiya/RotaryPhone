/**
 * Member and role administration for one project.
 *
 * Three things this screen has to get right, and each one is a place where a
 * naive implementation makes a quiet mistake:
 *
 * 1. **The project must keep an owner.** A project with no owner is visible to
 *    nobody and repairable by nobody. The server refuses the edit (`409`), but a
 *    round trip that can be predicted locally is a bad experience, so the form
 *    refuses it too — and says which member holds the last owner seat, so the
 *    remedy ("transfer it first") is actionable.
 * 2. **Roles are not a free-for-all.** Only someone who may manage members gets
 *    controls at all; everyone else sees the same list with no inputs. A
 *    disabled-looking control invites the user to hunt for a switch that does not
 *    exist.
 * 3. **The whole list is versioned, not each row.** `project_members` has no
 *    per-row version, so `projects.version` is the aggregate token (RP-F07). The
 *    form submits the version it rendered, and a `STALE_VERSION` answer stops the
 *    form until it reloads — retrying with the newer version would silently undo
 *    the other administrator's change.
 */
import { useState, type ReactElement } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { isApiRequestError, toDisplayMessage } from "../lib/http.ts";
// The four stored role values, mirroring `PROJECT_ROLES` in
// `code/apps/api/src/projects/create.ts` and the CHECK constraint in
// `code/infra/migrations/010-projects.sql`.
import { ROLE_LABELS, roleLabel } from "./project-list.tsx";
import type { ShellRoute } from "../shell.tsx";

export { ROLE_LABELS, roleLabel };

export const PROJECT_ROLES = ["owner", "admin", "author", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

/** Ordered most privileged first; the select lists them in this order. */
export const ROLE_ORDER: readonly ProjectRole[] = ["owner", "admin", "author", "viewer"];

export interface MemberRow {
  memberId: string;
  role: ProjectRole;
  grantedBy?: string;
  grantedAt?: string;
}

export interface MembershipSnapshot {
  projectId: string;
  /** The token to send back as `expectedVersion`. */
  version: number;
  members: readonly MemberRow[];
}

export type MemberSaver = (input: {
  memberId: string;
  role: ProjectRole;
  expectedVersion: number;
}) => Promise<MembershipSnapshot>;

export type MemberRemover = (input: { memberId: string; expectedVersion: number }) => Promise<MembershipSnapshot>;

export function isProjectRole(value: string): value is ProjectRole {
  return (PROJECT_ROLES as readonly string[]).includes(value);
}

export function countOwners(members: readonly MemberRow[]): number {
  return members.filter((member) => member.role === "owner").length;
}

export function ownerOf(members: readonly MemberRow[]): MemberRow | null {
  return members.find((member) => member.role === "owner") ?? null;
}

/**
 * Would this change leave the project without an owner?
 *
 * Both forms of the edit matter: demoting the owner, and removing them. Demoting
 * someone who is not currently an owner can never trigger it, and granting the
 * owner seat elsewhere is always allowed (the server transfers the seat).
 */
export function wouldLeaveOwnerless(
  members: readonly MemberRow[],
  memberId: string,
  change: { role: ProjectRole } | "remove",
): boolean {
  const owners = countOwners(members);
  if (owners > 1) return false;
  const target = members.find((member) => member.memberId === memberId);
  if (target === undefined || target.role !== "owner") return false;
  if (change === "remove") return true;
  return change.role !== "owner";
}

export interface MemberFailure {
  /** The whole list is stale; the form must reload before anything else. */
  stale: boolean;
  /** The owner-seat rule blocked this edit; the message names the holder. */
  ownerless: boolean;
  message: string;
}

/**
 * The owner-seat refusal, phrased identically wherever it comes from.
 *
 * Built here rather than by fabricating a fake error object: the local check and
 * the server both need the same sentence, and a fake `{kind: "conflict"}` would
 * not survive `instanceof`-based classification — it would silently degrade into
 * a generic "操作失败" and hide the rule from the user.
 */
export function ownerlessMessage(members: readonly MemberRow[]): string {
  const holder = ownerOf(members);
  return holder === null
    ? "项目必须保留至少一名负责人；请先把负责人转交给其他成员。"
    : `项目必须保留至少一名负责人；当前负责人是 ${holder.memberId}，请先把负责人转交给其他成员。`;
}

export function classifyMemberFailure(error: unknown, members: readonly MemberRow[]): MemberFailure {
  if (!isApiRequestError(error)) {
    return { stale: false, ownerless: false, message: "操作失败，请稍后重试。" };
  }
  if (error.code === "STALE_VERSION") {
    return {
      stale: true,
      ownerless: false,
      message: "成员列表已被其他管理员修改，请重新载入后再提交。",
    };
  }
  if (error.kind === "conflict") {
    // Every project-level 409 on this screen is the owner-seat rule; there is no
    // other conflict the member table can produce.
    return { stale: false, ownerless: true, message: ownerlessMessage(members) };
  }
  return { stale: false, ownerless: false, message: toDisplayMessage(error) };
}

export interface MemberAdminProps {
  membership: MembershipSnapshot;
  /**
   * `true` for a person who may manage members, `false` for everyone else, and
   * `undefined` while the session's rights are still unknown (treated as "no").
   */
  canManage: boolean | undefined;
  /** Marks the current user's own row so "remove yourself" is visibly different. */
  currentMemberId?: string;
  save: MemberSaver;
  remove?: MemberRemover;
  onReload?: () => void;
  queryClient?: QueryClient;
  invalidateKeys?: readonly (readonly unknown[])[];
}

function roleSelectId(memberId: string): string {
  return `member-role-${memberId}`;
}

export function MemberAdminRoute({
  membership,
  canManage,
  currentMemberId,
  save,
  remove,
  onReload,
  queryClient,
  invalidateKeys = [],
}: MemberAdminProps) {
  const fallbackClient = useQueryClient();
  const client = queryClient ?? fallbackClient;

  const [drafts, setDrafts] = useState<Record<string, ProjectRole>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<MemberFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // `undefined` means "rights not known yet" and is deliberately treated as no
  // rights: rendering live controls for a session that may not have them invites
  // an action that can only fail.
  const editable = canManage === true;
  const allowedRoles: readonly ProjectRole[] = editable ? ROLE_ORDER : [];

  const roleFor = (member: MemberRow): ProjectRole => drafts[member.memberId] ?? member.role;

  const refreshAfterWrite = (next: MembershipSnapshot) => {
    void client.setQueryData(["projects", membership.projectId, "members"], next);
    for (const queryKey of invalidateKeys) {
      void client.invalidateQueries({ queryKey: queryKey as unknown[] });
    }
  };

  const runWrite = async (memberId: string, work: () => Promise<MembershipSnapshot>, success: string) => {
    setPending(memberId);
    setFailure(null);
    setNotice(null);
    try {
      const next = await work();
      refreshAfterWrite(next);
      setDrafts((current) => {
        const rest = { ...current };
        delete rest[memberId];
        return rest;
      });
      setNotice(success);
    } catch (error) {
      setFailure(classifyMemberFailure(error, membership.members));
    } finally {
      setPending(null);
    }
  };

  const submitRole = async (member: MemberRow) => {
    const role = roleFor(member);
    if (role === member.role) return;
    if (wouldLeaveOwnerless(membership.members, member.memberId, { role })) {
      // Refused locally, but with the same message the server would give: the
      // user learns the rule, not "the server said no".
      setFailure({ stale: false, ownerless: true, message: ownerlessMessage(membership.members) });
      return;
    }
    await runWrite(
      member.memberId,
      () => save({ memberId: member.memberId, role, expectedVersion: membership.version }),
      `已把 ${member.memberId} 的角色改为${ROLE_LABELS[role]}。`,
    );
  };

  const submitRemoval = async (member: MemberRow) => {
    if (remove === undefined) return;
    if (wouldLeaveOwnerless(membership.members, member.memberId, "remove")) {
      setFailure({ stale: false, ownerless: true, message: ownerlessMessage(membership.members) });
      return;
    }
    await runWrite(
      member.memberId,
      () => remove({ memberId: member.memberId, expectedVersion: membership.version }),
      `已把 ${member.memberId} 移出项目。`,
    );
  };

  const stale = failure?.stale === true;

  return (
    <section className="member-admin" aria-labelledby="member-admin-heading">
      <h2 id="member-admin-heading">成员与角色</h2>
      <p className="member-admin-meta" data-testid="member-admin-version">
        版本 {membership.version} · 共 {membership.members.length} 人 · 负责人 {countOwners(membership.members)} 人
      </p>

      {editable ? null : (
        <p className="member-admin-readonly" data-testid="member-admin-readonly" role="status">
          只读：你的项目角色不能修改成员。
        </p>
      )}

      {failure === null ? null : (
        <p className="member-admin-failure" data-testid="member-admin-failure" role="alert">
          {failure.message}
        </p>
      )}
      {stale && onReload !== undefined ? (
        <button type="button" className="member-admin-reload" onClick={onReload}>
          重新载入
        </button>
      ) : null}
      {notice === null ? null : (
        <p className="member-admin-notice" data-testid="member-admin-notice" role="status">
          {notice}
        </p>
      )}

      <table className="member-admin-table">
        <caption className="member-admin-caption">成员列表</caption>
        <thead>
          <tr>
            <th scope="col">成员</th>
            <th scope="col">角色</th>
            {editable ? <th scope="col">操作</th> : null}
          </tr>
        </thead>
        <tbody>
          {membership.members.map((member) => {
            const draft = roleFor(member);
            const isSelf = currentMemberId !== undefined && member.memberId === currentMemberId;
            const busy = pending !== null;
            return (
              <tr key={member.memberId} data-testid={`member-row-${member.memberId}`} data-role={member.role}>
                <th scope="row">
                  <span className="member-admin-id">{member.memberId}</span>
                  {isSelf ? <span className="member-admin-self">（你）</span> : null}
                </th>
                <td>
                  {editable ? (
                    <select
                      id={roleSelectId(member.memberId)}
                      aria-label={`${member.memberId} 的角色`}
                      value={draft}
                      disabled={busy || stale}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (!isProjectRole(next)) return;
                        setDrafts((current) => ({ ...current, [member.memberId]: next }));
                        setFailure(null);
                      }}
                    >
                      {allowedRoles.map((role) => (
                        <option key={role} value={role}>
                          {ROLE_LABELS[role]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="member-admin-role">{ROLE_LABELS[member.role]}</span>
                  )}
                </td>
                {editable ? (
                  <td className="member-admin-actions">
                    <button
                      type="button"
                      disabled={busy || stale || draft === member.role}
                      onClick={() => void submitRole(member)}
                    >
                      保存角色
                    </button>
                    {remove === undefined ? null : (
                      <button
                        type="button"
                        className="member-admin-remove"
                        disabled={busy || stale}
                        onClick={() => void submitRemoval(member)}
                      >
                        移出项目
                      </button>
                    )}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

export function createMemberAdminRoute(options: {
  membership: MembershipSnapshot;
  canManage: boolean | undefined;
  currentMemberId?: string;
  save: MemberSaver;
  remove?: MemberRemover;
  onReload?: () => void;
  path?: string;
  label?: string;
  order?: number;
  invalidateKeys?: readonly (readonly unknown[])[];
}): ShellRoute {
  const { path = "/settings/members", label = "成员", order = 9, ...props } = options;
  return { path, label, order, element: <MemberAdminRoute {...props} /> };
}
