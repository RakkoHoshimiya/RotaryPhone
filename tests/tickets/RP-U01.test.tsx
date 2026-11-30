// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { MemoryRouter, NavLink } from "react-router-dom";
import { AppShell, NotFoundPage, type ShellRoute } from "@rotaryphone/web";

/** A screen that only proves it was mounted by the router, not imported by the shell. */
function FixtureScreen({ title }: { title: string }) {
  return <h1>{title}</h1>;
}

function routes(): ShellRoute[] {
  return [
    { path: "/", element: <FixtureScreen title="首页" />, label: "首页", order: 1, index: true },
    { path: "/orders", element: <FixtureScreen title="工单" />, label: "工单", order: 2 },
    { path: "/orders/:id", element: <FixtureScreen title="工单详情" /> },
  ];
}

function renderShell(path: string, overrides: Partial<Parameters<typeof AppShell>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppShell routes={routes()} initialEntries={[path]} queryClient={client} {...overrides} />);
}

describe("RP-U01 AppShell mounting", () => {
  it("mounts a single route table on its own", async () => {
    renderShell("/orders");
    expect(await screen.findByRole("heading", { name: "工单" })).toBeTruthy();
  });

  it("renders the menu from labelled routes only", async () => {
    renderShell("/");
    const menu = await screen.findByRole("navigation", { name: "主菜单" });
    const links = within(menu).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["首页", "工单"]);
  });

  it("keeps the shell out of the way of nested paths", async () => {
    renderShell("/orders/42");
    expect(await screen.findByRole("heading", { name: "工单详情" })).toBeTruthy();
  });
});

describe("RP-U01 keyboard menu", () => {
  it("walks the menu with arrow keys, Home and End", async () => {
    const user = userEvent.setup();
    renderShell("/");

    const menu = await screen.findByRole("navigation", { name: "主菜单" });
    const [home, orders] = within(menu).getAllByRole("link") as HTMLAnchorElement[];
    home?.focus();

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(orders);

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(home); // wraps forward

    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(orders); // wraps backward

    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(home);

    await user.keyboard("{End}");
    expect(document.activeElement).toBe(orders);
  });

  it("reaches every menu entry by Tab, so the menu works without arrow keys", async () => {
    const user = userEvent.setup();
    renderShell("/");

    await screen.findByRole("navigation", { name: "主菜单" });
    await user.tab(); // skip link
    await user.tab(); // first menu entry
    expect(document.activeElement?.textContent).toBe("首页");
    await user.tab();
    expect(document.activeElement?.textContent).toBe("工单");
  });

  it("navigates when a menu entry is activated from the keyboard", async () => {
    const user = userEvent.setup();
    renderShell("/");

    const menu = await screen.findByRole("navigation", { name: "主菜单" });
    (within(menu).getAllByRole("link")[1] as HTMLAnchorElement).focus();
    await user.keyboard("{Enter}");

    // The menu is a set of real links, so the router owns the transition; the
    // shell must not swallow it.
    expect(await screen.findByRole("heading", { name: "工单" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "工单" })).toBeInTheDocument();
  });
});

describe("RP-U01 unknown URLs", () => {
  it("renders the 404 for a URL no route claims", async () => {
    renderShell("/nope/at/all");
    expect(await screen.findByRole("heading", { name: "页面不存在" })).toBeTruthy();
  });

  it("keeps the shell chrome around the 404", async () => {
    renderShell("/nope");
    expect(await screen.findByRole("navigation", { name: "主菜单" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "返回首页" })).toBeTruthy();
  });

  it("exports NotFoundPage on its own for reuse inside any router", async () => {
    render(
      <MemoryRouter initialEntries={["/typo"]}>
        <NotFoundPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "页面不存在" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toHaveAttribute("href", "/");
  });
});

describe("RP-U01 query container and session chrome", () => {
  function Counter() {
    const query = useQuery({ queryKey: ["fixture"], queryFn: async () => 7 });
    return <p>count {query.data ?? "loading"}</p>;
  }

  it("provides a QueryClient to screen components", async () => {
    render(
      <AppShell
        routes={[{ path: "/", element: <Counter />, label: "计数" }]}
        initialEntries={["/"]}
        queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      />,
    );
    await waitFor(() => expect(screen.getByText("count 7")).toBeTruthy());
  });

  it("creates its own QueryClient when none is injected", async () => {
    render(<AppShell routes={[{ path: "/", element: <Counter /> }]} initialEntries={["/"]} />);
    await waitFor(() => expect(screen.getByText("count 7")).toBeTruthy());
  });

  it("shows the minimal login state", async () => {
    renderShell("/");
    expect(await screen.findByRole("status")).toHaveTextContent("未登录");
  });

  it("shows the signed-in identity when a session is supplied", async () => {
    renderShell("/", { session: { status: "authenticated", displayName: "张三" } });
    expect(await screen.findByRole("status")).toHaveTextContent("已登录：张三");
  });

  it("marks the active menu entry", async () => {
    renderShell("/orders");
    const menu = await screen.findByRole("navigation", { name: "主菜单" });
    const active = within(menu)
      .getAllByRole("link")
      .find((link) => link.getAttribute("aria-current") === "page");
    expect(active?.textContent).toBe("工单");
  });
});

describe("RP-U01 route table contract", () => {
  it("accepts plain react-router links inside screens", async () => {
    function Screen() {
      return <NavLink to="/orders">去工单</NavLink>;
    }
    render(
      <AppShell routes={[{ path: "/", element: <Screen /> }]} initialEntries={["/"]} />,
    );
    expect(await screen.findByRole("link", { name: "去工单" })).toBeTruthy();
  });
});
