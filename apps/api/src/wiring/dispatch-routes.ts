/**
 * The dispatch surface: everything a Runner calls, plus the work-order commands
 * and the instance catalog that humans drive.
 *
 * Why this file exists at all, when every module already has a function:
 *
 *  1. **A module is not an endpoint.** RP-Q02 through RP-Q12 each validate their
 *     own input and decide their own permissions. What none of them can decide is
 *     *which path* a Worker reaches them by, what status code an empty claim
 *     means, or whether two features happen to have picked the same path. Those
 *     are wiring facts, and wiring is where they belong.
 *
 *  2. **Paths are a contract with clients that already shipped.** The Web shell
 *     was built from the plan's resource table and hard-codes
 *     `/harness/instances`, `/runs/{id}/inbox` and
 *     `/projects/{id}/work-orders/{id}/{retry,cancel}`. A rename here is a broken
 *     build there, so the paths in this table are copies of what the client
 *     sends, not a second design.
 *
 *  3. **Identity is resolved once.** `requirePrincipal` is the only way a
 *     principal enters. Buttons-for-humans and leases-for-runners both go
 *     through it, and then each module re-checks the kind it needs. A route that
 *     re-implemented either check would be a second, weaker copy.
 *
 *  4. **No policy here.** A route may lift a body field and choose a status. It
 *     may not decide who is allowed. `claimRun` already refuses a human with
 *     "只有 Runner 身份可以领取运行"; duplicating that in the router would mean
 *     two places to forget when the rule changes.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

import { apiError } from "../http/errors.ts";
import { requirePrincipal } from "../auth/identity-plugin.ts";
import type { Principal } from "../auth/principal.ts";
import type { IntegrationBinding, ProjectGuardDeps, ServiceGrant } from "../auth/project-guard.ts";

import { claimRun, type ClaimDeps, type ClaimInput } from "../dispatch/claim.ts";
import { heartbeat, type HeartbeatInput, type LeaseDeps } from "../dispatch/lease.ts";
import {
  confirmStart,
  type StartConfirmationDeps,
  type StartConfirmationInput,
} from "../dispatch/start-confirmation.ts";
import { confirmStop, type ExitProofInput, type StopConfirmationDeps } from "../dispatch/stop-confirmation.ts";
import {
  registerPermissionRequest,
  type RegisterPermissionDeps,
  type RegisterPermissionInput,
} from "../dispatch/register-permission.ts";
import {
  answerPermissionRequest,
  type AnswerPermissionDeps,
  type AnswerPermissionInput,
} from "../dispatch/answer-permission.ts";
import {
  pullInbox,
  readInbox,
  recordReceipt,
  type InboxDeliveryDeps,
  type InboxReadDeps,
  type PullInboxInput,
  type ReceiptInput,
} from "../dispatch/inbox-delivery.ts";
import {
  markExpired,
  reportReconciled,
  type ReconcileDeps,
  type SupervisorProof,
} from "../dispatch/reconcile.ts";
import { cancelWorkOrder, type CancelDeps, type CancelInput } from "../dispatch/cancel.ts";
import { listRetries, retryWorkOrder, type RetryDeps, type RetryInput } from "../dispatch/retry.ts";

import {
  getInstance,
  listInstances,
  registerInstance,
  requestProbe,
  updateInstance,
  type HarnessCatalogDeps,
  type RegisterInstanceInput,
  type UpdateInstanceInput,
} from "../harness/instances.ts";
import {
  listProbes,
  readProbeState,
  recordProbe,
  type ProbeRecordDeps,
  type RecordProbeInput,
} from "../harness/probe-result.ts";

import { assertUniqueRoutes, PROJECT_API_PREFIX, type ProjectRoute } from "./project-routes.ts";

/** Everything the routes need that is not a request. */
export interface DispatchRouteServices extends ProjectGuardDeps {
  pool: Pool;
  /** Injected so a test can pin ids and the clock end to end. */
  newId?: () => string;
  now?: () => Date;
  /** Platform administrators, forwarded to the instance catalog (RP-H01). */
  instanceAdmins?: readonly string[];
  /** Who may report probe results. Empty means any trusted runner. */
  probeReporters?: readonly string[];
}

/**
 * One merged dependency object for every module.
 *
 * Each module accepts the guard fields plus its own extras; they all overlap on
 * `pool`/`now`/`newId`, so one literal satisfies all of them. Passing a fresh
 * object per route would let a route silently forget the grant list, and the
 * symptom of that is a permission check that passes when it should not.
 */
function mergedDeps(services: DispatchRouteServices) {
  return {
    pool: services.pool,
    services: services.services ?? [],
    integrations: services.integrations ?? [],
    newId: services.newId,
    now: services.now,
    admins: services.instanceAdmins ?? [],
    reporters: services.probeReporters ?? [],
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
    // A route that declares `:runId` cannot reach here without one; this is a
    // wiring bug, not a client error, so it must not be a 4xx.
    throw apiError.internal(`路由缺少路径参数 ${name}`);
  }
  return value;
}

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

function queryFlag(request: FastifyRequest, name: string): boolean | undefined {
  const raw = queryValue(request, name);
  if (raw === undefined) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw apiError.validation(`查询参数 ${name} 只能是 true 或 false`, { field: name });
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

/* ------------------------------------------------------------------ */
/* the route table                                                     */
/* ------------------------------------------------------------------ */

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export interface DispatchRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path relative to `/api/v1`, always starting with `/`. */
  path: string;
  /** What the route is for. Shown in the conflict message, so it must be true. */
  purpose: string;
  handler: Handler;
}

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
 * Handler results are `{status, ...payload}`, a plain object, or `{raw:true}`.
 *
 * The `status` key is lifted out rather than sent, for the same reason as the
 * project surface: a body carrying its own HTTP status eventually disagrees with
 * the status line, and a proxy rewriting one of them is enough to make it lie.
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
 * A status that says what happened, not what was asked for.
 *
 * `201` on the first write and `200` on a replay is the difference a Runner uses
 * to decide whether it saw its own retry land; `202` is for commands that only
 * start something (a probe, a stop) and therefore have no row to point at yet.
 */
function created(replayed: boolean): 200 | 201 {
  return replayed ? 200 : 201;
}

export function buildDispatchRoutes(services: DispatchRouteServices): DispatchRoute[] {
  const deps = mergedDeps(services);

  const claimDeps: ClaimDeps = deps;
  const leaseDeps: LeaseDeps = deps;
  const startDeps: StartConfirmationDeps = deps;
  const stopDeps: StopConfirmationDeps = deps;
  const permissionDeps: RegisterPermissionDeps = deps;
  const answerDeps: AnswerPermissionDeps = deps;
  const inboxDeps: InboxDeliveryDeps = deps;
  const inboxReadDeps: InboxReadDeps = deps;
  const reconcileDeps: ReconcileDeps = deps;
  const retryDeps: RetryDeps = deps;
  const cancelDeps: CancelDeps = deps;
  const catalogDeps: HarnessCatalogDeps = deps;
  const probeDeps: ProbeRecordDeps = deps;

  return [
    /* ---------------- runner: claim and lease ---------------- */
    {
      method: "POST",
      path: "/runner/claims",
      purpose: "Runner 领取一条运行",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const outcome = await claimRun(claimDeps, principal, bodyOf(request) as unknown as ClaimInput);
        // 201 only when a lease actually appeared. An empty queue is still a
        // successful request, and answering 4xx there would make a normal idle
        // poll look like a fault in every Runner log.
        return { status: outcome.claim === null ? 200 : 201, ...outcome };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/heartbeat",
      purpose: "续租",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await heartbeat(
          leaseDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as HeartbeatInput,
        );
        return { lease: result };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/started",
      purpose: "上报原生接收确认",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const confirmation = await confirmStart(
          startDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as StartConfirmationInput,
        );
        return { confirmation };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/stopped",
      purpose: "上报退出证明",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const confirmation = await confirmStop(
          stopDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as ExitProofInput,
        );
        return { confirmation };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/reconciled",
      purpose: "supervisor 上报对账观察",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const outcome = await reportReconciled(
          reconcileDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as SupervisorProof,
        );
        return outcome;
      },
    },

    /* ---------------- permission requests and the inbox ---------------- */
    {
      method: "POST",
      path: "/runs/:runId/permission-requests",
      purpose: "Runner 登记原生权限请求",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const registration = await registerPermissionRequest(
          permissionDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as RegisterPermissionInput,
        );
        return { status: created(registration.replayed), request: registration };
      },
    },
    {
      method: "GET",
      path: "/runs/:runId/inbox",
      purpose: "读取运行收件箱",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const inbox = await readInbox(inboxReadDeps, principal, pathOf(request, "runId"));
        return { inbox };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/inbox",
      purpose: "人答复权限请求",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const answer = await answerPermissionRequest(
          answerDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as AnswerPermissionInput,
        );
        return { status: created(answer.replayed), answer };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/inbox/pull",
      purpose: "Runner 领取待投递答复",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const pulled = await pullInbox(
          inboxDeps,
          principal,
          pathOf(request, "runId"),
          bodyOf(request) as unknown as PullInboxInput,
        );
        return { pulled };
      },
    },
    {
      method: "POST",
      path: "/runs/:runId/inbox/:messageId/receipt",
      purpose: "Runner 交回答复回执",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const receipt = await recordReceipt(
          inboxDeps,
          principal,
          pathOf(request, "runId"),
          pathOf(request, "messageId"),
          bodyOf(request) as unknown as ReceiptInput,
        );
        return { receipt };
      },
    },

    /* ---------------- coordinator: expired leases ---------------- */
    {
      method: "POST",
      path: "/coordinator/expired-leases",
      purpose: "协调进程扫描过期租约",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const outcome = await markExpired(reconcileDeps, principal, {
          limit: queryNumber(request, "limit"),
        });
        return outcome;
      },
    },

    /* ---------------- work order commands ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/retry",
      purpose: "重试失败或阻塞的工单",
      handler: async (request, reply) => {
        const principal = requirePrincipal(request);
        const result = await retryWorkOrder(
          retryDeps,
          principal,
          pathOf(request, "projectId"),
          pathOf(request, "workOrderId"),
          bodyOf(request) as unknown as RetryInput,
        );
        void reply.code(result.replayed ? 200 : 202);
        return result;
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/retries",
      purpose: "读取重试历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const page = await listRetries(
          retryDeps,
          principal,
          pathOf(request, "projectId"),
          pathOf(request, "workOrderId"),
          { limit: queryNumber(request, "limit") },
        );
        return page;
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/cancel",
      purpose: "取消运行中的工单",
      handler: async (request, reply) => {
        const principal = requirePrincipal(request);
        const result = await cancelWorkOrder(
          cancelDeps,
          principal,
          pathOf(request, "projectId"),
          pathOf(request, "workOrderId"),
          bodyOf(request) as unknown as CancelInput,
        );
        void reply.code(result.replayed ? 200 : 202);
        return result;
      },
    },

    /* ---------------- harness instance catalog ---------------- */
    {
      method: "GET",
      path: "/harness/instances",
      purpose: "列出执行实例",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const instances = await listInstances(catalogDeps, principal);
        return { instances };
      },
    },
    {
      method: "POST",
      path: "/harness/instances",
      purpose: "注册执行实例",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const instance = await registerInstance(
          catalogDeps,
          principal,
          bodyOf(request) as unknown as RegisterInstanceInput,
        );
        return { status: 201, instance };
      },
    },
    {
      method: "GET",
      path: "/harness/instances/:instanceId",
      purpose: "读取单个执行实例",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const instance = await getInstance(catalogDeps, principal, pathOf(request, "instanceId"));
        return { instance };
      },
    },
    {
      method: "PATCH",
      path: "/harness/instances/:instanceId",
      purpose: "修改执行实例",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const instance = await updateInstance(
          catalogDeps,
          principal,
          pathOf(request, "instanceId"),
          bodyOf(request) as unknown as UpdateInstanceInput,
        );
        // Unwrapped, unlike the rest of this surface: `createInstanceSaver` in
        // the Web shell feeds this body straight to `normalizeInstance`, so a
        // `{instance: …}` envelope would render an empty row and a Save button
        // pointing at nothing. The shape follows the client that already ships.
        return instance;
      },
    },
    {
      method: "POST",
      path: "/harness/instances/:instanceId/probe",
      purpose: "请求一次探测",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const probe = await requestProbe(catalogDeps, principal, pathOf(request, "instanceId"));
        // 202: the intent exists, but nothing has been observed yet. Saying 201
        // would imply a result the caller could read back.
        //
        // Flat, because `createProbeRequester` reads `probeId` and
        // `configVersion` off the top level; wrapping them would leave the Web
        // shell polling probe `""` forever. The intent's own `status` ("requested")
        // is carried as `probeStatus` so it does not collide with the HTTP status
        // this object also uses as its only transport channel.
        return {
          status: 202,
          probeId: probe.probeId,
          instanceId: probe.instanceId,
          configVersion: probe.configVersion,
          requestedAt: probe.requestedAt,
          probeStatus: probe.status,
        };
      },
    },
    {
      method: "POST",
      path: "/harness/instances/:instanceId/probes",
      purpose: "Runner 交回探测结果",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const probe = await recordProbe(
          probeDeps,
          principal,
          pathOf(request, "instanceId"),
          bodyOf(request) as unknown as RecordProbeInput,
        );
        return { status: 201, probe };
      },
    },
    {
      method: "GET",
      path: "/harness/instances/:instanceId/probes",
      purpose: "读取探测历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        // Reading probes is a catalog read, so the module's own reader gate
        // applies; there is no separate principal check to add here.
        const instance = await getInstance(catalogDeps, principal, pathOf(request, "instanceId"));
        const probes = await listProbes(probeDeps, instance.id, {
          limit: queryNumber(request, "limit"),
          acceptedOnly: queryFlag(request, "acceptedOnly"),
        });
        return { probes };
      },
    },
    {
      method: "GET",
      path: "/harness/instances/:instanceId/probe-state",
      purpose: "读取被采信的探测状态",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const instance = await getInstance(catalogDeps, principal, pathOf(request, "instanceId"));
        const state = await readProbeState(probeDeps, instance.id);
        return { state };
      },
    },
  ];
}

/**
 * Mount the dispatch surface on an already-built instance.
 *
 * One plugin, like the project surface: a route that ended up in its own scope
 * would be a route the identity hook never decorated, and that is invisible in
 * review.
 */
export function registerDispatchRoutes(app: FastifyInstance, services: DispatchRouteServices): void {
  const routes = buildDispatchRoutes(services);
  assertUniqueRoutes(routes as readonly ProjectRoute[]);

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
    { name: "dispatch-routes" },
  );
}

/** The mounted surface, for a test that wants to assert the tree it got. */
export function describeDispatchRoutes(services: DispatchRouteServices): string[] {
  const routes = buildDispatchRoutes(services);
  assertUniqueRoutes(routes as readonly ProjectRoute[]);
  return routes.map((route) => `${route.method} ${PROJECT_API_PREFIX}${route.path}`);
}

/** Re-exported so a composition root does not import the guard for two types. */
export type { IntegrationBinding, ServiceGrant };
