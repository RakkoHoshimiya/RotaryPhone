/**
 * 项目内页面的路径构造。
 *
 * 单独成一个模块，只为了让 `wiring/project-pages.tsx` 与各个页面都能引用它而
 * 不形成循环依赖 —— 页面需要这些函数来生成链接，而接线模块需要它们来注册路由。
 *
 * **所有项目内路径都必须从这里出来。** 手写 `"/milestones"` 或
 * `` `/work-orders?states=…` `` 会得到一条在整张路由表里都不存在的地址，
 * 点下去就是 `NotFoundPage`；而前缀的拼法只该有一处定义，散开就会分叉。
 */

export function projectBasePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

export function projectOverviewPath(projectId: string): string {
  return `${projectBasePath(projectId)}/overview`;
}

export function projectFeatureListPath(projectId: string): string {
  return `${projectBasePath(projectId)}/features`;
}

export function projectFeaturePath(projectId: string, featureId: string): string {
  return `${projectFeatureListPath(projectId)}/${encodeURIComponent(featureId)}`;
}

export function projectSchedulePath(projectId: string): string {
  return `${projectBasePath(projectId)}/schedule`;
}

export function projectBoardPath(projectId: string): string {
  return `${projectBasePath(projectId)}/work-orders`;
}

export function projectWorkOrderPath(projectId: string, workOrderId: string): string {
  return `${projectBoardPath(projectId)}/${encodeURIComponent(workOrderId)}`;
}

export function projectAcceptancePath(projectId: string, featureId: string): string {
  return `${projectFeaturePath(projectId, featureId)}/acceptance`;
}

export function projectDocumentPath(
  projectId: string,
  documentId: string,
  revision?: number,
): string {
  const base = `${projectBasePath(projectId)}/documents/${encodeURIComponent(documentId)}`;
  return revision === undefined ? base : `${base}?rev=${revision}`;
}
