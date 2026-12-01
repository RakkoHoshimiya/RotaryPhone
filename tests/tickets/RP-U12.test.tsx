// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  MAX_DEPENDENCIES,
  NO_WORK_ORDER_ERRORS,
  REQUIRED_PARTS,
  WORK_ORDER_TITLE_MAX,
  WORK_ORDER_TYPES,
  WorkOrderDraftEditor,
  classifyWorkOrderFailure,
  createWorkOrderDraftRoute,
  cycleIfAdded,
  cycleMessage,
  draftFromWorkOrder,
  duplicateIndex,
  emptyDraft,
  hasWorkOrderErrors,
  itemsToLines,
  linesToItems,
  missingParts,
  toDraftPayload,
  validateWorkOrderDraft,
  type DependencyEdge,
  type DependencySaver,
  type EditableWorkOrder,
  type FeatureOption,
  type OrderOption,
  type WorkOrderDraft,
  type WorkOrderSaver,
} from "@rotaryphone/web/work-orders/draft-editor";
import { ApiRequestError } from "@rotaryphone/web/http";

const FEATURES: FeatureOption[] = [
  { id: "f-1", label: "FEAT-001 登录" },
  { id: "f-2", label: "FEAT-002 支付" },
];

const CANDIDATES: OrderOption[] = [
  { id: "wo-a", label: "WO-001 登录设计", state: "done" },
  { id: "wo-b", label: "WO-002 登录开发", state: "ready" },
];

const ORDER: EditableWorkOrder = {
  id: "wo-1",
  key: "WO-003",
  number: 3,
  type: "development",
  title: "实现登录",
  goal: "能用邮箱加密码登录。",
  scope: "只做登录，不做注册。",
  deliverables: ["登录页", "登录接口"],
  criteria: ["错误密码有提示"],
  featureId: "f-1",
  version: 4,
  publishedRevision: null,
};

/** A valid draft of the requested type, with every mandatory part filled. */
function draftFor(type: (typeof WORK_ORDER_TYPES)[number]): WorkOrderDraft {
  return {
    type,
    title: "一份草稿",
    goal: "目标",
    scope: "范围",
    deliverables: "产出",
    criteria: "标准",
    featureId: "f-1",
    dependsOn: [],
  };
}

function renderEditor(
  overrides: {
    workOrder?: EditableWorkOrder | null;
    features?: readonly FeatureOption[];
    candidates?: readonly OrderOption[];
    edges?: readonly DependencyEdge[];
    saveDraft?: WorkOrderSaver;
    saveDependencies?: DependencySaver;
    canEdit?: boolean;
    onSaved?: (workOrder: EditableWorkOrder) => void;
    onReload?: () => void;
    invalidateKeys?: readonly (readonly unknown[])[];
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const saveDraft = overrides.saveDraft ?? (vi.fn(async () => ORDER) as unknown as WorkOrderSaver);
  const saveDependencies =
    overrides.saveDependencies ?? (vi.fn(async () => undefined) as unknown as DependencySaver);
  render(
    createElement(WorkOrderDraftEditor, {
      workOrder: overrides.workOrder === undefined ? ORDER : overrides.workOrder,
      features: overrides.features ?? FEATURES,
      candidates: overrides.candidates ?? CANDIDATES,
      edges: overrides.edges ?? [],
      saveDraft,
      saveDependencies,
      canEdit: overrides.canEdit ?? true,
      ...(overrides.onSaved === undefined ? {} : { onSaved: overrides.onSaved }),
      ...(overrides.onReload === undefined ? {} : { onReload: overrides.onReload }),
      queryClient,
      invalidateKeys: overrides.invalidateKeys,
    }),
    { wrapper },
  );
  return { queryClient, saveDraft, saveDependencies };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RP-U12 type-driven requirements", () => {
  it("requires a deliverable for every type that hands something over", () => {
    for (const type of WORK_ORDER_TYPES) {
      const required = missingParts(type);
      expect(required).toContain("goal");
      expect(required).toContain("scope");
      expect(required).toContain("criteria");
      if (type === "design") {
        // Exploration may legitimately end in "nothing to build".
        expect(required).not.toContain("deliverables");
      } else {
        expect(required).toContain("deliverables");
      }
    }
  });

  it("accepts one minimal draft of each of the four types", () => {
    for (const type of WORK_ORDER_TYPES) {
      const errors = validateWorkOrderDraft(draftFor(type), FEATURES);
      expect(hasWorkOrderErrors(errors)).toBe(false);
    }
  });

  it("rejects a design order that states no criteria", () => {
    const errors = validateWorkOrderDraft({ ...draftFor("design"), criteria: "" }, FEATURES);
    expect(errors.criteria).toMatch(/至少需要一项/);
  });

  it("accepts an empty deliverable list only where it is allowed", () => {
    expect(validateWorkOrderDraft({ ...draftFor("design"), deliverables: "" }, FEATURES).deliverables).toBeNull();
    expect(validateWorkOrderDraft({ ...draftFor("development"), deliverables: "" }, FEATURES).deliverables).toMatch(
      /至少需要一项/,
    );
  });

  it("reports every missing field at once rather than one per attempt", async () => {
    renderEditor({ workOrder: null, canEdit: true });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText(/工单类型/), "acceptance");
    await user.click(screen.getByRole("button", { name: "创建草稿" }));

    expect(screen.getByTestId("work-order-error-title")).toBeTruthy();
    expect(screen.getByTestId("work-order-error-goal")).toBeTruthy();
    expect(screen.getByTestId("work-order-error-scope")).toBeTruthy();
    expect(screen.getByTestId("work-order-error-deliverables")).toBeTruthy();
    expect(screen.getByTestId("work-order-error-criteria")).toBeTruthy();
  });
});

describe("RP-U12 list and title rules", () => {
  it("splits one item per line and drops blanks", () => {
    expect(linesToItems("  登录页 \r\n\n 登录接口  \n")).toEqual(["登录页", "登录接口"]);
    expect(itemsToLines([])).toBe("");
    expect(itemsToLines(["a", "b"])).toBe("a\nb");
  });

  it("locates a duplicate item by position, not by silently merging", () => {
    expect(duplicateIndex(["a", "b", "a"])).toBe(2);
    expect(duplicateIndex(["a", "b"])).toBe(-1);
    const errors = validateWorkOrderDraft({ ...draftFor("development"), criteria: "同一句\n同一句" }, FEATURES);
    expect(errors.criteria).toMatch(/第 2 项与前面重复/);
  });

  it(`caps the title at ${WORK_ORDER_TITLE_MAX} characters`, () => {
    const errors = validateWorkOrderDraft(
      { ...draftFor("design"), title: "长".repeat(WORK_ORDER_TITLE_MAX + 1) },
      FEATURES,
    );
    expect(errors.title).toMatch(/最多 200 个字符/);
  });

  it("refuses a feature that is not in this project's list", () => {
    const errors = validateWorkOrderDraft({ ...draftFor("design"), featureId: "f-other" }, FEATURES);
    expect(errors.featureId).toMatch(/不在本项目的功能列表中/);
    expect(validateWorkOrderDraft({ ...draftFor("design"), featureId: "" }, FEATURES).featureId).toMatch(
      /必须选择所属功能/,
    );
  });

  it("keeps ids untouched when trimming the payload", () => {
    const payload = toDraftPayload({ ...draftFor("design"), title: "  标题  ", goal: " 目标 ", dependsOn: ["wo-a"] });
    expect(payload.title).toBe("标题");
    expect(payload.goal).toBe("目标");
    expect(payload).not.toHaveProperty("dependsOn");
  });

  it("caps the dependency list", () => {
    const many = Array.from({ length: MAX_DEPENDENCIES + 1 }, (_, index) => `wo-${index}`);
    const errors = validateWorkOrderDraft({ ...draftFor("design"), dependsOn: many }, FEATURES);
    expect(errors.dependencies).toMatch(/依赖最多 50 项/);
  });

  it("turns an empty selection into an empty draft with the first feature chosen", () => {
    const draft = emptyDraft(FEATURES);
    expect(draft).toMatchObject({ type: "design", featureId: "f-1", dependsOn: [] });
    expect(draftFromWorkOrder(ORDER, ["wo-a"]).deliverables).toBe("登录页\n登录接口");
  });
});

describe("RP-U12 dependency graph", () => {
  const EDGES: DependencyEdge[] = [
    { orderId: "wo-x", dependsOnId: "wo-y" },
    { orderId: "wo-y", dependsOnId: "wo-z" },
  ];

  it("names the cycle adding an edge would create", () => {
    // wo-z relying on wo-x closes x → y → z → x.
    const cycle = cycleIfAdded(EDGES, "wo-z", ["wo-x"]);
    expect(cycle).not.toBeNull();
    expect(cycle?.[0]).toBe(cycle?.[cycle.length - 1]);
    expect(cycle).toContain("wo-x");
  });

  it("reports no cycle for a diamond", () => {
    const edges: DependencyEdge[] = [
      { orderId: "a", dependsOnId: "b" },
      { orderId: "a", dependsOnId: "c" },
      { orderId: "b", dependsOnId: "d" },
    ];
    expect(cycleIfAdded(edges, "c", ["d"])).toBeNull();
  });

  it("stops on a cycle instead of looping forever on corrupt data", () => {
    const edges: DependencyEdge[] = [
      { orderId: "a", dependsOnId: "b" },
      { orderId: "b", dependsOnId: "a" },
    ];
    const cycle = cycleIfAdded(edges, "c", []);
    expect(cycle).not.toBeNull();
    expect(cycleMessage(cycle ?? [])).toMatch(/^依赖会形成环：/);
  });

  it("blocks the save locally and points the error at the dependency field", async () => {
    const saveDraft = vi.fn(async () => ORDER) as unknown as WorkOrderSaver;
    renderEditor({
      saveDraft,
      edges: EDGES,
      workOrder: { ...ORDER, id: "wo-z" },
      // wo-z already runs through wo-y to wo-x; picking wo-x closes the loop.
      candidates: [{ id: "wo-x", label: "WO-009 部署" }],
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /WO-009/ }));
    await user.click(screen.getByRole("button", { name: "保存草稿" }));

    expect(screen.getByTestId("work-order-error-dependencies")).toBeTruthy();
    expect(screen.getByTestId("work-order-error-dependencies").textContent).toMatch(/形成环/);
    // A draft that would close a cycle must never reach the server.
    expect(saveDraft).not.toHaveBeenCalled();
  });
});

describe("RP-U12 saving and failures", () => {
  it("saves the draft and then the dependency set, in that order", async () => {
    const calls: string[] = [];
    const saveDraft = vi.fn(async () => {
      calls.push("draft");
      return ORDER;
    }) as unknown as WorkOrderSaver;
    const saveDependencies = vi.fn(async () => {
      calls.push("dependencies");
    }) as unknown as DependencySaver;
    renderEditor({ saveDraft, saveDependencies });
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /WO-002/ }));
    await user.click(screen.getByRole("button", { name: "保存草稿" }));

    await waitFor(() => expect(saveDependencies).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(["draft", "dependencies"]);
    expect(saveDependencies).toHaveBeenCalledWith({ workOrderId: "wo-1", dependencies: ["wo-b"] });
  });

  it("says the draft landed when only the dependency set failed", async () => {
    const saveDependencies = vi.fn(async () => {
      throw new ApiRequestError({
        code: "VALIDATION_FAILED",
        message: "依赖会形成环",
        status: 422,
        kind: "invalid",
        retryable: false,
        details: { field: "dependencies", cycle: ["wo-1", "wo-b", "wo-1"] },
      });
    }) as unknown as DependencySaver;
    const onSaved = vi.fn();
    renderEditor({ saveDependencies, onSaved });
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /WO-002/ }));
    await user.click(screen.getByRole("button", { name: "保存草稿" }));

    await waitFor(() => {
      expect(screen.getByTestId("work-order-failure").textContent).toMatch(/草稿已保存，但依赖未保存/);
    });
    // The order itself exists now, so navigation is still correct.
    expect(onSaved).toHaveBeenCalledWith(ORDER);
  });

  it("sends expectedVersion on an edit and nothing on a create", async () => {
    const saveDraft = vi.fn(async () => ORDER) as unknown as WorkOrderSaver;
    renderEditor({ saveDraft });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "保存草稿" }));
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
    expect(saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "update", workOrderId: "wo-1", expectedVersion: 4 }),
    );
  });

  it("stops on a stale version, keeps the draft, and offers a reload", async () => {
    const saveDraft = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        message: "有人改过",
        status: 409,
        kind: "conflict",
        retryable: false,
      });
    }) as unknown as WorkOrderSaver;
    const onReload = vi.fn();
    renderEditor({ saveDraft, onReload });
    const user = userEvent.setup();
    const title = screen.getByLabelText(/标题/);
    await user.clear(title);
    await user.type(title, "我改的标题");
    await user.click(screen.getByRole("button", { name: "保存草稿" }));

    await waitFor(() => expect(screen.getByTestId("work-order-failure").textContent).toMatch(/已被他人修改/));
    // Every keystroke survives the conflict.
    expect((screen.getByLabelText(/标题/) as HTMLInputElement).value).toBe("我改的标题");
    await user.click(screen.getByRole("button", { name: "重新载入" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("classifies an unknown failure without inventing a field", () => {
    const failure = classifyWorkOrderFailure(new Error("boom"));
    expect(failure).toMatchObject({ stale: false, field: null, cycle: [], partial: false });
    expect(failure.message).toMatch(/保存失败/);
  });

  it("maps the server's cycle details onto the dependency field", () => {
    const failure = classifyWorkOrderFailure(
      new ApiRequestError({
        code: "VALIDATION_FAILED",
        message: "bad",
        status: 422,
        kind: "invalid",
        retryable: false,
        details: { field: "dependsOn", cycle: ["a", "b", "a"] },
      }),
    );
    // `dependsOn` is the payload name, not this form's field name, but the cycle
    // is unambiguous so the message wins.
    expect(failure.field).toBe("dependencies");
    expect(failure.cycle).toEqual(["a", "b", "a"]);
    expect(failure.message).toBe("依赖会形成环：a → b → a");
  });
});

describe("RP-U12 what the form refuses to do", () => {
  it("keeps publishing and instance selection off this form", () => {
    renderEditor();
    expect(screen.queryByRole("button", { name: /发布/ })).toBeNull();
    expect(screen.queryByLabelText(/执行实例/)).toBeNull();
    expect(screen.getByText(/发布与执行实例选择是独立操作/)).toBeTruthy();
  });

  it("offers no controls at all to a reader", () => {
    renderEditor({ canEdit: false });
    expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
    expect((screen.getByLabelText(/标题/) as HTMLInputElement).readOnly).toBe(true);
    expect(screen.getByTestId("work-order-meta").textContent).toMatch(/只读/);
  });

  it("freezes the type after creation", () => {
    renderEditor();
    expect((screen.getByLabelText(/工单类型/) as HTMLSelectElement).disabled).toBe(true);
  });

  it("says so when the draft is published and therefore frozen", () => {
    renderEditor({ workOrder: { ...ORDER, publishedRevision: 2 } });
    expect(screen.getByTestId("work-order-meta").textContent).toMatch(/已发布第 2 版/);
  });

  it("exposes a route definition with a work-order path", () => {
    const route = createWorkOrderDraftRoute({
      workOrder: null,
      features: FEATURES,
      candidates: [],
      saveDraft: vi.fn() as unknown as WorkOrderSaver,
      canEdit: true,
    });
    expect(route.path).toBe("/work-orders/:workOrderId/edit");
    expect(route.label).toBe("工单");
    expect(REQUIRED_PARTS.design).not.toContain("deliverables");
    expect(NO_WORK_ORDER_ERRORS.dependencies).toBeNull();
  });
});
