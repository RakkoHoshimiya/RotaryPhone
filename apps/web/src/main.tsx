/**
 * RP-I09 — 浏览器入口。
 *
 * `index.html` 一直写着 `/src/main.tsx` 却没有人实现它；这个文件补上那个空位。
 *
 * 入口只做四件事：读启动参数、装库、拼路由、给出"配置不对"和"渲染炸了"两条
 * 可见的出路。它绝不自己取数据——数据是各页面的 loader 的事。
 *
 * 三条必须写明的决定：
 *
 *   1. **项目与角色从启动参数来，不从 URL 来。** URL 是用户能改的；"我在这个
 *      项目里是管理员"不能由改地址决定。宿主（服务端渲染的引导脚本、
 *      桌面壳、嵌页）把 `data-project-id` 之类塞进页面，入口来读。
 *   2. **配置缺失时渲染一张说明页，不抛白屏。** 白屏让人以为是部署坏了。
 *   3. **错误边界放在很外面。** 一个页面的渲染错误不该让整站变成空白；至少
 *      要让人还能读到"出错了"并且回到项目概况。
 */

import { StrictMode } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createBrowserRouter } from "react-router-dom";

import { AppShell, NotFoundPage, type ShellRoute, type ShellSession } from "./shell.tsx";
import { createAppRoutes, landingPath, type AppRoutesOptions } from "./wiring/routes.tsx";
import type { ProjectRole } from "./wiring/project-pages.tsx";

/* ================================================================== */
/* 启动参数                                                            */
/* ================================================================== */

export interface BootstrapOptions {
  projectId: string;
  role: ProjectRole;
  /** 已登录的人的显示名；没有就是未登录。 */
  displayName?: string | null;
  /** API 前缀，默认 `/api/v1`（由 vite 的 `/api` 代理转到后端）。 */
  basePrefix?: string;
  /** 未登录时去哪个地址登录。没有就不跳，页面自己会显示只读内容。 */
  signInUrl?: string | null;
  /** 关掉工单层（嵌页用）。 */
  includeWorkOrders?: boolean;
}

export class BootstrapError extends Error {
  constructor(readonly field: "projectId" | "role") {
    super(field === "projectId" ? "页面没有拿到项目编号" : "页面没有拿到可用的项目角色");
    this.name = "BootstrapError";
  }
}

const ROLES: readonly string[] = ["owner", "admin", "author", "viewer"];

/**
 * 从 `document.querySelector("body")` 的 `data-*` 读启动参数。
 *
 * `data-` 属性只收字符串，所以这里既做解析也做校验：认不出的角色**不猜**，
 * 直接当配置缺失——猜成 viewer 会让管理员看不到自己的按钮，猜成 owner 更糟。
 */
export function readBootstrap(attributes: {
  get(name: string): string | null;
}): BootstrapOptions {
  const projectId = (attributes.get("data-project-id") ?? "").trim();
  if (projectId === "") throw new BootstrapError("projectId");

  const rawRole = (attributes.get("data-project-role") ?? "").trim();
  if (!ROLES.includes(rawRole)) throw new BootstrapError("role");

  const displayName = (attributes.get("data-display-name") ?? "").trim();
  const basePrefix = (attributes.get("data-api-prefix") ?? "").trim();
  const signInUrl = (attributes.get("data-sign-in-url") ?? "").trim();
  const includeWorkOrders = (attributes.get("data-include-work-orders") ?? "").trim();
  const rawToken = (attributes.get("data-token") ?? "").trim();

  return {
    projectId,
    role: rawRole as ProjectRole,
    displayName: displayName === "" ? null : displayName,
    ...(basePrefix === "" ? {} : { basePrefix }),
    signInUrl: signInUrl === "" ? null : signInUrl,
    ...(includeWorkOrders === "false" ? { includeWorkOrders: false } : {}),
    ...(rawToken === "" ? {} : { token: rawToken }),
  } as BootstrapOptions & { token?: string };
}

/* ================================================================== */
/* 配置缺失页                                                          */
/* ================================================================== */

function ConfigurationNotice({ message, signInUrl }: { message: string; signInUrl?: string | null }): ReactElement {
  return (
    <main className="wiring-notice" data-testid="bootstrap-error" role="alert">
      <h1>这个页面缺少启动参数</h1>
      <p>{message}</p>
      <p>
        页面需要宿主告诉它"当前是哪个项目、我在这里是什么角色"。这不是登录问题，所以重新登录不会修好它。
      </p>
      {signInUrl === null || signInUrl === undefined ? null : (
        <p>
          <a href={signInUrl}>去登录</a>
        </p>
      )}
    </main>
  );
}

/* ================================================================== */
/* 错误边界                                                            */
/* ================================================================== */

function RenderFailure({ projectId, error }: { projectId: string; error: unknown }): ReactElement {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <main className="wiring-notice" data-testid="render-error" role="alert">
      <h1>这个页面没能渲染</h1>
      <p>已经发生的操作不会因此消失；刷新可以回到项目概况继续。</p>
      <p className="wiring-detail" data-testid="render-error-message">
        {message}
      </p>
      <p>
        <a href={landingPath(projectId)}>回到项目概况</a>
      </p>
    </main>
  );
}

/* ================================================================== */
/* 装配                                                                */
/* ================================================================== */

export interface MountOptions {
  /** 容器的 `data-*`；测试里传一个假的即可。 */
  attributes?: { get(name: string): string | null };
  /** 直接给参数，跳过读 `data-*`。 */
  bootstrap?: BootstrapOptions;
  /** 已有路由（测试里用来塞一张固定的表）。 */
  routes?: readonly ShellRoute[];
  queryClient?: QueryClient;
  /** 取令牌；不给就是匿名请求。 */
  getAccessToken?: () => string | null | undefined;
  container?: HTMLElement | null;
}

export function buildRoutesFrom(bootstrap: BootstrapOptions, hooks: MountOptions = {}): ShellRoute[] {
  const options: AppRoutesOptions = {
    projectId: bootstrap.projectId,
    role: bootstrap.role,
    ...(bootstrap.basePrefix === undefined ? {} : { basePrefix: bootstrap.basePrefix }),
    ...(bootstrap.includeWorkOrders === undefined ? {} : { includeWorkOrders: bootstrap.includeWorkOrders }),
    ...(hooks.getAccessToken === undefined ? {} : { getAccessToken: hooks.getAccessToken }),
  };
  return createAppRoutes(options);
}

function sessionOf(bootstrap: BootstrapOptions): ShellSession {
  return bootstrap.displayName === null || bootstrap.displayName === undefined
    ? { status: "anonymous" }
    : { status: "authenticated", displayName: bootstrap.displayName };
}

/** 不触碰 DOM 的部分，测试直接调它。 */
export function createApp({
  bootstrap,
  routes,
  queryClient,
}: {
  bootstrap: BootstrapOptions;
  routes?: readonly ShellRoute[];
  queryClient?: QueryClient;
}): { element: ReactElement; queryClient: QueryClient } {
  const table = routes ?? buildRoutesFrom(bootstrap);
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: {
          // 一次网络抖动不该让整块内容变成错误页；重试交给各 loader 决定。
          retry: false,
          refetchOnWindowFocus: false,
          staleTime: 10_000,
        },
      },
    });

  return {
    queryClient: client,
    element: (
      <StrictMode>
        <QueryClientProvider client={client}>
          <AppShell routes={[...table]} session={sessionOf(bootstrap)} />
        </QueryClientProvider>
      </StrictMode>
    ),
  };
}

/**
 * 真正挂载。
 *
 * 返回 `unmount` 而不是让自己成为单例：热更新与测试都需要"拆了再来一次"。
 */
export function mountApp(options: MountOptions = {}): { unmount: () => void; queryClient: QueryClient } {
  const target = options.container ?? (typeof document === "undefined" ? null : document.getElementById("root"));
  if (target === null || target === undefined) throw new Error("找不到挂载点 #root");

  let bootstrap: BootstrapOptions;
  try {
    bootstrap = options.bootstrap ?? readBootstrap(options.attributes ?? targetAttributes());
  } catch (cause) {
    const error = cause instanceof BootstrapError ? cause : null;
    const root = createRoot(target);
    root.render(
      <ConfigurationNotice
        message={error === null ? String(cause) : error.message}
        {...(options.bootstrap?.signInUrl === undefined ? {} : { signInUrl: options.bootstrap.signInUrl })}
      />,
    );
    return { unmount: () => root.unmount(), queryClient: new QueryClient() };
  }

  let app: { element: ReactElement; queryClient: QueryClient };
  try {
    app = createApp({
      bootstrap,
      ...(options.routes === undefined ? {} : { routes: options.routes }),
      ...(options.queryClient === undefined ? {} : { queryClient: options.queryClient }),
    });
  } catch (cause) {
    const root = createRoot(target);
    root.render(<RenderFailure projectId={bootstrap.projectId} error={cause} />);
    return { unmount: () => root.unmount(), queryClient: new QueryClient() };
  }

  const root = createRoot(target);
  root.render(app.element);
  return { unmount: () => root.unmount(), queryClient: app.queryClient };
}

function targetAttributes(): { get(name: string): string | null } {
  if (typeof document === "undefined") return { get: () => null };
  const body = document.body;
  return { get: (name) => (body === null ? null : body.getAttribute(name)) };
}

// 只有在真有 `#root` 时才自启：测试环境（happy-dom）里 import 这个文件不该
// 顺手挂一次空壳，那会让人在断言前就被一个 "找不到挂载点" 打断。
if (typeof document !== "undefined" && document.getElementById("root") !== null) {
  mountApp();
}

export { createBrowserRouter, RouterProvider, NotFoundPage };
