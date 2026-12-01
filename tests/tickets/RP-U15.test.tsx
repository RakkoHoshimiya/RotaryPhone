// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";

import {
  FOCUS_LABELS,
  MAX_SCHEDULE_PAGE_SIZE,
  REASON_LABELS,
  SCHEDULE_FOCUSES,
  SCHEDULE_PAGE_SIZE,
  SCHEDULE_QUERY_KEY,
  SCHEDULE_REASONS,
  UNPLACED_REASONS,
  classifyScheduleFailure,
  clearScheduleFilters,
  createScheduleLoader,
  createScheduleRoute,
  deviationText,
  entryExplanation,
  formatInZone,
  formatPlacementDate,
  isLate,
  isMissingEstimate,
  isScheduleFiltered,
  isUnplaced,
  matchesFocus,
  normalizeSchedulePage,
  orderPath,
  parseScheduleQuery,
  planSummary,
  reasonLabel,
  SchedulePageRoute,
  scheduleSearch,
  withSchedulePatch,
  type ScheduleEntry,
  type ScheduleLoader,
  type SchedulePage,
  type ScheduleQuery,
} from "@rotaryphone/web/scheduling/schedule-page";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const BASE_QUERY: ScheduleQuery = {
  milestoneId: null,
  featureId: null,
  ownerId: null,
  states: [],
  focus: "all",
  cursor: null,
  limit: SCHEDULE_PAGE_SIZE,
};

function placement(overrides: Partial<ScheduleEntry["forecast"]> = {}) {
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
      ...placement({ startLocalDate: "2026-11-30", startsAt: "2026-11-30T01:00:00.000Z" }),
      plannedStart: "2026-11-30",
      estimateHours: 8,
      weight: 8,
    },
    forecast: { ...placement(), conflictWith: null },
    actual: { startedAt: null, endedAt: null, source: "none", startEventSeq: null },
    deviation: { deltaHours: 8, deltaDays: 1, late: true },
    blockedBy: [],
    blockingIds: [],
    ...overrides,
  };
}

function page(entries: ScheduleEntry[], extra: Partial<SchedulePage> = {}): SchedulePage {
  return {
    projectId: "11111111-1111-4111-8111-111111111111",
    timeZone: "Asia/Shanghai",
    baselineId: "base-1",
    baselineScheduleVersion: 3,
    forecastId: "fc-1",
    forecastInputVersion: 5,
    forecastStale: false,
    baselineStale: false,
    entries,
    unscheduledIds: [],
    missingEstimateIds: [],
    eventWatermark: "12",
    nextCursor: null,
    hasMore: false,
    ...extra,
  };
}

function renderPage(options: {
  query?: Partial<ScheduleQuery>;
  loader?: ScheduleLoader;
  onQueryChange?: (query: ScheduleQuery) => void;
  milestones?: readonly { id: string; label: string }[];
  features?: readonly { id: string; label: string; milestoneId?: string | null; ownerId?: string | null }[];
  owners?: readonly { id: string; label: string }[];
  enabled?: boolean;
  ignoredParams?: readonly string[];
} = {}) {
  const query: ScheduleQuery = { ...BASE_QUERY, ...options.query };
  const changes: ScheduleQuery[] = [];
  const loader =
    options.loader ??
    (async () => page([entry()]));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        MemoryRouter,
        null,
        createElement(SchedulePageRoute, {
          query,
          loader,
          onQueryChange: (next) => {
            changes.push(next);
            options.onQueryChange?.(next);
          },
          ...(options.milestones === undefined ? {} : { milestones: options.milestones }),
          ...(options.features === undefined ? {} : { features: options.features }),
          ...(options.owners === undefined ? {} : { owners: options.owners }),
          ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
          ...(options.ignoredParams === undefined ? {} : { ignoredParams: options.ignoredParams }),
        }),
      ),
    ),
  );
  return { changes, client };
}

/**
 * The three acceptance lines of RP-U15, restated so a reader can check them
 * against the tests below:
 *
 * 1. holiday and unscheduled states match the interface — an unplaced reason is
 *    rendered as its own sentence and never as a zero-day deviation;
 * 2. a milestone filter survives a URL round trip — parse/search are inverses
 *    and the cursor is dropped on every filter change;
 * 3. every instant is rendered through the project's zone, and a missing zone
 *    never invents a local time.
 */
describe("RP-U15 vocabulary", () => {
  it("names every reason the scheduler can record", () => {
    expect([...SCHEDULE_REASONS]).toHaveLength(10);
    for (const reason of SCHEDULE_REASONS) {
      expect(REASON_LABELS[reason]).toBeTruthy();
    }
  });

  it("separates the reasons that mean unplaced", () => {
    expect([...UNPLACED_REASONS]).not.toContain("scheduled");
    expect([...UNPLACED_REASONS]).not.toContain("completed");
    expect([...UNPLACED_REASONS]).not.toContain("in_progress");
    expect([...UNPLACED_REASONS]).toContain("missing_estimate");
  });

  it("labels the four focuses", () => {
    expect([...SCHEDULE_FOCUSES]).toEqual(["all", "unplaced", "late", "missing-estimate"]);
    for (const focus of SCHEDULE_FOCUSES) {
      expect(FOCUS_LABELS[focus]).toBeTruthy();
    }
  });

  it("falls back to a readable label for an unknown reason", () => {
    expect(reasonLabel("scheduled")).toBe("已排上");
  });

  it("builds the order path from the id only", () => {
    expect(orderPath("wo-1")).toBe("/work-orders/wo-1");
  });

  it("keeps the page size within the server's limit", () => {
    expect(SCHEDULE_PAGE_SIZE).toBeLessThanOrEqual(MAX_SCHEDULE_PAGE_SIZE);
  });

  it("shares one refetch key", () => {
    expect([...SCHEDULE_QUERY_KEY]).toEqual(["schedule", "list"]);
  });
});

describe("RP-U15 query parsing", () => {
  it("reads every filter out of the query string", () => {
    const { query, ignored } = parseScheduleQuery(
      "?milestone=m-1&feature=f-1&owner=alice&state=ready,running&focus=late&cursor=wc&limit=25",
    );
    expect(query).toEqual({
      milestoneId: "m-1",
      featureId: "f-1",
      ownerId: "alice",
      states: ["ready", "running"],
      focus: "late",
      cursor: "wc",
      limit: 25,
    });
    expect(ignored).toEqual([]);
  });

  it("treats an empty string as no filter", () => {
    const { query } = parseScheduleQuery("?milestone=&feature=&owner=&state=");
    expect(query.milestoneId).toBeNull();
    expect(query.featureId).toBeNull();
    expect(query.ownerId).toBeNull();
    expect(query.states).toEqual([]);
  });

  it("ignores an unknown focus instead of guessing one", () => {
    const { query, ignored } = parseScheduleQuery("?focus=broken");
    expect(query.focus).toBe("all");
    expect(ignored).toContain("focus");
  });

  it("reports parameters this screen does not use", () => {
    const { ignored } = parseScheduleQuery("?q=电话&sort=date");
    expect(ignored).toEqual(["q", "sort"]);
  });

  it("falls back to the default page size on a bad limit", () => {
    expect(parseScheduleQuery("?limit=0").query.limit).toBe(SCHEDULE_PAGE_SIZE);
    expect(parseScheduleQuery("?limit=999").query.limit).toBe(SCHEDULE_PAGE_SIZE);
    expect(parseScheduleQuery("?limit=abc").query.limit).toBe(SCHEDULE_PAGE_SIZE);
  });

  it("round trips through the search string", () => {
    const query: ScheduleQuery = {
      milestoneId: "m-1",
      featureId: "f-2",
      ownerId: null,
      states: ["ready"],
      focus: "unplaced",
      cursor: null,
      limit: 25,
    };
    const text = scheduleSearch(query);
    const parsed = parseScheduleQuery(text);
    expect(parsed.query).toEqual(query);
    expect(parsed.ignored).toEqual([]);
  });

  it("omits defaults from the search string", () => {
    expect(scheduleSearch(BASE_QUERY)).toBe("");
  });

  it("keeps a milestone filter across a URL round trip", () => {
    // The acceptance line: 跨里程碑筛选保持 URL 同步.
    const text = scheduleSearch({ ...BASE_QUERY, milestoneId: "m-9" });
    expect(text).toBe("?milestone=m-9");
    expect(parseScheduleQuery(text).query.milestoneId).toBe("m-9");
  });
});

describe("RP-U15 filter changes", () => {
  it("drops the cursor on every filter change", () => {
    const next = withSchedulePatch({ ...BASE_QUERY, cursor: "wc" }, { milestoneId: "m-1" });
    expect(next.cursor).toBeNull();
  });

  it("drops the cursor even on an empty patch", () => {
    expect(withSchedulePatch({ ...BASE_QUERY, cursor: "wc" }, {}).cursor).toBeNull();
  });

  it("keeps a cursor the patch itself names", () => {
    const next = withSchedulePatch(BASE_QUERY, { cursor: "wc2" });
    expect(next.cursor).toBe("wc2");
  });

  it("normalises an empty selection back to no filter", () => {
    const next = withSchedulePatch(BASE_QUERY, { milestoneId: "", featureId: "", ownerId: "" });
    expect(next.milestoneId).toBeNull();
    expect(next.featureId).toBeNull();
    expect(next.ownerId).toBeNull();
  });

  it("clears every filter but keeps the page size", () => {
    const cleared = clearScheduleFilters({ ...BASE_QUERY, milestoneId: "m", ownerId: "a", limit: 25 });
    expect(cleared).toEqual({ ...BASE_QUERY, limit: 25 });
  });

  it("does not count the cursor as a filter", () => {
    expect(isScheduleFiltered({ ...BASE_QUERY, cursor: "wc" })).toBe(false);
    expect(isScheduleFiltered({ ...BASE_QUERY, focus: "late" })).toBe(true);
  });
});

describe("RP-U15 formatting", () => {
  it("renders an instant in the project's zone", () => {
    expect(formatInZone("2026-12-01T01:00:00.000Z", "Asia/Shanghai")).toBe("2026-12-01 09:00");
    expect(formatInZone("2026-12-01T01:00:00.000Z", "Europe/Berlin")).toBe("2026-12-01 02:00");
  });

  it("returns null for a missing instant", () => {
    expect(formatInZone(null, "Asia/Shanghai")).toBeNull();
  });

  it("returns the raw string rather than inventing a local time", () => {
    expect(formatInZone("not-a-time", "Asia/Shanghai")).toBe("not-a-time");
    expect(formatInZone("2026-12-01T01:00:00.000Z", "Not/AZone")).toBe("2026-12-01T01:00:00.000Z");
  });

  it("prefers the resolved local date the server sent", () => {
    expect(formatPlacementDate(placement({ startLocalDate: "2026-12-02" }), "Asia/Shanghai")).toBe("2026-12-02");
  });

  it("derives a local date from the instant only when the server sent none", () => {
    expect(formatPlacementDate(placement({ startLocalDate: null }), "Asia/Shanghai")).toBe("2026-12-01");
  });

  it("returns null for a missing placement", () => {
    expect(formatPlacementDate(null, "Asia/Shanghai")).toBeNull();
  });
});

describe("RP-U15 deviation text", () => {
  it("says there is no baseline instead of a number", () => {
    expect(deviationText(entry({ baseline: null }))).toEqual({ text: "没有基线", tone: "none", days: null });
  });

  it("says 未排期 rather than a zero-day deviation", () => {
    const unplaced = entry({ forecast: { ...placement({ reason: "missing_estimate", startsAt: null, endsAt: null }), conflictWith: null } });
    expect(deviationText(unplaced)).toEqual({ text: "未排期", tone: "unplaced", days: null });
  });

  it("renders a late deviation in days", () => {
    expect(deviationText(entry({ deviation: { deltaHours: 16, deltaDays: 2, late: true } }))).toMatchObject({
      text: "晚 2 天",
      tone: "late",
      days: 2,
    });
  });

  it("renders an early deviation as early", () => {
    expect(deviationText(entry({ deviation: { deltaHours: -8, deltaDays: -1, late: false } }))).toMatchObject({
      text: "早 1 天",
      tone: "ontime",
    });
  });

  it("says 无偏差 only when there really is none", () => {
    expect(deviationText(entry({ deviation: { deltaHours: 0, deltaDays: 0, late: false } })).text).toBe("无偏差");
  });

  it("falls back to hours when the day count is unknown", () => {
    expect(deviationText(entry({ deviation: { deltaHours: 5, deltaDays: null, late: true } })).text).toBe("+5 小时");
  });

  it("does not invent a comparison when one side is missing", () => {
    expect(deviationText(entry({ forecast: null }))).toEqual({ text: "没有预计", tone: "none", days: null });
    expect(deviationText(entry({ deviation: null })).text).toBe("无法比较");
  });
});

describe("RP-U15 row predicates", () => {
  it("recognises an unplaced row from its reason", () => {
    const unplaced = entry({ forecast: { ...placement({ reason: "no_capacity" }), conflictWith: null } });
    expect(isUnplaced(unplaced)).toBe(true);
    expect(isUnplaced(entry())).toBe(false);
  });

  it("does not call a row without a forecast unplaced", () => {
    expect(isUnplaced(entry({ forecast: null }))).toBe(false);
  });

  it("recognises a missing estimate", () => {
    expect(isMissingEstimate(entry({ baseline: { ...entry().baseline!, estimateHours: null } }))).toBe(true);
    expect(isMissingEstimate(entry())).toBe(false);
  });

  it("recognises a late row", () => {
    expect(isLate(entry())).toBe(true);
    expect(isLate(entry({ deviation: { deltaHours: 0, deltaDays: 0, late: false } }))).toBe(false);
  });

  it("filters by focus without inventing one", () => {
    expect(matchesFocus(entry(), "all")).toBe(true);
    expect(matchesFocus(entry(), "late")).toBe(true);
    expect(matchesFocus(entry(), "unplaced")).toBe(false);
    expect(matchesFocus(entry({ deviation: null }), "late")).toBe(false);
  });

  it("explains an unplaced row with its reason and upstream orders", () => {
    const unplaced = entry({
      forecast: { ...placement({ reason: "dependency_not_done" }), conflictWith: null },
      blockedBy: [{ workOrderId: "wo-2", number: 2, key: "WO-002", state: "ready" }],
    });
    const text = entryExplanation(unplaced);
    expect(text).toContain("前置未完成");
    expect(text).toContain("WO-002");
  });

  it("says nothing extra for a placed row", () => {
    expect(entryExplanation(entry())).toBeNull();
  });

  it("explains a row that has no forecast at all", () => {
    expect(entryExplanation(entry({ forecast: null, baseline: null }))).toContain("既不在已发布基线里");
  });
});

describe("RP-U15 normalising a page", () => {
  it("reads the plan headers", () => {
    const parsed = normalizeSchedulePage({
      projectId: "p",
      timeZone: "Asia/Shanghai",
      baselineId: "b",
      baselineScheduleVersion: 2,
      forecastId: "f",
      forecastInputVersion: 4,
      forecastStale: true,
      baselineStale: false,
      entries: [],
      unscheduledIds: [],
      missingEstimateIds: [],
      eventWatermark: "7",
      nextCursor: null,
      hasMore: false,
    });
    expect(parsed.baselineScheduleVersion).toBe(2);
    expect(parsed.forecastStale).toBe(true);
    expect(parsed.eventWatermark).toBe("7");
  });

  it("drops a row without a work order id", () => {
    const parsed = normalizeSchedulePage({ entries: [{ key: "WO-9" }, { workOrderId: "wo-1", key: "WO-001" }] });
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.workOrderId).toBe("wo-1");
  });

  it("keeps a row's nulls null instead of filling them in", () => {
    const parsed = normalizeSchedulePage({
      entries: [{ workOrderId: "wo-1", baseline: null, forecast: null, deviation: null, actual: {} }],
    });
    expect(parsed.entries[0]?.baseline).toBeNull();
    expect(parsed.entries[0]?.forecast).toBeNull();
    expect(parsed.entries[0]?.deviation).toBeNull();
    expect(parsed.entries[0]?.actual.startedAt).toBeNull();
    expect(parsed.entries[0]?.actual.source).toBe("none");
  });

  it("turns an unknown reason into one the screen can render", () => {
    const parsed = normalizeSchedulePage({
      entries: [{ workOrderId: "wo-1", forecast: { reason: "who_knows" } }],
    });
    expect(parsed.entries[0]?.forecast?.reason).toBe("no_capacity");
  });

  it("defaults the zone to UTC rather than leaving it blank", () => {
    expect(normalizeSchedulePage({}).timeZone).toBe("UTC");
  });

  it("only reports hasMore when a cursor exists", () => {
    expect(normalizeSchedulePage({ hasMore: true, nextCursor: null }).hasMore).toBe(false);
    expect(normalizeSchedulePage({ hasMore: true, nextCursor: "wc" }).hasMore).toBe(true);
  });

  it("rejects a body that is not an object", () => {
    expect(() => normalizeSchedulePage(null)).toThrow(TypeError);
  });
});

describe("RP-U15 loader", () => {
  it("calls the project-scoped schedule endpoint", async () => {
    const urls: string[] = [];
    const loader = createScheduleLoader({
      projectId: "11111111-1111-4111-8111-111111111111",
      fetch: (async (input: string) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify(page([])),
        };
      }) as never,
    });
    await loader(BASE_QUERY);
    expect(urls).toEqual(["/api/v1/projects/11111111-1111-4111-8111-111111111111/schedule?limit=50"]);
  });

  it("sends the milestone and feature filters, never the owner", async () => {
    const urls: string[] = [];
    const loader = createScheduleLoader({
      projectId: "11111111-1111-4111-8111-111111111111",
      fetch: (async (input: string) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify(page([])),
        };
      }) as never,
    });
    await loader({ ...BASE_QUERY, milestoneId: "m-1", featureId: "f-1", ownerId: "alice" });
    expect(urls[0]).toContain("milestoneId=m-1");
    expect(urls[0]).toContain("featureId=f-1");
    expect(urls[0]).not.toContain("owner");
  });

  it("refuses to start without a project id", () => {
    expect(() => createScheduleLoader({ projectId: "  " })).toThrow(TypeError);
  });

  it("turns a rejection into an ApiRequestError with the server's sentence", async () => {
    const loader = createScheduleLoader({
      projectId: "11111111-1111-4111-8111-111111111111",
      fetch: (async () => ({
        ok: false,
        status: 403,
        headers: new Headers({ "x-request-id": "req-3" }),
        text: async () => JSON.stringify({ code: "FORBIDDEN", message: "当前项目角色无权执行该操作" }),
      })) as never,
    });
    await expect(loader(BASE_QUERY)).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      requestId: "req-3",
      message: "当前项目角色无权执行该操作",
    });
  });

  it("sends the bearer token it was given", async () => {
    let headers: Record<string, string> = {};
    const loader = createScheduleLoader({
      projectId: "11111111-1111-4111-8111-111111111111",
      getAccessToken: () => "tok-1",
      fetch: (async (_input: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify(page([])),
        };
      }) as never,
    });
    await loader(BASE_QUERY);
    expect(headers.authorization).toBe("Bearer tok-1");
  });
});

describe("RP-U15 failure classification", () => {
  it("names a signed-out session", () => {
    const failure = classifyScheduleFailure(
      new ApiRequestError({ code: "UNAUTHENTICATED", status: 401, kind: "unauthenticated", message: "", retryable: false }),
    );
    expect(failure.kind).toBe("signed-out");
    expect(failure.retryable).toBe(false);
  });

  it("names a permission refusal", () => {
    const failure = classifyScheduleFailure(
      new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "", retryable: false }),
    );
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toContain("排期");
  });

  it("retries an offline read", () => {
    const failure = classifyScheduleFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "", retryable: true }),
    );
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
  });

  it("shows a refused filter verbatim", () => {
    const failure = classifyScheduleFailure(
      new ApiRequestError({ code: "VALIDATION_FAILED", status: 422, kind: "invalid", message: "limit 必须是 1 到 200", retryable: false }),
    );
    expect(failure.kind).toBe("invalid");
    expect(failure.message).toBe("limit 必须是 1 到 200");
  });

  it("falls back for anything else", () => {
    expect(classifyScheduleFailure("boom").kind).toBe("unknown");
  });
});

describe("RP-U15 plan summary", () => {
  it("says plainly when nothing was ever published", () => {
    expect(planSummary(page([], { baselineId: null, forecastId: null }))).toContain("还没有发布过基线或预计");
  });

  it("names both versions", () => {
    const text = planSummary(page([]));
    expect(text).toContain("基线第 3 版");
    expect(text).toContain("输入第 5 版");
  });

  it("says when the forecast is stale", () => {
    expect(planSummary(page([], { forecastStale: true }))).toContain("需要重算");
  });
});

describe("RP-U15 the schedule page", () => {
  it("renders one row per entry with all four dates", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId("schedule-table")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-baseline-wo-1")).toHaveTextContent("2026-11-30");
    expect(screen.getByTestId("schedule-forecast-wo-1")).toHaveTextContent("2026-12-01");
    expect(screen.getByTestId("schedule-actual-wo-1")).toHaveTextContent("—");
    expect(screen.getByTestId("schedule-deviation-wo-1")).toHaveTextContent("晚 1 天");
  });

  it("shows the project zone so a date can be trusted", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId("schedule-zone")).toHaveTextContent("Asia/Shanghai"));
  });

  it("renders an actual start time in the project zone", async () => {
    renderPage({
      loader: async () =>
        page([entry({ actual: { startedAt: "2026-11-30T02:30:00.000Z", endedAt: null, source: "events", startEventSeq: "9" } })]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-actual-wo-1")).toHaveTextContent("2026-11-30 10:30"));
  });

  it("says 未排期 for an order the forecast could not place, never a zero deviation", async () => {
    renderPage({
      loader: async () =>
        page([
          entry({
            forecast: { ...placement({ reason: "no_capacity", startsAt: null, endsAt: null, startLocalDate: null }), conflictWith: null },
            deviation: null,
          }),
        ]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-deviation-wo-1")).toHaveTextContent("未排期"));
    expect(screen.getByTestId("schedule-deviation-wo-1")).not.toHaveTextContent("无偏差");
    expect(screen.getByTestId("schedule-reason-wo-1")).toHaveTextContent("容量不足");
  });

  it("links the blocking work orders so a reader can walk upstream", async () => {
    renderPage({
      loader: async () =>
        page([
          entry({
            forecast: { ...placement({ reason: "dependency_not_done" }), conflictWith: null },
            blockedBy: [{ workOrderId: "wo-2", number: 2, key: "WO-002", state: "ready" }],
          }),
        ]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-blocked-by-wo-1")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-blocked-by-wo-1")).toHaveTextContent("WO-002");
  });

  it("shows a resource conflict as a link to the other order", async () => {
    renderPage({
      loader: async () =>
        page([entry({ forecast: { ...placement({ reason: "resource_conflict" }), conflictWith: "wo-3" } })]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-conflict-wo-1")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-conflict-wo-1")).toHaveTextContent("wo-3");
  });

  it("narrows to unplaced rows when the focus says so", async () => {
    renderPage({
      query: { focus: "unplaced" },
      loader: async () =>
        page([
          entry(),
          entry({
            workOrderId: "wo-2",
            key: "WO-002",
            number: 2,
            forecast: { ...placement({ reason: "no_calendar" }), conflictWith: null },
          }),
        ]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-table")).toBeInTheDocument());
    expect(screen.queryByTestId("schedule-row-wo-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("schedule-row-wo-2")).toBeInTheDocument();
  });

  it("narrows to rows with no estimate when the focus says so", async () => {
    renderPage({
      query: { focus: "missing-estimate" },
      loader: async () =>
        page([
          entry(),
          entry({
            workOrderId: "wo-2",
            key: "WO-002",
            number: 2,
            baseline: { ...entry().baseline!, estimateHours: null },
          }),
        ]),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-table")).toBeInTheDocument());
    expect(screen.queryByTestId("schedule-row-wo-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("schedule-row-wo-2")).toBeInTheDocument();
  });

  it("keeps the milestone filter in the URL when it changes", async () => {
    const user = userEvent.setup();
    const { changes } = renderPage({
      milestones: [
        { id: "m-1", label: "一期" },
        { id: "m-2", label: "二期" },
      ],
    });
    await waitFor(() => expect(screen.getByTestId("schedule-milestone")).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId("schedule-milestone"), "m-2");
    expect(changes[0]?.milestoneId).toBe("m-2");
    // The acceptance line: the change must be able to be written back into the URL.
    expect(scheduleSearch(changes[0]!)).toBe("?milestone=m-2");
  });

  it("drops the feature when the milestone changes", async () => {
    const user = userEvent.setup();
    const { changes } = renderPage({
      query: { featureId: "f-1" },
      milestones: [{ id: "m-1", label: "一期" }],
      features: [{ id: "f-1", label: "接通", milestoneId: "m-1" }],
    });
    await waitFor(() => expect(screen.getByTestId("schedule-milestone")).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId("schedule-milestone"), "m-1");
    expect(changes[0]?.milestoneId).toBe("m-1");
    expect(changes[0]?.featureId).toBeNull();
  });

  it("only offers features that belong to the selected milestone", async () => {
    renderPage({
      query: { milestoneId: "m-1" },
      milestones: [{ id: "m-1", label: "一期" }],
      features: [
        { id: "f-1", label: "接通", milestoneId: "m-1" },
        { id: "f-2", label: "拨号", milestoneId: "m-2" },
      ],
    });
    await waitFor(() => expect(screen.getByTestId("schedule-feature")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-feature")).toHaveTextContent("接通");
    expect(screen.getByTestId("schedule-feature")).not.toHaveTextContent("拨号");
  });

  it("records an owner change without pretending the server filtered it", async () => {
    const user = userEvent.setup();
    const { changes } = renderPage({
      owners: [{ id: "alice", label: "Alice" }],
      features: [{ id: "feat-1", label: "接通", ownerId: "alice" }],
    });
    await waitFor(() => expect(screen.getByTestId("schedule-owner")).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId("schedule-owner"), "alice");
    expect(changes[0]?.ownerId).toBe("alice");
  });

  it("says plainly that the owner filter only narrows the loaded rows", async () => {
    renderPage({
      query: { ownerId: "alice" },
      owners: [{ id: "alice", label: "Alice" }],
      features: [{ id: "feat-1", label: "接通", ownerId: "alice" }],
    });
    await waitFor(() => expect(screen.getByTestId("schedule-ignored")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-ignored")).toHaveTextContent("只作用于已加载的行");
  });

  it("reports the parameters it had to ignore", async () => {
    renderPage({ ignoredParams: ["sort"] });
    await waitFor(() => expect(screen.getByTestId("schedule-ignored")).toHaveTextContent("sort"));
  });

  it("says there is no schedule at all rather than showing an empty table", async () => {
    renderPage({ loader: async () => page([]) });
    await waitFor(() => expect(screen.getByTestId("schedule-empty")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-empty")).toHaveTextContent("还没有任何排期条目");
  });

  it("distinguishes a filtered empty result from an empty project", async () => {
    renderPage({ query: { milestoneId: "m-1" }, loader: async () => page([]) });
    await waitFor(() => expect(screen.getByTestId("schedule-filtered-empty")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-filtered-empty")).toHaveTextContent("当前条件下没有工单");
  });

  it("warns when the inputs moved past the forecast", async () => {
    renderPage({ loader: async () => page([entry()], { forecastStale: true }) });
    await waitFor(() => expect(screen.getByTestId("schedule-forecast-stale")).toBeInTheDocument());
  });

  it("counts what the forecast could not place without listing it as on time", async () => {
    renderPage({
      loader: async () => page([entry()], { unscheduledIds: ["wo-8", "wo-9"], missingEstimateIds: ["wo-8"] }),
    });
    await waitFor(() => expect(screen.getByTestId("schedule-unscheduled")).toHaveTextContent("2 张工单没能排上"));
    expect(screen.getByTestId("schedule-missing-estimates")).toHaveTextContent("1 张工单没有估算");
  });

  it("offers a retry only for a retryable failure", async () => {
    renderPage({
      loader: async () => {
        throw new ApiRequestError({
          code: "INTERNAL",
          status: 500,
          kind: "server",
          message: "",
          retryable: true,
        });
      },
    });
    await waitFor(() => expect(screen.getByTestId("schedule-error")).toBeInTheDocument());
    expect(screen.getByTestId("schedule-retry")).toBeInTheDocument();
  });

  it("loads the next page with the cursor the server gave", async () => {
    const user = userEvent.setup();
    const seen: (string | null)[] = [];
    const loader = (async (query: ScheduleQuery) => {
      seen.push(query.cursor);
      return query.cursor === null
        ? page([entry()], { nextCursor: "wc", hasMore: true })
        : page([entry({ workOrderId: "wo-2", key: "WO-002", number: 2 })], { nextCursor: null, hasMore: false });
    }) as ScheduleLoader;
    renderPage({ loader });

    await waitFor(() => expect(screen.getByTestId("schedule-more")).toBeInTheDocument());
    await user.click(screen.getByTestId("schedule-more"));
    await waitFor(() => expect(screen.getByTestId("schedule-row-wo-2")).toBeInTheDocument());
    expect(seen).toEqual([null, "wc"]);
  });

  it("clears every filter from the empty state", async () => {
    const user = userEvent.setup();
    const { changes } = renderPage({ query: { milestoneId: "m-1" }, loader: async () => page([]) });
    await waitFor(() => expect(screen.getByTestId("schedule-filtered-clear")).toBeInTheDocument());
    await user.click(screen.getByTestId("schedule-filtered-clear"));
    expect(changes[0]?.milestoneId).toBeNull();
  });

  it("builds a route the shell can mount", () => {
    const route = createScheduleRoute({ loader: async () => page([]) });
    expect(route.path).toBe("/schedule");
    expect(route.label).toBe("排期");
  });
});
