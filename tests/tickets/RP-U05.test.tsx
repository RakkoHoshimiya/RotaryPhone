// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  FEATURE_SUMMARY_MAX,
  FEATURE_TITLE_MAX,
  FeatureEditRoute,
  classifyFeatureFailure,
  createFeatureEditRoute,
  draftFromFeature,
  hasFeatureErrors,
  parentCandidates,
  toFeaturePayload,
  validateFeatureDraft,
  validateFeatureMilestone,
  validateFeatureOwner,
  validateFeatureSummary,
  validateFeatureTitle,
  type EditableFeature,
  type FeatureMemberOption,
  type FeatureOption,
  type FeatureSaver,
} from "@rotaryphone/web/features/feature-edit";

const MEMBERS: FeatureMemberOption[] = [
  { memberId: "u-owner", role: "owner", displayName: "林可" },
  { memberId: "u-author", role: "author", displayName: "周岚" },
];
const MILESTONES: FeatureOption[] = [
  { id: "m-1", label: "首个可用版本" },
  { id: "m-2", label: "公开测试" },
];
const PARENTS: FeatureOption[] = [
  { id: "f-a", label: "FEAT-001 登录" },
  { id: "f-b", label: "FEAT-002 支付" },
];

const FEATURE: EditableFeature = {
  id: "f-1",
  key: "FEAT-007",
  number: 7,
  title: "登录",
  summary: "邮箱加密码登录。",
  ownerId: "u-owner",
  milestoneId: "m-1",
  parentId: null,
  version: 3,
};

function renderEditor(overrides: {
  feature?: EditableFeature | null;
  members?: readonly FeatureMemberOption[];
  milestones?: readonly FeatureOption[];
  parents?: readonly FeatureOption[];
  save?: FeatureSaver;
  canEdit?: boolean;
  onRefreshCandidates?: () => void;
  onReload?: () => void;
  onSaved?: (feature: EditableFeature) => void;
  invalidateKeys?: readonly (readonly unknown[])[];
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const save = overrides.save ?? (vi.fn(async () => FEATURE) as unknown as FeatureSaver);
  render(
    createElement(FeatureEditRoute, {
      feature: overrides.feature === undefined ? FEATURE : overrides.feature,
      members: overrides.members ?? MEMBERS,
      milestones: overrides.milestones ?? MILESTONES,
      parents: overrides.parents ?? PARENTS,
      save,
      canEdit: overrides.canEdit ?? true,
      ...(overrides.onRefreshCandidates === undefined ? {} : { onRefreshCandidates: overrides.onRefreshCandidates }),
      ...(overrides.onReload === undefined ? {} : { onReload: overrides.onReload }),
      ...(overrides.onSaved === undefined ? {} : { onSaved: overrides.onSaved }),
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

describe("RP-U05 draft projection", () => {
  it("turns nulls into empty selections and back", () => {
    const draft = draftFromFeature({ ...FEATURE, milestoneId: null, parentId: null });
    expect(draft).toMatchObject({ milestoneId: "", parentId: "" });
    expect(toFeaturePayload(draft)).toMatchObject({ milestoneId: null, parentId: null });

    const withBoth = draftFromFeature(FEATURE);
    expect(toFeaturePayload(withBoth)).toMatchObject({ milestoneId: "m-1", parentId: null });
  });

  it("trims text but does not touch ids", () => {
    const payload = toFeaturePayload({
      title: "  登录  ",
      summary: "  需求  ",
      ownerId: "u-owner ",
      milestoneId: "m-1",
      parentId: "",
    });
    expect(payload.title).toBe("登录");
    expect(payload.summary).toBe("需求");
    // An id with a stray space is a bug, not something to repair silently.
    expect(payload.ownerId).toBe("u-owner ");
  });
});

describe("RP-U05 validation mirrors the server", () => {
  it("requires a title, a member owner and a project milestone", () => {
    expect(validateFeatureTitle("")).toMatch(/不能为空/);
    expect(validateFeatureTitle("x".repeat(FEATURE_TITLE_MAX + 1))).toMatch(/200/);
    expect(validateFeatureOwner("", MEMBERS)).toMatch(/请选择/);
    expect(validateFeatureOwner("stranger", MEMBERS)).toMatch(/本项目的成员/);
    expect(validateFeatureMilestone("m-9", MILESTONES)).toMatch(/属于本项目/);
    expect(validateFeatureMilestone("", MILESTONES)).toBeNull();
  });

  it("caps the summary but allows an empty one", () => {
    expect(validateFeatureSummary("")).toBeNull();
    expect(validateFeatureSummary("x".repeat(FEATURE_SUMMARY_MAX))).toBeNull();
    expect(validateFeatureSummary("x".repeat(FEATURE_SUMMARY_MAX + 1))).toMatch(/2000/);
  });

  it("reports every field at once", () => {
    const errors = validateFeatureDraft(
      { title: "", summary: "x".repeat(FEATURE_SUMMARY_MAX + 1), ownerId: "", milestoneId: "nope", parentId: "" },
      MEMBERS,
      MILESTONES,
    );
    expect(hasFeatureErrors(errors)).toBe(true);
    expect(errors.title).not.toBeNull();
    expect(errors.summary).not.toBeNull();
    expect(errors.ownerId).not.toBeNull();
    expect(errors.milestoneId).not.toBeNull();
  });
});

describe("RP-U05 parent candidates exclude the subtree", () => {
  const tree = new Map<string, readonly string[]>([
    ["f-1", ["f-2", "f-4"]],
    ["f-2", ["f-3"]],
    ["f-3", []],
    ["f-a", []],
  ]);
  const all: FeatureOption[] = [
    { id: "f-1", label: "自身" },
    { id: "f-2", label: "子" },
    { id: "f-3", label: "孙" },
    { id: "f-4", label: "另一个子" },
    { id: "f-a", label: "无关" },
  ];

  it("offers everything for a new feature", () => {
    expect(parentCandidates(all, null, tree).map((option) => option.id)).toEqual([
      "f-1",
      "f-2",
      "f-3",
      "f-4",
      "f-a",
    ]);
  });

  it("never offers the feature itself or its descendants", () => {
    // Choosing a descendant would create a cycle; the server would reject it, but
    // the form should not set the trap in the first place.
    expect(parentCandidates(all, { id: "f-1" }, tree).map((option) => option.id)).toEqual(["f-a"]);
    expect(parentCandidates(all, { id: "f-2" }, tree).map((option) => option.id)).toEqual(["f-1", "f-4", "f-a"]);
  });

  it("survives a malformed tree without hanging", () => {
    const cyclic = new Map<string, readonly string[]>([["x", ["y"]], ["y", ["x"]]]);
    expect(parentCandidates([{ id: "x", label: "X" }], { id: "x" }, cyclic)).toEqual([]);
  });
});

describe("RP-U05 saving", () => {
  it("sends the rendered version when editing", async () => {
    const save = vi.fn(async () => ({ ...FEATURE, version: 4 }));
    renderEditor({ save: save as unknown as FeatureSaver });

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith({
      mode: "update",
      expectedVersion: 3,
      title: "登录！",
      summary: "邮箱加密码登录。",
      ownerId: "u-owner",
      milestoneId: "m-1",
      parentId: null,
    });
  });

  it("sends a create without a version and shows the assigned key", async () => {
    const save = vi.fn(async () => ({ ...FEATURE, id: "f-9", key: "FEAT-011", version: 1 }));
    renderEditor({ feature: null, save: save as unknown as FeatureSaver });

    expect(screen.getByTestId("feature-editor-meta").textContent).toContain("编号由系统分配");
    await userEvent.type(screen.getByLabelText("标题"), "导出账单");
    await userEvent.click(screen.getByRole("button", { name: "创建功能" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const input = (save.mock.calls[0] as unknown as [{ mode: string; expectedVersion?: number }])[0];
    expect(input.mode).toBe("create");
    expect(input.expectedVersion).toBeUndefined();
    expect((await screen.findByTestId("feature-editor-meta")).textContent).toContain("FEAT-011");
  });

  it("clears the milestone when the user picks 不归属里程碑", async () => {
    const save = vi.fn(async () => ({ ...FEATURE, milestoneId: null }));
    renderEditor({ save: save as unknown as FeatureSaver });

    await userEvent.selectOptions(screen.getByLabelText("里程碑"), "");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect((save.mock.calls[0] as unknown as [{ milestoneId: string | null }])[0].milestoneId).toBeNull();
  });

  it("does not send an invalid draft", async () => {
    const save = vi.fn(async () => FEATURE);
    renderEditor({ save: save as unknown as FeatureSaver });
    await userEvent.clear(screen.getByLabelText("标题"));
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(save).not.toHaveBeenCalled();
    const alerts = screen.getAllByRole("alert").map((node) => node.textContent ?? "");
    expect(alerts.join(" ")).toMatch(/功能标题不能为空/);
  });

  it("hands the saved feature to the caller so it can navigate", async () => {
    const saved = { ...FEATURE, version: 4 };
    const onSaved = vi.fn();
    renderEditor({ save: vi.fn(async () => saved) as unknown as FeatureSaver, onSaved });
    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
  });

  it("invalidates the keys it was given after saving", async () => {
    const save = vi.fn(async () => FEATURE);
    const { queryClient } = renderEditor({
      save: save as unknown as FeatureSaver,
      invalidateKeys: [["features", "f-1"]],
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["features", "f-1"] }));
  });
});

describe("RP-U05 conflicts keep what the user typed", () => {
  it("marks stale, disables saving, and offers a reload", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "功能已被修改",
        retryable: true,
      });
    });
    const onReload = vi.fn();
    renderEditor({ save: save as unknown as FeatureSaver, onReload });

    await userEvent.type(screen.getByLabelText("标题"), "（新）");
    await userEvent.type(screen.getByLabelText("需求摘要"), "补充一段长摘要。");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect((await screen.findByTestId("feature-editor-failure")).textContent).toContain("已被他人修改");
    // The typed text survives: retyping a long summary after a conflict is cruel.
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("登录（新）");
    expect((screen.getByLabelText("需求摘要") as HTMLTextAreaElement).value).toBe("邮箱加密码登录。补充一段长摘要。");
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "重新载入" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("refreshes the candidate lists when the server blames a reference field", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const save = vi.fn(async () => {
      throw new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "里程碑不属于本项目",
        details: { field: "milestoneId" },
        retryable: false,
      });
    });
    const onRefreshCandidates = vi.fn();
    renderEditor({ save: save as unknown as FeatureSaver, onRefreshCandidates });

    await userEvent.type(screen.getByLabelText("标题"), "！");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(onRefreshCandidates).toHaveBeenCalledTimes(1));
    const alerts = (await screen.findAllByRole("alert")).map((node) => node.textContent ?? "");
    expect(alerts.join(" ")).toContain("里程碑不属于本项目");
  });

  it("does not refresh candidates for a plain title rejection", async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    const failure = classifyFeatureFailure(
      new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "标题太长",
        details: { field: "title" },
        retryable: false,
      }),
    );
    expect(failure.field).toBe("title");
    // The candidate lists are not implicated by a bad title.
    expect(failure.refreshCandidates).toBe(false);
  });

  it("ignores an unknown field claim instead of inventing a field", () => {
    const failure = classifyFeatureFailure({
      code: "VALIDATION_FAILED",
      kind: "invalid",
      message: "x",
      details: { field: "nonsense" },
    });
    expect(failure.field).toBeNull();
    expect(failure.stale).toBe(false);
  });
});

describe("RP-U05 readers and edge cases", () => {
  it("offers no way to save for a reader", () => {
    renderEditor({ canEdit: false });
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect((screen.getByLabelText("标题") as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByLabelText("负责人") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByTestId("feature-editor-meta").textContent).toContain("只读");
  });

  it("keeps a departed owner visible", () => {
    renderEditor({ feature: { ...FEATURE, ownerId: "u-gone" } });
    const select = screen.getByLabelText("负责人") as HTMLSelectElement;
    expect(select.value).toBe("u-gone");
    expect(select.textContent).toContain("已不是项目成员");
  });

  it("exports a route object with a placeholder path", () => {
    const route = createFeatureEditRoute({
      feature: FEATURE,
      members: MEMBERS,
      milestones: MILESTONES,
      parents: PARENTS,
      save: vi.fn() as unknown as FeatureSaver,
      canEdit: true,
    });
    expect(route.path).toBe("/features/:featureId/edit");
    expect(route.label).toBe("功能");
  });
});
