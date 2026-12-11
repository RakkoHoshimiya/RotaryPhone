/**
 * RP-I09 — 工单与运行操作的页面装配。
 *
 * `feature-detail` 与 `work-orders/detail` 都故意不读路由：它们只认 props。
 * 于是"把 URL 里的工单号读出来、按这条工单的 mode/state 装配动作"这件事没有
 * 归属，只能在这里做。这个文件就是那个归属。
 *
 * 五条规矩，每条都对着一个具体的坑：
 *
 *   1. **工单号就是缓存键的一部分，也是组件的 key。** 从人工单跳到 Agent 单时
 *      React 会在同一个路由位置上复用组件实例：`useState` 里的草稿、上传到一半
 *      的文件、半截确认框都会跟着过去。`key={workOrderId}` 让换单等于重挂载，
 *      这是唯一不可能漏掉一处的写法（逐个 `useEffect` 清状态总会漏）。
 *   2. **动作按 mode、权限、状态三样筛，不按页面筛。** 人工单上没有"派工"，
 *      Agent 单上没有"记录进展"——它们不是同一张表的两列，而是两种工单。
 *      把两边都渲染再用 `display:none` 会让人用 Tab 键点到一个看不见的按钮。
 *   3. **权限只决定按钮在不在，不决定数据在不在。** 读者看不到"派工"按钮，
 *      但仍然看到同一个（已经派过工的）工单与同一条运行。
 *   4. **动作槽自己加载自己需要的事实，但共用详情与运行的缓存键。** 查询键与
 *      `work-orders/detail` 完全一致时 react-query 会去重，所以装配动作不会
 *      让一次打开变成三次请求——同时也不会出现"动作里的版本号是旧的"。
 *   5. **派工事实只从服务端算。** `generation` 不在详情里，只在发布包里；本文件
 *      不复制那条规则，而是把发布包读回来再照抄。
 */

import { useCallback, useMemo } from "react";
import type { ReactElement } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

import { projectBasePath, projectBoardPath, projectWorkOrderPath, type ProjectRole } from "./project-pages.tsx";

import {
  WorkOrderDetailRoute,
  WORK_ORDER_DETAIL_QUERY_KEY,
  WORK_ORDER_RUNS_QUERY_KEY,
  createDetailLoader,
  createRunsLoader,
  createReportsLoader,
  createChangesLoader,
  normaliseDetail,
  type WorkOrderDetail,
  type RunRecord,
} from "../work-orders/detail.tsx";
import { createBoardLoader, createBoardRoute, type BoardQuery } from "../work-orders/board.tsx";
import {
  DispatchAction,
  createDispatchTransport,
  type DispatchOrderFacts,
  type DispatchPackage,
  type DispatchBaseline,
  type DispatchInstance,
} from "../work-orders/dispatch-action.tsx";
import { HarnessPicker, type PickerInstance, type StoredSelection } from "../work-orders/harness-picker.tsx";
import { HumanStartAction } from "../work-orders/human-start-action.tsx";
import { HumanProgressForm, type ProgressEntry } from "../work-orders/human-progress-form.tsx";
import { HumanSubmitForm } from "../work-orders/human-submit-form.tsx";
import { CancelAction, type CancelOrderFacts } from "../work-orders/cancel-action.tsx";
import { RetryAction, type RetryOrderFacts } from "../work-orders/retry-action.tsx";
import { DeliveryReview, createReviewSubmitter, type ReviewCandidate } from "../work-orders/review-actions.tsx";
import { createInstancesLoader, createInstancesRoute, normalizeInstanceList } from "../harness/instances-page.tsx";
import type { EventSourceFactory, EventSourceLike } from "../lib/use-project-events.ts";

/**
 * 各 loader 吃的是真正的 `fetch`（会把它交给 HTTP 客户端拆状态码与 JSON）。
 * `lib/http.ts` 的 `FetchLike` 是那些客户端内部构造的更窄的 `(string, init)`
 * 形状，拿来当入参类型是错的：手里有 `window.fetch` 的人应该直接传它。
 */
type PageFetch = typeof globalThis.fetch;

/* ================================================================== */
/* 权限                                                                */
/* ================================================================== */

/**
 * `apps/api/src/auth/project-guard.ts` 的 `ROLE_PERMISSIONS` 的最小镜像。
 * 浏览器包不能 import 服务端代码（会把 `pg` 拖进浏览器）。
 *
 * 服务端才是权威。两边不一致时服务端赢：页面显示了 API 会拒的按钮只是难看，
 * 页面藏了 API 会允许的按钮只是不方便。这条不对称正是这里什么都不授权、
 * 只决定渲染什么的原因。
 */
export const WORK_ORDER_PERMISSION_ROLES = {
  "workOrder.dispatch": ["owner", "admin"],
  "workOrder.review": ["owner", "admin"],
  "workOrder.human": ["owner", "admin", "author"],
} as const;

export type WorkOrderPermission = keyof typeof WORK_ORDER_PERMISSION_ROLES;

export function roleHolds(role: ProjectRole, permission: WorkOrderPermission): boolean {
  return (WORK_ORDER_PERMISSION_ROLES[permission] as readonly string[]).includes(role);
}

/** `manual` 是人工单唯一的 mode；其余都当 Agent 单处理（含未来新增的）。 */
export const MANUAL_MODE = "manual" as const;

export function isManualOrder(order: Pick<WorkOrderDetail, "mode">): boolean {
  return order.mode === MANUAL_MODE;
}

/** 工单类型，认不出的按 `development` 处理——审核门对它的要求最宽。 */
export type ReviewableType = "design" | "development" | "test" | "acceptance";

export function reviewableTypeOf(type: string): ReviewableType {
  return type === "design" || type === "test" || type === "acceptance" ? type : "development";
}

/* ================================================================== */
/* 路径                                                                */
/* ================================================================== */

export function workOrderDetailPath(projectId: string, workOrderId: string): string {
  return projectWorkOrderPath(projectId, workOrderId);
}

export function harnessCatalogPath(projectId: string): string {
  return `${projectBasePath(projectId)}/harness/instances`;
}

/* ================================================================== */
/* 动作可见性（纯函数，测试直接打这里）                                  */
/* ================================================================== */

export interface ActionVisibility {
  readonly humanStart: boolean;
  readonly humanProgress: boolean;
  readonly humanSubmit: boolean;
  readonly selectHarness: boolean;
  readonly dispatch: boolean;
  readonly cancel: boolean;
  readonly retry: boolean;
  readonly review: boolean;
}

/**
 * 哪些动作对"这个人在这个角色下看着这张单"成立。
 *
 * 这只是**第一层**：真正的状态门槛在各自的组件里（`startAvailability`、
 * `dispatchAvailability`……），因为它们还要说"为什么不行"。这里只回答
 * "该不该出现在页面上"，免得 Agent 单上出现一张人工进度表。
 */
export function actionVisibility(role: ProjectRole, order: Pick<WorkOrderDetail, "mode" | "state">): ActionVisibility {
  const manual = isManualOrder(order);
  const human = roleHolds(role, "workOrder.human");
  const dispatch = roleHolds(role, "workOrder.dispatch");
  const review = roleHolds(role, "workOrder.review");

  return {
    humanStart: manual && human,
    humanProgress: manual && human,
    humanSubmit: manual && human,
    selectHarness: !manual && dispatch,
    dispatch: !manual && dispatch,
    cancel: dispatch,
    retry: dispatch,
    review,
  };
}

/* ================================================================== */
/* HTTP                                                                */
/* ================================================================== */

export interface PageContext {
  projectId: string;
  role: ProjectRole;
  basePrefix: string;
  fetchImpl: PageFetch;
  getAccessToken?: () => string | null | undefined;
  createEventSource: EventSourceFactory;
}

export interface WorkOrderPagesOptions {
  projectId: string;
  /** 已登录的人在这个项目里的角色。由会话给，绝不从 URL 读。 */
  role: ProjectRole;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
  /**
   * 活动流的事件源。**不传就不连**——`new EventSource(...)` 在没有它的环境里
   * 会当场抛掉整页，而"有没有实时更新"不该升级成"页面打不开"。宿主想接，
   * 自己传一个工厂进来。
   */
  createEventSource?: EventSourceFactory;
}

/**
 * 建一个页面上下文。
 *
 * 正常情况下由 `createWorkOrderRoutes` 内部建；导出来是为了让测试与嵌页能在
 * 不经过路由的情况下单独挂一个动作槽——否则"换单不串状态"只能靠点击导航来
 * 验证，而那条路本身还要先有别的页面。
 */
export function createPageContext(pages: WorkOrderPagesOptions): PageContext {
  const projectId = typeof pages.projectId === "string" ? pages.projectId.trim() : "";
  if (projectId === "") throw new TypeError("页面上下文需要 projectId");
  return {
    projectId,
    role: pages.role,
    basePrefix: (pages.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/",
    fetchImpl: pages.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    ...(pages.getAccessToken === undefined ? {} : { getAccessToken: pages.getAccessToken }),
    createEventSource: pages.createEventSource ?? inertEventSource(),
  };
}

/** 什么都不连的事件源：只为让详情页拿到一个可用的工厂。 */
export function inertEventSource(): EventSourceFactory {
  const source: EventSourceLike = {
    readyState: 2,
    close: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  return () => source;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function requestJson(ctx: PageContext, path: string, signal?: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  const token = ctx.getAccessToken?.();
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  const response = await ctx.fetchImpl(`${ctx.basePrefix}${path}`, {
    method: "GET",
    headers,
    credentials: "same-origin",
    ...(signal === undefined ? {} : { signal }),
  });
  const requestId = response.headers.get("x-request-id");
  const text = await response.text();
  let body: unknown;
  try {
    body = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const record = asRecord(body);
    const kind =
      response.status === 401
        ? "unauthenticated"
        : response.status === 403
          ? "forbidden"
          : response.status === 404
            ? "not-found"
            : response.status >= 500
              ? "server"
              : "unknown";
    throw new ApiRequestError({
      code: (asString(record?.code) ?? "INTERNAL") as never,
      status: response.status,
      kind,
      message: asString(record?.message) ?? toDisplayMessage({ kind } as never),
      requestId: asString(record?.requestId) ?? requestId,
      retryable: response.status >= 500,
    });
  }
  return body;
}

/* ================================================================== */
/* 派工事实                                                            */
/* ================================================================== */

/** 发布包里"这一单"的那一行，字段与 `DispatchOrderView` 对齐。 */
interface DispatchOrderRow {
  workOrderId: string;
  generation: number;
  harness: { instanceId: string; instanceName: string; kind: string; configVersion: number; model: string } | null;
}

interface DispatchViewSnapshot {
  packageId: string;
  sha256: string;
  baselines: readonly DispatchBaseline[];
  orders: readonly DispatchOrderRow[];
}

export interface DispatchFactsSource {
  /** 含这张单的已发布包；没有就是 `null`（派工的第一个阻塞项）。 */
  readonly packageRef: DispatchPackage | null;
  readonly view: DispatchViewSnapshot | null;
  /** 拿到 generation 时的快照：详情里的 version 与它可能不同步。 */
  readonly generation: number | null;
}

/** 把发布包视图映射成 `DispatchOrderFacts`。纯函数，测试直接打。 */
export function dispatchFactsFrom(
  order: Pick<WorkOrderDetail, "workOrderId" | "key" | "state" | "version">,
  source: DispatchFactsSource,
  activeRun: { runId: string; state: string } | null,
): DispatchOrderFacts {
  const row = source.view?.orders.find((entry) => entry.workOrderId === order.workOrderId) ?? null;
  const instance: DispatchInstance | null =
    row?.harness === null || row?.harness === undefined
      ? null
      : {
          instanceId: row.harness.instanceId,
          name: row.harness.instanceName,
          kind: row.harness.kind,
          configVersion: row.harness.configVersion,
          model: row.harness.model,
        };
  // 基线取包里最新登记的那一条：多仓库时服务端也只按最新一条判定。
  const baseline = source.view?.baselines[0] ?? null;

  return {
    order: {
      id: order.workOrderId,
      key: order.key,
      state: order.state,
      version: order.version,
      // 没有发布包时给 0：派工本身会被 `package === null` 挡住，这里不需要编一个真值。
      generation: row?.generation ?? source.generation ?? 0,
    },
    package: source.packageRef,
    baseline,
    instance,
    activeRun,
  };
}

export interface DispatchFactsLoaderOptions {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}

/**
 * 读回"这张单的发布包上下文"。
 *
 * 两步是必须的：包列表只给 `(packageId, revision)`，`generation` / 实例 / 基线
 * 都在发布快照里。少走一步就会拿详情里的 `version` 去当 `generation`，而那
 * 是工单的乐观锁版本，不是发布代次——派工会以 CONFLICT 被拒，且原因看起来
 * 像"别人改过"。
 */
export function createDispatchFactsLoader(
  options: DispatchFactsLoaderOptions,
): () => Promise<DispatchFactsSource> {
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("派工事实加载器需要 projectId");
  if (workOrderId === "") throw new TypeError("派工事实加载器需要 workOrderId");
  const ctx: PageContext = {
    projectId,
    role: "viewer",
    basePrefix: (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/",
    fetchImpl: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    ...(options.getAccessToken === undefined ? {} : { getAccessToken: options.getAccessToken }),
    createEventSource: inertEventSource(),
  };

  return async () => {
    const listed = asRecord(
      await requestJson(ctx, `/projects/${encodeURIComponent(projectId)}/packages?state=published&limit=50`),
    );
    const rows = Array.isArray(listed?.packages) ? listed.packages : [];

    let chosen: Record<string, unknown> | null = null;
    for (const row of rows) {
      const entry = asRecord(row);
      if (entry === null) continue;
      const items = Array.isArray(entry.items) ? entry.items : [];
      const holds = items.some((item) => asString(asRecord(item)?.workOrderId) === workOrderId);
      if (!holds) continue;
      // 同一单可能出现在多个包里（planning 与 delivery）；取修订号最大的那个。
      const revision = asNumber(entry.revision) ?? 0;
      const bestRevision = asNumber(chosen?.revision) ?? -1;
      if (chosen === null || revision > bestRevision) chosen = entry;
    }
    if (chosen === null) return { packageRef: null, view: null, generation: null };

    const packageId = asString(chosen["id"]);
    const revision = asNumber(chosen["revision"]);
    if (packageId === null || revision === null) return { packageRef: null, view: null, generation: null };

    const view = asRecord(
      await requestJson(
        ctx,
        `/projects/${encodeURIComponent(projectId)}/packages/${encodeURIComponent(packageId)}/revisions/${String(revision)}`,
      ),
    );
    const packageRef: DispatchPackage = {
      packageId,
      kind: asString(chosen["kind"]) ?? "delivery",
      revision,
      sha256: asString(view?.["sha256"]) ?? "",
    };

    const baselines: DispatchBaseline[] = (Array.isArray(view?.["baselines"]) ? view["baselines"] : [])
      .map((raw) => asRecord(raw))
      .filter((raw): raw is Record<string, unknown> => raw !== null)
      .map((raw) => ({
        repositoryId: asString(raw["repositoryId"]) ?? "",
        ...(asString(raw["repositoryName"]) === null ? {} : { repositoryName: asString(raw["repositoryName"]) as string }),
        ref: asString(raw["ref"]) ?? "",
        sha: asString(raw["sha"]) ?? "",
      }))
      .filter((row) => row.repositoryId !== "" && row.sha !== "");

    const orders: DispatchOrderRow[] = (Array.isArray(view?.["orders"]) ? view["orders"] : [])
      .map((raw) => asRecord(raw))
      .filter((raw): raw is Record<string, unknown> => raw !== null)
      .map((raw) => {
        const harness = asRecord(raw["harness"]);
        return {
          workOrderId: asString(raw["workOrderId"]) ?? "",
          generation: asNumber(raw["generation"]) ?? 0,
          harness:
            harness === null
              ? null
              : {
                  instanceId: asString(harness["instanceId"]) ?? "",
                  instanceName: asString(harness["instanceName"]) ?? "",
                  kind: asString(harness["kind"]) ?? "",
                  configVersion: asNumber(harness["configVersion"]) ?? 0,
                  model: asString(harness["model"]) ?? "",
                },
        };
      })
      .filter((row) => row.workOrderId !== "");

    const row = orders.find((entry) => entry.workOrderId === workOrderId) ?? null;
    return {
      packageRef,
      view: { packageId, sha256: asString(view?.["sha256"]) ?? "", baselines, orders },
      generation: row?.generation ?? null,
    };
  };
}

/* ================================================================== */
/* 结单与进度                                                          */
/* ================================================================== */

export interface ClosureRow {
  readonly id: string;
  readonly candidateSha: string | null;
  readonly contentHash: string;
  readonly state: string;
  readonly recordedAt: string;
}

export function createClosuresLoader(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}): () => Promise<readonly ClosureRow[]> {
  const ctx = contextOf(options);
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("结单加载器需要 projectId");
  if (workOrderId === "") throw new TypeError("结单加载器需要 workOrderId");
  return async () => {
    const body = asRecord(
      await requestJson(
        ctx,
        `/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(workOrderId)}/closures?limit=20`,
      ),
    );
    const rows = Array.isArray(body?.["closures"]) ? body["closures"] : [];
    return rows
      .map((raw) => asRecord(raw))
      .filter((raw): raw is Record<string, unknown> => raw !== null)
      .map((raw) => ({
        id: asString(raw["id"]) ?? "",
        candidateSha: asString(raw["candidateSha"]),
        contentHash: asString(raw["contentHash"]) ?? "",
        state: asString(raw["state"]) ?? "",
        recordedAt: asString(raw["recordedAt"]) ?? "",
      }))
      .filter((row) => row.id !== "" && row.contentHash !== "");
  };
}

export function createProgressHistoryLoader(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}): () => Promise<readonly ProgressEntry[]> {
  const ctx = contextOf(options);
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("进度历史加载器需要 projectId");
  if (workOrderId === "") throw new TypeError("进度历史加载器需要 workOrderId");
  return async () => {
    const body = asRecord(
      await requestJson(
        ctx,
        `/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(workOrderId)}/human-progress/history?limit=50`,
      ),
    );
    const rows = Array.isArray(body?.["entries"]) ? body["entries"] : [];
    return rows
      .map((raw) => asRecord(raw))
      .filter((raw): raw is Record<string, unknown> => raw !== null)
      .map((raw) => ({
        id: asString(raw["id"]) ?? "",
        workOrderId: asString(raw["workOrderId"]) ?? workOrderId,
        seq: asNumber(raw["seq"]) ?? 0,
        summary: asString(raw["summary"]) ?? "",
        blockers: (Array.isArray(raw["blockers"]) ? raw["blockers"] : []).filter(
          (item): item is string => typeof item === "string",
        ),
        nextStep: asString(raw["nextStep"]),
        recordedBy: asString(raw["recordedBy"]) ?? "",
        recordedAt: asString(raw["recordedAt"]) ?? "",
        orderVersion: asNumber(raw["orderVersion"]) ?? 0,
      }))
      .filter((row) => row.id !== "");
  };
}

function contextOf(options: {
  projectId: string;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}): PageContext {
  return {
    projectId: options.projectId,
    role: "viewer",
    basePrefix: (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/",
    fetchImpl: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    ...(options.getAccessToken === undefined ? {} : { getAccessToken: options.getAccessToken }),
    createEventSource: inertEventSource(),
  };
}

/* ================================================================== */
/* 动作槽                                                              */
/* ================================================================== */

/** 最近一次运行：动作面板只关心"现在有没有一条在飞"。 */
export function latestRunOf(runs: readonly RunRecord[]): RunRecord | null {
  return runs[0] ?? null;
}

const LIVE_RUN_STATES: readonly string[] = ["queued", "claimed", "running", "stopping"];

export function liveRunOf(runs: readonly RunRecord[]): RunRecord | null {
  return runs.find((run) => LIVE_RUN_STATES.includes(run.state)) ?? null;
}

function invalidateOrder(client: ReturnType<typeof useQueryClient>, projectId: string, workOrderId: string): void {
  void client.invalidateQueries({ queryKey: [...WORK_ORDER_DETAIL_QUERY_KEY, projectId, workOrderId] });
  void client.invalidateQueries({ queryKey: [...WORK_ORDER_RUNS_QUERY_KEY, projectId, workOrderId] });
  void client.invalidateQueries({ queryKey: ["work-orders", "closures", projectId, workOrderId] });
  void client.invalidateQueries({ queryKey: ["work-orders", "dispatch-facts", projectId, workOrderId] });
  void client.invalidateQueries({ queryKey: ["work-orders", "progress-history", projectId, workOrderId] });
}

/**
 * 工单的动作槽。
 *
 * 它自己把工单读一遍是**故意的**：`work-orders/detail` 把它当 `actions` 节点
 * 渲染，那个节点拿不到详情组件内部的查询结果。共用同一个查询键，react-query
 * 会去重，所以这一遍不产生额外请求——同时保证动作看到的 `version` 与正文
 * 里显示的是同一份。
 */
export function WorkOrderActions({
  ctx,
  workOrderId,
  enabled = true,
}: {
  ctx: PageContext;
  workOrderId: string;
  enabled?: boolean;
}): ReactElement {
  const projectId = ctx.projectId;
  const client = useQueryClient();
  const detailLoader = useMemo(
    () =>
      createDetailLoader({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );
  const runsLoader = useMemo(
    () =>
      createRunsLoader({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );

  const detail = useQuery<WorkOrderDetail>({
    queryKey: [...WORK_ORDER_DETAIL_QUERY_KEY, projectId, workOrderId],
    queryFn: detailLoader,
    enabled,
  });
  const runs = useQuery({
    queryKey: [...WORK_ORDER_RUNS_QUERY_KEY, projectId, workOrderId],
    queryFn: runsLoader,
    enabled,
  });

  const reload = useCallback(() => {
    invalidateOrder(client, projectId, workOrderId);
  }, [client, projectId, workOrderId]);

  const order = detail.data ?? null;
  if (order === null) {
    return (
      <div className="wo-actions" data-testid="wo-actions-slot">
        <p className="wo-actions-waiting" data-testid="wo-actions-waiting">
          正在读取这张工单的当前状态，动作按它来装配。
        </p>
      </div>
    );
  }

  const visible = actionVisibility(ctx.role, order);
  const runRows = runs.data?.runs ?? [];
  const live = liveRunOf(runRows);
  const latest = latestRunOf(runRows);
  const base = {
    projectId,
    basePrefix: ctx.basePrefix,
    fetch: ctx.fetchImpl,
    ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
  };

  return (
    <div className="wo-actions" data-testid="wo-actions-slot">
      {visible.selectHarness || visible.dispatch ? (
        <AgentActionGroup
          ctx={ctx}
          order={order}
          live={live}
          canSelect={visible.selectHarness}
          canDispatch={visible.dispatch}
          reload={reload}
        />
      ) : null}
      {visible.humanStart || visible.humanProgress || visible.humanSubmit ? (
        <HumanActionGroup ctx={ctx} order={order} reload={reload} />
      ) : null}
      {visible.review ? <ReviewGroup ctx={ctx} order={order} reload={reload} /> : null}
      {visible.cancel ? (
        <CancelAction
          facts={cancelFactsOf(order, latest)}
          allowed
          onReload={reload}
          {...base}
        />
      ) : (
        <CancelAction facts={cancelFactsOf(order, latest)} allowed={false} onReload={reload} />
      )}
      {visible.retry ? (
        <RetryAction facts={retryFactsOf(order, latest)} allowed onReload={reload} {...base} />
      ) : null}
    </div>
  );
}

export function cancelFactsOf(order: WorkOrderDetail, run: RunRecord | null): CancelOrderFacts {
  return {
    order: { id: order.workOrderId, key: order.key, state: order.state, version: order.version, mode: order.mode },
    run:
      run === null
        ? null
        : {
            runId: run.runId,
            state: run.state,
            ...(run.stopRequestedAt === null ? {} : { stopRequestedAt: run.stopRequestedAt }),
          },
  };
}

export function retryFactsOf(order: WorkOrderDetail, run: RunRecord | null): RetryOrderFacts {
  return {
    order: { id: order.workOrderId, key: order.key, state: order.state, version: order.version, mode: order.mode },
    run:
      run === null
        ? null
        : {
            runId: run.runId,
            state: run.state,
            attempt: run.attempt,
            ...(run.reconcileState === null ? {} : { reconcileState: run.reconcileState as "held" | "lost" }),
            // `exitConfirmed` 必须传，否则 `retryPreconditions` 读到的是 undefined，
            // 而它的条件是 `run.exitConfirmed !== true` —— 于是**每一条**没被取消
            // 的失败/受阻工单都永远卡在 `exit-unconfirmed`：按钮可见，点了报错，
            // 生产环境下重试功能整个不可用。
            //
            // 判据用后端已经回来的两个字段，不新造 API：
            //   * `reconcileState === 'held'`：对账明确说「退出未证实」，这是最强的
            //     反证，必须挡；
            //   * `state === 'lost'`：租约过期且退出未证实，同样挡；
            //   * 其余已结束的 run 都带受信退出证明（`confirmStop` 只在那之后才
            //     把它推到 finished/canceled）。
            exitConfirmed:
              run.reconcileState !== "held" &&
              run.reconcileState !== "lost" &&
              run.state !== "lost",
          },
  };
}

/** Agent 单：选实例 + 派工。两者共用一个事实查询。 */
function AgentActionGroup({
  ctx,
  order,
  live,
  canSelect,
  canDispatch,
  reload,
}: {
  ctx: PageContext;
  order: WorkOrderDetail;
  live: RunRecord | null;
  canSelect: boolean;
  canDispatch: boolean;
  reload: () => void;
}): ReactElement {
  const projectId = ctx.projectId;
  const workOrderId = order.workOrderId;
  const factsLoader = useMemo(
    () =>
      createDispatchFactsLoader({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );
  const facts = useQuery({
    queryKey: ["work-orders", "dispatch-facts", projectId, workOrderId],
    queryFn: factsLoader,
    enabled: true,
  });
  const instancesLoader = useMemo(
    () =>
      createInstancesLoader({
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [ctx],
  );
  const instances = useQuery({ queryKey: ["harness", "instances"], queryFn: instancesLoader, enabled: true });

  const source = facts.data ?? { packageRef: null, view: null, generation: null };
  const dispatchFacts = dispatchFactsFrom(
    order,
    source,
    live === null ? null : { runId: live.runId, state: live.state },
  );

  const pickerRows = useMemo<readonly PickerInstance[]>(() => {
    const rows = instances.data ?? [];
    return rows.map((row): PickerInstance => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      enabled: row.enabled,
      configVersion: row.configVersion,
      // 卡片上的 `model` 是实例冻结配置里的默认值——`StoredSelection.model` 才
      // 是"这一单冻住的那个"。两者混用会让人以为换过实例。
      model: row.config.model,
      ...(row.config.reasoningEffort === null ? {} : { reasoningEffort: row.config.reasoningEffort }),
      concurrency: asNumber(row.config.concurrency) ?? 1,
      health: row.health,
      ...(row.capabilities === undefined ? {} : { capabilities: row.capabilities }),
    }));
  }, [instances.data, source, workOrderId]);

  const selection = useMemo<StoredSelection | null>(() => {
    const harness = source.view?.orders.find((entry) => entry.workOrderId === workOrderId)?.harness ?? null;
    if (harness === null) return null;
    return {
      workOrderId,
      instanceId: harness.instanceId,
      instanceName: harness.instanceName,
      configVersion: harness.configVersion,
      model: harness.model,
      version: order.version,
    };
  }, [source, workOrderId, order.version]);

  const select = useMemo(
    () =>
      createHarnessSelector({
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [ctx],
  );

  return (
    <>
      <HarnessPicker
        workOrderId={workOrderId}
        version={order.version}
        orderState={order.state}
        instances={pickerRows}
        selection={selection}
        select={select(projectId, workOrderId)}
        canSelect={canSelect}
        onSaved={reload}
        onReload={reload}
      />
      <DispatchAction
        facts={dispatchFacts}
        allowed={canDispatch}
        dispatch={createDispatchTransport({
          projectId,
          basePrefix: ctx.basePrefix,
          fetch: ctx.fetchImpl,
          ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
        })}
        onReload={reload}
      />
    </>
  );
}

/** 人工单：开始 + 进度 + 提交。三者都只在 `manual` 上出现。 */
function HumanActionGroup({
  ctx,
  order,
  reload,
}: {
  ctx: PageContext;
  order: WorkOrderDetail;
  reload: () => void;
}): ReactElement {
  const projectId = ctx.projectId;
  const workOrderId = order.workOrderId;
  const historyLoader = useMemo(
    () =>
      createProgressHistoryLoader({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );
  const history = useQuery({
    queryKey: ["work-orders", "progress-history", projectId, workOrderId],
    queryFn: historyLoader,
    enabled: true,
  });

  const startable = {
    id: order.workOrderId,
    mode: order.mode,
    state: order.state,
    version: order.version,
    key: order.key,
  };
  const base = {
    projectId,
    basePrefix: ctx.basePrefix,
    fetch: ctx.fetchImpl,
    ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
  };

  return (
    <>
      <HumanStartAction
        workOrder={startable}
        canStart
        onChanged={reload}
        onReload={reload}
        startedAt={order.latestProgress.present ? order.latestProgress.reportedAt : null}
        {...base}
      />
      <HumanProgressForm workOrder={startable} canRecord entries={history.data ?? []} onChanged={reload} onReload={reload} {...base} />
      <HumanSubmitForm workOrder={startable} canSubmit onChanged={reload} onReload={reload} {...base} />
    </>
  );
}

/** 审核：只在结单进入待审时出现。 */
function ReviewGroup({
  ctx,
  order,
  reload,
}: {
  ctx: PageContext;
  order: WorkOrderDetail;
  reload: () => void;
}): ReactElement {
  const projectId = ctx.projectId;
  const workOrderId = order.workOrderId;
  const closuresLoader = useMemo(
    () =>
      createClosuresLoader({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );
  const closures = useQuery({
    queryKey: ["work-orders", "closures", projectId, workOrderId],
    queryFn: closuresLoader,
    enabled: true,
  });
  const submit = useMemo(
    () =>
      createReviewSubmitter({
        projectId,
        workOrderId,
        basePrefix: ctx.basePrefix,
        fetch: (input, init) => ctx.fetchImpl(input, init),
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, workOrderId, ctx],
  );

  const pending = (closures.data ?? []).find((row) => row.state === "review") ?? null;
  if (pending === null) {
    return (
      <p className="wo-review-waiting" data-testid="wo-review-waiting">
        这张工单当前没有待审的结单；审核在结单提交后才会出现。
      </p>
    );
  }
  const candidate: ReviewCandidate = {
    closureId: pending.id,
    candidateSha: pending.candidateSha,
    evidenceHash: pending.contentHash,
    version: order.version,
    workOrderType: reviewableTypeOf(order.type),
  };
  return (
    <DeliveryReview
      candidate={candidate}
      canReview
      onSubmit={submit}
      onChanged={reload}
      {...(ctx.basePrefix === DEFAULT_BASE_PREFIX ? {} : { basePrefix: ctx.basePrefix })}
    />
  );
}

/** 选实例的提交端口。单独拿出来是为了在测试里能换掉。 */
export function createHarnessSelector(options: {
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}): (projectId: string, workOrderId: string) => (request: {
  workOrderId: string;
  instanceId: string;
  configRevision: number;
  model: string;
  reasoningEffort?: string | null;
  expectedVersion?: number;
  reason?: string | null;
  commandKey?: string;
}) => Promise<StoredSelection> {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return (projectId, workOrderId) => async (request) => {
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
    const body: Record<string, unknown> = {
      instanceId: request.instanceId,
      configRevision: request.configRevision,
      model: request.model,
    };
    if (request.reasoningEffort !== undefined && request.reasoningEffort !== null) {
      body["reasoningEffort"] = request.reasoningEffort;
    }
    if (request.expectedVersion !== undefined) body["expectedVersion"] = request.expectedVersion;
    if (request.reason !== undefined && request.reason !== null && request.reason !== "") {
      body["reason"] = request.reason;
    }
    if (request.commandKey !== undefined) body["commandKey"] = request.commandKey;

    const response = await fetchImpl(
      `${basePrefix}/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(workOrderId)}/harness`,
      { method: "PATCH", headers, credentials: "same-origin", body: JSON.stringify(body) },
    );
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const record = asRecord(parsed);
      const kind =
        response.status === 403 ? "forbidden" : response.status === 409 ? "conflict" : response.status >= 500 ? "server" : "unknown";
      throw new ApiRequestError({
        code: (asString(record?.code) ?? "INTERNAL") as never,
        status: response.status,
        kind,
        message: asString(record?.message) ?? toDisplayMessage({ kind } as never),
        retryable: response.status >= 500,
      });
    }
    const record = asRecord(asRecord(parsed)?.["selection"]) ?? asRecord(parsed) ?? {};
    return {
      workOrderId,
      instanceId: asString(record["instanceId"]) ?? request.instanceId,
      instanceName: asString(record["instanceName"]) ?? asString(asRecord(record["instance"])?.["name"]) ?? "",
      configVersion: asNumber(record["configVersion"]) ?? request.configRevision,
      model: asString(record["model"]) ?? request.model,
      reasoningEffort: asString(record["reasoningEffort"]),
      version: asNumber(record["version"]) ?? 0,
    };
  };
}

/* ================================================================== */
/* 页面                                                                */
/* ================================================================== */

const DEFAULT_BOARD_QUERY: BoardQuery = {
  states: [],
  types: [],
  featureId: null,
  milestoneId: null,
  cursor: null,
  limit: 50,
};

/**
 * 工单详情。
 *
 * `key={workOrderId}`——不是优化，是正确性：同一个路由位置换一张单时，React 会
 * 复用实例，而人工单的进度草稿、已选文件、半截确认都在 `useState` 里。换单等于
 * 重挂载，是唯一不会漏一处的清法。
 */
function WorkOrderDetailPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = ctx.projectId;
  const params = useParams<{ workOrderId?: string }>();
  const workOrderId = (params.workOrderId ?? "").trim();

  const loaders = useMemo(() => {
    const common = {
      projectId,
      workOrderId,
      basePrefix: ctx.basePrefix,
      fetch: ctx.fetchImpl,
      ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
    };
    return {
      detail: createDetailLoader(common),
      runs: createRunsLoader(common),
      reports: createReportsLoader(common),
      changes: createChangesLoader(common),
    };
  }, [projectId, workOrderId, ctx]);

  if (workOrderId === "") {
    return (
      <p className="wiring-notice" data-testid="wo-detail-missing-id" role="alert">
        这个地址里没有工单号。
      </p>
    );
  }

  return (
    <WorkOrderDetailRoute
      key={workOrderId}
      projectId={projectId}
      workOrderId={workOrderId}
      detailLoader={loaders.detail}
      runsLoader={loaders.runs}
      reportsLoader={loaders.reports}
      changesLoader={loaders.changes}
      actions={<WorkOrderActions key={workOrderId} ctx={ctx} workOrderId={workOrderId} />}
      createEventSource={ctx.createEventSource}
    />
  );
}

function BoardPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = ctx.projectId;
  const navigate = useNavigate();
  const loader = useMemo(
    () =>
      createBoardLoader({
        projectId,
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [projectId, ctx],
  );
  const route = useMemo(
    () =>
      createBoardRoute({
        path: projectBoardPath(projectId),
        query: DEFAULT_BOARD_QUERY,
        loader,
        onOpen: (card) => {
          navigate(workOrderDetailPath(projectId, card.id));
        },
      }),
    [projectId, loader, navigate],
  );
  return route.element as ReactElement;
}

function InstancesPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = ctx.projectId;
  const loader = useMemo(
    () =>
      createInstancesLoader({
        basePrefix: ctx.basePrefix,
        fetch: ctx.fetchImpl,
        ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
      }),
    [ctx],
  );
  const route = useMemo(
    () =>
      createInstancesRoute({
        path: harnessCatalogPath(projectId),
        label: "执行实例",
        order: 8,
        loader,
        // 目录是平台级的：项目角色不能改它，只能看。读得到、改不了才是对的。
        canWrite: false,
        writeRefusalMessage: "实例目录由平台管理员维护；项目里的角色只读。",
      }),
    [projectId, loader],
  );
  return route.element as ReactElement;
}

/* ================================================================== */
/* 路由表                                                              */
/* ================================================================== */

/**
 * 工单相关的路由。
 *
 * 故意**不含**看板：看板已经在 `createProjectRoutes` 里注册过（RP-I08），同一个
 * 路径注册两次 react-router 会保留先来的、悄悄丢掉后来的——那时排期页与看板页
 * 谁生效取决于数组顺序，是最难查的一类 bug。`createAppRoutes` 会把重复路径
 * 当错误抛出，见 `routes.tsx`。
 */
export function createWorkOrderRoutes(pages: WorkOrderPagesOptions): ShellRoute[] {
  const projectId = typeof pages.projectId === "string" ? pages.projectId.trim() : "";
  if (projectId === "") throw new TypeError("工单页面需要 projectId");
  if (!(WORK_ORDER_PERMISSION_ROLES["workOrder.dispatch"] as readonly string[]).includes(pages.role)) {
    // 不抛：读者也要能打开工单页，只是没有动作。这里只是留一个显式分支，
    // 免得以后有人以为"看不到按钮"等于"没有权限"。
    void pages.role;
  }

  const ctx: PageContext = {
    projectId,
    role: pages.role,
    basePrefix: (pages.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/",
    fetchImpl: pages.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    ...(pages.getAccessToken === undefined ? {} : { getAccessToken: pages.getAccessToken }),
    createEventSource: pages.createEventSource ?? inertEventSource(),
  };

  return [
    {
      path: `${projectBoardPath(projectId)}/:workOrderId`,
      element: <WorkOrderDetailPage ctx={ctx} />,
    },
    {
      path: harnessCatalogPath(projectId),
      label: "执行实例",
      order: 8,
      element: <InstancesPage ctx={ctx} />,
    },
  ];
}

/** 供上层做"这张单在哪一页"的跳转，不必自己拼字符串。 */
export function orderLinksFor(projectId: string, workOrderId: string): {
  detail: string;
  board: string;
} {
  return { detail: workOrderDetailPath(projectId, workOrderId), board: projectBoardPath(projectId) };
}

export { normaliseDetail, normalizeInstanceList };
export type { WorkOrderDetail, RunRecord, ProgressEntry, PickerInstance, StoredSelection };
