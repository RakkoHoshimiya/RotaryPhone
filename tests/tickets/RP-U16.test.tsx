// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";

import {
  FEATURE_PHASES,
  FEATURE_PHASE_LABELS,
  ITEM_STAGES,
  SCHEDULE_CARD_QUERY_KEY,
  STAGE_LABELS,
  buildRow,
  cardNotices,
  classifyCardFailure,
  createScheduleCardLoader,
  describeCard,
  formatPercent,
  missingPercentReason,
  normalizeFeatureSchedule,
  orderHref,
  phaseLabel,
  rowReason,
  stageLabel,
  stageSummary,
  weightLine,
  FeatureScheduleCard,
  FeatureScheduleCardLive,
  type CardProgress,
  type FeatureSchedulePayload,
} from "@rotaryphone/web/features/schedule-card";
import type { ScheduleEntry } from "@rotaryphone/web/scheduling/schedule-page";
import { ApiRequestError, DEFAULT_BASE_PREFIX } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/* ---------------------------------------------------------------- fixtures */

function progress(overrides: Partial<CardProgress> = {}): CardProgress {
  return {
    doneWeight: 2,
    totalWeight: 8,
    requiredCount: 3,
    finishedCount: 1,
    phase: "in_progress",
    percent: 25,
    hasBaseline: true,
    excluded: [],
    stages: { pending: 1, active: 1, waiting: 1, review: 0, blocked: 0, done: 1, canceled: 0 },
    ...overrides,
  };
}

function placement(overrides: Record<string, unknown> = {}) {
  return {
    startsAt: "2026-12-01T01:00:00.000Z",
    endsAt: "2026-12-01T10:00:00.000Z",
    startLocalDate: "2026-12-01",
    reason: "scheduled" as const,
    placedHours: 8,
    resource: { kind: "human", id: "alice" },
    ...overrides,
  };
}

function entry(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
  return {
    workOrderId: "wo-1",
    number: 1,
    key: "WO-001",
    state: "ready",
    mode: "agent",
    featureId: "feat-1",
    baseline: {
      ...placement(),
      plannedStart: null,
      estimateHours: 4,
      weight: 4,
    },
    forecast: { ...placement(), conflictWith: null },
    actual: { startedAt: null, endedAt: null, source: "none", startEventSeq: null },
    deviation: { deltaHours: 0, deltaDays: 0, late: false },
    blockedBy: [],
    blockingIds: [],
    ...overrides,
  };
}

function payload(overrides: Partial<FeatureSchedulePayload> = {}): FeatureSchedulePayload {
  return {
    projectId: "proj-1",
    featureId: "feat-1",
    timeZone: "Asia/Shanghai",
    baseline: {
      id: "base-1",
      scheduleVersion: 7,
      publishedAt: "2026-11-30T00:00:00.000Z",
      reason: "initial",
      weightsHash: "a".repeat(64),
    },
    forecastId: "fc-1",
    forecastInputVersion: 3,
    progress: progress(),
    entries: [entry()],
    unscheduledIds: [],
    missingEstimateIds: [],
    eventWatermark: "12",
    ...overrides,
  };
}

/* --------------------------------------------------------------- vocabulary */

describe("the card speaks the projector's vocabulary", () => {
  it("lists the five phases in domain order", () => {
    expect([...FEATURE_PHASES]).toEqual(["not_started", "in_progress", "in_review", "blocked", "complete"]);
  });

  it("lists the seven stages in domain order", () => {
    expect([...ITEM_STAGES]).toEqual(["pending", "active", "waiting", "review", "blocked", "done", "canceled"]);
  });

  it("labels every phase", () => {
    for (const phase of FEATURE_PHASES) {
      expect(FEATURE_PHASE_LABELS[phase]).toBeTruthy();
      expect(phaseLabel(phase)).toBe(FEATURE_PHASE_LABELS[phase]);
    }
  });

  it("labels every stage", () => {
    for (const stage of ITEM_STAGES) {
      expect(STAGE_LABELS[stage]).toBeTruthy();
      expect(stageLabel(stage)).toBe(STAGE_LABELS[stage]);
    }
  });

  it("falls back to the raw value for an unknown phase or stage", () => {
    expect(phaseLabel("mystery" as never)).toBe("mystery");
    expect(stageLabel("mystery")).toBe("mystery");
  });

  it("keeps a stable query key", () => {
    expect([...SCHEDULE_CARD_QUERY_KEY]).toEqual(["features", "schedule"]);
  });
});

/* --------------------------------------------------------------- percentages */

describe("a percentage is only printed when there is a denominator", () => {
  it("renders 4/16 as 25%", () => {
    const view = payload({
      progress: progress({ doneWeight: 4, totalWeight: 16, requiredCount: 16, finishedCount: 4, percent: 25 }),
    });
    expect(describeCard(view).percentText).toBe("25%");
  });

  it("drops trailing zeros without losing precision", () => {
    expect(formatPercent(25)).toBe("25%");
    expect(formatPercent(33.3333)).toBe("33.33%");
    expect(formatPercent(0.5)).toBe("0.5%");
    expect(formatPercent(100)).toBe("100%");
  });

  it("has no percentage for a null value", () => {
    expect(formatPercent(null)).toBeNull();
    expect(formatPercent(Number.NaN)).toBeNull();
  });

  it("says why a feature has no baseline when nothing is required", () => {
    const p = progress({ hasBaseline: false, percent: null, requiredCount: 0, totalWeight: 0 });
    expect(missingPercentReason(p)).toContain("没有已发布的必选工单");
  });

  it("says why a feature has no baseline when weights are all uncountable", () => {
    const p = progress({ hasBaseline: false, percent: null, requiredCount: 3, totalWeight: 0 });
    expect(missingPercentReason(p)).toContain("没有可计入的权重");
  });

  it("says nothing when a percentage exists", () => {
    expect(missingPercentReason(progress())).toBeNull();
  });

  it("still shows the counts when there is no percentage", () => {
    const view = payload({
      progress: progress({ hasBaseline: false, percent: null, requiredCount: 0, finishedCount: 0 }),
    });
    const card = describeCard(view);
    expect(card.percentText).toBeNull();
    expect(card.emptyReason).not.toBeNull();
    expect(card.countsText).toBe("0 / 0");
  });

  it("treats a claimed baseline with a zero denominator as having none", () => {
    const normalised = normalizeFeatureSchedule({
      progress: {
        hasBaseline: true,
        requiredCount: 0,
        totalWeight: 0,
        doneWeight: 0,
        finishedCount: 0,
        phase: "not_started",
        percent: 0,
        stages: {},
        excluded: [],
      },
    });
    expect(normalised.progress.hasBaseline).toBe(false);
  });
});

/* ------------------------------------------------------------- weights/stage */

describe("weights and stages stay separate facts", () => {
  it("prints the frozen weights", () => {
    expect(weightLine(progress({ doneWeight: 4, totalWeight: 16 }))).toBe("已完成权重 4 / 总权重 16");
  });

  it("rounds weights to two places", () => {
    expect(weightLine(progress({ doneWeight: 1.234, totalWeight: 3.336 }))).toBe("已完成权重 1.23 / 总权重 3.34");
  });

  it("summarises only the open stages", () => {
    const text = stageSummary({ pending: 2, active: 1, waiting: 0, review: 3, blocked: 0, done: 9, canceled: 4 });
    expect(text).toBe("2 待开始、1 运行中、3 待评审");
  });

  it("has no stage line when nothing is open", () => {
    expect(stageSummary({ pending: 0, active: 0, waiting: 0, review: 0, blocked: 0, done: 3, canceled: 1 })).toBeNull();
  });

  it("shows the phase independently of the percentage", () => {
    const view = payload({ progress: progress({ percent: 80, phase: "blocked" }) });
    const card = describeCard(view);
    expect(card.percentText).toBe("80%");
    expect(card.phaseText).toBe("受阻");
    expect(card.phase).toBe("blocked");
  });
});

/* ------------------------------------------------------------ blocked + date */

describe("a blocked order can still have a forecast date", () => {
  it("keeps both the date and the reason on one row", () => {
    const blocked = entry({
      state: "blocked",
      forecast: { ...placement({ startsAt: "2026-12-05T01:00:00.000Z", startLocalDate: "2026-12-05" }), conflictWith: null },
      blockedBy: [{ workOrderId: "wo-0", number: 9, key: "WO-009", state: "running" }],
    });
    const row = buildRow(blocked, "Asia/Shanghai");
    expect(row.forecastDate).toBe("2026-12-05");
    expect(row.reason).toBeNull();
    expect(row.unplaced).toBe(false);
    expect(row.state).toBe("blocked");
  });

  it("explains an unplaced row instead of printing a date", () => {
    const unplaced = entry({
      forecast: { ...placement({ startsAt: null, endsAt: null, startLocalDate: null, reason: "dependency_not_done" }), conflictWith: null },
      deviation: null,
      blockedBy: [{ workOrderId: "wo-0", number: 9, key: "WO-009", state: "running" }],
    });
    const row = buildRow(unplaced, "Asia/Shanghai");
    expect(row.unplaced).toBe(true);
    expect(row.forecastDate).toBeNull();
    expect(row.reason).toContain("未能排期");
    expect(row.reason).toContain("WO-009");
    expect(row.deviation).toBe("未排期");
  });

  it("names only the reason when no upstream order is recorded", () => {
    const unplaced = entry({
      forecast: { ...placement({ startsAt: null, endsAt: null, startLocalDate: null, reason: "no_capacity" }), conflictWith: null },
      deviation: null,
    });
    expect(rowReason(unplaced)).toBe("未能排期：容量不足");
  });

  it("says a row without a forecast still shows the baseline", () => {
    const noForecast = entry({ forecast: null, deviation: null });
    expect(rowReason(noForecast)).toBe("当前没有预计，显示的是已发布基线。");
  });

  it("says nothing when the row is where the plan put it", () => {
    expect(rowReason(entry())).toBeNull();
  });

  it("renders the actual start through the project zone", () => {
    const started = entry({ actual: { startedAt: "2026-12-01T01:00:00.000Z", endedAt: null, source: "events", startEventSeq: "4" } });
    expect(buildRow(started, "Asia/Shanghai").actualDate).toContain("2026-12-01");
  });
});

/* -------------------------------------------------------------------- links */

describe("every row points back at its work order", () => {
  it("builds the order path", () => {
    expect(orderHref("wo-1")).toBe("/work-orders/wo-1");
  });

  it("escapes ids in the path", () => {
    expect(orderHref("wo 1/2")).toBe("/work-orders/wo%201%2F2");
  });

  it("carries the href onto the row", () => {
    expect(buildRow(entry(), "UTC").href).toBe("/work-orders/wo-1");
  });
});

/* ------------------------------------------------------------------ notices */

describe("the card explains its own state", () => {
  it("says when there is no baseline", () => {
    expect(cardNotices(payload({ baseline: null })).join(" ")).toContain("还没有发布过的排期基线");
  });

  it("says when there is no forecast", () => {
    expect(cardNotices(payload({ forecastId: null })).join(" ")).toContain("还没有发布过当前预计");
  });

  it("counts orders missing an estimate", () => {
    expect(cardNotices(payload({ missingEstimateIds: ["a", "b"] })).join(" ")).toContain("2 张必选工单缺少估算");
  });

  it("counts unplaced orders", () => {
    const unplaced = entry({
      forecast: { ...placement({ startsAt: null, endsAt: null, startLocalDate: null, reason: "no_capacity" }), conflictWith: null },
      deviation: null,
    });
    const notices = cardNotices(payload({ entries: [unplaced, entry()] }));
    expect(notices.join(" ")).toContain("1 张工单排不进去");
  });

  it("stays silent on a healthy card", () => {
    expect(cardNotices(payload())).toEqual([]);
  });

  it("prints the plan version", () => {
    expect(describeCard(payload()).planText).toBe("计划版本 7");
    expect(describeCard(payload({ baseline: null })).planText).toBeNull();
  });
});

/* -------------------------------------------------------------- normalising */

describe("normalising tolerates what the wire actually sends", () => {
  it("keeps a well-formed payload", () => {
    const view = normalizeFeatureSchedule({
      projectId: "proj-1",
      featureId: "feat-1",
      timeZone: "Asia/Shanghai",
      baseline: { id: "b", scheduleVersion: 3, publishedAt: "2026-11-30T00:00:00.000Z", reason: "r", weightsHash: "a".repeat(64) },
      forecastId: null,
      forecastInputVersion: null,
      progress: progress(),
      entries: [entry()],
      unscheduledIds: [],
      missingEstimateIds: [],
      eventWatermark: "7",
    });
    expect(view.timeZone).toBe("Asia/Shanghai");
    expect(view.entries).toHaveLength(1);
    expect(view.progress.percent).toBe(25);
  });

  it("defaults the zone rather than guessing", () => {
    expect(normalizeFeatureSchedule({}).timeZone).toBe("UTC");
  });

  it("drops entries with no id", () => {
    const view = normalizeFeatureSchedule({ entries: [{ number: 1 }, entry()] });
    expect(view.entries).toHaveLength(1);
  });

  it("ignores non-array entry lists", () => {
    expect(normalizeFeatureSchedule({ entries: "oops" }).entries).toEqual([]);
  });

  it("survives a missing progress block", () => {
    const view = normalizeFeatureSchedule({});
    expect(view.progress.requiredCount).toBe(0);
    expect(view.progress.hasBaseline).toBe(false);
    expect(view.progress.phase).toBe("not_started");
  });

  it("keeps only numeric stage counts", () => {
    const view = normalizeFeatureSchedule({ progress: { stages: { pending: 2, active: "two", review: null } } });
    expect(view.progress.stages).toEqual({ pending: 2 });
  });

  it("drops excluded rows without an id", () => {
    const view = normalizeFeatureSchedule({
      progress: { excluded: [{ workOrderId: "wo-1", reason: "uncountable" }, { reason: "unweighted" }] },
    });
    expect(view.progress.excluded).toHaveLength(1);
  });

  it("keeps an unknown phase out of the model", () => {
    const view = normalizeFeatureSchedule({ progress: { phase: "sideways" } });
    expect(view.progress.phase).toBe("not_started");
  });

  it("reads placements without inventing dates", () => {
    const view = normalizeFeatureSchedule({
      entries: [{ workOrderId: "wo-1", forecast: { startsAt: null, startLocalDate: null, reason: "no_capacity" } }],
    });
    expect(view.entries[0]?.forecast?.startsAt).toBeNull();
    expect(view.entries[0]?.baseline).toBeNull();
  });
});

/* ------------------------------------------------------------------ loading */

function shape(response: { ok?: boolean; status?: number; json?: () => Promise<unknown> }) {
  return {
    ok: response.ok ?? true,
    status: response.status ?? 200,
    json: response.json ?? (async () => ({})),
  } as unknown as Response;
}

describe("the loader asks for one feature's slice", () => {
  it("uses the default prefix and both ids", async () => {
    const calls: string[] = [];
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async (input) => {
        calls.push(input);
        return shape({ json: async () => payload() });
      },
    });
    await loader();
    expect(calls[0]).toBe(`${DEFAULT_BASE_PREFIX}/projects/proj-1/features/feat-1/schedule`);
  });

  it("sends the bearer token when one is available", async () => {
    let seen: RequestInit | null = null;
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      getAccessToken: () => "tok-1",
      fetch: async (_input, init) => {
        seen = init;
        return shape({ json: async () => payload() });
      },
    });
    await loader();
    expect((seen as unknown as RequestInit).headers).toMatchObject({ authorization: "Bearer tok-1" });
  });

  it("respects an explicit base prefix", async () => {
    const calls: string[] = [];
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      basePrefix: "/custom/",
      fetch: async (input) => {
        calls.push(input);
        return shape({ json: async () => payload() });
      },
    });
    await loader();
    expect(calls[0]).toContain("/custom/projects/");
    expect(calls[0]).not.toContain("//projects");
  });

  it("turns an HTTP failure into a typed error", async () => {
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async () =>
        shape({
          ok: false,
          status: 403,
          json: async () => ({ code: "FORBIDDEN", message: "当前项目角色无权执行该操作" }),
        }),
    });
    await expect(loader()).rejects.toMatchObject({ code: "FORBIDDEN", status: 403, kind: "forbidden" });
  });

  it("marks a 5xx as retryable", async () => {
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async () => shape({ ok: false, status: 503, json: async () => ({ code: "INTERNAL" }) }),
    });
    await expect(loader()).rejects.toMatchObject({ retryable: true });
  });

  it("does not mark a 404 as retryable", async () => {
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async () => shape({ ok: false, status: 404, json: async () => ({ code: "NOT_FOUND" }) }),
    });
    await expect(loader()).rejects.toMatchObject({ retryable: false, kind: "not-found" });
  });

  it("reports a network failure as such", async () => {
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async () => {
        throw new Error("offline");
      },
    });
    await expect(loader()).rejects.toMatchObject({ code: "NETWORK", retryable: true });
  });

  it("reports an unparseable body", async () => {
    const loader = createScheduleCardLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: async () =>
        shape({
          json: async () => {
            throw new Error("bad json");
          },
        }),
    });
    await expect(loader()).rejects.toMatchObject({ code: "UNPARSEABLE_RESPONSE" });
  });
});

describe("classifying failures", () => {
  it("keeps the api message and kind", () => {
    const failure = classifyCardFailure(
      new ApiRequestError({ code: "NOT_FOUND", status: 404, kind: "not-found", message: "功能不存在", retryable: false }),
    );
    expect(failure.message).toContain("目标不存在");
    expect(failure.kind).toBe("not-found");
    expect(failure.retryable).toBe(false);
  });

  it("falls back for something that is not an api error", () => {
    expect(classifyCardFailure(new Error("boom"))).toMatchObject({ kind: "unknown", retryable: true });
  });
});

/* ----------------------------------------------------------------- the view */

describe("the rendered card", () => {
  function show(view: FeatureSchedulePayload) {
    return render(createElement(MemoryRouter, null, createElement(FeatureScheduleCard, { view })));
  }

  it("shows the percentage, the counts and the phase in separate slots", () => {
    show(payload());
    expect(screen.getByTestId("schedule-card-percent")).toHaveTextContent("25%");
    expect(screen.getByTestId("schedule-card-counts")).toHaveTextContent("1 / 3");
    expect(screen.getByTestId("schedule-card-phase")).toHaveTextContent("进行中");
  });

  it("shows the reason instead of a percentage when there is no baseline", () => {
    show(payload({ progress: progress({ hasBaseline: false, percent: null, requiredCount: 0 }) }));
    expect(screen.queryByTestId("schedule-card-percent")).toBeNull();
    expect(screen.getByTestId("schedule-card-empty")).toHaveTextContent("没有已发布的必选工单");
  });

  it("links every row to its work order", () => {
    show(payload());
    const link = screen.getByRole("link", { name: "WO-001" });
    expect(link).toHaveAttribute("href", "/work-orders/wo-1");
  });

  it("prints 未排期 for an unplaced row", () => {
    const unplaced = entry({
      forecast: { ...placement({ startsAt: null, endsAt: null, startLocalDate: null, reason: "no_capacity" }), conflictWith: null },
      deviation: null,
    });
    show(payload({ entries: [unplaced] }));
    expect(screen.getByTestId("schedule-card-row-1")).toHaveTextContent("未排期");
  });

  it("lists the notices", () => {
    show(payload({ baseline: null, missingEstimateIds: ["a"] }));
    expect(screen.getByTestId("schedule-card-notices")).toHaveTextContent("还没有发布过的排期基线");
  });

  it("says so when there are no rows", () => {
    show(payload({ entries: [] }));
    expect(screen.getByTestId("schedule-card-rows-empty")).toHaveTextContent("还没有计入计划的工单");
  });

  it("shows the project zone", () => {
    show(payload());
    expect(screen.getByTestId("schedule-card-zone")).toHaveTextContent("Asia/Shanghai");
  });
});

describe("the connected card", () => {
  function withProviders(element: ReturnType<typeof createElement>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, element)));
  }

  it("reads once and renders the card", async () => {
    const read = vi.fn(async () => payload());
    withProviders(createElement(FeatureScheduleCardLive, { projectId: "proj-1", featureId: "feat-1", loader: read }));
    await waitFor(() => expect(screen.getByTestId("schedule-card")).toBeInTheDocument());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shows a loading state first", () => {
    const read = vi.fn(() => new Promise<FeatureSchedulePayload>(() => {}));
    withProviders(createElement(FeatureScheduleCardLive, { projectId: "proj-1", featureId: "feat-1", loader: read }));
    expect(screen.getByTestId("schedule-card-loading")).toBeInTheDocument();
  });

  it("surfaces a failure with a retry", async () => {
    const read = vi.fn(async () => {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务内部错误",
        retryable: true,
      });
    });
    withProviders(createElement(FeatureScheduleCardLive, { projectId: "proj-1", featureId: "feat-1", loader: read }));
    await waitFor(() => expect(screen.getByTestId("schedule-card-error")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
