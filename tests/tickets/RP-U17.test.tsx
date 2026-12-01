// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  BOARD_COLUMNS,
  BOARD_STATE_LABELS,
  BOARD_QUERY_KEY,
  boardSearch,
  classifyBoardFailure,
  createBoardLoader,
  createBoardRoute,
  groupCards,
  isFiltered,
  normalizeBoardPage,
  parseBoardQuery,
  STATE_MARKS,
  toggleFilter,
  WorkOrderBoard,
  WORK_ORDER_STATES,
  WORK_ORDER_TYPES,
  workOrderPath,
  type BoardCard,
  type BoardLoader,
  type BoardPage,
  type BoardQuery,
} from "@rotaryphone/web/work-orders/board";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const BASE_QUERY: BoardQuery = {
  states: [],
  types: [],
  featureId: null,
  milestoneId: null,
  cursor: null,
  limit: 50,
};

function card(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "wo-1",
    key: "WO-001",
    number: 1,
    title: "接通第一个电话",
    type: "development",
    state: "ready",
    featureId: "feat-1",
    featureKey: "FEAT-001",
    ownerId: "alice@example.test",
    prerequisites: 0,
    blocking: 0,
    ...overrides,
  };
}

function page(orders: BoardCard[], extra: Partial<BoardPage> = {}): BoardPage {
  return { orders, nextCursor: null, hasMore: false, eventWatermark: "3", ...extra };
}

function renderBoard(options: {
  query?: Partial<BoardQuery>;
  loader?: BoardLoader;
  onQueryChange?: (query: BoardQuery) => void;
  onOpen?: (card: BoardCard) => void;
  features?: readonly { id: string; label: string; milestoneId?: string | null }[];
  milestones?: readonly { id: string; label: string }[];
  enabled?: boolean;
  ignoredParams?: readonly string[];
} = {}) {
  const query: BoardQuery = { ...BASE_QUERY, ...options.query };
  const changes: BoardQuery[] = [];
  const opened: BoardCard[] = [];
  const loader =
    options.loader ??
    (async () => page([card()]));

  const seen: BoardQuery[] = [];
  const tracked: BoardLoader = (input) => {
    seen.push(input);
    return loader(input);
  };

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        MemoryRouter,
        { initialEntries: ["/work-orders"] },
        createElement(WorkOrderBoard, {
          query,
          loader: tracked,
          queryClient,
          enabled: options.enabled ?? true,
          ...(options.ignoredParams === undefined ? {} : { ignoredParams: options.ignoredParams }),
          ...(options.features === undefined ? {} : { features: options.features }),
          ...(options.milestones === undefined ? {} : { milestones: options.milestones }),
          onQueryChange: (next) => {
            changes.push(next);
            options.onQueryChange?.(next);
          },
          onOpen: (openedCard) => {
            opened.push(openedCard);
            options.onOpen?.(openedCard);
          },
        }),
      ),
    ),
  );

  return { changes, opened, seen };
}

describe("reading the board out of the URL", () => {
  it("keeps known values and reports the ones it had to ignore", () => {
    const { query, ignored } = parseBoardQuery("?states=running,runing,queued&types=test");

    expect(query.states).toEqual(["running", "queued"]);
    expect(query.types).toEqual(["test"]);
    expect(ignored).toEqual(["runing"]);
  });

  it("drops duplicates without reordering", () => {
    const { query } = parseBoardQuery("?states=queued,running,queued");

    expect(query.states).toEqual(["queued", "running"]);
  });

  it("refuses a page size it cannot honour instead of sending it", () => {
    expect(parseBoardQuery("?limit=0").query.limit).toBe(50);
    expect(parseBoardQuery("?limit=abc").query.limit).toBe(50);
    expect(parseBoardQuery("?limit=1000").query.limit).toBe(50);
    expect(parseBoardQuery("?limit=25").query.limit).toBe(25);
  });

  it("round-trips a filter set and omits the defaults", () => {
    const search = boardSearch({
      states: ["running", "review"],
      types: ["development"],
      featureId: "feat-1",
      milestoneId: null,
      cursor: null,
      limit: 50,
    });

    expect(search).toBe("?states=running%2Creview&types=development&feature=feat-1");
    expect(boardSearch(BASE_QUERY)).toBe("");
    const back = parseBoardQuery(search);
    expect(back.ignored).toEqual([]);
    expect(back.query.states).toEqual(["running", "review"]);
    expect(back.query.featureId).toBe("feat-1");
  });

  it("treats an empty parameter as no filter, not as an empty match", () => {
    const { query } = parseBoardQuery("?feature=&states=&cursor=");

    expect(query.featureId).toBeNull();
    expect(query.states).toEqual([]);
    expect(query.cursor).toBeNull();
  });

  it("toggles a value and keeps the canonical order", () => {
    const once = toggleFilter<"running" | "queued" | "review">([], "review", ["queued", "running", "review"]);
    expect(once).toEqual(["review"]);

    const both = toggleFilter(once, "queued", ["queued", "running", "review"]);
    expect(both).toEqual(["queued", "review"]);

    expect(toggleFilter(both, "queued", ["queued", "running", "review"])).toEqual(["review"]);
  });

  it("knows when nothing is filtered", () => {
    expect(isFiltered(BASE_QUERY)).toBe(false);
    expect(isFiltered({ ...BASE_QUERY, states: ["running"] })).toBe(true);
    expect(isFiltered({ ...BASE_QUERY, milestoneId: "m-1" })).toBe(true);
  });
});

describe("grouping cards into columns", () => {
  it("puts every known state in exactly one column", () => {
    const columns = groupCards(WORK_ORDER_STATES.map((state, index) => card({ id: `wo-${index}`, state })));

    const placed = columns.flatMap((column) => column.cards.map((entry) => entry.state));
    expect(placed.sort()).toEqual([...WORK_ORDER_STATES].sort());
    expect(columns.map((column) => column.key)).toEqual(BOARD_COLUMNS.map((column) => column.key));
  });

  it("keeps done and canceled apart instead of one finished bin", () => {
    const columns = groupCards([card({ id: "a", state: "done" }), card({ id: "b", state: "canceled" })]);

    const closed = columns.find((column) => column.key === "closed");
    expect(closed?.cards.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(closed?.cards.map((entry) => entry.state)).toEqual(["done", "canceled"]);
  });

  it("gives a state it does not know its own visible column rather than dropping it", () => {
    const columns = groupCards([card({ id: "wo-9", state: "paused" as never })]);

    const unknown = columns.find((column) => column.key === "unknown-paused");
    expect(unknown?.cards.map((entry) => entry.id)).toEqual(["wo-9"]);
    expect(unknown?.unknownStates).toEqual(["paused"]);
    expect(unknown?.title).toContain("paused");
  });

  it("normalises rows and skips the ones without an identity", () => {
    const parsed = normalizeBoardPage({
      workOrders: [
        { id: "wo-1", number: 1, title: "一", type: "test", state: "queued" },
        { id: "", number: 2, title: "没有 id" },
        { number: 3, title: "也没有 id" },
        { id: "wo-4", number: 4, title: "", state: "running", blocking: 2 },
      ],
      nextCursor: "wo:4",
      hasMore: true,
      eventWatermark: "9",
    });

    expect(parsed.orders.map((entry) => entry.id)).toEqual(["wo-1", "wo-4"]);
    expect(parsed.orders[1]?.title).toBe("（无标题）");
    expect(parsed.orders[1]?.blocking).toBe(2);
    expect(parsed.nextCursor).toBe("wo:4");
    expect(parsed.hasMore).toBe(true);
    expect(parsed.eventWatermark).toBe("9");
  });

  it("refuses a response that is not a page at all", () => {
    expect(() => normalizeBoardPage(null)).toThrow(TypeError);
    expect(() => normalizeBoardPage("board")).toThrow(/must be an object/);
  });
});

describe("telling the reader why the board is empty", () => {
  it("separates an unreachable network from an empty project", () => {
    const offline = classifyBoardFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "x", retryable: true }),
    );
    expect(offline.kind).toBe("offline");
    expect(offline.retryable).toBe(true);
    expect(offline.message).toContain("网络不可达");

    const timeout = classifyBoardFailure(
      new ApiRequestError({ code: "TIMEOUT", status: 0, kind: "timeout", message: "x", retryable: true }),
    );
    expect(timeout.message).toContain("超时");
  });

  it("does not offer a retry for a role that simply cannot see the orders", () => {
    const forbidden = classifyBoardFailure(
      new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "x", retryable: false }),
    );
    expect(forbidden.kind).toBe("forbidden");
    expect(forbidden.retryable).toBe(false);
  });

  it("asks for a new login instead of retrying an expired session", () => {
    const signedOut = classifyBoardFailure(
      new ApiRequestError({
        code: "UNAUTHENTICATED",
        status: 401,
        kind: "unauthenticated",
        message: "x",
        retryable: false,
      }),
    );
    expect(signedOut.kind).toBe("signed-out");
  });
});

describe("the board on screen", () => {
  it("marks queued, running, waiting for input and review with four different words", async () => {
    const orders = [
      card({ id: "wo-q", key: "WO-010", state: "queued" }),
      card({ id: "wo-r", key: "WO-011", state: "running" }),
      card({ id: "wo-w", key: "WO-012", state: "waiting_input" }),
      card({ id: "wo-v", key: "WO-013", state: "review" }),
    ];
    renderBoard({ loader: async () => page(orders) });

    await waitFor(() => expect(screen.getByTestId("board-state-wo-q")).toBeInTheDocument());

    const marks = ["wo-q", "wo-r", "wo-w", "wo-v"].map(
      (id) => screen.getByTestId(`board-state-${id}`).textContent ?? "",
    );
    expect(marks).toEqual(["已排入队列", "执行中", "等你回答", "等你审核"]);
    expect(new Set(marks).size).toBe(4);
    for (const mark of marks) expect(mark.trim()).not.toBe("");
  });

  it("groups the four live states into the columns a reader expects", async () => {
    const orders = [
      card({ id: "wo-q", state: "queued" }),
      card({ id: "wo-r", state: "running" }),
      card({ id: "wo-w", state: "waiting_input" }),
      card({ id: "wo-v", state: "review" }),
    ];
    renderBoard({ loader: async () => page(orders) });

    await waitFor(() => expect(screen.getByTestId("board-columns")).toBeInTheDocument());

    expect(screen.getByTestId("board-column-queue")).toHaveTextContent("WO-001");
    expect(screen.getByTestId("board-column-attention")).toHaveTextContent("WO-001");
    expect(screen.getByTestId("board-column-attention")).toHaveTextContent("需要你");
  });

  it("says the project has no orders at all when nothing is filtered", async () => {
    renderBoard({ loader: async () => page([]) });

    await waitFor(() => expect(screen.getByTestId("board-empty")).toBeInTheDocument());
    expect(screen.getByTestId("board-empty")).toHaveTextContent("还没有工单");
    expect(screen.queryByTestId("board-filtered-empty")).not.toBeInTheDocument();
    expect(screen.queryByTestId("board-columns")).not.toBeInTheDocument();
  });

  it("says the filter matched nothing, and offers a way out, when a filter is on", async () => {
    renderBoard({ query: { states: ["running"] }, loader: async () => page([]) });

    await waitFor(() => expect(screen.getByTestId("board-filtered-empty")).toBeInTheDocument());
    expect(screen.getByTestId("board-filtered-empty")).toHaveTextContent("当前筛选条件下没有工单");
    expect(screen.queryByTestId("board-empty")).not.toBeInTheDocument();
  });

  it("shows a retry and the reason when the network is gone", async () => {
    renderBoard({
      loader: async () => {
        throw new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "x", retryable: true });
      },
    });

    await waitFor(() => expect(screen.getByTestId("board-error")).toBeInTheDocument());
    expect(screen.getByTestId("board-error")).toHaveTextContent("网络不可达");
    expect(screen.getByTestId("board-retry")).toBeInTheDocument();
    expect(screen.queryByTestId("board-empty")).not.toBeInTheDocument();
  });

  it("never dresses a permission failure up as an empty project", async () => {
    renderBoard({
      loader: async () => {
        throw new ApiRequestError({
          code: "FORBIDDEN",
          status: 403,
          kind: "forbidden",
          message: "x",
          retryable: false,
        });
      },
    });

    await waitFor(() => expect(screen.getByTestId("board-error")).toBeInTheDocument());
    expect(screen.queryByTestId("board-retry")).not.toBeInTheDocument();
  });

  it("sends the chosen filters and resets paging when a filter changes", async () => {
    const user = userEvent.setup();
    const { changes } = renderBoard({ query: { cursor: "wo:7" } });

    await waitFor(() => expect(screen.getByTestId("board-columns")).toBeInTheDocument());
    await user.click(screen.getByRole("checkbox", { name: BOARD_STATE_LABELS.running }));

    expect(changes).toHaveLength(1);
    expect(changes[0]?.states).toEqual(["running"]);
    expect(changes[0]?.cursor).toBeNull();
  });

  it("clears every filter at once", async () => {
    const user = userEvent.setup();
    const { changes } = renderBoard({
      query: { states: ["running"], types: ["test"], featureId: "feat-1" },
    });

    await waitFor(() => expect(screen.getByTestId("board-clear")).toBeInTheDocument());
    await user.click(screen.getByTestId("board-clear"));

    expect(changes[0]).toMatchObject({
      states: [],
      types: [],
      featureId: null,
      milestoneId: null,
      cursor: null,
    });
  });

  it("narrows by milestone through the features that carry it", async () => {
    const orders = [
      card({ id: "wo-in", featureId: "feat-1" }),
      card({ id: "wo-out", featureId: "feat-2" }),
      card({ id: "wo-none", featureId: null }),
    ];
    renderBoard({
      query: { milestoneId: "m-1" },
      loader: async () => page(orders),
      features: [
        { id: "feat-1", label: "FEAT-001", milestoneId: "m-1" },
        { id: "feat-2", label: "FEAT-002", milestoneId: "m-2" },
      ],
      milestones: [{ id: "m-1", label: "第一季" }],
    });

    await waitFor(() => expect(screen.getByTestId("board-card-wo-in")).toBeInTheDocument());
    expect(screen.queryByTestId("board-card-wo-out")).not.toBeInTheDocument();
    expect(screen.queryByTestId("board-card-wo-none")).not.toBeInTheDocument();
  });

  it("counts the orders on the board and says when there are more pages", async () => {
    renderBoard({ loader: async () => page([card()], { hasMore: true }) });

    await waitFor(() => expect(screen.getByTestId("board-counts")).toHaveTextContent("共 1 张工单"));
    expect(screen.getByTestId("board-counts")).toHaveTextContent("还有更多页");
  });

  it("warns when a shared link carried filter values this build does not know", async () => {
    const parsed = parseBoardQuery("?states=running,runing");
    renderBoard({
      query: parsed.query,
      ignoredParams: parsed.ignored,
      loader: async () => page([card({ state: "running" })]),
    });

    await waitFor(() => expect(screen.getByTestId("board-columns")).toBeInTheDocument());
    const ignored = screen.getByTestId("board-ignored");
    expect(ignored).toHaveTextContent("无法识别的筛选值");
    expect(ignored).toHaveTextContent("runing");
  });

  it("moves between cards with the arrow keys instead of fifty tab stops", async () => {
    const user = userEvent.setup();
    renderBoard({
      loader: async () =>
        page([
          card({ id: "wo-1", key: "WO-001", state: "running" }),
          card({ id: "wo-2", key: "WO-002", state: "running" }),
        ]),
    });

    await waitFor(() => expect(screen.getByTestId("board-card-wo-1")).toBeInTheDocument());

    const first = screen.getByTestId("board-card-wo-1");
    const second = screen.getByTestId("board-card-wo-2");
    expect(first).toHaveAttribute("tabindex", "0");
    expect(second).toHaveAttribute("tabindex", "-1");

    act(() => {
      first.focus();
    });
    await user.keyboard("{ArrowDown}");

    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("tabindex", "0");
    expect(first).toHaveAttribute("tabindex", "-1");
  });

  it("opens the focused order on Enter without losing its link", async () => {
    const user = userEvent.setup();
    const { opened } = renderBoard({ loader: async () => page([card({ id: "wo-1" })]) });

    await waitFor(() => expect(screen.getByTestId("board-card-wo-1")).toBeInTheDocument());
    const link = screen.getByTestId("board-card-wo-1");
    act(() => {
      link.focus();
    });
    await user.keyboard("{Enter}");

    expect(opened.map((entry) => entry.id)).toEqual(["wo-1"]);
    expect(link).toHaveAttribute("href", workOrderPath("wo-1"));
  });

  it("shows how many prerequisites are still open on a blocked card", async () => {
    renderBoard({
      loader: async () => page([card({ id: "wo-1", state: "blocked", blocking: 2 })]),
    });

    await waitFor(() => expect(screen.getByTestId("board-blocking-wo-1")).toBeInTheDocument());
    expect(screen.getByTestId("board-blocking-wo-1")).toHaveTextContent("还有 2 个前置未完成");
  });

  it("offers no way to change a state from the board itself", async () => {
    renderBoard({ loader: async () => page([card({ id: "wo-1", state: "queued" })]) });

    await waitFor(() => expect(screen.getByTestId("board-card-wo-1")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /开始|取消|完成/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("board-card-wo-1")).not.toHaveAttribute("draggable");
  });

  it("shows a loading state before the first page arrives", () => {
    renderBoard({
      loader: () =>
        new Promise<BoardPage>((resolve) => {
          setTimeout(() => resolve(page([card()])), 50);
        }),
    });

    expect(screen.getByTestId("board-loading")).toHaveTextContent("正在载入工单");
  });

  it("does not ask the server while it is disabled", async () => {
    const { seen } = renderBoard({ enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toHaveLength(0);
  });

  it("mounts as a labelled route under the shell", () => {
    const route = createBoardRoute({
      query: BASE_QUERY,
      loader: async () => page([]),
    });

    expect(route.path).toBe("/work-orders");
    expect(route.label).toBe("工单看板");
    expect(route.element).toBeTruthy();
  });
});

describe("the words the board uses", () => {
  it("has a label for every state the API can return", () => {
    for (const state of WORK_ORDER_STATES) {
      expect(BOARD_STATE_LABELS[state]).toBeTruthy();
      expect(STATE_MARKS[state]).toBeTruthy();
    }
    expect(WORK_ORDER_STATES).toHaveLength(11);
  });

  it("keeps the four in-flight marks distinct from one another", () => {
    const marks = [STATE_MARKS.queued, STATE_MARKS.running, STATE_MARKS.waiting_input, STATE_MARKS.review];
    expect(new Set(marks).size).toBe(4);
  });

  it("labels every work-order type it accepts", () => {
    expect(WORK_ORDER_TYPES).toEqual(["design", "development", "test", "acceptance"]);
  });
});

describe("the loader", () => {
  it("asks for the project's orders with the filter as query parameters", async () => {
    const calls: string[] = [];
    const loader = createBoardLoader({
      projectId: "p-1",
      basePrefix: "https://example.test/api/v1",
      fetch: async (input) => {
        calls.push(input);
        return new Response(JSON.stringify({ workOrders: [], hasMore: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await loader({ ...BASE_QUERY, states: ["running"], types: ["test"], featureId: "feat-1" });

    expect(calls[0]).toBe(
      "https://example.test/api/v1/projects/p-1/work-orders?limit=50&states=running&types=test&featureId=feat-1",
    );
    expect(calls[0]).not.toContain("milestone=");
  });

  it("turns a 403 into the client error a screen can classify", async () => {
    const loader = createBoardLoader({
      projectId: "p-1",
      fetch: async () =>
        new Response(JSON.stringify({ code: "FORBIDDEN", message: "无权" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    });

    await expect(loader(BASE_QUERY)).rejects.toMatchObject({ code: "FORBIDDEN", status: 403, retryable: false });
  });

  it("keeps a server failure retryable", async () => {
    const loader = createBoardLoader({
      projectId: "p-1",
      fetch: async () => new Response("boom", { status: 500 }),
    });

    const error = await loader(BASE_QUERY).catch((thrown: unknown) => thrown);
    expect(classifyBoardFailure(error).retryable).toBe(true);
    expect(BOARD_QUERY_KEY).toEqual(["work-orders", "board"]);
  });
});
