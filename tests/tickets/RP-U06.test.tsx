// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  FEATURE_LIST_PAGE_SIZE,
  FEATURE_LIST_QUERY_KEY,
  MAX_SEARCH_LENGTH,
  NO_MILESTONE,
  clearFeatureListFilters,
  classifyFeatureListFailure,
  createFeatureListLoader,
  createFeatureListRoute,
  featureListSearch,
  featurePath,
  FeatureListRoute,
  isFeatureListFiltered,
  normalizeFeatureListPage,
  parseFeatureListQuery,
  withFilterPatch,
  type FeatureListLoader,
  type FeatureListPage,
  type FeatureListQuery,
  type FeatureListRow,
} from "@rotaryphone/web/features/feature-list";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const BASE_QUERY: FeatureListQuery = {
  q: "",
  ownerId: null,
  milestoneId: null,
  cursor: null,
  limit: FEATURE_LIST_PAGE_SIZE,
};

function row(overrides: Partial<FeatureListRow> = {}): FeatureListRow {
  return {
    id: "f-1",
    key: "FEAT-001",
    number: 1,
    title: "座席接管",
    summary: "把会话从机器人手里接过",
    ownerId: "alice",
    milestoneId: null,
    version: 1,
    ...overrides,
  };
}

function page(overrides: Partial<FeatureListPage> = {}): FeatureListPage {
  return { features: [], nextCursor: null, hasMore: false, eventWatermark: null, ...overrides };
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200;
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function client(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  });
}

function renderList(props: {
  query?: FeatureListQuery;
  loader: FeatureListLoader;
  onQueryChange?: (next: FeatureListQuery) => void;
  owners?: readonly { id: string; label: string }[];
  milestones?: readonly { id: string; label: string }[];
  ignoredParams?: readonly string[];
}) {
  const query = props.query ?? BASE_QUERY;
  const qc = client();
  const result = render(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        { initialEntries: [`/features${featureListSearch(query)}`] },
        createElement(FeatureListRoute, {
          query,
          loader: props.loader,
          onQueryChange: props.onQueryChange,
          owners: props.owners,
          milestones: props.milestones,
          queryClient: qc,
          ignoredParams: props.ignoredParams,
        }),
      ),
    ),
  );
  return { ...result, queryClient: qc };
}

describe("parseFeatureListQuery", () => {
  it("reads an empty query string as no filter at all", () => {
    const { query, ignored } = parseFeatureListQuery("");
    expect(query).toEqual(BASE_QUERY);
    expect(ignored).toEqual([]);
  });

  it("accepts a leading question mark and trims the keyword", () => {
    const { query } = parseFeatureListQuery("?q=%20%E6%8E%A5%E7%AE%A1%20&owner=alice");
    expect(query.q).toBe("接管");
    expect(query.ownerId).toBe("alice");
  });

  it("treats an all-whitespace keyword as absent rather than as a phrase", () => {
    const { query } = parseFeatureListQuery("?q=%20%20%20");
    expect(query.q).toBe("");
  });

  it("keeps the sentinel that selects features without a milestone", () => {
    const { query } = parseFeatureListQuery("?milestone=none");
    expect(query.milestoneId).toBe(NO_MILESTONE);
  });

  it("keeps a real milestone id as-is", () => {
    const { query } = parseFeatureListQuery("?milestone=m-42");
    expect(query.milestoneId).toBe("m-42");
  });

  it("drops an empty owner instead of filtering on the empty string", () => {
    const { query } = parseFeatureListQuery("?owner=");
    expect(query.ownerId).toBeNull();
  });

  it("falls back to the default page size for nonsense limits", () => {
    for (const raw of ["0", "-3", "abc", "1000", ""]) {
      const { query } = parseFeatureListQuery(`?limit=${raw}`);
      expect(query.limit).toBe(FEATURE_LIST_PAGE_SIZE);
    }
  });

  it("honours a limit inside the accepted range", () => {
    expect(parseFeatureListQuery("?limit=50").query.limit).toBe(50);
    expect(parseFeatureListQuery("?limit=100").query.limit).toBe(100);
  });

  it("truncates an over-long keyword instead of rejecting it", () => {
    const { query } = parseFeatureListQuery(`?q=${"x".repeat(MAX_SEARCH_LENGTH + 50)}`);
    expect(query.q).toHaveLength(MAX_SEARCH_LENGTH);
  });

  it("reports parameters the screen has no meaning for", () => {
    const { ignored } = parseFeatureListQuery("?q=a&state=open&sort=title&state=closed");
    expect(ignored).toEqual(["state", "sort"]);
  });

  it("carries the cursor through unchanged", () => {
    expect(parseFeatureListQuery("?cursor=wo%3A7").query.cursor).toBe("wo:7");
  });
});

describe("featureListSearch", () => {
  it("omits every default so an unfiltered list has a clean URL", () => {
    expect(featureListSearch(BASE_QUERY)).toBe("");
  });

  it("round-trips a fully populated query", () => {
    const query: FeatureListQuery = {
      q: "接管",
      ownerId: "alice",
      milestoneId: NO_MILESTONE,
      cursor: "c-1",
      limit: 50,
    };
    expect(parseFeatureListQuery(featureListSearch(query)).query).toEqual(query);
  });

  it("percent-encodes the keyword so a shared link survives a Chinese phrase", () => {
    const search = featureListSearch({ ...BASE_QUERY, q: "座席 接管" });
    expect(search).not.toContain(" ");
    expect(parseFeatureListQuery(search).query.q).toBe("座席 接管");
  });
});

describe("withFilterPatch", () => {
  it("resets the cursor on every patch, even one that changes nothing else", () => {
    const next = withFilterPatch({ ...BASE_QUERY, cursor: "c-9", q: "a" }, { ownerId: "bob" });
    expect(next.cursor).toBeNull();
    expect(next.q).toBe("a");
    expect(next.ownerId).toBe("bob");
  });

  it("resets the cursor even when the patch is empty", () => {
    expect(withFilterPatch({ ...BASE_QUERY, cursor: "c-1" }, {}).cursor).toBeNull();
  });

  it("trims a pasted keyword", () => {
    expect(withFilterPatch(BASE_QUERY, { q: "  接管  " }).q).toBe("接管");
  });

  it("normalises an empty-string owner to null", () => {
    expect(withFilterPatch(BASE_QUERY, { ownerId: "" }).ownerId).toBeNull();
  });

  it("replaces the cursor only when the caller asks for one explicitly", () => {
    // Paging is not a filter change: the caller passes the next cursor after a
    // successful page read, and that must survive.
    const paged = withFilterPatch(BASE_QUERY, { cursor: "c-2" });
    expect(paged.cursor).toBe("c-2");
  });
});

describe("clearFeatureListFilters", () => {
  it("drops the filters but keeps the page size the user chose", () => {
    const cleared = clearFeatureListFilters({
      q: "a",
      ownerId: "alice",
      milestoneId: NO_MILESTONE,
      cursor: "c-1",
      limit: 50,
    });
    expect(cleared).toEqual({ ...BASE_QUERY, limit: 50 });
  });
});

describe("isFeatureListFiltered", () => {
  it("is false for an unfiltered list even while paging", () => {
    expect(isFeatureListFiltered({ ...BASE_QUERY, cursor: "c-3" })).toBe(false);
  });

  it("is true for any of the three filters", () => {
    expect(isFeatureListFiltered({ ...BASE_QUERY, q: "a" })).toBe(true);
    expect(isFeatureListFiltered({ ...BASE_QUERY, ownerId: "alice" })).toBe(true);
    expect(isFeatureListFiltered({ ...BASE_QUERY, milestoneId: NO_MILESTONE })).toBe(true);
  });
});

describe("normalizeFeatureListPage", () => {
  it("reads the rows and the cursor", () => {
    const page = normalizeFeatureListPage({
      features: [row(), row({ id: "f-2", key: "FEAT-002", number: 2 })],
      nextCursor: "c-2",
      hasMore: true,
      eventWatermark: "12",
    });
    expect(page.features).toHaveLength(2);
    expect(page.nextCursor).toBe("c-2");
    expect(page.hasMore).toBe(true);
    expect(page.eventWatermark).toBe("12");
  });

  it("drops a row without an id rather than rendering an unreachable one", () => {
    const page = normalizeFeatureListPage({ features: [row(), { title: "no id" }], nextCursor: null });
    expect(page.features.map((entry) => entry.id)).toEqual(["f-1"]);
  });

  it("falls back to the id when the key is missing", () => {
    const page = normalizeFeatureListPage({ features: [{ id: "f-9" }] });
    expect(page.features[0]?.key).toBe("f-9");
    expect(page.features[0]?.title).toBe("f-9");
    expect(page.features[0]?.milestoneId).toBeNull();
  });

  it("never claims more pages without a cursor to reach them", () => {
    const page = normalizeFeatureListPage({ features: [row()], nextCursor: null, hasMore: true });
    expect(page.hasMore).toBe(false);
  });

  it("throws on a body that is not an object", () => {
    expect(() => normalizeFeatureListPage(null)).toThrow(TypeError);
    expect(() => normalizeFeatureListPage("[]")).toThrow(TypeError);
  });
});

describe("createFeatureListLoader", () => {
  it("requires a project so a request can never be project-less", () => {
    expect(() => createFeatureListLoader({ projectId: "" })).toThrow(TypeError);
    expect(() => createFeatureListLoader({ projectId: "   " })).toThrow(TypeError);
  });

  it("builds a project-scoped URL with the API's parameter names", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(page({ features: [row()] })));
    const loader = createFeatureListLoader({ projectId: "p-1", fetch: fetchMock, limit: 20 });
    await loader({ q: "接管", ownerId: "alice", milestoneId: NO_MILESTONE, cursor: "c-1", limit: 20 });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url, "http://x");
    expect(parsed.pathname).toBe("/api/v1/projects/p-1/features");
    expect(parsed.searchParams.get("q")).toBe("接管");
    // The screen's URL says `owner`/`milestone`; the API says `ownerId`/`milestoneId`.
    expect(parsed.searchParams.get("ownerId")).toBe("alice");
    expect(parsed.searchParams.get("milestoneId")).toBe(NO_MILESTONE);
    expect(parsed.searchParams.get("cursor")).toBe("c-1");
    expect(parsed.searchParams.get("limit")).toBe("20");
    expect(init.method).toBe("GET");
  });

  it("omits parameters that are not filtering anything", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(page()));
    const loader = createFeatureListLoader({ projectId: "p-1", fetch: fetchMock });
    await loader(BASE_QUERY);

    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const parsed = new URL(url, "http://x");
    expect(parsed.searchParams.has("q")).toBe(false);
    expect(parsed.searchParams.has("ownerId")).toBe(false);
    expect(parsed.searchParams.has("milestoneId")).toBe(false);
    expect(parsed.searchParams.has("cursor")).toBe(false);
  });

  it("follows the caller's page size so cursors stay consistent across pages", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(page()));
    const loader = createFeatureListLoader({ projectId: "p-1", fetch: fetchMock, limit: 20 });
    await loader({ ...BASE_QUERY, limit: 50 });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(new URL(url, "http://x").searchParams.get("limit")).toBe("50");
  });

  it("sends the bearer token when the session has one", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(page()));
    const loader = createFeatureListLoader({
      projectId: "p-1",
      fetch: fetchMock,
      getAccessToken: () => "t-1",
    });
    await loader(BASE_QUERY);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t-1");
  });

  it("maps a 403 to a forbidden failure carrying the server's message", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: "FORBIDDEN", message: "无权查看" }, { status: 403 }),
    );
    const loader = createFeatureListLoader({ projectId: "p-1", fetch: fetchMock });
    await expect(loader(BASE_QUERY)).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      kind: "forbidden",
      message: "无权查看",
      retryable: false,
    });
  });

  it("marks a 5xx retryable and a 422 not", async () => {
    const server = vi.fn(async () => jsonResponse({ code: "INTERNAL" }, { status: 503 }));
    await expect(
      createFeatureListLoader({ projectId: "p-1", fetch: server })(BASE_QUERY),
    ).rejects.toMatchObject({ kind: "server", retryable: true });

    const invalid = vi.fn(async () => jsonResponse({ code: "VALIDATION_FAILED", message: "milestoneId 不是有效 UUID" }, { status: 422 }));
    await expect(
      createFeatureListLoader({ projectId: "p-1", fetch: invalid })(BASE_QUERY),
    ).rejects.toMatchObject({ kind: "invalid", retryable: false, message: "milestoneId 不是有效 UUID" });
  });

  it("keeps the response's x-request-id when the body has none", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: "INTERNAL" }, { status: 500, headers: { "x-request-id": "req-7" } }),
    );
    await expect(
      createFeatureListLoader({ projectId: "p-1", fetch: fetchMock })(BASE_QUERY),
    ).rejects.toMatchObject({ requestId: "req-7" });
  });
});

describe("classifyFeatureListFailure", () => {
  const error = (init: { kind: "forbidden" | "unauthenticated" | "invalid" | "server" | "network" | "timeout"; status?: number; retryable?: boolean; message?: string }) =>
    new ApiRequestError({
      code: "INTERNAL",
      status: init.status ?? 500,
      kind: init.kind,
      message: init.message ?? "x",
      retryable: init.retryable ?? false,
    });

  it("tells a signed-out user to sign in rather than to create a feature", () => {
    expect(classifyFeatureListFailure(error({ kind: "unauthenticated", status: 401 })).kind).toBe("signed-out");
  });

  it("names the role problem for a 403", () => {
    expect(classifyFeatureListFailure(error({ kind: "forbidden", status: 403 })).kind).toBe("forbidden");
  });

  it("passes an invalid-filter message through verbatim", () => {
    const failure = classifyFeatureListFailure(error({ kind: "invalid", status: 422, message: "milestoneId 不是有效 UUID" }));
    expect(failure.kind).toBe("invalid");
    expect(failure.message).toBe("milestoneId 不是有效 UUID");
  });

  it("offers a retry for network and server failures", () => {
    expect(classifyFeatureListFailure(error({ kind: "network" })).retryable).toBe(true);
    expect(classifyFeatureListFailure(error({ kind: "server", status: 500 })).retryable).toBe(true);
    expect(classifyFeatureListFailure(error({ kind: "forbidden", status: 403 })).retryable).toBe(false);
  });

  it("survives something that is not an API error", () => {
    const failure = classifyFeatureListFailure(new Error("boom"));
    expect(failure.kind).toBe("unknown");
    expect(failure.message).toBe("发生了未预期的错误。");
  });
});

describe("FeatureListRoute", () => {
  it("renders one link per feature, pointing at the stable id", async () => {
    const loader: FeatureListLoader = async () => page({ features: [row(), row({ id: "f-2", key: "FEAT-002", title: "计费" })] });
    renderList({ loader });

    const links = await screen.findAllByTestId(/^feature-link-/);
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", featurePath("f-1"));
    expect(links[0]).toHaveTextContent("FEAT-001");
    expect(links[0]).toHaveTextContent("座席接管");
  });

  it("shows the empty-project panel when nothing is filtered and nothing exists", async () => {
    const loader: FeatureListLoader = async () => page();
    renderList({ loader });
    expect(await screen.findByTestId("feature-list-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("feature-list-filtered-empty")).not.toBeInTheDocument();
  });

  it("shows a different panel when a filter excluded everything, listing the conditions", async () => {
    const loader: FeatureListLoader = async () => page();
    renderList({
      loader,
      query: { ...BASE_QUERY, q: "接管", ownerId: "alice", milestoneId: NO_MILESTONE },
      owners: [{ id: "alice", label: "Alice" }],
      milestones: [{ id: "m-1", label: "第一期" }],
    });

    const panel = await screen.findByTestId("feature-list-filtered-empty");
    expect(panel).toHaveTextContent("关键字「接管」");
    expect(panel).toHaveTextContent("Alice");
    expect(panel).toHaveTextContent("未排期");
    expect(screen.queryByTestId("feature-list-empty")).not.toBeInTheDocument();
  });

  it("offers to clear the filters from the filtered-empty panel", async () => {
    const onQueryChange = vi.fn();
    const loader: FeatureListLoader = async () => page();
    renderList({ loader, query: { ...BASE_QUERY, q: "接管" }, onQueryChange });

    await userEvent.click(await screen.findByTestId("feature-list-clear-from-empty"));
    expect(onQueryChange).toHaveBeenCalledWith(BASE_QUERY);
  });

  it("does not fire a request per keystroke; the keyword only lands on submit", async () => {
    const loader = vi.fn<FeatureListLoader>(async () => page({ features: [row()] }));
    const onQueryChange = vi.fn();
    renderList({ loader, onQueryChange });

    await screen.findAllByTestId(/^feature-link-/);
    const callsBefore = loader.mock.calls.length;

    await userEvent.type(screen.getByTestId("feature-search"), "接管");
    expect(loader.mock.calls.length).toBe(callsBefore);
    expect(onQueryChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("feature-search-submit"));
    expect(onQueryChange).toHaveBeenCalledWith({ ...BASE_QUERY, q: "接管", cursor: null });
  });

  it("resets the cursor when a filter changes", async () => {
    const onQueryChange = vi.fn();
    const loader: FeatureListLoader = async () => page({ features: [row()] });
    renderList({
      loader,
      query: { ...BASE_QUERY, cursor: "c-5" },
      onQueryChange,
      owners: [
        { id: "alice", label: "Alice" },
        { id: "bob", label: "Bob" },
      ],
    });

    await screen.findAllByTestId(/^feature-link-/);
    await userEvent.selectOptions(screen.getByTestId("feature-owner"), "bob");

    const next = onQueryChange.mock.calls[0]![0] as FeatureListQuery;
    expect(next.ownerId).toBe("bob");
    expect(next.cursor).toBeNull();
  });

  it("resets the cursor when the milestone filter changes too", async () => {
    const onQueryChange = vi.fn();
    const loader: FeatureListLoader = async () => page({ features: [row()] });
    renderList({
      loader,
      query: { ...BASE_QUERY, cursor: "c-5" },
      onQueryChange,
      milestones: [{ id: "m-1", label: "第一期" }],
    });

    await screen.findAllByTestId(/^feature-link-/);
    await userEvent.selectOptions(screen.getByTestId("feature-milestone"), NO_MILESTONE);
    expect((onQueryChange.mock.calls[0]![0] as FeatureListQuery).cursor).toBeNull();
  });

  it("puts the next cursor into the request rather than into the page size", async () => {
    const loader = vi.fn<FeatureListLoader>(async (query) =>
      query.cursor === null
        ? page({ features: [row()], nextCursor: "c-2", hasMore: true })
        : page({ features: [row({ id: "f-2", key: "FEAT-002" })] }),
    );
    renderList({ loader });

    await screen.findAllByTestId(/^feature-link-/);
    await userEvent.click(screen.getByTestId("feature-list-more"));
    await waitFor(() => expect(screen.getAllByTestId(/^feature-link-/)).toHaveLength(2));
    expect(loader.mock.calls[1]![0]).toMatchObject({ cursor: "c-2", limit: FEATURE_LIST_PAGE_SIZE });
  });

  it("renders the failure panel with a retry that re-reads the page", async () => {
    let attempt = 0;
    const loader: FeatureListLoader = async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({ code: "INTERNAL", status: 500, kind: "server", message: "boom", retryable: true });
      }
      return page({ features: [row()] });
    };
    renderList({ loader });

    const panel = await screen.findByTestId("feature-list-error");
    expect(panel).toHaveTextContent("功能列表加载失败");
    await userEvent.click(screen.getByTestId("feature-list-retry"));
    await waitFor(() => expect(screen.getAllByTestId(/^feature-link-/)).toHaveLength(1));
  });

  it("does not offer a retry when the failure cannot change", async () => {
    const loader: FeatureListLoader = async () => {
      throw new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "无权", retryable: false });
    };
    renderList({ loader });
    expect(await screen.findByTestId("feature-list-error")).toHaveTextContent("你的项目角色看不到功能列表");
    expect(screen.queryByTestId("feature-list-retry")).not.toBeInTheDocument();
  });

  it("reports ignored URL parameters instead of silently narrowing nothing", async () => {
    const loader: FeatureListLoader = async () => page({ features: [row()] });
    renderList({ loader, ignoredParams: ["state", "sort", "page"] });
    const notice = await screen.findByTestId("feature-list-ignored");
    expect(notice).toHaveTextContent("state、sort、page");
  });

  it("uses the cache key that the SSE hook will invalidate", async () => {
    const loader = vi.fn<FeatureListLoader>(async () => page({ features: [row()] }));
    const { queryClient } = renderList({ loader });
    await screen.findAllByTestId(/^feature-link-/);
    const keys = queryClient.getQueryCache().getAll().map((entry) => entry.queryKey);
    expect(keys).toContainEqual([...FEATURE_LIST_QUERY_KEY, BASE_QUERY]);
  });

  it("labels an unassigned milestone and an unknown owner readably", async () => {
    const loader: FeatureListLoader = async () => page({ features: [row({ ownerId: "ghost", milestoneId: null })] });
    renderList({ loader, owners: [{ id: "alice", label: "Alice" }] });
    const link = await screen.findByTestId("feature-link-f-1");
    expect(link).toHaveTextContent("ghost");
    expect(link).toHaveTextContent("未排期");
  });

  it("hides the owner and milestone pickers when the caller supplied no options", async () => {
    const loader: FeatureListLoader = async () => page({ features: [row()] });
    renderList({ loader });
    await screen.findAllByTestId(/^feature-link-/);
    expect(screen.queryByTestId("feature-owner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("feature-milestone")).not.toBeInTheDocument();
  });
});

describe("createFeatureListRoute", () => {
  it("mounts at /features by default and is reachable from the menu", () => {
    const route = createFeatureListRoute({ loader: async () => page() });
    expect(route.path).toBe("/features");
    expect(route.label).toBe("功能");
    expect(route.order).toBe(2);
    expect(route.element).toBeTruthy();
  });

  it("lets the wiring ticket choose the path without touching this module", () => {
    const route = createFeatureListRoute({ loader: async () => page(), path: "/p/:id/features", label: "功能" });
    expect(route.path).toBe("/p/:id/features");
  });
});
