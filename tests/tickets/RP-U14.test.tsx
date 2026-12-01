// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  CAPABILITY_LABELS,
  FROZEN_ORDER_STATES,
  HarnessPicker,
  HEALTH_LABELS,
  HEALTH_REASON_LABELS,
  NO_PICKER_ERRORS,
  capacityLabel,
  classifyPickerFailure,
  createHarnessPickerRoute,
  defaultDraft,
  hasPickerErrors,
  initialModel,
  instanceAvailability,
  isFrozenState,
  modelsFor,
  validateDraft,
  type HarnessSelector,
  type PickerInstance,
  type StoredSelection,
} from "@rotaryphone/web/work-orders/harness-picker";
import { ApiRequestError } from "@rotaryphone/web/http";

function instance(overrides: Partial<PickerInstance> = {}): PickerInstance {
  return {
    id: "inst-1",
    name: "codex-primary",
    kind: "codex",
    enabled: true,
    configVersion: 4,
    model: "gpt-6.2-sol",
    concurrency: 2,
    inUse: 0,
    health: { status: "ready", reasonCode: null },
    capabilities: { "run.cancel": true, "session.resume": true },
    ...overrides,
  };
}

const READY = instance();
const DISABLED = instance({ id: "inst-2", name: "codex-old", enabled: false });
const UNHEALTHY = instance({
  id: "inst-3",
  name: "deepseek-primary",
  kind: "deepseek-acp",
  model: "deepseek-v4-flash",
  health: { status: "unavailable", reasonCode: "INSTALL_MISSING" },
});
const NO_MODEL = instance({ id: "inst-4", name: "codex-bare", model: null, models: [] });

const STORED: StoredSelection = {
  workOrderId: "wo-1",
  instanceId: "inst-1",
  instanceName: "codex-primary",
  configVersion: 4,
  model: "gpt-6.2-sol",
  version: 2,
};

function renderPicker(
  overrides: {
    instances?: readonly PickerInstance[];
    selection?: StoredSelection | null;
    select?: HarnessSelector;
    canSelect?: boolean;
    orderState?: string;
    version?: number;
    onSaved?: (selection: StoredSelection) => void;
    onReload?: () => void;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const select = overrides.select ?? (vi.fn(async () => STORED) as unknown as HarnessSelector);
  render(
    createElement(HarnessPicker, {
      workOrderId: "wo-1",
      version: overrides.version ?? 2,
      ...(overrides.orderState === undefined ? {} : { orderState: overrides.orderState }),
      instances: overrides.instances ?? [READY, DISABLED, UNHEALTHY, NO_MODEL],
      selection: overrides.selection === undefined ? null : overrides.selection,
      select,
      canSelect: overrides.canSelect ?? true,
      ...(overrides.onSaved === undefined ? {} : { onSaved: overrides.onSaved }),
      ...(overrides.onReload === undefined ? {} : { onReload: overrides.onReload }),
      queryClient,
    }),
    { wrapper },
  );
  return { queryClient, select };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RP-U14 availability is stated, not implied", () => {
  it("separates disabled, unhealthy and model-less instances", () => {
    expect(instanceAvailability(READY)).toEqual({ selectable: true, reason: null });

    const disabled = instanceAvailability(DISABLED);
    expect(disabled.selectable).toBe(false);
    expect(disabled.reason).toMatch(/已停用/);

    const unhealthy = instanceAvailability(UNHEALTHY);
    expect(unhealthy.selectable).toBe(false);
    expect(unhealthy.reason).toMatch(/不可用/);
    // The reason code is spelled out, not just echoed.
    expect(unhealthy.reason).toMatch(/运行时未安装/);
    expect(unhealthy.reason).toContain("INSTALL_MISSING");

    const bare = instanceAvailability(NO_MODEL);
    expect(bare.selectable).toBe(false);
    expect(bare.reason).toMatch(/没有配置默认模型/);
  });

  it("treats an unknown or degraded probe as not dispatchable", () => {
    expect(instanceAvailability(instance({ health: { status: "unknown" } })).reason).toMatch(/尚未探测/);
    expect(
      instanceAvailability(instance({ health: { status: "degraded", reasonCode: "PROBE_STALE" } })).reason,
    ).toMatch(/探测结果过期/);
  });

  it("falls back to the frozen default when no catalog is listed", () => {
    expect(modelsFor(instance({ models: [] }))).toEqual(["gpt-6.2-sol"]);
    expect(modelsFor(instance({ models: ["a", "b"], model: "a" }))).toEqual(["a", "b"]);
    expect(modelsFor(NO_MODEL)).toEqual([]);
  });

  it("starts from the current selection when it is still usable", () => {
    // Same instance: the model that was actually stored wins over the default.
    const same = instance({ models: ["gpt-6.2-luna", "gpt-6.2-sol"], model: "gpt-6.2-luna" });
    expect(initialModel(same, STORED)).toBe("gpt-6.2-sol");
    // A stored model the instance no longer lists falls back to the default.
    expect(initialModel(same, { ...STORED, model: "gone" })).toBe("gpt-6.2-luna");
    // A different instance starts from its own default, never the other's model.
    const other = instance({ id: "inst-9", model: "gpt-6.2-luna", models: ["gpt-6.2-luna", "gpt-6.2-sol"] });
    expect(initialModel(other, STORED)).toBe("gpt-6.2-luna");
    expect(defaultDraft([READY, DISABLED], STORED)).toEqual({
      instanceId: "inst-1",
      model: "gpt-6.2-sol",
      reason: "",
    });
  });

  it("picks the first usable instance when there is no selection", () => {
    expect(defaultDraft([DISABLED, UNHEALTHY, READY], null)).toMatchObject({ instanceId: "inst-1" });
    expect(defaultDraft([DISABLED, NO_MODEL], null)).toEqual({ instanceId: "", model: "", reason: "" });
  });

  it("reports capacity without pretending to enforce it", () => {
    expect(capacityLabel(instance({ inUse: 2, concurrency: 2 }))).toBe("并发 2/2");
    // A full instance whose health is still `ready` stays selectable: the
    // dispatcher's lease is the authority, not this drawer.
    expect(instanceAvailability(instance({ inUse: 2, concurrency: 2 })).selectable).toBe(true);
  });

  it("knows which order states freeze the choice", () => {
    for (const state of FROZEN_ORDER_STATES) expect(isFrozenState(state)).toBe(true);
    expect(isFrozenState("ready")).toBe(false);
    expect(isFrozenState(undefined)).toBe(false);
  });

  it("validates the draft against the chosen instance's catalog", () => {
    expect(validateDraft({ instanceId: "", model: "", reason: "" }, [READY])).toMatchObject({ instanceId: expect.any(String) });
    expect(validateDraft({ instanceId: "inst-1", model: "gpt-6.2-sol", reason: "" }, [READY]).instanceId).toBeNull();
    expect(validateDraft({ instanceId: "inst-1", model: "nope", reason: "" }, [READY]).model).toMatch(/不是该实例可运行的模型/);
    expect(validateDraft({ instanceId: "inst-2", model: "x", reason: "" }, [DISABLED]).instanceId).toMatch(/已停用/);
  });
});

describe("RP-U14 what the drawer shows", () => {
  it("renders each unusable instance with its own sentence", () => {
    renderPicker();
    expect(screen.getByTestId("harness-blocked-inst-2").textContent).toMatch(/已停用/);
    expect(screen.getByTestId("harness-blocked-inst-3").textContent).toMatch(/运行时未安装/);
    expect(screen.getByTestId("harness-blocked-inst-4").textContent).toMatch(/没有配置默认模型/);
    // The usable one has no complaint and is the one that is checked.
    expect(screen.queryByTestId("harness-blocked-inst-1")).toBeNull();
    expect((screen.getByRole("radio", { name: /codex-primary/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("shows health, capacity and capabilities for every row", () => {
    renderPicker();
    expect(screen.getByTestId("harness-health-inst-1").textContent).toMatch(/健康：可派发/);
    expect(screen.getByTestId("harness-health-inst-1").textContent).toMatch(/并发 0\/2/);
    expect(screen.getByTestId("harness-capabilities-inst-1").textContent).toBe("能力：可恢复会话、可中断");
    expect(HEALTH_LABELS.unknown).toBe("尚未探测");
    expect(HEALTH_REASON_LABELS.CONCURRENCY_EXHAUSTED).toBe("并发已满");
    expect(CAPABILITY_LABELS["approval.request"]).toBe("需人工批准");
  });

  it("says nothing is chosen yet, and what that means", () => {
    renderPicker();
    expect(screen.getByTestId("harness-picker-none").textContent).toMatch(/尚未选择执行实例/);
  });

  it("shows the stored selection after a save", async () => {
    const onSaved = vi.fn();
    const { select } = renderPicker({ onSaved });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "保存选择" }));

    await waitFor(() => expect(screen.getByTestId("harness-picker-current")).toBeTruthy());
    expect(screen.getByTestId("harness-picker-current").textContent).toMatch(/codex-primary · 配置版本 4 · 模型 gpt-6.2-sol/);
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({ workOrderId: "wo-1", instanceId: "inst-1", configRevision: 4, model: "gpt-6.2-sol", expectedVersion: 2 }),
    );
    expect(onSaved).toHaveBeenCalledWith(STORED);
  });

  it("explains an empty catalog instead of showing an empty list", () => {
    renderPicker({ instances: [] });
    expect(screen.getByTestId("harness-picker-empty").textContent).toMatch(/还没有登记任何执行实例/);
  });

  it("says so when every instance is unusable", () => {
    renderPicker({ instances: [DISABLED, UNHEALTHY] });
    expect(screen.getByTestId("harness-picker-unusable").textContent).toMatch(/所有实例当前都不能派工/);
  });

  it("offers no controls to a reader", () => {
    renderPicker({ canSelect: false });
    expect(screen.queryByRole("button", { name: "保存选择" })).toBeNull();
    expect(screen.getByTestId("harness-picker-meta").textContent).toMatch(/只读/);
    expect((screen.getByRole("radio", { name: /codex-primary/ }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe("RP-U14 frozen orders", () => {
  it("refuses to re-point a queued order and says why", () => {
    renderPicker({ orderState: "queued" });
    expect(screen.getByTestId("harness-picker-frozen").textContent).toMatch(/不能更改执行实例/);
    expect(screen.queryByRole("button", { name: "保存选择" })).toBeNull();
    expect((screen.getByRole("radio", { name: /codex-primary/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("stays editable while the order is still ready", () => {
    renderPicker({ orderState: "ready" });
    expect(screen.queryByTestId("harness-picker-frozen")).toBeNull();
    expect(screen.getByRole("button", { name: "保存选择" })).toBeTruthy();
  });
});

describe("RP-U14 failures", () => {
  it("turns a CONFLICT into the instance's reason instead of a generic error", async () => {
    const select = vi.fn(async () => {
      throw new ApiRequestError({
        code: "CONFLICT",
        message: "执行实例当前不可派发",
        status: 409,
        kind: "conflict",
        retryable: false,
        details: { instanceId: "inst-1", reasonCode: "CONCURRENCY_EXHAUSTED" },
      });
    }) as unknown as HarnessSelector;
    renderPicker({ select });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "保存选择" }));

    await waitFor(() => {
      expect(screen.getByTestId("harness-picker-failure").textContent).toMatch(/并发已满/);
    });
    expect(screen.getByTestId("harness-picker-error-instanceId")).toBeTruthy();
    // Nothing was stored, so the "current" line must not appear.
    expect(screen.queryByTestId("harness-picker-current")).toBeNull();
  });

  it("stops on a stale version, keeps the pick, and offers a reload", async () => {
    const select = vi.fn(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        message: "实例配置已更新",
        status: 409,
        kind: "conflict",
        retryable: false,
      });
    }) as unknown as HarnessSelector;
    const onReload = vi.fn();
    renderPicker({ select, onReload });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /codex-primary/ }));
    await user.click(screen.getByRole("button", { name: "保存选择" }));

    await waitFor(() => expect(screen.getByTestId("harness-picker-failure").textContent).toMatch(/配置已更新/));
    expect((screen.getByRole("radio", { name: /codex-primary/ }) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "重新载入" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("classifies an unknown failure without inventing a field", () => {
    expect(classifyPickerFailure(new Error("boom"))).toEqual({
      stale: false,
      field: null,
      message: "保存失败，请稍后重试。",
      unavailable: false,
    });
    expect(NO_PICKER_ERRORS).toEqual({ instanceId: null, model: null });
    expect(hasPickerErrors(NO_PICKER_ERRORS)).toBe(false);
  });

  it("sends the reason only when the operator wrote one", async () => {
    const { select } = renderPicker();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "保存选择" }));
    await waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    expect((select as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0]).not.toHaveProperty("reason");

    const second = renderPicker();
    const user2 = userEvent.setup();
    await user2.type(screen.getAllByLabelText(/改派理由/)[1] as HTMLElement, "实例维护");
    await user2.click(screen.getAllByRole("button", { name: "保存选择" })[1] as HTMLElement);
    await waitFor(() => expect(second.select).toHaveBeenCalledTimes(1));
    expect((second.select as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0]).toMatchObject({
      reason: "实例维护",
    });
  });

  it("exposes a route definition", () => {
    const route = createHarnessPickerRoute({
      workOrderId: "wo-1",
      version: 1,
      instances: [READY],
      select: vi.fn() as unknown as HarnessSelector,
      canSelect: true,
    });
    expect(route.path).toBe("/work-orders/:workOrderId/harness");
    expect(route.label).toBe("执行实例");
  });
});
