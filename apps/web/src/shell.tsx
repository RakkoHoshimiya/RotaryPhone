import { createContext, useContext, useMemo, useRef, type KeyboardEvent } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  NavLink,
  Outlet,
  RouterProvider,
  createBrowserRouter,
  createMemoryRouter,
  type RouteObject,
} from "react-router-dom";

/**
 * One screen of the shell: a route object plus the menu metadata the shell needs
 * to render its navigation. Routes without a `label` still render, they just do
 * not appear in the menu (detail pages, the catch-all, redirects).
 */
export interface ShellRoute extends Omit<RouteObject, "children"> {
  /** Menu text. Omit for routes that must not be reachable from the menu. */
  label?: string;
  /** Menu entry order; routes without it sort after labelled ones, in input order. */
  order?: number;
}

/** Minimal login state. Real sessions arrive with the auth tickets. */
export type ShellSession =
  | { status: "anonymous" }
  | { status: "authenticated"; displayName: string };

export interface AppShellProps {
  routes: ShellRoute[];
  /**
   * Mount the shell at a fixed history instead of the browser's. Pass this in
   * tests and single-route fixtures; leave it out in the real application.
   */
  initialEntries?: string[];
  /** Injected so tests can share a client and screens can be isolated. */
  queryClient?: QueryClient;
  session?: ShellSession;
}

const ANONYMOUS: ShellSession = { status: "anonymous" };

/**
 * 会话放在 Context 里，而不是做成路由元素的 prop。
 *
 * 让它进 `useMemo` 的依赖，就等于「登录状态一变，整个 Router 重建」——
 * 所有子页面的 `useState`、滚动位置、正在填的表单全部丢掉。宿主每次渲染
 * 传一个新对象，这个代价就按每次渲染计。
 */
const SessionContext = createContext<ShellSession>(ANONYMOUS);

/** Menu order is explicit where given, stable where not. */
function menuItems(routes: ShellRoute[]): Array<{ path: string; label: string }> {
  return routes
    .map((route, index) => ({ route, index }))
    .filter(({ route }) => typeof route.label === "string" && route.path !== undefined)
    .sort((a, b) => {
      const ao = a.route.order ?? Number.MAX_SAFE_INTEGER;
      const bo = b.route.order ?? Number.MAX_SAFE_INTEGER;
      return ao === bo ? a.index - b.index : ao - bo;
    })
    .map(({ route }) => ({ path: route.path as string, label: route.label as string }));
}

/**
 * Arrow keys walk the menu, Home/End jump to the ends, and every entry is a real
 * link so Tab and Enter keep working on their own.
 */
function Menu({ items }: { items: Array<{ path: string; label: string }> }) {
  const nav = useRef<HTMLElement | null>(null);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const links = Array.from(
      nav.current?.querySelectorAll<HTMLAnchorElement>("a[data-menu-item]") ?? [],
    );
    if (links.length === 0) return;

    const current = links.indexOf(document.activeElement as HTMLAnchorElement);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowDown":
        next = current < 0 ? 0 : (current + 1) % links.length;
        break;
      case "ArrowUp":
        next = current <= 0 ? links.length - 1 : current - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = links.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    links[next]?.focus();
  }

  return (
    <nav ref={nav} aria-label="主菜单" onKeyDown={onKeyDown} className="shell-menu">
      <ul>
        {items.map((item) => (
          <li key={item.path}>
            <NavLink
              to={item.path}
              data-menu-item=""
              className={({ isActive }) => (isActive ? "shell-menu-link is-active" : "shell-menu-link")}
            >
              {item.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function SessionBadge({ session }: { session: ShellSession }) {
  return (
    <p className="shell-session" role="status">
      {session.status === "authenticated" ? `已登录：${session.displayName}` : "未登录"}
    </p>
  );
}

/**
 * Base theme and layout. Inline so the shell owns its whole appearance without
 * a stylesheet the wiring tickets would have to keep in sync; screens that need
 * more can add their own classes on top of these.
 */
function ShellStyles() {
  return (
    <style>{`
      .shell { display: flex; flex-direction: column; min-height: 100vh; font-family: system-ui, sans-serif; }
      .shell-skip { position: absolute; left: -9999px; }
      .shell-skip:focus { left: 1rem; top: 1rem; z-index: 10; background: Canvas; padding: .5rem; }
      .shell-header { display: flex; flex-wrap: wrap; align-items: center; gap: 1rem; padding: .5rem 1rem; border-bottom: 1px solid color-mix(in srgb, CanvasText 20%, transparent); }
      .shell-brand { margin: 0; font-weight: 700; letter-spacing: .02em; }
      .shell-menu ul { display: flex; flex-wrap: wrap; gap: .25rem; list-style: none; margin: 0; padding: 0; }
      .shell-menu-link { display: inline-block; padding: .375rem .625rem; border-radius: .375rem; color: inherit; text-decoration: none; }
      .shell-menu-link:hover { background: color-mix(in srgb, CanvasText 8%, transparent); }
      .shell-menu-link.is-active { background: color-mix(in srgb, Highlight 22%, transparent); font-weight: 600; }
      .shell-menu-link:focus-visible, .shell-not-found a:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
      .shell-session { margin: 0 0 0 auto; font-size: .875rem; opacity: .8; }
      .shell-main { flex: 1; padding: 1rem; }
      .shell-not-found { max-width: 32rem; }
      @media (prefers-color-scheme: dark) { .shell { color-scheme: dark; } }
    `}</style>
  );
}

/** Rendered for any URL the route table does not claim. */
export function NotFoundPage() {
  return (
    <section aria-labelledby="not-found-title" className="shell-not-found">
      <h1 id="not-found-title">页面不存在</h1>
      <p>检查地址，或返回首页继续。</p>
      <NavLink to="/">返回首页</NavLink>
    </section>
  );
}

/**
 * Chrome around every screen: skip link, menu, session badge, main region.
 * The screens themselves are injected as route objects, never imported here, so
 * one ticket can mount a single route without touching the shell.
 */
function ShellLayout({ items }: { items: Array<{ path: string; label: string }> }) {
  const session = useContext(SessionContext);
  return (
    <div className="shell">
      <ShellStyles />
      <a className="shell-skip" href="#shell-main">
        跳到主内容
      </a>
      <header className="shell-header">
        <p className="shell-brand">RotaryPhone</p>
        <Menu items={items} />
        <SessionBadge session={session} />
      </header>
      <main id="shell-main" className="shell-main">
        <Outlet />
      </main>
    </div>
  );
}

function defaultQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/**
 * Root container: query client, router, and the layout. Both wiring tickets
 * (RP-I08, RP-I09) compose their route tables through this one entry point.
 */
export function AppShell({ routes, initialEntries, queryClient, session = ANONYMOUS }: AppShellProps) {
  const { router, client, items } = useMemo(() => {
    const items = menuItems(routes);
    const routeTable: RouteObject[] = [
      {
        element: <ShellLayout items={items} />,
        children: [...routes, { path: "*", element: <NotFoundPage /> }],
      },
    ];
    const router =
      initialEntries === undefined
        ? createBrowserRouter(routeTable)
        : createMemoryRouter(routeTable, { initialEntries });
    return { router, client: queryClient ?? defaultQueryClient(), items };
    // `session` 不在这里：它经由 Context 下发，变化时只更新徽标，不重建 Router。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routes, initialEntries, queryClient]);

  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <RouterProvider router={router} />
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
