// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  MILESTONE_TITLE_MAX,
  MilestoneEditRoute,
  classifySaveFailure,
  createMilestoneEditRoute,
  draftFromMilestone,
  isCalendarDate,
  memberLabel,
  staleVersionFrom,
  toMilestonePayload,
  validateMilestoneDraft,
  validateOwner,
  validateTargetDate,
  validateTitle,
  type EditableMilestone,
  type MilestoneMember,
  type MilestoneSaver,
} from "@rotaryphone/web/milestones/milestone-edit";

const MEMBERS: MilestoneMember[] = [
  { memberId: "u-owner", role: "owner", displayName: "林可" },
  { memberId: "u-author", role: "author", displayName: "周岚" },
  { memberId: "u-viewer", role: "viewer" },
];

const MILESTONE: EditableMilestone = {
  id: "m-1",
  title: "首个可用版本",
  targetDate: "2026-12-31",
  ownerId: "u-owner",
  version: 3,
};

function renderEditor(overrides: {
  milestone?: EditableMilestone;
  members?: readonly MilestoneMember[];
  save?: MilestoneSaver;
  canEdit?: boolean;
  onReload?: () => void;
  invalidateKeys?: readonly (readonly unknown[])[];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  const save = overrides.save ?? (vi.fn(async () => MILESTONE) as unknown as MilestoneSaver);
  render(
    createElement(MilestoneEditRoute, {
      milestone: overrides.milestone ?? MILESTONE,
      members: overrides.members ?? MEMBERS,
      save,
      canEdit: overrides.canEdit ?? true,
      onReload: overrides.onReload,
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

describe("RP-U25 calendar dates are days, not instants", () => {
  it("accepts real days and rejects impossible ones", () => {
    expect(isCalendarDate("2026-12-31")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(isCalendarDate("2026-02-30")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-1-1")).toBe(false);
    expect(isCalendarDate("2026-12-31T00:00:00Z")).toBe(false);
  });

  it("treats an empty target date as valid and meaningful", () => {
    expect(validateTargetDate("")).toBeNull();
    expect(validateTargetDate("   ")).toBeNull();
    expect(validateTargetDate("2026-02-30")).toMatch(/真实存在的日期/);
  });

  it("sends null, not an empty string, when the date is cleared", () => {
    expect(toMilestonePayload({ title: " T ", targetDate: "", ownerId: "u-owner" })).toEqual({
      title: "T",
      targetDate: null,
      ownerId: "u-owner",
    });
    expect(toMilestonePayload({ title: "T", targetDate: " 2026-01-02 ", ownerId: "u-owner" }).targetDate).toBe(
      "2026-01-02",
    );
  });

  it("does not shift the day through the browser zone", () => {
    // A Date round-trip in a +08:00 browser would turn this into 2025-12-31.
    const draft = draftFromMilestone({ ...MILESTONE, targetDate: "2026-01-01" });
    expect(draft.targetDate).toBe("2026-01-01");
    expect(toMilestonePayload(draft).targetDate).toBe("2026-01-01");
  });
});

describe("RP-U25 validation", () => {
  it("requires a title and a member owner", () => {
    expect(validateTitle("  ")).toMatch(/不能为空/);
    expect(validateTitle("x".repeat(MILESTONE_TITLE_MAX + 1))).toMatch(/最长/);
    expect(validateOwner("", MEMBERS)).toMatch(/请选择/);
    expect(validateOwner("stranger", MEMBERS)).toMatch(/本项目的成员/);
    expect(validateOwner("u-author", MEMBERS)).toBeNull();
  });

  it("reports every bad field at once", () => {
    const errors = validateMilestoneDraft({ title: "", targetDate: "nope", ownerId: "" }, MEMBERS);
    expect(errors.title).not.toBeNull();
    expect(errors.targetDate).not.toBeNull();
    expect(errors.ownerId).not.toBeNull();
  });

  it("labels a member with a fallback to the id", () => {
    expect(memberLabel(MEMBERS[0]!)).toBe("林可（owner）");
    expect(memberLabel(MEMBERS[2]!)).toBe("u-viewer（viewer）");
  });
});

describe("RP-U25 clearing the target date", () => {
  it("saves null when the user empties the field", async () => {
    const save = vi.fn(async () => ({ ...MILESTONE, targetDate: null, version: 4 }));
    renderEditor({ save: save as unknown as MilestoneSaver });

    const date = screen.getByLabelText("目标日") as HTMLInputElement;
    expect(date.value).toBe("2026-12-31");
    await userEvent.clear(date);
    expect(date.value).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // null, not "" — the server has no way to express "no date" otherwise.
    expect(save).toHaveBeenCalledWith({
      milestoneId: "m-1",
      expectedVersion: 3,
      title: "首个可用版本",
      targetDate: null,
      ownerId: "u-owner",
    });
    expect(await screen.findByTestId("milestone-saved")).toBeTruthy();
  });

  it("re-enables saving once the field differs from the stored milestone", async () => {
    renderEditor();
    const submit = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.getByTestId("milestone-dirty").textContent).toBe("没有修改");

    const title = screen.getByLabelText("标题");
    await userEvent.type(title, " v2");
    expect(submit.disabled).toBe(false);
    expect(screen.getByTestId("milestone-dirty").textContent).toBe("有未保存的修改");
  });
});

describe("RP-U25 stale versions", () => {
  it("tells the user to reload and stops offering to save the stale version", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "里程碑已被修改",
        details: { currentVersion: 7 },
        retryable: true,
      });
    });
    const onReload = vi.fn();
    renderEditor({ save: save as unknown as MilestoneSaver, onReload });

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect((await screen.findByTestId("milestone-banner")).textContent).toContain("已被他人修改");
    const submit = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    // Saving again would overwrite the other edit; the button is off until reload.
    expect(submit.disabled).toBe(true);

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
    const onReload = vi.fn();
    renderEditor({ save: save as unknown as MilestoneSaver, onReload });

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByTestId("milestone-banner");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("picks up the new version when the caller reloads", async () => {
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const save = vi.fn(async () => MILESTONE) as unknown as MilestoneSaver;

    const { rerender } = render(
      createElement(MilestoneEditRoute, {
        milestone: MILESTONE,
        members: MEMBERS,
        save,
        canEdit: true,
        queryClient,
      }),
      { wrapper },
    );
    expect(screen.getByTestId("milestone-version").textContent).toContain("版本 3");

    await userEvent.type(screen.getByLabelText("标题"), " v2");
    rerender(
      createElement(MilestoneEditRoute, {
        milestone: { ...MILESTONE, version: 4, title: "首个可用版本 v2" },
        members: MEMBERS,
        save,
        canEdit: true,
        queryClient,
      }),
    );
    expect(screen.getByTestId("milestone-version").textContent).toContain("版本 4");
    // The form follows the newer record instead of keeping the abandoned edit.
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("首个可用版本 v2");
  });

  it("reports the current version from a stale answer when one is available", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const error = new ApiRequestError({
      code: "STALE_VERSION",
      status: 409,
      kind: "conflict",
      message: "x",
      details: { currentVersion: 9 },
      retryable: true,
    });
    expect(staleVersionFrom(error)).toBe(9);
    expect(staleVersionFrom(new Error("nope"))).toBeNull();
    expect(classifySaveFailure(error)).toMatchObject({ stale: true });
  });
});

describe("RP-U25 readers may only look", () => {
  it("offers no way to save or mutate", () => {
    renderEditor({ canEdit: false });
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect((screen.getByLabelText("标题") as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByLabelText("目标日") as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByLabelText("负责人") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByTestId("milestone-version").textContent).toContain("只读");
  });

  it("still shows the values a reader is allowed to see", () => {
    renderEditor({ canEdit: false });
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("首个可用版本");
    expect((screen.getByLabelText("目标日") as HTMLInputElement).value).toBe("2026-12-31");
  });
});

describe("RP-U25 saving and caches", () => {
  it("invalidates the keys it was given after a successful save", async () => {
    const save = vi.fn(async () => MILESTONE);
    const { queryClient } = renderEditor({
      save: save as unknown as MilestoneSaver,
      invalidateKeys: [["milestones", "m-1"], ["projects", "p-1", "schedule"]],
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["milestones", "m-1"] });
  });

  it("routes a field-scoped server rejection to the field", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "负责人必须是本项目的成员",
        details: { field: "ownerId" },
        retryable: false,
      });
    });
    renderEditor({ save: save as unknown as MilestoneSaver });

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    const alerts = await screen.findAllByRole("alert");
    expect(alerts.map((node) => node.textContent).join(" ")).toContain("负责人必须是本项目的成员");
  });

  it("keeps a departed owner visible instead of switching to someone else", () => {
    renderEditor({ milestone: { ...MILESTONE, ownerId: "u-gone" } });
    const select = screen.getByLabelText("负责人") as HTMLSelectElement;
    expect(select.value).toBe("u-gone");
    expect(select.textContent).toContain("已不是项目成员");
  });

  it("exports a route object with a placeholder path for the real entry point", () => {
    const route = createMilestoneEditRoute({
      milestone: MILESTONE,
      members: MEMBERS,
      save: vi.fn() as unknown as MilestoneSaver,
      canEdit: true,
    });
    expect(route.path).toBe("/milestones/:milestoneId");
    expect(route.label).toBe("里程碑");
  });
});
