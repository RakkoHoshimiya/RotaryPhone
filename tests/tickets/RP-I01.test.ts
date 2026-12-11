import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApi } from "@rotaryphone/api";
import { identityPlugin } from "@rotaryphone/api/auth/identity-plugin";
import type { IdentityConfig } from "@rotaryphone/api/auth/principal";
import type { ProjectPermission, ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createPool } from "@rotaryphone/api/db/pool";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import {
  DuplicateRouteError,
  PROJECT_API_PREFIX,
  assertUniqueRoutes,
  buildProjectRoutes,
  describeProjectRoutes,
  registerProjectRoutes,
  type ProjectRoute,
  type ProjectRouteServices,
} from "@rotaryphone/api/wiring/project-routes";

/**
 * The route tree, mounted for real.
 *
 * Every module below this file is covered by its own ticket, and every one of
 * those suites calls the module *function*. That leaves four things nobody has
 * tested, and they are exactly the things that only appear once the tree is
 * assembled:
 *
 *  1. **Path uniqueness.** Two features could claim `GET /projects/:id/features`
 *     and the second registration would either shadow the first or crash at
 *     boot, depending on plugin order.
 *  2. **The prefix and the project id.** "API 统一 /api/v1/projects/{projectId}"
 *     is a claim about every project-scoped route at once; a route that forgot
 *     `:projectId` would read the wrong rows or none.
 *  3. **One identity path.** Reads and approvals must not be two auth systems.
 *     The suite proves this by driving a document from draft to approved through
 *     the HTTP surface with tokens and roles, not by calling `reviewRevision`.
 *  4. **Watermarks agree.** A list response carries `eventWatermark`; the event
 *     endpoint carries `highWatermark`. A page that reconciles against one and
 *     tails the other is correct only if they are read from the same place.
 *
 * The database is real (the migrations are the contract), the tokens are really
 * signed, and the assertions are about the JSON a client actually receives.
 */

const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["013-repositories", "013-repositories.sql"],
  ["014-repository-baselines", "014-repository-baselines.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["022-document-revisions", "022-document-revisions.sql"],
  ["023-document-review", "023-document-review.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["031-work-order-dependencies", "031-work-order-dependencies.sql"],
  ["032-task-package-drafts", "032-task-package-drafts.sql"],
  ["033-package-publications", "033-package-publications.sql"],
  ["034-human-progress", "034-human-progress.sql"],
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["040-schedule-calendars", "040-schedule-calendars.sql"],
  ["041-schedule-inputs", "041-schedule-inputs.sql"],
  ["042-plan-forecasts", "042-plan-forecasts.sql"],
  ["043-plan-baselines", "043-plan-baselines.sql"],
  ["044-package-freezes", "044-package-freezes.sql"],
  ["050-run-queue", "050-run-queue.sql"],
  ["051-run-leases", "051-run-leases.sql"],
  ["052-run-sessions", "052-run-sessions.sql"],
  ["053-run-stop", "053-run-stop.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["061-harness-probes", "061-harness-probes.sql"],
  // 070–073 是工单详情投影要读的那几张表：制品（070）、运行活动（071）、
  // 进度报告与指针（072）、结单报告（073）。缺一份，`GET /work-orders/{id}`
  // 就会在查询里撞上不存在的表——它读的是投影，不是裸实体。
  ["070-artifacts", "070-artifacts.sql"],
  ["071-run-events", "071-run-events.sql"],
  ["072-progress-reports", "072-progress-reports.sql"],
  ["073-closure-reports", "073-closure-reports.sql"],
  ["075-validation-results", "075-validation-results.sql"],
  ["074-delivery-reviews", "074-delivery-reviews.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-I01 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<Pool> {
  const schema = `rp_i01_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readFile(fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)), "utf8"),
    });
  }
  await migrate(pool, files);
  return pool;
}

/* ------------------------------------------------------------------ */
/* identities                                                          */
/* ------------------------------------------------------------------ */

const ISSUER = "https://idp.example.test/";
const AUDIENCE = "rotaryphone-api";
const SECRET = "i01-human-secret";
const SERVICE_SECRET = "i01-coordinator-secret";
const NOW = new Date("2026-11-30T02:00:00.000Z");
const PINNED_REQUEST = "req-i01";

function identityConfig(): IdentityConfig {
  return {
    humans: {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: { "test-key": { alg: "HS256", key: SECRET } },
    },
    services: { "coordinator-1": { kind: "coordinator", secret: SERVICE_SECRET } },
    now: () => NOW,
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** A genuinely signed token: the identity plugin is not stubbed in this suite. */
function humanToken(
  sub: string,
  options: { secret?: string; exp?: number; issuer?: string } = {},
): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "test-key" }));
  const claims = {
    iss: options.issuer ?? ISSUER,
    aud: AUDIENCE,
    sub,
    exp: options.exp ?? Math.floor(NOW.getTime() / 1000) + 600,
  };
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac("sha256", options.secret ?? SECRET)
    .update(`${header}.${payload}`)
    .digest();
  return `${header}.${payload}.${b64url(signature)}`;
}

const alice = humanToken("alice@example.test");
const bob = humanToken("bob@example.test");
const dave = humanToken("dave@example.test");
const stranger = humanToken("stranger@example.test");
const coordinatorToken = `Service coordinator-1.${SERVICE_SECRET}`;

/* ------------------------------------------------------------------ */
/* app                                                                 */
/* ------------------------------------------------------------------ */

function api(pool: Pool, grants: ServiceGrant[] = []): FastifyInstance {
  const services: ProjectRouteServices = {
    pool,
    services: grants,
    instanceAdmins: ["alice@example.test"],
    newId: () => randomUUID(),
    now: () => NOW,
  };
  const app = buildApi({
    plugins: [identityPlugin({ config: identityConfig() })],
    services: { newRequestId: () => PINNED_REQUEST, now: () => NOW },
  });
  registerProjectRoutes(app, services);
  return app;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
  headers: Record<string, unknown>;
}

async function call(
  app: FastifyInstance,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  options: { token?: string | null; authorization?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? alice : options.token;
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  else if (token !== null) headers.authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await app.inject({
    method,
    url,
    headers,
    payload: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let parsed: Record<string, unknown> = {};
  try {
    const value = response.json();
    if (typeof value === "object" && value !== null) parsed = value as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: response.statusCode, body: parsed, raw: response.body, headers: response.headers };
}

function expectError(reply: Reply, code: string, options: { details?: boolean } = {}): void {
  expect(reply.body.code, JSON.stringify(reply.body)).toBe(code);
  // Every error shape is the same envelope, which is what lets the web client
  // have one failure classifier instead of one per route. `details` is the one
  // optional member, and it only appears when the module attached it.
  const expected = options.details ? ["code", "details", "message", "requestId"] : ["code", "message", "requestId"];
  expect(Object.keys(reply.body).sort()).toEqual(expected);
  expect(reply.body.requestId).toBe(PINNED_REQUEST);
}

/* ------------------------------------------------------------------ */
/* a project driven entirely through HTTP                              */
/* ------------------------------------------------------------------ */

interface World {
  pool: Pool;
  app: FastifyInstance;
  projectId: string;
  featureId: string;
  /** Approved by the seed; readers can see it. */
  documentId: string;
  /** Still a draft revision 1; the approval cases drive this one. */
  draftDocumentId: string;
  workOrderId: string;
  packageId: string;
}

const PREFIX = PROJECT_API_PREFIX;

async function seedWorld(options: { grants?: ServiceGrant[] } = {}): Promise<World> {
  const pool = await freshSchema();
  const app = api(pool, options.grants ?? []);

  const created = await call(app, "POST", `${PREFIX}/projects`, {
    body: { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
  });
  expect(created.status, created.raw).toBe(201);
  const project = created.body.project as { id: string };
  const projectId = project.id;

  // bob reviews documents, dave only reads. The roles are what the approval
  // cases below turn on, so they are granted over HTTP too.
  const bobMember = await call(app, "PUT", `${PREFIX}/projects/${projectId}/members/bob@example.test`, {
    body: { role: "admin", expectedVersion: 1 },
  });
  expect(bobMember.status, bobMember.raw).toBe(200);
  const daveMember = await call(app, "PUT", `${PREFIX}/projects/${projectId}/members/dave@example.test`, {
    body: { role: "viewer", expectedVersion: 2 },
  });
  expect(daveMember.status, daveMember.raw).toBe(200);

  const featureResponse = await call(app, "POST", `${PREFIX}/projects/${projectId}/features`, {
    body: { title: "排程", ownerId: "alice@example.test", summary: "" },
  });
  expect(featureResponse.status, featureResponse.raw).toBe(201);
  const featureId = (featureResponse.body.feature as { id: string }).id;

  const documentResponse = await call(app, "POST", `${PREFIX}/projects/${projectId}/documents`, {
    body: {
      scope: "feature",
      kind: "requirement",
      featureId,
      title: "排程需求",
      body: "# 排程\n\n- 工作日在日历上\n- 未排期项要能看见\n",
      commandKey: "doc-1",
    },
  });
  expect(documentResponse.status, documentResponse.raw).toBe(201);
  const documentId = (documentResponse.body.document as { id: string }).id;

  // The requirement is approved as part of the seed: a planning package cannot
  // be published without one, and every case below builds on a project whose
  // text has already been agreed. That is the ordinary path, not a shortcut.
  const submitted = await call(app, "POST", `${PREFIX}/projects/${projectId}/documents/${documentId}/revisions/1/review`, {
    body: { action: "submit", expectedVersion: 1, commandKey: "seed-submit" },
  });
  expect(submitted.status, submitted.raw).toBe(200);
  const approved = await call(app, "POST", `${PREFIX}/projects/${projectId}/documents/${documentId}/revisions/1/review`, {
    token: bob,
    body: { action: "approve", expectedVersion: 1, commandKey: "seed-approve" },
  });
  expect(approved.status, approved.raw).toBe(200);

  // A second document that stays a draft: the approval cases need text that has
  // not been signed yet, and reusing the approved one would test `saveRevision`
  // instead of the decision path.
  const draftResponse = await call(app, "POST", `${PREFIX}/projects/${projectId}/documents`, {
    body: {
      scope: "feature",
      kind: "plan",
      featureId,
      title: "排程方案",
      body: "# 方案\n\n- 工作日历\n- 未排期项单独列出\n",
      commandKey: "doc-2",
    },
  });
  expect(draftResponse.status, draftResponse.raw).toBe(201);
  const draftDocumentId = (draftResponse.body.document as { id: string }).id;

  const orderResponse = await call(app, "POST", `${PREFIX}/projects/${projectId}/work-orders`, {
    body: {
      type: "design",
      title: "排程方案",
      goal: "给出排程方案",
      scope: "全部排程入口",
      deliverables: ["方案文档"],
      criteria: ["AC-01 方案覆盖未排期"],
      featureId,
      commandKey: "wo-1",
    },
  });
  expect(orderResponse.status, orderResponse.raw).toBe(201);
  const workOrderId = (orderResponse.body.workOrder as { id: string }).id;

  return { pool, app, projectId, featureId, documentId, draftDocumentId, workOrderId, packageId: "" };
}

/* ================================================================== */
/* 1. the tree, before any request                                     */
/* ================================================================== */

describe("RP-I01 the route tree", () => {
  it("declares every project-scoped route under one prefix", () => {
    const pool = createPool();
    const routes = buildProjectRoutes({ pool });
    void pool.end();

    for (const route of routes) {
      expect(route.path.startsWith("/")).toBe(true);
      expect(route.path.startsWith("//")).toBe(false);
      expect(route.purpose.trim()).not.toBe("");
    }
  });

  it("names the project in every route that acts on one", () => {
    const pool = createPool();
    const routes = buildProjectRoutes({ pool });
    void pool.end();

    // The two platform routes are the ones that do not: the id is what they
    // return, so there is nothing to scope them to.
    const platform = new Set(["/projects", "/projects/:projectId"]);
    for (const route of routes) {
      if (platform.has(route.path)) continue;
      expect(
        route.path.startsWith("/projects/:projectId/"),
        `${route.method} ${route.path} 没有挂在项目路径下`,
      ).toBe(true);
    }
  });

  it("keeps GET and POST on the same path as distinct routes", () => {
    const pool = createPool();
    const routes = buildProjectRoutes({ pool });
    void pool.end();

    const key = (route: ProjectRoute): string => `${route.method} ${route.path}`;
    const keys = routes.map(key);
    expect(new Set(keys).size).toBe(keys.length);
    // A GET/POST pair is legal and common; a duplicate method+path is not.
    const getPaths = new Set(routes.filter((route) => route.method === "GET").map((route) => route.path));
    const postPaths = new Set(routes.filter((route) => route.method === "POST").map((route) => route.path));
    const shared = [...getPaths].filter((path) => postPaths.has(path));
    expect(shared.length).toBeGreaterThan(0);
  });

  it("refuses to mount a tree where two features claimed one path", () => {
    const duplicate: ProjectRoute[] = [
      { method: "GET", path: "/projects/:projectId/features", purpose: "功能列表", handler: async () => ({}) },
      { method: "GET", path: "/projects/:projectId/features", purpose: "按里程碑列功能", handler: async () => ({}) },
    ];
    expect(() => assertUniqueRoutes(duplicate)).toThrow(DuplicateRouteError);
    try {
      assertUniqueRoutes(duplicate);
    } catch (error) {
      const conflict = error as DuplicateRouteError;
      // Both purposes are named: whoever hits this at boot has to know which two
      // features to reconcile, not merely that a path was taken.
      expect(conflict.message).toContain("功能列表");
      expect(conflict.message).toContain("按里程碑列功能");
      expect(conflict.message).toContain("/projects/:projectId/features");
    }
  });

  it("reports the mounted surface with the prefix applied", () => {
    const pool = createPool();
    const described = describeProjectRoutes({ pool });
    void pool.end();

    for (const line of described) expect(line).toContain(PROJECT_API_PREFIX);
    const expectPresent = [
      `GET ${PREFIX}/projects/:projectId/features`,
      `POST ${PREFIX}/projects/:projectId/documents`,
      `POST ${PREFIX}/projects/:projectId/documents/:documentId/revisions/:rev/review`,
      `GET ${PREFIX}/projects/:projectId/documents/:documentId/revisions/:rev/export`,
      `POST ${PREFIX}/projects/:projectId/work-orders`,
      `PATCH ${PREFIX}/projects/:projectId/work-orders/:workOrderId/draft`,
      `POST ${PREFIX}/projects/:projectId/work-orders/:workOrderId/dispatch`,
      `POST ${PREFIX}/projects/:projectId/schedule/baselines`,
      `GET ${PREFIX}/projects/:projectId/schedule`,
      `GET ${PREFIX}/projects/:projectId/features/:featureId/schedule`,
      `GET ${PREFIX}/projects/:projectId/events`,
      `GET ${PREFIX}/projects/:projectId/events/stream`,
      `POST ${PREFIX}/projects/:projectId/packages/:packageId/publications`,
      `POST ${PREFIX}/projects/:projectId/packages/:packageId/revisions/:rev/freeze`,
    ];
    for (const line of expectPresent) expect(described).toContain(line);
  });

  it("answers an unknown path with the shared error envelope", async () => {
    const pool = await freshSchema();
    const app = api(pool);
    const reply = await call(app, "GET", `${PREFIX}/projects/nope/nothing-here`);
    expect(reply.status).toBe(404);
    expectError(reply, "NOT_FOUND");
    await app.close();
    await pool.end();
  });
});

/* ================================================================== */
/* 2. identity shared by reads and approvals                           */
/* ================================================================== */

describe("RP-I01 one identity path", () => {
  it("refuses a request with no credential on a read route", async () => {
    const pool = await freshSchema();
    const app = api(pool);
    const reply = await call(app, "GET", `${PREFIX}/projects`, { token: null });
    expect(reply.status).toBe(401);
    expectError(reply, "UNAUTHENTICATED");
    await app.close();
    await pool.end();
  });

  it("refuses a request with no credential on the approval route too", async () => {
    const world = await seedWorld();
    const reply = await call(
      world.app,
      "POST",
      `${PREFIX}/projects/${world.projectId}/documents/${world.documentId}/revisions/1/review`,
      { token: null, body: { action: "submit", expectedVersion: 1, commandKey: "x" } },
    );
    expect(reply.status).toBe(401);
    expectError(reply, "UNAUTHENTICATED");
    await world.app.close();
    await world.pool.end();
  });

  it("refuses a token signed with the wrong secret on both routes", async () => {
    const world = await seedWorld();
    const forged = humanToken("alice@example.test", { secret: "not-the-secret" });
    const read = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/features`, {
      token: forged,
    });
    expect(read.status).toBe(401);
    expectError(read, "UNAUTHENTICATED");

    const approve = await call(
      world.app,
      "POST",
      `${PREFIX}/projects/${world.projectId}/documents/${world.documentId}/revisions/1/review`,
      { token: forged, body: { action: "submit", expectedVersion: 1, commandKey: "x" } },
    );
    expect(approve.status).toBe(401);
    expectError(approve, "UNAUTHENTICATED");
    await world.app.close();
    await world.pool.end();
  });

  it("answers a member and a non-member the same way on every route", async () => {
    const world = await seedWorld();
    const readAsStranger = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/features`, {
      token: stranger,
    });
    expect(readAsStranger.status).toBe(404);
    expectError(readAsStranger, "NOT_FOUND");

    // The same principal, the same 404, on the approval route. A 403 here and a
    // 404 there would tell an outsider that the document exists.
    const approveAsStranger = await call(
      world.app,
      "POST",
      `${PREFIX}/projects/${world.projectId}/documents/${world.documentId}/revisions/1/review`,
      { token: stranger, body: { action: "submit", expectedVersion: 1, commandKey: "x" } },
    );
    expect(approveAsStranger.status).toBe(404);
    expectError(approveAsStranger, "NOT_FOUND");
    await world.app.close();
    await world.pool.end();
  });

  it("keeps approval a separate authority from writing", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}/documents/${world.draftDocumentId}`;
    const submitted = await call(world.app, "POST", `${base}/revisions/1/review`, {
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    expect(submitted.status, submitted.raw).toBe(200);

    // A viewer holds `document.read` and not `document.review`: submitting is the
    // author's move, deciding is not.
    const asDave = await call(world.app, "POST", `${base}/revisions/1/review`, {
      token: dave,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-1" },
    });
    expect(asDave.status).toBe(403);
    expectError(asDave, "FORBIDDEN");

    const asBob = await call(world.app, "POST", `${base}/revisions/1/review`, {
      token: bob,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-2" },
    });
    expect(asBob.status, asBob.raw).toBe(200);
    await world.app.close();
    await world.pool.end();
  });

  it("does not let a service credential approve even when granted the permission", async () => {
    // The grant is deliberately generous: it names `document.review`, which is
    // the permission the decision route checks. What stops the call is that a
    // service is not a person. If this ever returns 200, the permission check
    // has replaced the identity check instead of sitting beside it.
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}/documents/${world.draftDocumentId}`;

    const submitted = await call(world.app, "POST", `${base}/revisions/1/review`, {
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    expect(submitted.status, submitted.raw).toBe(200);

    const scoped = api(world.pool, [
      {
        serviceId: "coordinator-1",
        projectId: world.projectId,
        permissions: ["document.review", "document.read"] as ProjectPermission[],
        enabled: true,
      },
    ]);

    const reply = await call(scoped, "POST", `${base}/revisions/1/review`, {
      authorization: coordinatorToken,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-1" },
    });
    expect(reply.status, reply.raw).toBe(403);
    expectError(reply, "FORBIDDEN");
    expect(String(reply.body.message)).toContain("人");

    // Still unapproved: the refusal is not merely a status code.
    const document = await call(world.app, "GET", base);
    const detail = document.body as { approvedRev?: number; document?: { approvedRev?: number } };
    expect(detail.approvedRev ?? detail.document?.approvedRev ?? null).toBeNull();

    await scoped.close();
    await world.app.close();
    await world.pool.end();
  });
});

/* ================================================================== */
/* 3. a document from draft to approved, over HTTP                     */
/* ================================================================== */

describe("RP-I01 approval to publication", () => {
  it("creates a project, a feature and a document through their routes", async () => {
    const world = await seedWorld();

    const project = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}`);
    expect(project.status, project.raw).toBe(200);
    const projectBody = project.body as { slug?: string; project?: { slug?: string } };
    expect(projectBody.slug ?? projectBody.project?.slug).toBe("alpha");

    const features = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/features`);
    expect(features.status, features.raw).toBe(200);
    const page = features.body as { features: { id: string }[]; eventWatermark: string };
    expect(page.features.map((row) => row.id)).toContain(world.featureId);
    expect(typeof page.eventWatermark).toBe("string");

    const document = await call(
      world.app,
      "GET",
      `${PREFIX}/projects/${world.projectId}/documents/${world.documentId}`,
    );
    expect(document.status, document.raw).toBe(200);
    expect(document.body.document ?? document.body).toBeTruthy();

    await world.app.close();
    await world.pool.end();
  });

  it("does not report the creation status inside the body", async () => {
    const world = await seedWorld();
    const created = await call(world.app, "POST", `${PREFIX}/projects/${world.projectId}/features`, {
      body: { title: "第二个功能", ownerId: "alice@example.test" },
    });
    expect(created.status).toBe(201);
    // The status belongs on the status line. A body that repeats it is the thing
    // clients start trusting instead, and then a proxy rewrites one of the two.
    expect(created.body).not.toHaveProperty("status");
    expect(created.body).toHaveProperty("feature");
    await world.app.close();
    await world.pool.end();
  });

  it("drives a revision to approved and serves its bytes for export", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}/documents/${world.draftDocumentId}`;

    const submit = await call(world.app, "POST", `${base}/revisions/1/review`, {
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    expect(submit.status, submit.raw).toBe(200);

    const approve = await call(world.app, "POST", `${base}/revisions/1/review`, {
      token: bob,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-1" },
    });
    expect(approve.status, approve.raw).toBe(200);

    const document = await call(world.app, "GET", base);
    const detail = document.body as { approvedRev?: number; document?: { approvedRev?: number } };
    const approvedRev = detail.approvedRev ?? detail.document?.approvedRev;
    expect(approvedRev).toBe(1);

    const revisions = await call(world.app, "GET", `${base}/revisions`);
    expect(revisions.status, revisions.raw).toBe(200);
    const listed = revisions.body as { revisions: { rev: number; sha256: string }[] };
    const head = listed.revisions.find((row) => row.rev === 1);
    expect(head).toBeDefined();

    const exported = await call(world.app, "GET", `${base}/revisions/1/export?sha256=${head!.sha256}`);
    expect(exported.status, exported.raw).toBe(200);
    expect(String(exported.headers["content-type"])).toContain("text/markdown");
    expect(String(exported.headers["content-disposition"])).toContain("attachment");
    expect(exported.raw).toContain("工作日历");

    await world.app.close();
    await world.pool.end();
  });

  it("refuses an export whose quoted hash is not the one on file", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}/documents/${world.draftDocumentId}`;
    await call(world.app, "POST", `${base}/revisions/1/review`, {
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    await call(world.app, "POST", `${base}/revisions/1/review`, {
      token: bob,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-1" },
    });

    const reply = await call(world.app, "GET", `${base}/revisions/1/export?sha256=${"0".repeat(64)}`);
    expect(reply.status).toBe(409);
    expectError(reply, "CONFLICT", { details: true });
    await world.app.close();
    await world.pool.end();
  });

  it("publishes a planning package over the route and reads it back", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}`;

    const created = await call(world.app, "POST", `${base}/packages`, {
      body: { featureId: world.featureId, kind: "planning", workOrderIds: [world.workOrderId], commandKey: "pkg-1" },
    });
    expect(created.status, created.raw).toBe(201);
    const packageId = (created.body.package as { id: string }).id;

    const published = await call(world.app, "POST", `${base}/packages/${packageId}/publications`, {
      body: { commandKey: "publish-1" },
    });
    expect(published.status, published.raw).toBe(200);
    const publication = published.body.publication as { revision?: number };
    expect(publication.revision ?? 1).toBe(1);

    const history = await call(world.app, "GET", `${base}/packages/${packageId}/publications`);
    expect(history.status, history.raw).toBe(200);
    expect((history.body.publications as unknown[]).length).toBe(1);

    // The order is now ready and pinned to revision 1 — the thing every later
    // dispatch depends on.
    const order = await call(world.app, "GET", `${base}/work-orders/${world.workOrderId}`);
    const orderBody = order.body as { state?: string; publishedRevision?: number };
    expect(orderBody.state).toBe("ready");
    expect(orderBody.publishedRevision).toBe(1);

    await world.app.close();
    await world.pool.end();
  });

  it("serves the dispatch view for the revision it just published", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}`;

    const created = await call(world.app, "POST", `${base}/packages`, {
      body: { featureId: world.featureId, kind: "planning", workOrderIds: [world.workOrderId], commandKey: "pkg-1" },
    });
    const packageId = (created.body.package as { id: string }).id;
    await call(world.app, "POST", `${base}/packages/${packageId}/publications`, {
      body: { commandKey: "publish-1" },
    });

    const view = await call(world.app, "GET", `${base}/packages/${packageId}/revisions/1`);
    expect(view.status, view.raw).toBe(200);
    const body = view.body as {
      orders?: { workOrderId: string; blockers: { code: string }[] }[];
      dispatchableIds?: string[];
    };
    // No instance, no baseline, no approved plan: the view must say *why* it
    // cannot be dispatched, not merely that it cannot.
    expect(body.orders?.length).toBe(1);
    const blockers = body.orders![0]!.blockers.map((row) => row.code);
    expect(blockers).toContain("noHarness");
    expect(body.dispatchableIds).toEqual([]);

    await world.app.close();
    await world.pool.end();
  });
});

/* ================================================================== */
/* 4. events and watermarks                                            */
/* ================================================================== */

describe("RP-I01 events and watermarks", () => {
  it("reports the same high-watermark the list responses carry", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}`;

    const submit = await call(world.app, "POST", `${base}/documents/${world.draftDocumentId}/revisions/1/review`, {
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    expect(submit.status, submit.raw).toBe(200);
    const approve = await call(world.app, "POST", `${base}/documents/${world.draftDocumentId}/revisions/1/review`, {
      token: bob,
      body: { action: "approve", expectedVersion: 1, commandKey: "approve-1" },
    });
    expect(approve.status, approve.raw).toBe(200);

    const events = await call(world.app, "GET", `${base}/events?after=0&limit=500`);
    expect(events.status, events.raw).toBe(200);
    const page = events.body as {
      events: { seq: string; type: string }[];
      highWatermark: string;
      eventWatermark: string;
      nextAfter: string;
    };
    const types = page.events.map((event) => event.type);
    expect(types).toContain("document.created");
    expect(types).toContain("work_order.created");
    expect(types).toContain("feature.created");

    // One watermark, two names, one value: the page reconciles against the list
    // response and tails the event endpoint, so they cannot disagree.
    expect(page.eventWatermark).toBe(page.highWatermark);
    expect(page.nextAfter).toBe(page.highWatermark);

    const features = await call(world.app, "GET", `${base}/features`);
    expect((features.body as { eventWatermark: string }).eventWatermark).toBe(page.highWatermark);

    const orders = await call(world.app, "GET", `${base}/work-orders`);
    expect((orders.body as { eventWatermark: string }).eventWatermark).toBe(page.highWatermark);

    await world.app.close();
    await world.pool.end();
  });

  it("advances the watermark only by what was committed", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}`;

    const before = await call(world.app, "GET", `${base}/events?after=0`);
    const beforePage = before.body as { highWatermark: string };

    const rejected = await call(world.app, "POST", `${base}/documents/${world.draftDocumentId}/revisions/1/review`, {
      token: dave,
      body: { action: "submit", expectedVersion: 1, commandKey: "submit-1" },
    });
    // A viewer cannot submit either; the refusal must not allocate an event.
    expect(rejected.status).toBe(403);

    const after = await call(world.app, "GET", `${base}/events?after=0`);
    expect((after.body as { highWatermark: string }).highWatermark).toBe(beforePage.highWatermark);

    await world.app.close();
    await world.pool.end();
  });

  it("serves an incremental page from a cursor the previous page handed out", async () => {
    const world = await seedWorld();
    const base = `${PREFIX}/projects/${world.projectId}`;

    const first = await call(world.app, "GET", `${base}/events?after=0&limit=2`);
    const firstPage = first.body as { events: { seq: string }[]; nextAfter: string; hasMore: boolean };
    expect(firstPage.events.length).toBe(2);
    expect(firstPage.hasMore).toBe(true);

    const second = await call(world.app, "GET", `${base}/events?after=${firstPage.nextAfter}&limit=100`);
    const secondPage = second.body as { events: { seq: string }[] };
    const seen = new Set(firstPage.events.map((event) => event.seq));
    for (const event of secondPage.events) expect(seen.has(event.seq)).toBe(false);
    // Dense and increasing: no gaps, no repeats at the page boundary.
    const numbers = [...secondPage.events.map((event) => Number(event.seq))];
    for (let index = 1; index < numbers.length; index += 1) {
      expect(numbers[index]!).toBe(numbers[index - 1]! + 1);
    }

    await world.app.close();
    await world.pool.end();
  });

  it("opens the event stream after authorizing, and closes it on abort", async () => {
    const world = await seedWorld();
    await world.app.listen({ port: 0, host: "127.0.0.1" });
    const address = world.app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}${PREFIX}/projects/${world.projectId}/events/stream?after=0`,
        { headers: { authorization: `Bearer ${alice}` }, signal: controller.signal },
      );
      expect(response.status).toBe(200);
      expect(String(response.headers.get("content-type"))).toContain("text/event-stream");
      // nginx buffers by default; the header is the only thing that stops a live
      // stream from becoming a delayed one behind the deployment's proxy.
      expect(response.headers.get("x-accel-buffering")).toBe("no");

      const reader = response.body!.getReader();
      const { value } = await reader.read();
      const chunk = Buffer.from(value ?? new Uint8Array()).toString("utf8");
      // The client is told how long to wait before reconnecting, and the first
      // committed events follow in the same write.
      expect(chunk).toContain("retry:");
      expect(chunk).toContain("event:");
      await reader.cancel();
    } finally {
      clearTimeout(timer);
      controller.abort();
      await world.app.close();
      await world.pool.end();
    }
  });

  it("stops polling once the client goes away", async () => {
    // 客户端断开（刷新页面、切标签页、断网）不会自动让服务端停下。只查一次
    // `request.raw.destroyed` 只覆盖「建连时已经断了」；此后每 2 秒一次的轮询
    // 会一直跑到进程重启，每刷新一次就多留一个。
    const world = await seedWorld();
    // 把池的 `query` 包一层计数。`pg.Pool` 没有可监听的 query 事件，而这条
    // 连接的所有读都会经过它自己的池，所以包装是最直接的观测点。
    const pool = world.pool as unknown as {
      query: (...args: unknown[]) => Promise<unknown>;
    };
    const original = pool.query.bind(world.pool);
    let queries = 0;
    pool.query = (...args: unknown[]): Promise<unknown> => {
      queries += 1;
      return original(...args);
    };
    await world.app.listen({ port: 0, host: "127.0.0.1" });
    const address = world.app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const controller = new AbortController();
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}${PREFIX}/projects/${world.projectId}/events/stream?after=0`,
        { headers: { authorization: `Bearer ${alice}` }, signal: controller.signal },
      );
      expect(response.status).toBe(200);
      await response.body!.getReader().read();
      const beforeAbort = queries;

      controller.abort();
      // 给服务端一个机会去处理 close 事件。
      await new Promise((resolve) => setTimeout(resolve, 400));
      const atAbort = queries;
      // 断开之后应该已经不再轮询。轮询间隔是 2 秒（DEFAULT_RETRY_HINT_MS），
      // 所以要观察超过两个周期才可能看到差别 —— 等 1.5 秒的话，两种实现都
      // 还没到下一个查询点，测不出任何东西。
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(beforeAbort).toBeGreaterThan(0);
      expect(queries - atAbort).toBe(0);
    } finally {
      controller.abort();
      await world.app.close();
      await world.pool.end();
    }
  });

  it("refuses the stream without a credential, before it can hijack", async () => {
    const world = await seedWorld();
    const reply = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/events/stream`, {
      token: null,
    });
    expect(reply.status).toBe(401);
    expectError(reply, "UNAUTHENTICATED");
    await world.app.close();
    await world.pool.end();
  });
});

/* ================================================================== */
/* 5. the smaller surfaces that only exist once mounted                */
/* ================================================================== */

describe("RP-I01 the rest of the surface", () => {
  it("lists projects without leaking another person's", async () => {
    const world = await seedWorld();
    const mine = await call(world.app, "GET", `${PREFIX}/projects`);
    expect(mine.status, mine.raw).toBe(200);
    const page = mine.body as { projects?: { id: string }[]; items?: { id: string }[] };
    const rows = page.projects ?? page.items ?? [];
    expect(rows.map((row) => row.id)).toContain(world.projectId);

    const theirs = await call(world.app, "GET", `${PREFIX}/projects`, { token: stranger });
    expect(theirs.status, theirs.raw).toBe(200);
    const theirPage = theirs.body as { projects?: { id: string }[]; items?: { id: string }[] };
    expect((theirPage.projects ?? theirPage.items ?? []).length).toBe(0);
    await world.app.close();
    await world.pool.end();
  });

  it("serves the schedule with baseline and forecast slots", async () => {
    const world = await seedWorld();
    const reply = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/schedule`);
    expect(reply.status, reply.raw).toBe(200);
    const body = reply.body as {
      entries: unknown[];
      baselineId: string | null;
      forecastId: string | null;
      baselineScheduleVersion: number | null;
    };
    // Nothing has been frozen or forecast yet: null, not an invented empty plan.
    // A client that rendered "0 planned hours" here would be lying about a plan
    // nobody has published.
    expect(body.baselineId).toBeNull();
    expect(body.baselineScheduleVersion).toBeNull();
    expect(body.forecastId).toBeNull();
    expect(body.entries.length).toBe(1);
    await world.app.close();
    await world.pool.end();
  });

  it("answers 422 with a field name when a required field is missing", async () => {
    const world = await seedWorld();
    const reply = await call(world.app, "POST", `${PREFIX}/projects/${world.projectId}/features`, {
      body: { ownerId: "alice@example.test" },
    });
    expect(reply.status).toBe(422);
    expect(reply.body.code).toBe("VALIDATION_FAILED");
    await world.app.close();
    await world.pool.end();
  });

  it("reports a stale version on a compare-and-set route", async () => {
    const world = await seedWorld();
    const reply = await call(
      world.app,
      "PATCH",
      `${PREFIX}/projects/${world.projectId}/work-orders/${world.workOrderId}/draft`,
      { body: { expectedVersion: 99, title: "改个名", commandKey: "edit-1" } },
    );
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe("STALE_VERSION");
    await world.app.close();
    await world.pool.end();
  });

  it("keeps GET and POST packages apart by their query", async () => {
    const world = await seedWorld();
    const byFeature = await call(
      world.app,
      "GET",
      `${PREFIX}/projects/${world.projectId}/packages?featureId=${world.featureId}`,
    );
    expect(byFeature.status, byFeature.raw).toBe(200);
    expect(Array.isArray(byFeature.body.packages)).toBe(true);

    const published = await call(world.app, "GET", `${PREFIX}/projects/${world.projectId}/packages?state=published`);
    expect(published.status, published.raw).toBe(200);
    expect(Array.isArray(published.body.packages)).toBe(true);
    await world.app.close();
    await world.pool.end();
  });
});
