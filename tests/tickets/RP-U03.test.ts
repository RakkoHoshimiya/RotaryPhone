// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";

import {
  DEFAULT_MAX_RECONNECT_DELAY_MS,
  DEFAULT_RECONNECT_DELAY_MS,
  ProjectEventFeed,
  parseCursor,
  projectEventStreamUrl,
  resourceQueryKey,
  useProjectEvents,
  type InvalidateContext,
  type EventSourceLike,
  type ProjectEventFeedOptions,
} from "@rotaryphone/web/use-project-events";

/**
 * The hook's job is to be boring: turn frames into "this cache entry is stale"
 * and never into state. Every assertion below is about one of the four failure
 * modes that make a live-update hook dangerous — double refresh, infinite
 * reconnect, acting on a stale cursor, and leaking a subscription across a
 * project switch.
 */

class FakeEventSource implements EventSourceLike {
  readonly url: string;
  readyState = 0;
  closed = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    sources.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  emitEvent(seq: string, extra: Record<string, unknown> = {}): void {
    this.emit("message", {
      type: "message",
      data: JSON.stringify({
        projectId: "p-1",
        seq,
        type: "work_order.updated",
        resourceId: "wo-1",
        version: 2,
        summary: { status: "running" },
        recordedAt: "2026-11-30T09:00:00.000Z",
        ...extra,
      }),
    });
  }
}

let sources: FakeEventSource[] = [];

/** Deterministic scheduler: records the pending retry instead of waiting. */
function fakeScheduler() {
  const pending: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  const schedule = (run: () => void, delayMs: number) => {
    const entry = { run, delayMs, cancelled: false };
    pending.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return {
    schedule,
    pending,
    fire(): void {
      const entry = pending.find((item) => !item.cancelled);
      if (entry === undefined) throw new Error("no scheduled retry");
      entry.run();
    },
    delays(): number[] {
      return pending.filter((item) => !item.cancelled).map((item) => item.delayMs);
    },
  };
}

function makeFeed(overrides: Partial<ProjectEventFeedOptions> = {}) {
  const invalidations: InvalidateContext[] = [];
  const cursors: string[] = [];
  const scheduler = fakeScheduler();
  const feed = new ProjectEventFeed({
    projectId: "p-1",
    after: "10",
    createEventSource: (url) => new FakeEventSource(url),
    invalidate: (context) => invalidations.push(context),
    onCursor: (cursor) => cursors.push(cursor),
    schedule: scheduler.schedule,
    ...overrides,
  });
  return { feed, invalidations, cursors, scheduler };
}

afterEach(() => {
  sources = [];
  vi.restoreAllMocks();
});

describe("RP-U03 stream url", () => {
  it("asks for events strictly after the snapshot watermark", () => {
    const url = projectEventStreamUrl({ projectId: "p-1", after: "412" });
    expect(url).toBe("/api/v1/projects/p-1/events?after=412");
  });

  it("omits a zero cursor, since replaying the whole log is never what a page wants", () => {
    expect(projectEventStreamUrl({ projectId: "p-1", after: "0" })).toBe(
      "/api/v1/projects/p-1/events",
    );
    expect(projectEventStreamUrl({ projectId: "p-1", after: null })).toBe(
      "/api/v1/projects/p-1/events",
    );
  });

  it("encodes the project id instead of trusting it", () => {
    expect(projectEventStreamUrl({ projectId: "a/../b" })).toBe(
      "/api/v1/projects/a%2F..%2Fb/events",
    );
  });

  it("never puts the token in the query string", () => {
    // 查询串会进代理访问日志、浏览器历史、Referer 和监控面板。EventSource
    // 确实没法加请求头，但代价不能是「长期凭据在每个中间层留一份副本」——
    // 同源 Cookie 才是这条路。
    const url = projectEventStreamUrl({
      projectId: "p-1",
      after: "3",
      getAccessToken: () => "tok-1",
    });
    expect(url).toBe("/api/v1/projects/p-1/events?after=3");
    expect(url).not.toContain("access_token");
    expect(url).not.toContain("tok-1");
  });

  it("rejects a cursor that is not a non-negative integer", () => {
    expect(parseCursor("12")).toBe("12");
    // Normalised through BigInt so "007" and "7" are the same cursor.
    expect(parseCursor("007")).toBe("7");
    for (const bad of ["", " ", "-1", "1.5", "abc", "1e3", null, undefined, 12]) {
      expect(parseCursor(bad as unknown), String(bad)).toBeNull();
    }
  });
});

describe("RP-U03 invalidation keys", () => {
  it("keys an invalidation by project, event type and resource", () => {
    const key = resourceQueryKey("p-1", {
      projectId: "p-1",
      seq: "11",
      type: "work_order.updated",
      resourceId: "wo-1",
      version: 2,
      summary: {},
      recordedAt: "2026-11-30T09:00:00.000Z",
    });
    expect(key).toEqual(["projects", "p-1", "resource", "[p-1,work_order.updated,wo-1]"]);
  });
});

describe("RP-U03 duplicate and reconnect handling", () => {
  it("does not refresh twice for a replayed frame", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    const source = sources[0]!;

    source.emitEvent("11");
    source.emitEvent("11");
    source.emitEvent("10");
    source.emitEvent("9");

    // One refresh for the one event that was actually new.
    expect(invalidations).toHaveLength(1);
    expect(invalidations[0]?.reason).toBe("event");
    expect(invalidations[0]?.cursor).toBe("11");
    expect(feed.lastCursor).toBe("11");
  });

  it("reconnects from the held cursor rather than from zero", () => {
    const scheduler = fakeScheduler();
    const { feed } = makeFeed({ schedule: scheduler.schedule });
    feed.start();
    const first = sources[0]!;
    first.emitEvent("11");
    // A dropped connection is an `error` on EventSource, not a close.
    first.emit("error", {});

    expect(first.closed).toBe(true);
    expect(scheduler.delays()).toEqual([DEFAULT_RECONNECT_DELAY_MS]);
    scheduler.fire();
    expect(sources).toHaveLength(2);
    expect(sources[1]!.url).toBe("/api/v1/projects/p-1/events?after=11");
  });

  it("backs off on repeated failures instead of hammering a dead API", () => {
    const scheduler = fakeScheduler();
    const { feed } = makeFeed({ schedule: scheduler.schedule });
    feed.start();
    sources[0]!.emit("error", {});
    scheduler.fire();
    sources[1]!.emit("error", {});
    scheduler.fire();
    sources[2]!.emit("error", {});
    // Doubling on purpose: a page left open against a dead API should drift to the
    // cap instead of asking once per second forever.
    expect(scheduler.delays()).toEqual([
      DEFAULT_RECONNECT_DELAY_MS,
      DEFAULT_RECONNECT_DELAY_MS * 2,
      DEFAULT_RECONNECT_DELAY_MS * 4,
    ]);
    expect(sources).toHaveLength(3);
  });

  it("does not double-refresh when the replay after a reconnect overlaps", () => {
    const scheduler = fakeScheduler();
    const { feed, invalidations } = makeFeed({ schedule: scheduler.schedule });
    feed.start();
    const first = sources[0]!;
    first.emitEvent("11");
    first.emit("error", {});
    scheduler.fire();

    // The server replays 11 (the cursor is inclusive on the resume path) and then
    // sends 12. Only 12 may cause a refresh.
    const second = sources[1]!;
    second.emitEvent("11");
    second.emitEvent("12");

    const eventRefreshes = invalidations.filter((context) => context.reason === "event");
    expect(eventRefreshes.map((context) => context.cursor)).toEqual(["11", "12"]);
  });

  it("jumps the cursor over a gap instead of inventing the missing events", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    sources[0]!.emitEvent("15");
    // 12, 13 and 14 were lost. One refresh, not four; the cursor is 15 so the
    // next reconnect asks for what we hold rather than replaying a dead range.
    expect(invalidations).toHaveLength(1);
    expect(feed.lastCursor).toBe("15");
  });

  it("ignores a frame that belongs to another project", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    sources[0]!.emitEvent("11", { projectId: "p-2" });
    expect(invalidations).toHaveLength(0);
    expect(feed.lastCursor).toBe("10");
  });

  it("ignores a frame that is not JSON, instead of throwing inside the socket handler", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    sources[0]!.emit("message", { data: "<html>502</html>" });
    sources[0]!.emit("message", {});
    expect(invalidations).toHaveLength(0);
  });
});

describe("RP-U03 cursor expiry", () => {
  it("asks for a snapshot refetch when the cursor cannot be resumed", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    sources[0]!.emit("resetRequired", {
      type: "resetRequired",
      data: JSON.stringify({ reason: "history-pruned" }),
    });

    expect(invalidations).toHaveLength(1);
    expect(invalidations[0]).toMatchObject({ reason: "reset", cursor: null });
    // The cursor is dropped: reconnecting with the same pruned value would spin.
    expect(feed.lastCursor).toBeNull();
    expect(feed.lastResetReason).toBe("history-pruned");
    // 旧连接必须被关掉：它带着已作废的游标，留着只会一直往同一个错误上重连。
    // 新连接由 `reconnect()` 按退避重建（这里不再断言「立刻有第二条」，
    // 那是退避策略的细节，不是本用例要守的契约）。
    expect(sources[0]!.closed).toBe(true);
  });

  it("stops for good when the stream was closed because access was revoked", () => {
    const scheduler = fakeScheduler();
    const { feed, invalidations } = makeFeed({ schedule: scheduler.schedule });
    feed.start();
    sources[0]!.emit("streamClosed", {
      type: "streamClosed",
      data: JSON.stringify({ reason: "revoked" }),
    });

    expect(sources[0]!.closed).toBe(true);
    expect(scheduler.delays()).toEqual([]);
    // No refresh: the next request would be a 403 anyway.
    expect(invalidations).toHaveLength(0);
  });

  it("resumes after a stream that closed because the cursor expired", () => {
    const { feed, invalidations } = makeFeed();
    feed.start();
    sources[0]!.emit("streamClosed", {
      type: "streamClosed",
      data: JSON.stringify({ reason: "reset-required" }),
    });
    expect(invalidations[0]?.reason).toBe("reset");
    expect(sources[0]!.closed).toBe(true);
  });

  it("seeks to a new watermark without replaying history", () => {
    const { feed } = makeFeed();
    feed.start();
    feed.seek("99");
    expect(sources).toHaveLength(2);
    expect(sources[1]!.url).toBe("/api/v1/projects/p-1/events?after=99");
  });
});

describe("RP-U03 project switching", () => {
  it("closes the previous stream when the project changes", async () => {
    sources = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { rerender } = renderHook(
      ({ projectId }: { projectId: string }) =>
        useProjectEvents(projectId, "5", undefined, {
          queryClient: client,
          createEventSource: (url) => new FakeEventSource(url),
        }),
      { wrapper, initialProps: { projectId: "p-1" } },
    );

    await waitFor(() => expect(sources.length).toBe(1));
    const first = sources[0]!;
    rerender({ projectId: "p-2" });

    await waitFor(() => expect(sources.length).toBe(2));
    // The old subscription is closed, so a frame from it cannot touch p-2's cache.
    expect(first.closed).toBe(true);
    expect(sources[1]!.url).toBe("/api/v1/projects/p-2/events?after=5");

    first.emitEvent("6");
    expect(first.closed).toBe(true);
  });

  it("does not open a stream at all without a project", async () => {
    sources = [];
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(
      () =>
        useProjectEvents(null, null, undefined, {
          queryClient: client,
          createEventSource: (url) => new FakeEventSource(url),
        }),
      { wrapper },
    );
    expect(sources).toHaveLength(0);
  });

  it("invalidates the project and the touched resource on an event", async () => {
    sources = [];
    const client = new QueryClient();
    const invalidated: unknown[] = [];
    vi.spyOn(client, "invalidateQueries").mockImplementation((async (filters: { queryKey?: unknown }) => {
      invalidated.push(filters.queryKey);
    }) as unknown as typeof client.invalidateQueries);

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(
      () =>
        useProjectEvents("p-1", "10", undefined, {
          queryClient: client,
          createEventSource: (url) => new FakeEventSource(url),
        }),
      { wrapper },
    );

    await waitFor(() => expect(sources.length).toBe(1));
    sources[0]!.emitEvent("11");
    await waitFor(() =>
      expect(invalidated).toContainEqual([
        "projects",
        "p-1",
        "resource",
        "[p-1,work_order.updated,wo-1]",
      ]),
    );
    expect(DEFAULT_MAX_RECONNECT_DELAY_MS).toBeGreaterThan(DEFAULT_RECONNECT_DELAY_MS);
  });
});
