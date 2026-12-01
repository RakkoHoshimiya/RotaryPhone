// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  MemberAdminRoute,
  ROLE_LABELS,
  ROLE_ORDER,
  classifyMemberFailure,
  countOwners,
  createMemberAdminRoute,
  isProjectRole,
  ownerOf,
  roleLabel,
  wouldLeaveOwnerless,
  type MemberRow,
  type MemberSaver,
  type MemberRemover,
  type MembershipSnapshot,
} from "@rotaryphone/web/projects/member-admin";

const MEMBERS: MemberRow[] = [
  { memberId: "u-owner", role: "owner" },
  { memberId: "u-admin", role: "admin" },
  { memberId: "u-author", role: "author" },
  { memberId: "u-viewer", role: "viewer" },
];

const MEMBERSHIP: MembershipSnapshot = { projectId: "p-1", version: 5, members: MEMBERS };

function snapshotWith(members: MemberRow[], version = 6): MembershipSnapshot {
  return { projectId: "p-1", version, members };
}

function renderAdmin(overrides: {
  membership?: MembershipSnapshot;
  canManage?: "allowed" | "denied" | "unknown";
  currentMemberId?: string;
  save?: MemberSaver;
  remove?: MemberRemover;
  onReload?: () => void;
  invalidateKeys?: readonly (readonly unknown[])[];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const save = overrides.save ?? (vi.fn(async () => MEMBERSHIP) as unknown as MemberSaver);
  render(
    createElement(MemberAdminRoute, {
      membership: overrides.membership ?? MEMBERSHIP,
      canManage:
        overrides.canManage === undefined ? true : overrides.canManage === "allowed" ? true : overrides.canManage === "denied" ? false : undefined,
      ...(overrides.currentMemberId === undefined ? {} : { currentMemberId: overrides.currentMemberId }),
      save,
      ...(overrides.remove === undefined ? {} : { remove: overrides.remove }),
      ...(overrides.onReload === undefined ? {} : { onReload: overrides.onReload }),
      queryClient,
      invalidateKeys: overrides.invalidateKeys,
    }),
    { wrapper },
  );
  return { queryClient, save };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RP-U31 role vocabulary matches the server", () => {
  it("knows exactly the four stored roles", () => {
    expect(ROLE_ORDER).toEqual(["owner", "admin", "author", "viewer"]);
    expect(isProjectRole("owner")).toBe(true);
    expect(isProjectRole("editor")).toBe(false);
    expect(roleLabel("viewer")).toBe("读者");
    expect(roleLabel("superuser")).toBe("superuser");
  });

  it("counts and finds the owner seat", () => {
    expect(countOwners(MEMBERS)).toBe(1);
    expect(ownerOf(MEMBERS)?.memberId).toBe("u-owner");
    expect(ownerOf([{ memberId: "x", role: "viewer" }])).toBeNull();
  });
});

describe("RP-U31 the owner seat rule is checked locally", () => {
  it("refuses to demote or remove the only owner", () => {
    expect(wouldLeaveOwnerless(MEMBERS, "u-owner", { role: "admin" })).toBe(true);
    expect(wouldLeaveOwnerless(MEMBERS, "u-owner", { role: "owner" })).toBe(false);
    expect(wouldLeaveOwnerless(MEMBERS, "u-owner", "remove")).toBe(true);
    // Anyone who is not the owner is unaffected.
    expect(wouldLeaveOwnerless(MEMBERS, "u-viewer", { role: "owner" })).toBe(false);
    expect(wouldLeaveOwnerless(MEMBERS, "u-viewer", "remove")).toBe(false);
  });

  it("allows the change once a second owner exists", () => {
    const two = [...MEMBERS, { memberId: "u-owner-2", role: "owner" as const }];
    expect(wouldLeaveOwnerless(two, "u-owner", { role: "admin" })).toBe(false);
  });

  it("shows the conflict without calling the server", async () => {
    const save = vi.fn(async () => MEMBERSHIP);
    renderAdmin({ save: save as unknown as MemberSaver });

    const select = screen.getByLabelText("u-owner 的角色") as HTMLSelectElement;
    await userEvent.selectOptions(select, "admin");
    const row = screen.getByTestId("member-row-u-owner");
    await userEvent.click(within(row).getByRole("button", { name: "保存角色" }));

    const failure = screen.getByTestId("member-admin-failure");
    expect(failure.textContent).toContain("项目必须保留至少一名负责人");
    expect(failure.textContent).toContain("u-owner");
    // A prediction the server would confirm does not need a round trip.
    expect(save).not.toHaveBeenCalled();
    // And the role did not change in the record.
    expect(screen.getByTestId("member-row-u-owner").getAttribute("data-role")).toBe("owner");
  });

  it("names the holder in a server-side conflict too", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const failure = classifyMemberFailure(
      new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "项目必须保留至少一名负责人；请先把负责人转交给其他成员",
        retryable: false,
      }),
      MEMBERS,
    );
    expect(failure.ownerless).toBe(true);
    expect(failure.message).toContain("u-owner");
  });
});

describe("RP-U31 only member managers get controls", () => {
  it("renders no inputs for a reader", () => {
    renderAdmin({ canManage: "denied" });
    expect(screen.getByTestId("member-admin-readonly")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存角色" })).toBeNull();
    // The list itself is still readable: knowing who is on the project is not a
    // privilege.
    expect(screen.getByTestId("member-row-u-viewer").textContent).toContain("读者");
  });

  it("treats unknown rights as no rights", () => {
    renderAdmin({ canManage: "unknown" });
    expect(screen.getByTestId("member-admin-readonly")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("does not pretend a read-only role can be changed by disabling a select", () => {
    renderAdmin({ canManage: "denied" });
    // No select at all, as opposed to a dead one.
    expect(screen.queryByLabelText("u-viewer 的角色")).toBeNull();
  });

  it("offers every stored role to a manager, owner first", () => {
    renderAdmin();
    const select = screen.getByLabelText("u-viewer 的角色") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      "owner",
      "admin",
      "author",
      "viewer",
    ]);
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      ROLE_LABELS.owner,
      ROLE_LABELS.admin,
      ROLE_LABELS.author,
      ROLE_LABELS.viewer,
    ]);
  });
});

describe("RP-U31 saving a role", () => {
  it("sends the rendered version and updates the cache", async () => {
    const next = snapshotWith(
      MEMBERS.map((member) => (member.memberId === "u-viewer" ? { ...member, role: "author" as const } : member)),
    );
    const save = vi.fn(async () => next);
    const { queryClient } = renderAdmin({ save: save as unknown as MemberSaver });
    const setData = vi.spyOn(queryClient, "setQueryData");

    const select = screen.getByLabelText("u-viewer 的角色") as HTMLSelectElement;
    await userEvent.selectOptions(select, "author");
    const row = screen.getByTestId("member-row-u-viewer");
    await userEvent.click(within(row).getByRole("button", { name: "保存角色" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({ memberId: "u-viewer", role: "author", expectedVersion: 5 });
    expect(setData).toHaveBeenCalledWith(["projects", "p-1", "members"], next);
    expect(await screen.findByTestId("member-admin-notice")).toBeTruthy();
  });

  it("does not submit a role that did not change", async () => {
    const save = vi.fn(async () => MEMBERSHIP);
    renderAdmin({ save: save as unknown as MemberSaver });
    const row = screen.getByTestId("member-row-u-admin");
    const button = within(row).getByRole("button", { name: "保存角色" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(save).not.toHaveBeenCalled();
  });

  it("invalidates the keys it was given", async () => {
    const save = vi.fn(async () => MEMBERSHIP);
    const { queryClient } = renderAdmin({
      save: save as unknown as MemberSaver,
      invalidateKeys: [["projects", "p-1"]],
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await userEvent.selectOptions(screen.getByLabelText("u-author 的角色"), "admin");
    await userEvent.click(within(screen.getByTestId("member-row-u-author")).getByRole("button", { name: "保存角色" }));

    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["projects", "p-1"] }));
  });

  it("removes a member when the caller wired removal", async () => {
    const next = snapshotWith(MEMBERS.filter((member) => member.memberId !== "u-viewer"));
    const remove = vi.fn(async () => next);
    renderAdmin({ remove: remove as unknown as MemberRemover });

    const row = screen.getByTestId("member-row-u-viewer");
    await userEvent.click(within(row).getByRole("button", { name: "移出项目" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith({ memberId: "u-viewer", expectedVersion: 5 }));
  });

  it("does not offer removal when the caller did not wire it", () => {
    renderAdmin();
    expect(screen.queryByRole("button", { name: "移出项目" })).toBeNull();
  });

  it("marks the current user's own row", () => {
    renderAdmin({ currentMemberId: "u-admin" });
    expect(screen.getByTestId("member-row-u-admin").textContent).toContain("（你）");
    expect(screen.getByTestId("member-row-u-viewer").textContent).not.toContain("（你）");
  });
});

describe("RP-U31 stale versions force a reload", () => {
  it("stops the form until the caller reloads", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "项目成员已变更（当前版本 7），请刷新后重试",
        retryable: true,
      });
    });
    const onReload = vi.fn();
    renderAdmin({ save: save as unknown as MemberSaver, onReload });

    await userEvent.selectOptions(screen.getByLabelText("u-viewer 的角色"), "author");
    await userEvent.click(within(screen.getByTestId("member-row-u-viewer")).getByRole("button", { name: "保存角色" }));

    const failure = await screen.findByTestId("member-admin-failure");
    expect(failure.textContent).toContain("请重新载入");
    // Every control is off: another attempt would carry the same stale version.
    expect((screen.getByLabelText("u-viewer 的角色") as HTMLSelectElement).disabled).toBe(true);
    expect(
      (within(screen.getByTestId("member-row-u-author")).getByRole("button", {
        name: "保存角色",
      }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "重新载入" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("never retries on its own with a fresh version", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "x",
        retryable: true,
      });
    });
    renderAdmin({ save: save as unknown as MemberSaver });
    await userEvent.selectOptions(screen.getByLabelText("u-viewer 的角色"), "author");
    await userEvent.click(within(screen.getByTestId("member-row-u-viewer")).getByRole("button", { name: "保存角色" }));
    await screen.findByTestId("member-admin-failure");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("classifies stale separately from the owner rule", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const stale = classifyMemberFailure(
      new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "x",
        retryable: true,
      }),
      MEMBERS,
    );
    expect(stale.stale).toBe(true);
    expect(stale.ownerless).toBe(false);
  });
});

describe("RP-U31 route object", () => {
  it("uses a settings path by default and honours an override", () => {
    const route = createMemberAdminRoute({
      membership: MEMBERSHIP,
      canManage: true,
      save: vi.fn() as unknown as MemberSaver,
    });
    expect(route.path).toBe("/settings/members");
    expect(route.label).toBe("成员");
    const custom = createMemberAdminRoute({
      membership: MEMBERSHIP,
      canManage: true,
      save: vi.fn() as unknown as MemberSaver,
      path: "/projects/:projectId/members",
    });
    expect(custom.path).toBe("/projects/:projectId/members");
  });
});
