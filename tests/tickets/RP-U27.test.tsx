// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactElement } from "react";

import {
  BLOCKED_STATES,
  LOADING_COUNT,
  OVERVIEW_PAGE_LIMIT,
  OVERVIEW_QUERY_KEY,
  OVERVIEW_SOURCES,
  OVERVIEW_SOURCE_LABELS,
  ProjectOverview,
  answeredSources,
  awaitingReviewHref,
  blockedHref,
  classifyOverviewFailure,
  countAwaitingReview,
  countMessage,
  countMilestones,
  countSchedule,
  countText,
  countTone,
  countWorkOrders,
  createOverviewLoader,
  createProjectOverviewRoute,
  milestonesHref,
  missingEstimateHref,
  overviewSummary,
  overviewTiles,
  sourceFailed,
  tileKeys,
  unscheduledHref,
  type OverviewCount,
  type OverviewLoader,
  type OverviewSnapshot,
} from "@rotaryphone/web/projects/project-overview";
import { ApiRequestError } from "@rotaryphone/web/http";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  cleanup();
});

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

function count(value: number | null, overrides: Partial<OverviewCount> = {}): OverviewCount {
  return { state: "ok", value, atLeast: false, message: null, ...overrides };
}

function failed(message = "服务暂时不可用，这一块没取到。"): OverviewCount {
  return { state: "failed", value: null, atLeast: false, message };
}

function snapshot(overrides: Partial<OverviewSnapshot> = {}): OverviewSnapshot {
  return {
    projectId: PROJECT_ID,
    milestones: count(3),
    blocked: count(2),
    unscheduled: count(4),
    missingEstimate: count(1),
    awaitingReview: count(5),
    nextMilestone: { id: "m-1", title: "内测", targetDate: "2026-12-15", ownerId: "u-1" },
    empty: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req-1" },
  });
}

interface Route {
  status?: number;
  body?: unknown;
  fail?: boolean;
}

/**
 * A fetch that answers per path. Unknown paths 404, so a test that forgets to
 * declare a source fails loudly instead of quietly counting zero.
 */
function fakeFetch(routes: Record<string, Route | (() => Route | Promise<Route>)>): {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async fetch(input) {
      calls.push(input);
      const path = input.split("/projects/")[1] ?? input;
      const suffix = path.replace(/^[^/]+\//, "/");
      const route = routes[suffix];
      if (route === undefined) return jsonResponse({ code: "NOT_FOUND", message: "接口不存在" }, 404);
      const resolved = typeof route === "function" ? await route() : route;
      if (resolved.fail === true) throw new TypeError("Failed to fetch");
      return jsonResponse(resolved.body ?? {}, resolved.status ?? 200);
    },
  };
}

function okRoutes(): Record<string, Route> {
  return {
    "/milestones": {
      body: {
        milestones: [
          { id: "m-2", title: "公测", targetDate: "2027-03-01", ownerId: "u-1" },
          { id: "m-1", title: "内测", targetDate: "2026-12-15", ownerId: "u-2" },
          { id: "m-0", title: "立项", targetDate: null, ownerId: "u-1" },
        ],
      },
    },
    "/work-orders?limit=100": {
      body: {
        workOrders: [
          { id: "w-1", state: "blocked" },
          { id: "w-2", state: "failed" },
          { id: "w-3", state: "ready" },
        ],
        nextCursor: "w-3",
        hasMore: false,
        eventWatermark: "12",
      },
    },
    "/schedule?limit=100": {
      body: { unscheduledIds: ["w-4", "w-5"], missingEstimateIds: ["w-4"], entries: [], eventWatermark: "12" },
    },
    "/documents": {
      body: [
        { id: "d-1", status: "in_review" },
        { id: "d-2", status: "approved" },
        { id: "d-3", status: "in_review" },
      ],
    },
  };
}

function show(element: ReactElement): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{element}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/* ------------------------------------------------------------------ */
/* Vocabulary                                                           */
/* ------------------------------------------------------------------ */

describe("vocabulary", () => {
  it("names the four sources it reads", () => {
    expect([...OVERVIEW_SOURCES]).toEqual(["milestones", "workOrders", "schedule", "documents"]);
  });

  it("labels each source in Chinese", () => {
    expect(OVERVIEW_SOURCE_LABELS.milestones).toBe("里程碑");
    expect(Object.keys(OVERVIEW_SOURCE_LABELS).sort()).toEqual([...OVERVIEW_SOURCES].sort());
  });

  it("counts blocked and failed as the reader's 'needs attention'", () => {
    expect([...BLOCKED_STATES]).toEqual(["blocked", "failed"]);
  });

  it("keeps a stable query key", () => {
    expect(OVERVIEW_QUERY_KEY).toEqual(["projects", "overview"]);
  });

  it("asks for one page of at most a hundred rows", () => {
    expect(OVERVIEW_PAGE_LIMIT).toBe(100);
  });
});

/* ------------------------------------------------------------------ */
/* Where each number leads                                              */
/* ------------------------------------------------------------------ */

describe("links carry their filter", () => {
  // 项目内页面全部注册在 `/projects/{projectId}/…` 之下。无前缀的
  // `/milestones`、`/work-orders?…`、`/schedule?…`、`/documents?…` 在整张路由表里
  // 都不存在 —— 点下去只会落到 NotFoundPage。概况页有五块磁贴，其中四块曾是死链，
  // 而它们恰好是「从数字跳到明细」的唯一入口。
  const PROJECT = "p-1";
  const base = `/projects/${PROJECT}`;

  it("sends blocked work to the board with a states filter", () => {
    expect(blockedHref(PROJECT)).toBe(`${base}/work-orders?states=blocked,failed`);
  });

  it("sends unscheduled work to the unplaced focus", () => {
    expect(unscheduledHref(PROJECT)).toBe(`${base}/schedule?focus=unplaced`);
  });

  it("sends missing estimates to the missing-estimate focus", () => {
    expect(missingEstimateHref(PROJECT)).toBe(`${base}/schedule?focus=missing-estimate`);
  });

  it("sends review work to a page that exists", () => {
    // 没有全局文档页；待审阅的修订落在功能列表里。
    expect(awaitingReviewHref(PROJECT)).toBe(`${base}/features`);
  });

  it("sends milestones to a page that exists", () => {
    // 里程碑没有独立页面，它们是功能列表的一部分。
    expect(milestonesHref(PROJECT)).toBe(`${base}/features`);
  });

  it("gives each tile the href its number belongs to, always under the project", () => {
    const tiles = overviewTiles(snapshot(), PROJECT);
    const byKey = new Map(tiles.map((tile) => [tile.key, tile.href]));
    expect(byKey.get("blocked")).toBe(blockedHref(PROJECT));
    expect(byKey.get("unscheduled")).toBe(unscheduledHref(PROJECT));
    expect(byKey.get("missingEstimate")).toBe(missingEstimateHref(PROJECT));
    expect(byKey.get("awaitingReview")).toBe(awaitingReviewHref(PROJECT));
    // 每一条都必须带项目前缀：这是「点得到」的唯一判据。
    for (const tile of tiles) {
      expect(tile.href.startsWith(base), `${tile.key}: ${tile.href}`).toBe(true);
    }
  });

  it("keeps the tiles in a fixed order so a number can be found twice", () => {
    expect(tileKeys(snapshot())).toEqual([
      "milestones",
      "blocked",
      "unscheduled",
      "missingEstimate",
      "awaitingReview",
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* Reading a count                                                      */
/* ------------------------------------------------------------------ */

describe("reading a count", () => {
  it("prints a plain number when the source answered", () => {
    expect(countText(count(4))).toBe("4");
  });

  it("marks a capped page as a lower bound", () => {
    expect(countText(count(100, { atLeast: true }))).toBe("100+");
  });

  it("prints an ellipsis while loading", () => {
    expect(countText(LOADING_COUNT)).toBe("…");
    expect(countTone(LOADING_COUNT)).toBe("ok");
  });

  it("never prints a zero for a failed source", () => {
    expect(countText(failed())).toBe("—");
    expect(countTone(failed())).toBe("failed");
  });

  it("tones an empty count as empty, not as a warning", () => {
    expect(countTone(count(0))).toBe("empty");
    expect(countTone(count(1))).toBe("warn");
  });

  it("gives a failed tile its own sentence", () => {
    expect(countMessage(failed("文档暂时读不到。"), "待审核")).toBe("文档暂时读不到。");
  });

  it("falls back to a named sentence when the failure had no message", () => {
    const bare: OverviewCount = { state: "failed", value: null, atLeast: false, message: null };
    expect(countMessage(bare, "排期")).toBe("排期暂时读不到。");
  });

  it("says nothing extra for a healthy tile", () => {
    expect(countMessage(count(2), "待审核")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* The summary line                                                     */
/* ------------------------------------------------------------------ */

describe("the summary line", () => {
  it("says the project is empty once, when every source answered zero", () => {
    const summary = overviewSummary(
      snapshot({
        milestones: count(0),
        blocked: count(0),
        unscheduled: count(0),
        missingEstimate: count(0),
        awaitingReview: count(0),
        nextMilestone: null,
        empty: true,
      }),
    );
    expect(summary.tone).toBe("empty");
    expect(summary.text).toContain("还没有");
  });

  it("names the failed sources instead of pretending the picture is whole", () => {
    const summary = overviewSummary(snapshot({ awaitingReview: failed() }));
    expect(summary.tone).toBe("warn");
    expect(summary.text).toContain("文档");
    expect(summary.text).toContain("—");
  });

  it("says a normal project is complete", () => {
    const summary = overviewSummary(snapshot());
    expect(summary.tone).toBe("ok");
  });

  it("treats a failed schedule as failing both of its tiles", () => {
    const withFailedSchedule = snapshot({ unscheduled: failed(), missingEstimate: failed() });
    expect(sourceFailed(withFailedSchedule, "schedule")).toBe(true);
    expect(sourceFailed(withFailedSchedule, "workOrders")).toBe(false);
  });

  it("counts how many sources answered", () => {
    expect(answeredSources(snapshot())).toBe(4);
    expect(answeredSources(snapshot({ blocked: failed() }))).toBe(3);
  });

  it("describes the next milestone with its date", () => {
    const tiles = overviewTiles(snapshot());
    const milestones = tiles.find((tile) => tile.key === "milestones");
    expect(milestones?.explanation).toContain("内测");
    expect(milestones?.explanation).toContain("2026-12-15");
  });

  it("says so when no milestone carries a date", () => {
    const tiles = overviewTiles(snapshot({ nextMilestone: null }));
    expect(tiles.find((tile) => tile.key === "milestones")?.explanation).toContain("还没有");
  });
});

/* ------------------------------------------------------------------ */
/* Counting what the read models returned                               */
/* ------------------------------------------------------------------ */

describe("counting", () => {
  it("counts milestones and picks the earliest dated one as next", () => {
    const { count: milestoneCount, next } = countMilestones(okRoutes()["/milestones"]!.body);
    expect(milestoneCount.value).toBe(3);
    expect(next?.id).toBe("m-1");
  });

  it("falls back to an undated milestone when none has a date", () => {
    const { next } = countMilestones({ milestones: [{ id: "m-9", title: "待定", targetDate: null }] });
    expect(next?.id).toBe("m-9");
  });

  it("returns no next milestone for an empty list", () => {
    const { count: milestoneCount, next } = countMilestones({ milestones: [] });
    expect(milestoneCount.value).toBe(0);
    expect(next).toBeNull();
  });

  it("counts only blocked and failed work orders", () => {
    const blocked = countWorkOrders(okRoutes()["/work-orders?limit=100"]!.body);
    expect(blocked.value).toBe(2);
    expect(blocked.atLeast).toBe(false);
  });

  it("turns hasMore into a lower bound", () => {
    const blocked = countWorkOrders({ workOrders: [{ id: "w-1", state: "blocked" }], hasMore: true });
    expect(blocked.value).toBe(1);
    expect(blocked.atLeast).toBe(true);
  });

  it("survives a board page with no rows", () => {
    expect(countWorkOrders({ workOrders: [], hasMore: false }).value).toBe(0);
  });

  it("reads unscheduled and missing-estimate ids off the schedule snapshot", () => {
    const schedule = countSchedule({ unscheduledIds: ["a", "b", "c"], missingEstimateIds: ["a"] });
    expect(schedule.unscheduled.value).toBe(3);
    expect(schedule.missingEstimate.value).toBe(1);
  });

  it("reads a bare document array as well as a wrapped one", () => {
    expect(countAwaitingReview([{ id: "d-1", status: "in_review" }]).value).toBe(1);
    expect(countAwaitingReview({ documents: [{ id: "d-1", status: "in_review" }, { id: "d-2", status: "approved" }] }).value).toBe(1);
  });

  it("ignores rows it cannot read rather than throwing", () => {
    expect(countAwaitingReview([null, 3, { id: "d-1", status: "in_review" }]).value).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* The loader                                                           */
/* ------------------------------------------------------------------ */

describe("the loader", () => {
  it("asks each source once with the project in the path", async () => {
    const fake = fakeFetch(okRoutes());
    const loader = createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch });
    await loader.load();
    expect(fake.calls).toHaveLength(4);
    expect(fake.calls.every((url) => url.includes(`/api/v1/projects/${PROJECT_ID}`))).toBe(true);
  });

  it("returns all five counts from one pass", async () => {
    const fake = fakeFetch(okRoutes());
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.milestones.value).toBe(3);
    expect(result.blocked.value).toBe(2);
    expect(result.unscheduled.value).toBe(2);
    expect(result.missingEstimate.value).toBe(1);
    expect(result.awaitingReview.value).toBe(2);
  });

  it("keeps the other three numbers standing when one source refuses", async () => {
    const routes = { ...okRoutes(), "/documents": { status: 403, body: { code: "FORBIDDEN", message: "无权访问" } } };
    const fake = fakeFetch(routes);
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.awaitingReview.state).toBe("failed");
    expect(result.awaitingReview.value).toBeNull();
    expect(result.milestones.state).toBe("ok");
    expect(result.blocked.value).toBe(2);
  });

  it("keeps the numbers standing when a source throws on the wire", async () => {
    const routes: Record<string, Route> = { ...okRoutes(), "/schedule?limit=100": { fail: true } };
    const fake = fakeFetch(routes);
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.unscheduled.state).toBe("failed");
    expect(result.missingEstimate.state).toBe("failed");
    expect(result.blocked.state).toBe("ok");
  });

  it("does not call a project empty when a source failed", async () => {
    const routes: Record<string, Route> = {
      "/work-orders?limit=100": { body: { workOrders: [], hasMore: false } },
      "/schedule?limit=100": { body: { unscheduledIds: [], missingEstimateIds: [] } },
      "/documents": { body: [] },
      "/milestones": { status: 500, body: { code: "INTERNAL", message: "boom" } },
    };
    const fake = fakeFetch(routes);
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.empty).toBe(false);
    expect(result.milestones.state).toBe("failed");
  });

  it("calls a project empty only when every source answered zero", async () => {
    const routes: Record<string, Route> = {
      "/work-orders?limit=100": { body: { workOrders: [], hasMore: false } },
      "/schedule?limit=100": { body: { unscheduledIds: [], missingEstimateIds: [] } },
      "/documents": { body: [] },
      "/milestones": { body: { milestones: [] } },
    };
    const fake = fakeFetch(routes);
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.empty).toBe(true);
  });

  it("carries the caller's token when one is offered", async () => {
    const seen: Array<Record<string, string>> = [];
    const fake = fakeFetch(okRoutes());
    const loader = createOverviewLoader({
      projectId: PROJECT_ID,
      fetch: (input, init) => {
        seen.push((init.headers ?? {}) as Record<string, string>);
        return fake.fetch(input, init);
      },
      getAccessToken: () => "token-1",
    });
    await loader.load();
    expect(seen.every((headers) => headers.authorization === "Bearer token-1")).toBe(true);
  });

  it("omits the header when there is no token", async () => {
    const seen: Array<Record<string, string>> = [];
    const fake = fakeFetch(okRoutes());
    const loader = createOverviewLoader({
      projectId: PROJECT_ID,
      fetch: (input, init) => {
        seen.push((init.headers ?? {}) as Record<string, string>);
        return fake.fetch(input, init);
      },
      getAccessToken: () => null,
    });
    await loader.load();
    expect(seen.every((headers) => headers.authorization === undefined)).toBe(true);
  });

  it("refuses to build without a project id", () => {
    expect(() => createOverviewLoader({ projectId: "  " })).toThrow(TypeError);
  });

  it("honours a custom base prefix", async () => {
    const fake = fakeFetch(okRoutes());
    await createOverviewLoader({ projectId: PROJECT_ID, basePrefix: "/edge/api/v1/", fetch: fake.fetch }).load();
    expect(fake.calls.every((url) => url.startsWith("/edge/api/v1/projects/"))).toBe(true);
  });

  it("keeps the API's message on a 404 rather than inventing one", async () => {
    const routes: Record<string, Route> = { ...okRoutes(), "/milestones": { status: 404, body: { code: "NOT_FOUND", message: "项目不存在或无权访问" } } };
    const fake = fakeFetch(routes);
    const result = await createOverviewLoader({ projectId: PROJECT_ID, fetch: fake.fetch }).load();
    expect(result.milestones.message).toBe("项目不存在或无权访问");
  });
});

/* ------------------------------------------------------------------ */
/* Failure classification                                               */
/* ------------------------------------------------------------------ */

describe("failure classification", () => {
  it("treats a 401 as needing a sign-in", () => {
    const error = new ApiRequestError({
      code: "UNAUTHENTICATED",
      status: 401,
      kind: "unauthenticated",
      message: "未登录",
      retryable: false,
    });
    expect(classifyOverviewFailure(error).kind).toBe("signed-out");
  });

  it("treats a 403 as a role problem, not a retry", () => {
    const error = new ApiRequestError({
      code: "FORBIDDEN",
      status: 403,
      kind: "forbidden",
      message: "无权",
      retryable: false,
    });
    const failure = classifyOverviewFailure(error);
    expect(failure.kind).toBe("forbidden");
    expect(failure.retryable).toBe(false);
  });

  it("marks a network failure as retryable", () => {
    const error = new ApiRequestError({
      code: "NETWORK",
      status: 0,
      kind: "network",
      message: "网络不可达",
      retryable: true,
    });
    expect(classifyOverviewFailure(error)).toMatchObject({ kind: "offline", retryable: true });
  });

  it("marks a 500 as retryable", () => {
    const error = new ApiRequestError({
      code: "INTERNAL",
      status: 500,
      kind: "server",
      message: "boom",
      retryable: false,
    });
    expect(classifyOverviewFailure(error)).toMatchObject({ kind: "server", retryable: true });
  });

  it("passes a validation message through", () => {
    const error = new ApiRequestError({
      code: "VALIDATION_FAILED",
      status: 422,
      kind: "invalid",
      message: "limit 必须是 1 到 100 之间的整数",
      retryable: false,
    });
    expect(classifyOverviewFailure(error).message).toContain("limit");
  });

  it("handles a non-API error without throwing", () => {
    expect(classifyOverviewFailure(new Error("boom")).kind).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ */
/* The screen                                                           */
/* ------------------------------------------------------------------ */

describe("the screen", () => {
  function loaderReturning(value: OverviewSnapshot | Promise<OverviewSnapshot>): OverviewLoader & { calls: number } {
    const state = { calls: 0 };
    return {
      get calls() {
        return state.calls;
      },
      async load() {
        state.calls += 1;
        return value;
      },
    };
  }

  it("shows a loading line before the numbers arrive", () => {
    const loader: OverviewLoader = { load: () => new Promise<OverviewSnapshot>(() => {}) };
    show(<ProjectOverview projectId={PROJECT_ID} loader={loader} />);
    expect(screen.getByTestId("overview-loading")).toBeInTheDocument();
  });

  it("renders every tile once the numbers arrive", async () => {
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(snapshot())} />);
    await waitFor(() => expect(screen.getByTestId("overview-tiles")).toBeInTheDocument());
    expect(screen.getByTestId("overview-count-milestones")).toHaveTextContent("3");
    expect(screen.getByTestId("overview-count-blocked")).toHaveTextContent("2");
  });

  it("shows the empty sentence for a project with nothing", async () => {
    const empty = snapshot({
      milestones: count(0),
      blocked: count(0),
      unscheduled: count(0),
      missingEstimate: count(0),
      awaitingReview: count(0),
      nextMilestone: null,
      empty: true,
    });
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(empty)} />);
    await waitFor(() => expect(screen.getByTestId("overview-summary")).toHaveAttribute("data-tone", "empty"));
  });

  it("shows a dash, not a zero, for the tile whose source failed", async () => {
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(snapshot({ awaitingReview: failed("文档暂时读不到。") }))} />);
    await waitFor(() => expect(screen.getByTestId("overview-count-awaitingReview")).toHaveTextContent("—"));
    expect(screen.getByTestId("overview-count-blocked")).toHaveTextContent("2");
    expect(screen.getByTestId("overview-note-awaitingReview")).toHaveTextContent("文档暂时读不到。");
  });

  it("links each tile to its filtered target", async () => {
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(snapshot())} />);
    await waitFor(() => expect(screen.getByTestId("overview-link-blocked")).toBeInTheDocument());
    // 组件渲染出来的 href 必须带项目前缀，否则点击会落到 NotFoundPage。
    const base = `/projects/${PROJECT_ID}`;
    expect(screen.getByTestId("overview-link-blocked")).toHaveAttribute(
      "href",
      `${base}/work-orders?states=blocked,failed`,
    );
    expect(screen.getByTestId("overview-link-unscheduled")).toHaveAttribute(
      "href",
      `${base}/schedule?focus=unplaced`,
    );
  });

  it("offers a retry only when the picture is incomplete", async () => {
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(snapshot())} />);
    await waitFor(() => expect(screen.getByTestId("overview-tiles")).toBeInTheDocument());
    expect(screen.queryByTestId("overview-retry")).toBeNull();
  });

  it("offers a retry and reloads when a source failed", async () => {
    const loader = loaderReturning(snapshot({ blocked: failed() }));
    show(<ProjectOverview projectId={PROJECT_ID} loader={loader} />);
    await waitFor(() => expect(screen.getByTestId("overview-retry")).toBeInTheDocument());
    screen.getByTestId("overview-retry").click();
    await waitFor(() => expect(loader.calls).toBe(2));
  });

  it("shows the failure sentence when the whole page could not load", async () => {
    const error = new ApiRequestError({
      code: "FORBIDDEN",
      status: 403,
      kind: "forbidden",
      message: "无权",
      retryable: false,
    });
    const loader: OverviewLoader = {
      load: () => Promise.reject(error),
    };
    show(<ProjectOverview projectId={PROJECT_ID} loader={loader} />);
    await waitFor(() => expect(screen.getByTestId("overview-error")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("accepts a title for the shell to pass in", async () => {
    show(<ProjectOverview projectId={PROJECT_ID} loader={loaderReturning(snapshot())} title="RotaryPhone" />);
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("RotaryPhone"));
  });
});

/* ------------------------------------------------------------------ */
/* The route                                                            */
/* ------------------------------------------------------------------ */

describe("the route", () => {
  it("mounts under the project overview path by default", () => {
    const route = createProjectOverviewRoute({ projectId: PROJECT_ID, loader: loaderStub() });
    expect(route.path).toBe("/projects/:projectId/overview");
    expect(route.label).toBe("项目概况");
  });

  it("lets the shell override the path, label and order", () => {
    const route = createProjectOverviewRoute({
      projectId: PROJECT_ID,
      loader: loaderStub(),
      path: "/",
      label: "总览",
      order: 1,
    });
    expect(route.path).toBe("/");
    expect(route.label).toBe("总览");
    expect(route.order).toBe(1);
  });

  it("omits the order when none was given", () => {
    const route = createProjectOverviewRoute({ projectId: PROJECT_ID, loader: loaderStub() });
    expect("order" in route).toBe(false);
  });
});

function loaderStub(): OverviewLoader {
  return { async load() {
    return snapshot();
  } };
}
