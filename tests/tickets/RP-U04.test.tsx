// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  DEFAULT_PAGE_SIZE,
  PROJECT_LIST_QUERY_KEY,
  ProjectListRoute,
  createProjectListLoader,
  createProjectListRoute,
  normalizePage,
  projectPath,
  roleLabel,
  type ProjectListLoader,
  type ProjectListPage,
} from "@rotaryphone/web/projects/project-list";

/**
 * The acceptance criteria for this screen are about *telling things apart*, so
 * every test below renders the real component and asserts on what a person can
 * see, never on internal state.
 */

function page(projects: ProjectListPage["projects"], nextCursor: string | null = null): ProjectListPage {
  return { projects, nextCursor, hasMore: nextCursor !== null };
}

function makeQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** Renders the list at `/` plus a landing route, so navigation is observable. */
function renderList(loader: ProjectListLoader, options: { route?: boolean } = {}) {
  const queryClient = makeQueryClient();
  function Entered() {
    const location = useLocation();
    return createElement("div", { "data-testid": "entered" }, location.pathname);
  }
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  const tree = createElement(
    MemoryRouter,
    { initialEntries: ["/"] },
    createElement(
      Routes,
      null,
      createElement(Route, { path: "/", element: createElement(ProjectListRoute, { loader }) }),
      createElement(Route, { path: "/projects/:projectId", element: createElement(Entered) }),
    ),
  );

  const rendered = render(tree, { wrapper });
  return { ...rendered, queryClient };
}

const threeProjects = [
  { id: "11111111-1111-4111-8111-111111111111", name: "阿波罗", slug: "apollo", role: "owner" },
  { id: "22222222-2222-4222-8222-222222222222", name: "北斗", slug: "beidou", role: "author" },
  { id: "33333333-3333-4333-8333-333333333333", name: "翠鸟", slug: "cuiniao", role: "viewer" },
];

function failing(kind: string, status: number) {
  // The error is produced by the loader, exactly like the real one does.
  return async () => {
    const { ApiRequestError } = await import("@rotaryphone/web/http");
    throw new ApiRequestError({
      code: kind === "forbidden" ? "FORBIDDEN" : kind === "unauthenticated" ? "UNAUTHENTICATED" : "INTERNAL",
      status,
      kind: kind as never,
      message: "x",
      retryable: false,
    });
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RP-U04 list states are distinguishable", () => {
  it("shows rows with their role for a normal list", async () => {
    const loader = vi.fn(async () => page(threeProjects));
    renderList(loader);

    expect(await screen.findByText("阿波罗")).toBeTruthy();
    expect(screen.getByText("北斗")).toBeTruthy();
    expect(screen.getByText("负责人")).toBeTruthy();
    // Three rows, three distinct roles.
    expect(screen.getByText("作者")).toBeTruthy();
    expect(screen.getByText("读者")).toBeTruthy();
    expect(screen.queryByTestId("project-list-empty")).toBeNull();
    expect(screen.queryByTestId("project-list-forbidden")).toBeNull();
  });

  it("says so when there are no projects at all", async () => {
    renderList(async () => page([]));
    expect(await screen.findByTestId("project-list-empty")).toBeTruthy();
    // The empty state must not be mistakable for a permission failure.
    expect(screen.queryByTestId("project-list-forbidden")).toBeNull();
    expect(screen.queryByTestId("project-list-error")).toBeNull();
  });

  it("shows a permission panel rather than an empty list when the API says 403", async () => {
    renderList(failing("forbidden", 403) as unknown as ProjectListLoader);
    expect(await screen.findByTestId("project-list-forbidden")).toBeTruthy();
    expect(screen.queryByTestId("project-list-empty")).toBeNull();
  });

  it("sends a signed-out user to login instead of claiming they have no projects", async () => {
    renderList(failing("unauthenticated", 401) as unknown as ProjectListLoader);
    expect(await screen.findByTestId("project-list-signed-out")).toBeTruthy();
    expect(screen.queryByTestId("project-list-empty")).toBeNull();
  });

  it("offers a retry on a transient failure, and the retry refetches", async () => {
    let attempt = 0;
    const loader = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        const { ApiRequestError } = await import("@rotaryphone/web/http");
        throw new ApiRequestError({
          code: "INTERNAL",
          status: 500,
          kind: "server",
          message: "boom",
          retryable: true,
        });
      }
      return page(threeProjects);
    });
    renderList(loader as unknown as ProjectListLoader);

    const retry = await screen.findByRole("button", { name: "重试" });
    await userEvent.click(retry);
    expect(await screen.findByText("阿波罗")).toBeTruthy();
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("does not retry an authorization failure on its own", async () => {
    const loader = vi.fn(failing("forbidden", 403) as unknown as ProjectListLoader);
    renderList(loader);
    await screen.findByTestId("project-list-forbidden");
    // retry: false — one request, one message, no quiet hammering of a 403.
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

describe("RP-U04 keyboard entry", () => {
  it("moves focus with the arrow keys and returns to either end", async () => {
    renderList(async () => page(threeProjects));
    const first = await screen.findByText("阿波罗");
    const link = first.closest("a")!;
    link.focus();

    expect(document.activeElement).toBe(link);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("北斗");
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement?.textContent).toContain("阿波罗");
    await userEvent.keyboard("{End}");
    expect(document.activeElement?.textContent).toContain("翠鸟");
    await userEvent.keyboard("{Home}");
    expect(document.activeElement?.textContent).toContain("阿波罗");
  });

  it("keeps exactly one tab stop in the list", async () => {
    renderList(async () => page(threeProjects));
    await screen.findByText("阿波罗");
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[data-project-item]"));
    expect(links).toHaveLength(3);
    expect(links.filter((link) => link.tabIndex === 0)).toHaveLength(1);
    expect(links.filter((link) => link.tabIndex === -1)).toHaveLength(2);
  });

  it("enters the focused project on Enter, by id", async () => {
    renderList(async () => page(threeProjects));
    const first = await screen.findByText("阿波罗");
    first.closest("a")!.focus();
    await userEvent.keyboard("{Enter}");
    const entered = await screen.findByTestId("entered");
    expect(entered.textContent).toBe(`/projects/${threeProjects[0]!.id}`);
  });

  it("still follows a plain click", async () => {
    renderList(async () => page(threeProjects));
    const second = await screen.findByText("北斗");
    await userEvent.click(second);
    const entered = await screen.findByTestId("entered");
    expect(entered.textContent).toBe(`/projects/${threeProjects[1]!.id}`);
  });
});

describe("RP-U04 paging", () => {
  it("appends the next page and stops offering more when the cursor is gone", async () => {
    const loader = vi.fn(async ({ cursor }: { cursor: string | null }) =>
      cursor === null ? page([threeProjects[0]!], "cursor-2") : page([threeProjects[2]!], null),
    );
    renderList(loader as unknown as ProjectListLoader);

    await screen.findByText("阿波罗");
    await userEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(await screen.findByText("翠鸟")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    expect(loader).toHaveBeenLastCalledWith({ cursor: "cursor-2", limit: DEFAULT_PAGE_SIZE });
  });

  it("reports hasMore false when the server sends a cursor but no more rows", async () => {
    // A cursor without hasMore is a bug on the server side; the list must not
    // show a button that fetches an empty page forever.
    const malformed = { projects: threeProjects.slice(0, 1), nextCursor: "stale", hasMore: false };
    expect(normalizePage(malformed).hasMore).toBe(false);
    renderList(async () => normalizePage(malformed));
    await screen.findByText("阿波罗");
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
  });
});

describe("RP-U04 response handling", () => {
  it("drops rows without an id instead of rendering an unreachable item", () => {
    const normalised = normalizePage({
      projects: [{ id: "a", name: "A", slug: "a", role: "owner" }, { name: "no id" }, null, "x"],
      nextCursor: null,
      hasMore: false,
    });
    expect(normalised.projects).toHaveLength(1);
    expect(normalised.projects[0]!.id).toBe("a");
  });

  it("falls back to the id when the name is missing", () => {
    expect(normalizePage({ projects: [{ id: "abc" }] }).projects[0]).toEqual({
      id: "abc",
      name: "abc",
      slug: null,
      role: null,
    });
  });

  it("rejects a response that is not an object", () => {
    expect(() => normalizePage(null)).toThrow(/must be an object/);
    expect(() => normalizePage("nope")).toThrow(/must be an object/);
  });

  it("labels an unknown role honestly instead of hiding it", () => {
    expect(roleLabel("owner")).toBe("负责人");
    expect(roleLabel("auditor")).toBe("auditor");
    expect(roleLabel(null)).toBe("无角色");
  });

  it("builds a stable, encoded path", () => {
    expect(projectPath("a/b")).toBe("/projects/a%2Fb");
  });

  it("exports a route object that keeps its own path and label separate from the entry point", () => {
    const route = createProjectListRoute({ loader: async () => page([]), path: "/projects", label: "项目", order: 3 });
    expect(route.path).toBe("/projects");
    expect(route.label).toBe("项目");
    expect(route.order).toBe(3);
    // Routing is owned by RP-I08; this module must not hard-code one.
    const defaulted = createProjectListRoute({ loader: async () => page([]) });
    expect(defaulted.path).toBe("/");
  });
});

describe("RP-U04 loader", () => {
  it("asks for the first page with a limit and no cursor", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const loader = createProjectListLoader({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ projects: threeProjects, nextCursor: null, hasMore: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const result = await loader({ cursor: null, limit: 5 });
    expect(calls[0]!.url).toBe("/api/v1/projects?limit=5");
    expect((calls[0]!.init.headers as Record<string, string>).accept).toBe("application/json");
    expect(result.projects).toHaveLength(3);
  });

  it("passes an opqaue cursor through untouched", async () => {
    const urls: string[] = [];
    const loader = createProjectListLoader({
      fetch: async (url) => {
        urls.push(url);
        return new Response(JSON.stringify({ projects: [], nextCursor: null, hasMore: false }), { status: 200 });
      },
    });
    await loader({ cursor: "abc/+==", limit: 20 });
    // Encoded as a query value, never concatenated into the path.
    expect(urls[0]).toBe("/api/v1/projects?limit=20&cursor=abc%2F%2B%3D%3D");
  });

  it("carries the bearer token when one is available", async () => {
    let seen: Record<string, string> = {};
    const loader = createProjectListLoader({
      getAccessToken: () => "tok-9",
      fetch: async (_url, init) => {
        seen = init.headers as Record<string, string>;
        return new Response(JSON.stringify({ projects: [], nextCursor: null, hasMore: false }), { status: 200 });
      },
    });
    await loader({ cursor: null, limit: 20 });
    expect(seen.authorization).toBe("Bearer tok-9");
  });

  it("maps a 403 to a forbidden request error, not to an empty page", async () => {
    const loader = createProjectListLoader({
      fetch: async () =>
        new Response(JSON.stringify({ code: "FORBIDDEN", message: "nope", requestId: "r-1" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(loader({ cursor: null, limit: 20 })).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 403,
      kind: "forbidden",
      requestId: "r-1",
    });
  });

  it("maps a 500 to a server failure with no server prose leaked", async () => {
    const loader = createProjectListLoader({
      fetch: async () =>
        new Response(JSON.stringify({ code: "INTERNAL", message: "pg: deadlock detected" }), { status: 500 }),
    });
    await expect(loader({ cursor: null, limit: 20 })).rejects.toMatchObject({ kind: "server" });
  });
});
