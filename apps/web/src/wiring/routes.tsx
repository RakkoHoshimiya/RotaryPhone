/**
 * RP-I09 — 应用层的整张路由表。
 *
 * 这个文件只做三件事：把各组页面拼起来、拒绝拼错、把"进站先看哪儿"说清楚。
 * 它不做任何取数据的事——每个页面自己带自己的 loader。
 *
 * 为什么要在这里去重：react-router 对同一 `path` 注册两次不报错，它会保留
 * 先来的、安静地丢掉后来的。于是"排期页打不开"会表现为"数组顺序变了"，
 * 这是最难查的一类 bug。这里在拼装时就把重复路径当错误抛出来。
 */

import type { ShellRoute } from "../shell.tsx";
import { projectBasePath, projectOverviewPath, createProjectRoutes, type ProjectPagesOptions } from "./project-pages.tsx";
import { createWorkOrderRoutes, type WorkOrderPagesOptions } from "./work-order-pages.tsx";

export interface AppRoutesOptions extends ProjectPagesOptions {
  /**
   * 工单层要不要装配。默认装。关掉它只在"只想看功能与排期"的嵌页里有意义，
   * 那种嵌页里 `/projects/:id/work-orders/:wo` 会落到 NotFound，而不是空白页。
   */
  includeWorkOrders?: boolean;
  /** 每个项目自己的工单选项；不传就继承 `projectId`/`role`。 */
  workOrderPages?: Omit<WorkOrderPagesOptions, "projectId" | "role">;
}

/** 两个路径是"同一个"当且仅当规范化后逐字相同；react-router 就是这么比的。 */
function normalizePath(path: string): string {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  const trimmed = withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : withSlash;
  return trimmed === "" ? "/" : trimmed;
}

export class DuplicateRouteError extends Error {
  constructor(readonly path: string) {
    super(`路由 ${path} 被注册了两次：后一个会安静地失效。`);
    this.name = "DuplicateRouteError";
  }
}

/** 拼装并校验。导出来是为了让测试能对着一张手写的坏表断言抛错。 */
export function mergeRoutes(...groups: readonly (readonly ShellRoute[])[]): ShellRoute[] {
  const seen = new Set<string>();
  const merged: ShellRoute[] = [];
  for (const group of groups) {
    for (const route of group) {
      // `path` 可省略（index route）；省略的那种不参与去重，交给 react-router 的
      // 索引路由语义处理。
      if (route.path === undefined) {
        merged.push(route);
        continue;
      }
      const path = normalizePath(route.path);
      if (seen.has(path)) throw new DuplicateRouteError(path);
      seen.add(path);
      merged.push(route);
    }
  }
  return merged;
}

export function createAppRoutes(options: AppRoutesOptions): ShellRoute[] {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("路由表需要 projectId");

  const projectRoutes = createProjectRoutes(options);
  if (options.includeWorkOrders === false) return projectRoutes;

  const workOrderRoutes = createWorkOrderRoutes({
    ...(options.workOrderPages ?? {}),
    projectId,
    role: options.role,
  });
  return mergeRoutes(projectRoutes, workOrderRoutes);
}

/**
 * 进站的落点。
 *
 * 不是"/"：项目列表只在"还没选定项目"时才有意义，而这里已经选定了。落在
 * 项目概况——第一眼该看到的是"这个项目现在怎么样"，不是一张待办列表。
 */
export function landingPath(projectId: string): string {
  return projectOverviewPath(projectId.trim() === "" ? projectId : projectId.trim());
}

/** 面包屑用：项目 → 工单。返回可直接渲染的链接路径数组。 */
export function breadcrumbFor(projectId: string, workOrderId?: string): string[] {
  const base = projectBasePath(projectId);
  return workOrderId === undefined ? [base] : [base, `${base}/work-orders/${workOrderId}`];
}
