import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

import { apiError, toErrorBody } from "../http/errors.ts";
import { requirePrincipal } from "../auth/identity-plugin.ts";
import type { Principal } from "../auth/principal.ts";
import type { IntegrationBinding, ProjectGuardDeps, ServiceGrant } from "../auth/project-guard.ts";

import { createProject, type CreateProjectDeps } from "../projects/create.ts";
import { getProject, listProjects, type ProjectQueryDeps } from "../projects/query.ts";
import {
  listMembers,
  removeMember,
  updateMember,
  type MembershipDeps,
} from "../projects/membership.ts";

import {
  createMilestone,
  getMilestone,
  listMilestones,
  updateMilestone,
  type MilestoneDeps,
} from "../milestones/mutations.ts";
import {
  createFeature,
  updateFeature,
  type FeatureDeps,
} from "../features/mutations.ts";
import {
  getFeatureDetail,
  listFeatures,
  type FeatureQueryDeps,
} from "../features/query.ts";

import {
  createDocument,
  getDocument,
  getRevision,
  listDocuments,
  listRevisions,
  saveRevision,
  type DocumentDeps,
} from "../documents/revision.ts";
import { getReviewState, reviewRevision } from "../documents/review.ts";
import { contentDisposition } from "../documents/export.ts";
import { exportRevision } from "../documents/export.ts";

import {
  createWorkOrder,
  updateDraft,
  type WorkOrderDeps,
} from "../work-orders/draft.ts";
import { readWorkOrderBody } from "../work-orders/body-query.ts";
import {
  listWorkOrderPage,
  readWorkOrderDependencies,
  type WorkOrderQueryDeps,
} from "../work-orders/query.ts";
import { replaceDependencies } from "../work-orders/replace-dependencies.ts";
import { selectHarness } from "../work-orders/select-harness.ts";
import { startHumanWorkOrder } from "../work-orders/human-start.ts";
import {
  listHumanProgress,
  readHumanProgress,
  recordHumanProgress,
} from "../work-orders/human-progress.ts";

import {
  createPackage,
  getPackage,
  listPackages,
  updatePackageDraft,
  type PackageDeps,
} from "../packages/draft.ts";
import {
  listPublications,
  publishPackage,
  readVerificationProfileFor,
  type PublishDeps,
} from "../packages/publish.ts";
import { freezePackageRevision, listFreezes } from "../packages/freeze.ts";
import {
  listPublishedPackages,
  readDispatchRevision,
  type DispatchViewDeps,
} from "../packages/dispatch-view.ts";

import {
  patchScheduleInputs,
  readScheduleInputs,
  type ScheduleInputDeps,
} from "../scheduling/inputs.ts";
import {
  listBaselines,
  publishBaseline,
  readCurrentBaseline,
  readBaseline,
  type BaselineDeps,
} from "../scheduling/baseline.ts";
import {
  listForecasts,
  readCurrentForecast,
  recompute,
  type RecomputeDeps,
} from "../scheduling/recompute.ts";
import {
  readFeatureSchedule,
  readProjectSchedule,
  type ScheduleQueryDeps,
} from "../scheduling/query.ts";

import { listRepositories, registerRepository, type RegistryDeps } from "../repos/registry.ts";

import { dispatchWorkOrder, type DispatchDeps } from "../dispatch/enqueue.ts";
import { readEventWatermark, readEvents } from "../events/project-log.ts";
import {
  openEventStream,
  runEventStream,
  sseHeaders,
  type CursorInput,
} from "../events/sse.ts";

/**
 * The composition root for the project-scoped HTTP surface.
 *
 * Everything below this file is already written and already tested one module at
 * a time; what only appears once they are mounted together is the *route tree*:
 * whether two features claimed the same path, whether a route reaches the guard
 * with the identity the edge resolved, whether a mutation and the event it
 * appends share one transaction, and whether the watermarks a page reconciles
 * against are the ones the list responses actually carry.
 *
 * Three rules shape this file:
 *
 *  1. **One prefix.** Every project-scoped route lives under
 *     `/api/v1/projects/{projectId}` so there is exactly one place a reviewer has
 *     to look for "which project is this acting on". Platform routes
 *     (`/api/v1/projects`, `/api/v1/projects/{id}`) carry no project id in the
 *     path because the id is what they return.
 *  2. **One identity path.** No route reads a principal out of a header, a body
 *     or a cookie. `requirePrincipal` returns what the identity plugin resolved;
 *     approval routes use the same call as reading routes, which is the whole
 *     point of "审批与普通请求共享鉴权".
 *  3. **No policy here.** A route may shape an argument and choose a status code.
 *     It may not decide who is allowed: that is `requireProjectRole` inside each
 *     module, which runs before any body is trusted. A route that re-implemented
 *     the check would be a second, weaker copy of it.
 */

/** What the routes need that is not a request. */
export interface ProjectRouteServices extends ProjectGuardDeps {
  pool: Pool;
  /** Injected so a test can pin ids and the clock end to end. */
  newId?: () => string;
  now?: () => Date;
  /** Platform administrators, forwarded to the instance catalog (RP-W06). */
  instanceAdmins?: readonly string[];
}

/** The guard input every module accepts, plus the per-module extras. */
interface MergedDeps
  extends ProjectGuardDeps,
    ProjectQueryDeps,
    MilestoneDeps,
    FeatureDeps,
    FeatureQueryDeps,
    DocumentDeps,
    WorkOrderDeps,
    WorkOrderQueryDeps,
    PackageDeps,
    PublishDeps,
    DispatchViewDeps,
    ScheduleInputDeps,
    BaselineDeps,
    RecomputeDeps,
    ScheduleQueryDeps,
    RegistryDeps,
    DispatchDeps {
  newId?: () => string;
  now?: () => Date;
  admins?: readonly string[];
}

function mergedDeps(services: ProjectRouteServices): MergedDeps {
  return {
    pool: services.pool,
    services: services.services ?? [],
    integrations: services.integrations ?? [],
    newId: services.newId,
    now: services.now,
    admins: services.instanceAdmins ?? [],
  };
}

/* ------------------------------------------------------------------ */
/* reading the request                                                 */
/* ------------------------------------------------------------------ */

function pathParams(request: FastifyRequest): Record<string, string> {
  const raw = request.params;
  return typeof raw === "object" && raw !== null ? (raw as Record<string, string>) : {};
}

function pathOf(request: FastifyRequest, name: string): string {
  const value = pathParams(request)[name];
  if (typeof value !== "string" || value === "") {
    // A route that declares `:projectId` cannot reach here without one; this is a
    // wiring bug, not a client error, so it must not be a 4xx.
    throw apiError.internal(`路由缺少路径参数 ${name}`);
  }
  return value;
}

/** One query-string value, or `undefined`. Repeated keys are a client error. */
function queryValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.query;
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = (raw as Record<string, unknown>)[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw apiError.validation(`查询参数 ${name} 必须是一个字符串`, { field: name });
  }
  return value;
}

function queryNumber(request: FastifyRequest, name: string): number | undefined {
  const raw = queryValue(request, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw apiError.validation(`查询参数 ${name} 必须是数字`, { field: name });
  }
  return value;
}

/** The body as a record. `undefined` becomes `{}` so validators say what is missing. */
function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("请求体必须是一个对象");
  }
  return raw as Record<string, unknown>;
}

function bodyValue(request: FastifyRequest, name: string): unknown {
  return bodyOf(request)[name];
}

/* ------------------------------------------------------------------ */
/* the route table                                                     */
/* ------------------------------------------------------------------ */

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export interface ProjectRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to `/api/v1`, always starting with `/`. */
  path: string;
  /** What the route is for. Shown in the conflict message, so it must be true. */
  purpose: string;
  handler: Handler;
}

/**
 * Declare a route exactly once.
 *
 * The table is built before anything is mounted so a duplicated path is caught
 * by *us* with a message naming both features, instead of by Fastify with
 * `FST_ERR_DUPLICATED_ROUTE` after half the tree is already installed. A router
 * whose conflicts are discovered at boot can be made to boot differently
 * depending on plugin order, which is not a property anyone can test.
 */
export function buildProjectRoutes(services: ProjectRouteServices): ProjectRoute[] {
  const deps = mergedDeps(services);
  const projectId = (request: FastifyRequest): string => pathOf(request, "projectId");

  const routes: ProjectRoute[] = [
    /* ---------------- platform: the project itself ---------------- */
    {
      method: "POST",
      path: "/projects",
      purpose: "建立项目",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const project = await createProject(principal, body as never, deps as CreateProjectDeps);
        return { status: 201, project };
      },
    },
    {
      method: "GET",
      path: "/projects",
      purpose: "项目列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listProjects(deps, principal, {
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
        });
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId",
      purpose: "项目详情",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getProject(deps, principal, projectId(request));
      },
    },

    /* ---------------- members ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/members",
      purpose: "成员列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listMembers(deps as MembershipDeps, principal, projectId(request));
      },
    },
    {
      method: "PUT",
      path: "/projects/:projectId/members/:memberId",
      purpose: "授予或改动成员角色",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const member = await updateMember(
          deps as MembershipDeps,
          principal,
          projectId(request),
          pathOf(request, "memberId"),
          { role: String(body.role ?? ""), expectedVersion: body.expectedVersion as number },
          typeof body.kind === "string" ? body.kind : undefined,
        );
        return { member };
      },
    },
    {
      method: "DELETE",
      path: "/projects/:projectId/members/:memberId",
      purpose: "撤销成员",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        return removeMember(deps as MembershipDeps, principal, projectId(request), pathOf(request, "memberId"), {
          expectedVersion: body.expectedVersion as number,
        });
      },
    },

    /* ---------------- milestones ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/milestones",
      purpose: "里程碑列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listMilestones(deps, principal, projectId(request));
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/milestones",
      purpose: "新增里程碑",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const milestone = await createMilestone(deps, principal, projectId(request), bodyOf(request) as never);
        return { status: 201, milestone };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/milestones/:milestoneId",
      purpose: "里程碑详情",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getMilestone(deps, principal, projectId(request), pathOf(request, "milestoneId"));
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/milestones/:milestoneId",
      purpose: "改动里程碑",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const milestone = await updateMilestone(
          deps,
          principal,
          projectId(request),
          pathOf(request, "milestoneId"),
          bodyOf(request) as never,
        );
        return { milestone };
      },
    },

    /* ---------------- features ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/features",
      purpose: "功能列表与搜索",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        // The page's URL parameters are `owner` and `milestone`; the module's are
        // `ownerId` and `milestoneId`. Translating here keeps both sides honest:
        // the URL stays short and the module stays explicit about which id it means.
        return listFeatures(deps, principal, projectId(request), {
          q: queryValue(request, "q"),
          ownerId: queryValue(request, "owner"),
          milestoneId: queryValue(request, "milestone"),
          parentId: queryValue(request, "parentId"),
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
        });
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/features",
      purpose: "新建功能",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request) as never;
        const feature = await createFeature(deps, principal, projectId(request), body);
        return { status: 201, feature };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId",
      purpose: "功能详情",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getFeatureDetail(deps, principal, projectId(request), pathOf(request, "featureId"));
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/features/:featureId",
      purpose: "改动功能",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await updateFeature(
          deps,
          principal,
          projectId(request),
          pathOf(request, "featureId"),
          bodyOf(request) as never,
        );
        return { feature };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/schedule",
      purpose: "功能进度与排期",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readFeatureSchedule(deps, principal, projectId(request), pathOf(request, "featureId"), {
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
          states: queryValue(request, "states"),
        } as never);
      },
    },

    /* ---------------- documents ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/documents",
      purpose: "文档列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const documents = await listDocuments(deps, principal, projectId(request), {
          featureId: queryValue(request, "featureId"),
          scope: queryValue(request, "scope") as never,
        });
        return { documents };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/documents",
      purpose: "保存文档草稿",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const document = await createDocument(deps, principal, projectId(request), bodyOf(request) as never);
        return { status: 201, document };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/documents/:documentId",
      purpose: "文档当前修订",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getDocument(deps, principal, projectId(request), pathOf(request, "documentId"));
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/documents/:documentId/revisions",
      purpose: "修订历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listRevisions(deps, principal, projectId(request), pathOf(request, "documentId"), {
          cursor: queryValue(request, "cursor"),
          limit: queryNumber(request, "limit"),
        });
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/documents/:documentId/revisions",
      purpose: "追加修订",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const revision = await saveRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "documentId"),
          bodyOf(request) as never,
        );
        return { status: 201, revision };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/documents/:documentId/revisions/:rev",
      purpose: "读取修订正文",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "documentId"),
          Number(pathOf(request, "rev")),
        );
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/documents/:documentId/revisions/:rev/review",
      purpose: "提交、批准或退回修订",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const decision = await reviewRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "documentId"),
          Number(pathOf(request, "rev")),
          {
            action: body.action as never,
            reason: body.reason as never,
            expectedVersion: body.expectedVersion as never,
            expectedSha: body.expectedSha as never,
            commandKey: body.commandKey as never,
          },
        );
        return { decision };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/documents/:documentId/review",
      purpose: "评审状态",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getReviewState(deps, principal, projectId(request), pathOf(request, "documentId"));
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/documents/:documentId/revisions/:rev/export",
      purpose: "导出批准版本的 Markdown",
      handler: async (request, reply) => {
        const principal = requirePrincipal(request);
        const result = await exportRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "documentId"),
          Number(pathOf(request, "rev")),
          { expectedSha256: queryValue(request, "sha256") as never },
        );
        // `contentDisposition()` 已经拼好了 `filename*=UTF-8''…`。再手写一次前缀
        // 会得到 `filename*=UTF-8''UTF-8''…` —— 非法头，而且没有转义引号。
        const disposition = contentDisposition(result.filename);
        return {
          status: 200,
          raw: true,
          headers: {
            "content-type": result.contentType,
            "content-disposition": disposition,
            "x-document-sha256": result.sha256,
          },
          body: result.bytes,
        };
      },
    },

    /* ---------------- repositories ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/repositories",
      purpose: "执行仓库列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const repositories = await listRepositories(deps, principal, projectId(request));
        return { repositories };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/repositories",
      purpose: "登记执行仓库",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const repository = await registerRepository(deps, principal, projectId(request), bodyOf(request) as never);
        return { status: 201, repository };
      },
    },

    /* ---------------- work orders ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/work-orders",
      purpose: "工单列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listWorkOrderPage(deps, principal, projectId(request), {
          state: queryValue(request, "state"),
          states: queryValue(request, "states"),
          type: queryValue(request, "type"),
          types: queryValue(request, "types"),
          featureId: queryValue(request, "featureId"),
          owner: queryValue(request, "owner"),
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
        });
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders",
      purpose: "起草工单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const workOrder = await createWorkOrder(deps, principal, projectId(request), bodyOf(request) as never);
        return { status: 201, workOrder };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId",
      purpose: "工单详情：任务正文、进度指针与结单记录的三段投影",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readWorkOrderBody(
          { pool: deps.pool, services: deps.services, integrations: deps.integrations },
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
        );
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/work-orders/:workOrderId/draft",
      purpose: "改动工单草稿",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const workOrder = await updateDraft(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          bodyOf(request) as never,
        );
        return { workOrder };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/dependencies",
      purpose: "工单依赖与就绪",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readWorkOrderDependencies(deps, principal, projectId(request), pathOf(request, "workOrderId"));
      },
    },
    {
      method: "PUT",
      path: "/projects/:projectId/work-orders/:workOrderId/dependencies",
      purpose: "替换工单依赖",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await replaceDependencies(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          { dependencies: (body.dependencies ?? []) as never, commandKey: body.commandKey as never },
        );
        return { dependencies: result };
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/work-orders/:workOrderId/harness",
      purpose: "选择执行实例",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const selection = await selectHarness(
          { ...deps, admins: deps.admins ?? [] },
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          {
            instanceId: body.instanceId as never,
            configRevision: body.configRevision as never,
            model: body.model as never,
            reasoningEffort: body.reasoningEffort as never,
            expectedVersion: body.expectedVersion as never,
            reason: body.reason as never,
            commandKey: body.commandKey as never,
          },
        );
        return { selection };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/human-start",
      purpose: "人工开工",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return startHumanWorkOrder(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          bodyOf(request) as never,
        );
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/human-progress",
      purpose: "记录人工进度",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return recordHumanProgress(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          bodyOf(request) as never,
        );
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/human-progress",
      purpose: "读取最新人工进度",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readHumanProgress(deps, principal, projectId(request), pathOf(request, "workOrderId"));
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/human-progress/history",
      purpose: "人工进度历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const entries = await listHumanProgress(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          { limit: queryNumber(request, "limit") },
        );
        return { entries };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/dispatch",
      purpose: "派工入队",
      handler: async (request, reply) => {
        const principal = requirePrincipal(request);
        const result = await dispatchWorkOrder(
          deps,
          principal,
          projectId(request),
          pathOf(request, "workOrderId"),
          bodyOf(request) as never,
        );
        void reply.code(202);
        return result;
      },
    },

    /* ---------------- packages ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/packages",
      purpose: "任务包列表",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const featureId = queryValue(request, "featureId");
        if (featureId !== undefined) {
          const packages = await listPackages(deps, principal, projectId(request), featureId);
          return { packages };
        }
        return listPublishedPackages(deps, principal, projectId(request), {
          state: queryValue(request, "state"),
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
        });
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/packages",
      purpose: "新建任务包草稿",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const taskPackage = await createPackage(deps, principal, projectId(request), bodyOf(request) as never);
        return { status: 201, package: taskPackage };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/packages/:packageId",
      purpose: "任务包详情",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return getPackage(deps, principal, projectId(request), pathOf(request, "packageId"));
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/packages/:packageId/draft",
      purpose: "改动任务包草稿",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const taskPackage = await updatePackageDraft(
          deps,
          principal,
          projectId(request),
          pathOf(request, "packageId"),
          bodyOf(request) as never,
        );
        return { package: taskPackage };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/packages",
      purpose: "按功能列出任务包",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const packages = await listPackages(
          deps,
          principal,
          projectId(request),
          pathOf(request, "featureId"),
        );
        return { packages };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/packages/:packageId/publications",
      purpose: "发布任务包修订",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const publication = await publishPackage(deps, principal, projectId(request), pathOf(request, "packageId"), {
          pilot: body.pilot as never,
          commandKey: body.commandKey as never,
        });
        return { publication };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/packages/:packageId/publications",
      purpose: "发布历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const publications = await listPublications(
          deps,
          principal,
          projectId(request),
          pathOf(request, "packageId"),
        );
        return { publications };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/packages/:packageId/revisions/:rev",
      purpose: "协同 Agent 读取发布包",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readDispatchRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "packageId"),
          Number(pathOf(request, "rev")),
        );
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/packages/:packageId/revisions/:rev/freeze",
      purpose: "冻结已发布修订的新派工",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await freezePackageRevision(
          deps,
          principal,
          projectId(request),
          pathOf(request, "packageId"),
          Number(pathOf(request, "rev")),
          bodyOf(request) as never,
        );
        return result;
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/packages/:packageId/freezes",
      purpose: "冻结历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const freezes = await listFreezes(deps, principal, projectId(request), pathOf(request, "packageId"));
        return { freezes };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/verification-profile",
      purpose: "读取验证配置",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readVerificationProfileFor(deps, principal, projectId(request));
      },
    },

    /* ---------------- schedule ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/schedule",
      purpose: "基线、预计与实绩",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readProjectSchedule(deps, principal, projectId(request), {
          featureId: queryValue(request, "featureId"),
          milestoneId: queryValue(request, "milestoneId"),
          states: queryValue(request, "states"),
          limit: queryNumber(request, "limit"),
          cursor: queryValue(request, "cursor"),
        } as never);
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/inputs",
      purpose: "读取排期输入",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readScheduleInputs(deps, principal, projectId(request));
      },
    },
    {
      method: "PATCH",
      path: "/projects/:projectId/schedule/inputs",
      purpose: "改动排期输入",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return patchScheduleInputs(deps, principal, projectId(request), bodyOf(request) as never);
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/schedule/baselines",
      purpose: "冻结排期基线",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const outcome = await publishBaseline(deps, principal, projectId(request), bodyOf(request) as never);
        return outcome;
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/baselines",
      purpose: "基线历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const baselines = await listBaselines(
          deps,
          principal,
          projectId(request),
          queryNumber(request, "limit") ?? 20,
        );
        return { baselines };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/baselines/current",
      purpose: "当前基线",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const baseline = await readCurrentBaseline(deps, principal, projectId(request));
        return { baseline };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/baselines/:baselineId",
      purpose: "指定基线",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readBaseline(deps, principal, projectId(request), pathOf(request, "baselineId"));
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/schedule/forecasts",
      purpose: "重算预计",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return recompute(deps, principal, projectId(request), bodyOf(request) as never);
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/forecasts",
      purpose: "预计历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const forecasts = await listForecasts(
          deps,
          principal,
          projectId(request),
          queryNumber(request, "limit") ?? 20,
        );
        return { forecasts };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/schedule/forecasts/current",
      purpose: "当前预计",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const forecast = await readCurrentForecast(deps, principal, projectId(request));
        return { forecast };
      },
    },

    /* ---------------- events ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/events",
      purpose: "事件增量读取",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const id = projectId(request);
        await assertEventRead(deps, principal, id);
        const page = await readEvents(deps.pool, id, {
          after: queryValue(request, "after"),
          limit: queryNumber(request, "limit"),
        });
        const watermark = await readEventWatermark(deps.pool, id);
        return { ...page, eventWatermark: watermark };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/events/stream",
      purpose: "事件流",
      handler: async (request, reply) => {
        const principal = requirePrincipal(request);
        const id = projectId(request);
        const cursorInput: CursorInput = {
          after: queryValue(request, "after"),
          lastEventId: request.headers["last-event-id"] as string | undefined,
        };

        // 断线必须能叫停服务端的轮询。只查一次 `destroyed` 是不够的：它只覆盖
        // 「建连时已经断了」，而客户端刷新页面、切标签页、断网都发生在之后。
        // 没有这个信号，`runEventStream` 会每 2 秒查一次库、往一个已经关掉的
        // socket 写帧，直到进程重启 —— 每次刷新都留下一个。
        const disconnect = new AbortController();
        const abortOnClose = (): void => {
          disconnect.abort();
        };
        request.raw.once("close", abortOnClose);
        reply.raw.once("close", abortOnClose);
        const signal = mergeSignals(
          request.raw.destroyed ? AbortSignal.abort() : undefined,
          disconnect.signal,
        );

        const session = await openEventStream({
          deps,
          projectId: id,
          principal,
          cursorInput,
          signal,
        });

        void reply.hijack();
        reply.raw.writeHead(200, sseHeaders());
        try {
          await runEventStream(
            session,
            (frame) => {
              reply.raw.write(frame);
            },
            { signal },
          );
        } catch (error) {
          const { body } = toErrorBody(error, String(request.id));
          reply.raw.write(
            `event: streamClosed\ndata: ${JSON.stringify({ reason: "error", code: body.code })}\n\n`,
          );
        } finally {
          request.raw.off("close", abortOnClose);
          reply.raw.off("close", abortOnClose);
          reply.raw.end();
        }
        return reply;
      },
    },
  ];

  return routes;
}

/** 两个可选信号合并成一个；只有一个时直接用它，一个都没有时返回 undefined。 */
function mergeSignals(
  first: AbortSignal | undefined,
  second: AbortSignal,
): AbortSignal {
  if (first === undefined) return second;
  if (first.aborted) return first;
  if (second.aborted) return second;
  const merged = new AbortController();
  const forward = (): void => {
    merged.abort();
  };
  first.addEventListener("abort", forward, { once: true });
  second.addEventListener("abort", forward, { once: true });
  return merged.signal;
}

/** Kept out of the module graph of the scheduler on purpose: this is routing. */
async function assertEventRead(
  deps: ProjectGuardDeps,
  principal: Principal,
  projectIdValue: string,
): Promise<void> {
  const { requireProjectRole } = await import("../auth/project-guard.ts");
  await requireProjectRole(deps, principal, projectIdValue, "event.read");
}

/* ------------------------------------------------------------------ */
/* mounting                                                            */
/* ------------------------------------------------------------------ */

/** Thrown when two features claim the same method and path. */
export class DuplicateRouteError extends Error {
  /** Plain fields, not parameter properties: see ProgressError for why. */
  readonly method: string;
  readonly path: string;
  readonly purpose: string;
  readonly previous: string;

  constructor(method: string, path: string, purpose: string, previous: string) {
    super(
      `路由冲突：${method} ${path} 同时被「${previous}」和「${purpose}」声明；` +
        `同一个路径只能有一个用途，请把其中一个改到别的路径下`,
    );
    this.name = "DuplicateRouteError";
    this.method = method;
    this.path = path;
    this.purpose = purpose;
    this.previous = previous;
  }
}

/**
 * Fail before mounting anything when the tree is ambiguous.
 *
 * Exported because the test suite asserts on it directly: a router whose
 * conflicts are only detectable by booting it twice is a router nobody checks.
 */
export function assertUniqueRoutes(routes: readonly ProjectRoute[]): void {
  const seen = new Map<string, ProjectRoute>();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new DuplicateRouteError(route.method, route.path, route.purpose, previous.purpose);
    }
    seen.set(key, route);
  }
}

/** The mount prefix. Every project-scoped route hangs off it. */
export const PROJECT_API_PREFIX = "/api/v1";

type RawReply = {
  status: number;
  raw: true;
  headers: Record<string, string>;
  body: Buffer | string;
};

function isRawReply(value: unknown): value is RawReply {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { raw?: unknown }).raw === true &&
    typeof (value as { body?: unknown }).body !== "undefined"
  );
}

/**
 * Handler results are `{status, ...payload}` for a non-200 success, an object to
 * send as JSON, or `{raw:true}` for the one endpoint that returns bytes.
 *
 * The `status` key is lifted out rather than sent: a body that carries its own
 * HTTP status is the kind of thing a client starts trusting instead of the status
 * line, and then the two disagree after a proxy rewrites one of them.
 */
function sendHandlerResult(reply: FastifyReply, result: unknown): unknown {
  if (isRawReply(result)) {
    for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
    return reply.code(result.status).send(result.body);
  }
  if (typeof result === "object" && result !== null && "status" in result) {
    const record = result as Record<string, unknown>;
    const status = record.status;
    if (typeof status === "number") {
      const { status: _ignored, ...rest } = record;
      return reply.code(status).send(rest);
    }
  }
  return result;
}

/**
 * Mount the project surface on an already-built instance.
 *
 * Registration is a single plugin so the whole tree lands in one scope: a route
 * that forgot to run the identity hook would otherwise be a route in a *different*
 * scope, which is not something a reviewer can see from the code.
 */
export function registerProjectRoutes(app: FastifyInstance, services: ProjectRouteServices): void {
  const routes = buildProjectRoutes(services);
  assertUniqueRoutes(routes);

  void app.register(
    async (instance: FastifyInstance) => {
      for (const route of routes) {
        instance.route({
          method: route.method,
          url: `${PROJECT_API_PREFIX}${route.path}`,
          handler: async (request, reply) => sendHandlerResult(reply, await route.handler(request, reply)),
        });
      }
    },
    { name: "project-routes" },
  );
}

/** The mounted surface, for a test that wants to assert the tree it got. */
export function describeProjectRoutes(services: ProjectRouteServices): string[] {
  const routes = buildProjectRoutes(services);
  assertUniqueRoutes(routes);
  return routes.map((route) => `${route.method} ${PROJECT_API_PREFIX}${route.path}`);
}

/** Re-exported so a composition root does not import the guard for one type. */
export type { IntegrationBinding, ServiceGrant };
