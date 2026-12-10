import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApi } from "@rotaryphone/api";
import { identityPlugin } from "@rotaryphone/api/auth/identity-plugin";
import type { IdentityConfig } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createPool } from "@rotaryphone/api/db/pool";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import {
  PROJECT_API_PREFIX,
  buildProjectRoutes,
  registerProjectRoutes,
} from "@rotaryphone/api/wiring/project-routes";
import {
  buildDispatchRoutes,
  describeDispatchRoutes,
  registerDispatchRoutes,
  type DispatchRouteServices,
} from "@rotaryphone/api/wiring/dispatch-routes";

import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder } from "@rotaryphone/api/dispatch/enqueue";
import { CLAIM_EXECUTE_PERMISSION } from "@rotaryphone/api/dispatch/claim";
import { capabilities } from "@rotaryphone/contracts";

/**
 * The dispatch surface, mounted and driven over HTTP.
 *
 * Every module behind these routes has its own suite that calls the function
 * directly: `claimRun`, `heartbeat`, `confirmStart`, `confirmStop`,
 * `registerPermissionRequest`, `answerPermissionRequest`, `pullInbox`,
 * `recordReceipt`, `reconcile`, `retry`, `cancel`, the instance catalog. Those
 * suites prove each decision in isolation. This one proves the things that only
 * exist once the tree is assembled:
 *
 *  1. **One path per command.** `/runner/claims` and
 *     `/projects/{id}/work-orders/{id}/retry` are separate commands that touch
 *     the same work order. The tree has to keep them apart, and it must not
 *     collide with the project surface registered beside it.
 *  2. **A real race.** Two runners asking for the same queue *at the same time*
 *     through the same server must produce exactly one lease. That cannot be
 *     tested with function calls in sequence: the loser has to lose against the
 *     capacity lock, not against the order of two awaits.
 *  3. **Fences do not cross.** A stale fence, a fence from another worker and a
 *     fence from another attempt all reach the same rows from different
 *     endpoints; each has to be refused, and the refusal has to be readable
 *     (`details.reason`), because that is what the runner's log will print.
 *  4. **The identity split holds at the edge.** A person may answer a permission
 *     request but may not claim; a runner may claim but may not answer. The
 *     route must not be the place that decides either, so the test asserts the
 *     module's own refusal text arrives unchanged.
 *
 * The database is a real PostgreSQL (a race is only a race on a real server),
 * the tokens are really signed, and every assertion is about the JSON a client
 * receives.
 */

/* ------------------------------------------------------------------ */
/* database                                                            */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function migrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({ id: name.replace(/\.sql$/, ""), sql: await readFile(`${MIGRATIONS_DIR}${name}`, "utf8") });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-I02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 8): Promise<Pool> {
  const schema = `rp_i02_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await migrationFiles());
  return pool;
}

/* ------------------------------------------------------------------ */
/* identities                                                          */
/* ------------------------------------------------------------------ */

const ISSUER = "https://idp.example.test/";
const AUDIENCE = "rotaryphone-api";
const HUMAN_SECRET = "i02-human-secret";
const COORDINATOR_SECRET = "i02-coordinator-secret";
const RUNNER_A_SECRET = "i02-runner-a-secret";
const RUNNER_B_SECRET = "i02-runner-b-secret";
const T0 = new Date("2026-11-30T12:00:00.000Z");

/**
 * One clock for the whole request handler stack.
 *
 * Leases expire after a minute, so a suite that wants "the lease went stale"
 * has to be able to move time without waiting. Everything that reads the time
 * (the guard, the lease, the reconciler) is injected from here.
 */
const clock = { now: T0 };
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
function setClock(at: Date): void {
  clock.now = at;
}
function resetClock(): void {
  clock.now = T0;
}

function identityConfig(): IdentityConfig {
  return {
    humans: {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: { "test-key": { alg: "HS256", key: HUMAN_SECRET } },
    },
    services: {
      "coordinator-1": { kind: "coordinator", secret: COORDINATOR_SECRET },
      "runner-a": { kind: "runner", secret: RUNNER_A_SECRET },
      "runner-b": { kind: "runner", secret: RUNNER_B_SECRET },
    },
    now: () => clock.now,
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** A genuinely signed token; the identity plugin is not stubbed anywhere here. */
function humanToken(sub: string, options: { secret?: string; exp?: number } = {}): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "test-key" }));
  const claims = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub,
    exp: options.exp ?? Math.floor(T0.getTime() / 1000) + 3600,
  };
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac("sha256", options.secret ?? HUMAN_SECRET).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(signature)}`;
}

const ALICE = "alice@example.test";
const BOB = "bob@example.test";
const DAVE = "dave@example.test";
const STRANGER = "stranger@example.test";

const alice = humanToken(ALICE);
const bob = humanToken(BOB);
const dave = humanToken(DAVE);
const stranger = humanToken(STRANGER);

const coordinatorToken = `Service coordinator-1.${COORDINATOR_SECRET}`;
const runnerAToken = `Service runner-a.${RUNNER_A_SECRET}`;
const runnerBToken = `Service runner-b.${RUNNER_B_SECRET}`;

const RUNNER_A = "runner-a";
const RUNNER_B = "runner-b";

/* ------------------------------------------------------------------ */
/* the app                                                             */
/* ------------------------------------------------------------------ */

let requestCounter = 0;

interface World {
  pool: Pool;
  app: FastifyInstance;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  instanceId: string;
  instanceName: string;
  /** Queued run created by the seed, if any. */
  runId: string;
  grants: ServiceGrant[];
}

function buildWorld(pool: Pool, grants: ServiceGrant[]): { app: FastifyInstance; services: DispatchRouteServices } {
  const services: DispatchRouteServices = {
    pool,
    services: grants,
    instanceAdmins: [ALICE],
    probeReporters: [RUNNER_A],
    newId: () => globalThis.crypto.randomUUID(),
    now: () => clock.now,
  };
  const app = buildApi({
    plugins: [identityPlugin({ config: identityConfig() })],
    services: { newRequestId: () => `req-i02-${++requestCounter}`, now: () => clock.now },
  });
  // Both surfaces on one instance: the point of the suite is that they coexist.
  registerProjectRoutes(app, services);
  registerDispatchRoutes(app, services);
  return { app, services };
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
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
  else if (token !== null) headers.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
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
  return { status: response.statusCode, body: parsed, raw: response.body };
}

/** A service credential is not a bearer token; it carries its own scheme. */
function as(token: string): { authorization: string } {
  return { authorization: token };
}

function expectError(reply: Reply, code: string, options: { details?: boolean } = {}): Record<string, unknown> {
  expect(reply.body.code, reply.raw).toBe(code);
  const expected = options.details ? ["code", "details", "message", "requestId"] : ["code", "message", "requestId"];
  expect(Object.keys(reply.body).sort()).toEqual(expected);
  expect(typeof reply.body.requestId).toBe("string");
  return reply.body;
}

/* ------------------------------------------------------------------ */
/* the seed                                                            */
/* ------------------------------------------------------------------ */

function instanceConfig(overrides: Partial<HarnessInstanceConfig> = {}): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 1,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    ...overrides,
  };
}

const READY_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

const SHA_HEAD = "c1".repeat(20);
const ADMINS = [ALICE];
const INSTANCE_NAME = "codex-primary";

/**
 * A project with one queued run, built through the modules so the wiring suite
 * starts from a real queue rather than from six HTTP round trips.
 *
 * The project surface itself is exercised by RP-I01; repeating its seed here
 * would make this suite fail for reasons that have nothing to do with the
 * dispatch surface.
 */
async function seed(options: { dispatch?: boolean } = {}): Promise<World> {
  const pool = await freshSchema();
  resetClock();

  const project = await createProject(
    { kind: "human", id: ALICE },
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, BOB, ALICE, DAVE],
  );
  const feature = await createFeature({ pool }, { kind: "human", id: ALICE }, project.id, {
    title: "功能 A",
    ownerId: ALICE,
    summary: "",
  });

  const design = await createWorkOrder({ pool }, { kind: "human", id: ALICE }, project.id, {
    type: "design",
    title: "设计单",
    goal: "给出设计",
    scope: "设计范围",
    deliverables: ["设计说明"],
    criteria: ["设计标准"],
    featureId: feature.id,
    commandKey: "wo-design",
  });

  const requirement = await createDocument({ pool }, { kind: "human", id: BOB }, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    commandKey: "doc-req",
  });
  await reviewRevision({ pool }, { kind: "human", id: BOB }, project.id, requirement.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-req",
  });
  await reviewRevision({ pool }, { kind: "human", id: ALICE }, project.id, requirement.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-req",
  });

  await setVerificationProfile({ pool }, { kind: "human", id: ALICE }, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "d".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, { kind: "human", id: ALICE }, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-1",
  });
  await publishPackage({ pool }, { kind: "human", id: ALICE }, project.id, pkg.id, { commandKey: "pub-1" });
  await getPackage({ pool }, { kind: "human", id: ALICE }, project.id, pkg.id);

  const instance: HarnessInstanceView = await registerInstance({ pool, admins: ADMINS }, { kind: "human", id: ALICE }, {
    name: INSTANCE_NAME,
    kind: "codex",
    config: instanceConfig(),
    capabilities: READY_CAPABILITIES,
  });
  await recordHealth({ pool, admins: ADMINS }, instance.id, {
    status: "ready",
    probedAt: new Date("2026-11-30T10:00:00.000Z"),
  });

  const repository = await registerRepository({ pool }, { kind: "human", id: ALICE }, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  // 基线登记要求该服务在本项目里有授权：基线头正是派工要用的那个提交。
  await registerBaseline(
    {
      pool,
      services: [
        {
          serviceId: "coordinator@example.test",
          projectId: project.id,
          permissions: ["project.read"],
          enabled: true,
        },
      ],
    },
    { kind: "coordinator", id: "coordinator@example.test" },
    project.id,
    repository.id,
    {
      ref: "main",
      sha: SHA_HEAD,
      observedAt: new Date("2026-11-30T09:00:00.000Z"),
    },
  );

  const beforePick = await orderOf(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, { kind: "human", id: ALICE }, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: beforePick.version,
    commandKey: "pick-1",
  });

  let runId = "";
  if (options.dispatch !== false) {
    const order = await orderOf(pool, design.id);
    const dispatched = await dispatchWorkOrder({ pool }, { kind: "human", id: ALICE }, project.id, design.id, {
      expectedVersion: order.version,
      generation: order.generation,
      commandKey: "dispatch-1",
    });
    runId = dispatched.runId;
  }

  const grants: ServiceGrant[] = [RUNNER_A, RUNNER_B].map((serviceId) => ({
    serviceId,
    projectId: project.id,
    permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
    enabled: true,
  }));

  const { app } = buildWorld(pool, grants);
  return {
    pool,
    app,
    projectId: project.id,
    featureId: feature.id,
    design,
    instanceId: instance.id,
    instanceName: INSTANCE_NAME,
    runId,
    grants,
  };
}

interface OrderState {
  version: number;
  generation: number;
  state: string;
}

async function orderOf(pool: Pool, workOrderId: string): Promise<OrderState> {
  const rows = await pool.query<OrderState>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return { version: row.version, generation: row.generation, state: row.state };
}

async function runStateOf(pool: Pool, runId: string): Promise<string> {
  const rows = await pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [runId]);
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`run ${runId} vanished`);
  return row.state;
}

async function activeLeases(pool: Pool): Promise<number> {
  const rows = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM run_leases WHERE state = 'active'",
  );
  return Number(rows.rows[0]?.n ?? "0");
}

async function leaseCount(pool: Pool): Promise<number> {
  const rows = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM run_leases");
  return Number(rows.rows[0]?.n ?? "0");
}

interface Claimed {
  runId: string;
  workerId: string;
  fence: string;
}

function claimBody(workerId = "worker-1", instances: string[] = [INSTANCE_NAME]) {
  return { workerId, instances };
}

async function claimVia(world: World, token: string, workerId = "worker-1"): Promise<Claimed> {
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
    ...as(token),
    body: claimBody(workerId),
  });
  expect(reply.status, reply.raw).toBe(201);
  const claim = reply.body.claim as Record<string, unknown>;
  return { runId: claim.runId as string, workerId: claim.workerId as string, fence: claim.fence as string };
}

async function startVia(world: World, claimed: Claimed, session = "sess-0001"): Promise<Record<string, unknown>> {
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/started`, {
    ...as(runnerAToken),
    body: {
      workerId: claimed.workerId,
      fence: claimed.fence,
      nativeSessionId: session,
      nativeTurnId: "turn-0001",
    },
  });
  expect(reply.status, reply.raw).toBe(200);
  return reply.body.confirmation as Record<string, unknown>;
}

async function askVia(
  world: World,
  claimed: Claimed,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/permission-requests`, {
    ...as(runnerAToken),
    body: {
      workerId: claimed.workerId,
      fence: claimed.fence,
      sessionId: "sess-0001",
      requestId: "req-native-1",
      options: [
        { id: "allow-once", label: "允许一次", kind: "allow" },
        { id: "deny-once", label: "拒绝", kind: "deny" },
      ],
      expiresAt: at(600).toISOString(),
      summary: "允许执行 pnpm test 吗？",
      scope: "execute",
      ...overrides,
    },
  });
  expect(reply.status, reply.raw).toBe(201);
  return reply.body.request as Record<string, unknown>;
}

async function answerVia(
  world: World,
  runId: string,
  requestId: string,
  expectedVersion: number,
  options: { token?: string; decision?: string } = {},
): Promise<Reply> {
  return call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${runId}/inbox`, {
    token: options.token ?? alice,
    body: {
      requestId,
      decision: options.decision ?? "allow-once",
      expectedVersion,
    },
  });
}

/* ------------------------------------------------------------------ */
/* 1. the tree                                                         */
/* ------------------------------------------------------------------ */

describe("RP-I02 the mounted tree", () => {
  it("mounts every command exactly once", async () => {
    const world = await seed({ dispatch: false });
    const lines = describeDispatchRoutes({
      pool: world.pool,
      services: world.grants,
      instanceAdmins: [ALICE],
      newId: () => "00000000-0000-4000-8000-000000000000",
      now: () => T0,
    });
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/runner/claims`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/runs/:runId/heartbeat`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/runs/:runId/stopped`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/runs/:runId/reconciled`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/runs/:runId/inbox`);
    expect(lines).toContain(`GET ${PROJECT_API_PREFIX}/runs/:runId/inbox`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/coordinator/expired-leases`);
    expect(lines).toContain(`PATCH ${PROJECT_API_PREFIX}/harness/instances/:instanceId`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/harness/instances/:instanceId/probe`);
    await world.pool.end();
  });

  it("shares no path with the project surface", async () => {
    const world = await seed({ dispatch: false });
    const services: DispatchRouteServices = {
      pool: world.pool,
      services: world.grants,
      instanceAdmins: [ALICE],
    };
    const projectPaths = buildProjectRoutes(services as never).map((route) => `${route.method} ${route.path}`);
    const dispatchPaths = buildDispatchRoutes(services).map((route) => `${route.method} ${route.path}`);
    const shared = dispatchPaths.filter((path) => projectPaths.includes(path));
    expect(shared).toEqual([]);
    // `dispatch` stays on the project surface: it is a project command with a
    // project role, and a second copy on the dispatch surface would be a second
    // place to forget the role check.
    expect(projectPaths).toContain("POST /projects/:projectId/work-orders/:workOrderId/dispatch");
    await world.pool.end();
  });

  it("answers 404 for a path nobody owns", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/runner/nothing-here`);
    expect(reply.status).toBe(404);
    expect(reply.body.code).toBe("NOT_FOUND");
    await world.pool.end();
  });

  it("refuses a request with no credential at all", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      token: null,
      body: claimBody(),
    });
    expectError(reply, "UNAUTHENTICATED");
    expect(reply.status).toBe(401);
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 2. identity at the edge                                             */
/* ------------------------------------------------------------------ */

describe("RP-I02 the identity split survives the wiring", () => {
  it("refuses a person claiming a run", async () => {
    const world = await seed();
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      token: alice,
      body: claimBody(),
    });
    // The refusal is the module's, verbatim. If the router re-implemented the
    // check, this sentence would drift and only one of the two copies would be
    // updated the next time the rule changes.
    const body = expectError(reply, "FORBIDDEN");
    expect(String(body.message)).toContain("Runner");
    await world.pool.end();
  });

  it("refuses a coordinator claiming a run", async () => {
    const world = await seed();
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(coordinatorToken),
      body: claimBody(),
    });
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });

  it("refuses a runner answering a permission request", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await startVia(world, claimed);
    const request = await askVia(world, claimed);
    const version = (await orderOf(world.pool, world.design.id)).version;
    const reply = await answerVia(world, claimed.runId, request.requestId as string, version, {
      token: `Service ${runnerAToken}`,
    });
    // Same service, wrong endpoint: a runner has a credential, just not the
    // right kind of one.
    expect(reply.status === 401 || reply.status === 403).toBe(true);
    await world.pool.end();
  });

  it("refuses a human reading the inbox of a project they are not in", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox`, {
      token: stranger,
    });
    expectError(reply, "NOT_FOUND");
    await world.pool.end();
  });

  it("refuses a service credential sent as a bearer token", async () => {
    const world = await seed();
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      token: `Bearer runner-a.${RUNNER_A_SECRET}`,
      body: claimBody(),
    });
    // A service secret is not a JWT and must never be verified as one.
    expectError(reply, "UNAUTHENTICATED");
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 3. claiming, including the real race                                */
/* ------------------------------------------------------------------ */

describe("RP-I02 claiming", () => {
  it("answers 200 for an empty queue, not an error", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(runnerAToken),
      body: claimBody(),
    });
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.claim).toBeNull();
    expect(reply.body.reason).toBe("empty");
    expect(reply.body.rejected).toEqual([]);
    await world.pool.end();
  });

  it("answers 201 with the lease when there is work", async () => {
    const world = await seed();
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(runnerAToken),
      body: claimBody(),
    });
    expect(reply.status, reply.raw).toBe(201);
    const claim = reply.body.claim as Record<string, unknown>;
    expect(claim.runId).toBe(world.runId);
    expect(claim.projectId).toBe(world.projectId);
    expect(claim.workOrderId).toBe(world.design.id);
    expect(claim.attempt).toBe(1);
    expect(typeof claim.fence).toBe("string");
    expect(await runStateOf(world.pool, world.runId)).toBe("claimed");
    expect(await activeLeases(world.pool)).toBe(1);
    await world.pool.end();
  });

  it("hands one queued run to exactly one of two racing runners", async () => {
    const world = await seed();
    // Both requests enter the server before either answer exists: this is the
    // only arrangement in which the capacity lock decides the winner rather
    // than the order of two awaits.
    const [first, second] = await Promise.all([
      call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
        ...as(runnerAToken),
        body: claimBody("worker-1"),
      }),
      call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
        ...as(runnerBToken),
        body: claimBody("worker-2"),
      }),
    ]);
    const won = [first, second].filter((reply) => reply.status === 201);
    const lost = [first, second].filter((reply) => reply.status === 200);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0]?.body.claim as unknown)).toBeNull();
    expect(lost[0]?.body.reason).toBe("empty");
    // The database, not the reply bodies, is the authority on how many owners
    // exist.
    expect(await activeLeases(world.pool)).toBe(1);
    expect(await leaseCount(world.pool)).toBe(1);
    expect(await runStateOf(world.pool, world.runId)).toBe("claimed");
    await world.pool.end();
  });

  it("refuses a runner with no grant in the project", async () => {
    const world = await seed();
    const ungranted = grantless(world);
    const reply = await call(ungranted.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(runnerBToken),
      body: claimBody(),
    });
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.claim).toBeNull();
    // A revoked grant and an empty queue both mean "no lease", but only one of
    // them leaves a diagnosis behind.
    const rejected = reply.body.rejected as Array<{ code: string }>;
    expect(rejected.map((row) => row.code)).toContain("project-revoked");
    expect(await leaseCount(world.pool)).toBe(0);
    await ungranted.pool.end();
  });

  it("refuses an instance the project did not select", async () => {
    const world = await seed();
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(runnerAToken),
      body: claimBody("worker-1", ["some-other-instance"]),
    });
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.claim).toBeNull();
    // Naming an instance the project never selected is not an empty queue: the
    // runner asked for a machine it is not allowed to use.
    expect(reply.body.reason).toBe("no-instance");
    await world.pool.end();
  });
});

/** A world whose grants are disabled: the same project, seen by a runner who lost access. */
function grantless(world: World): World {
  const revoked = world.grants.map((grant) => ({ ...grant, enabled: false }));
  const { app } = buildWorld(world.pool, revoked);
  return { ...world, app, grants: revoked };
}

/* ------------------------------------------------------------------ */
/* 4. fences do not cross                                              */
/* ------------------------------------------------------------------ */

describe("RP-I02 a fence is not a suggestion", () => {
  it("refuses a heartbeat carrying a stale fence", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/heartbeat`, {
      ...as(runnerAToken),
      body: { workerId: claimed.workerId, fence: "999", scope: "heartbeat" },
    });
    expect(reply.status, reply.raw).toBe(409);
    const body = expectError(reply, "RUN_LEASE_EXPIRED", { details: true });
    expect((body.details as Record<string, unknown>).reason).toBe("fence-mismatch");
    await world.pool.end();
  });

  it("refuses a heartbeat from the other worker on the same fence", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/heartbeat`, {
      ...as(runnerBToken),
      body: { workerId: "worker-2", fence: claimed.fence, scope: "heartbeat" },
    });
    expect(reply.status, reply.raw).toBe(409);
    const body = expectError(reply, "RUN_LEASE_EXPIRED", { details: true });
    expect((body.details as Record<string, unknown>).reason).toBe("worker-mismatch");
    await world.pool.end();
  });

  it("refuses a stop proof from a worker that does not hold the lease", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerBToken),
      body: {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
        workerId: "worker-2",
        fence: claimed.fence,
      },
    });
    expect(reply.status, reply.raw).toBe(409);
    const body = expectError(reply, "CONFLICT", { details: true });
    expect((body.details as Record<string, unknown>).reason).toBe("fence-mismatch");
    expect(await runStateOf(world.pool, claimed.runId)).toBe("claimed");
    await world.pool.end();
  });

  it("refuses a receipt carrying somebody else's fence", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await startVia(world, claimed);
    const request = await askVia(world, claimed);
    const version = (await orderOf(world.pool, world.design.id)).version;
    const answered = await answerVia(world, claimed.runId, request.requestId as string, version);
    expect(answered.status, answered.raw).toBe(201);
    const messageId = (answered.body.answer as Record<string, unknown>).messageId as string;

    const pulled = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox/pull`, {
      ...as(runnerAToken),
      body: { workerId: claimed.workerId, fence: claimed.fence },
    });
    expect(pulled.status, pulled.raw).toBe(200);

    const receipt = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox/${messageId}/receipt`,
      {
        ...as(runnerAToken),
        body: { workerId: claimed.workerId, fence: "7", outcome: "delivered" },
      },
    );
    expect(receipt.status, receipt.raw).toBe(409);
    expectError(receipt, "RUN_LEASE_EXPIRED", { details: true });
    await world.pool.end();
  });

  it("refuses a stale attempt's receipt after a retry", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await startVia(world, claimed);
    const request = await askVia(world, claimed);
    const version = (await orderOf(world.pool, world.design.id)).version;
    const answered = await answerVia(world, claimed.runId, request.requestId as string, version);
    const messageId = (answered.body.answer as Record<string, unknown>).messageId as string;

    // The attempt moves on without the old fence ever being honoured again.
    await world.pool.query("UPDATE run_leases SET state = 'released', closed_at = $2 WHERE run_id = $1", [
      claimed.runId,
      at(30),
    ]);
    const receipt = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox/${messageId}/receipt`,
      {
        ...as(runnerAToken),
        body: { workerId: claimed.workerId, fence: claimed.fence, outcome: "delivered" },
      },
    );
    expect(receipt.status, receipt.raw).toBe(409);
    await world.pool.end();
  });

  it("lets the holder renew and answers with the remaining window", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    // Time has to move before a renewal can extend anything; a heartbeat at the
    // same instant recomputes the same deadline and honestly reports `false`.
    setClock(at(20));
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/heartbeat`, {
      ...as(runnerAToken),
      body: { workerId: claimed.workerId, fence: claimed.fence, scope: "heartbeat" },
    });
    expect(reply.status, reply.raw).toBe(200);
    const lease = reply.body.lease as Record<string, unknown>;
    expect(lease.runId).toBe(claimed.runId);
    // `state` is the run's state, not the lease's: a renewal answers "what is
    // this run doing", and the run is still claimed.
    expect(lease.state).toBe("claimed");
    expect(Number(lease.remainingMs)).toBeGreaterThan(0);
    expect(lease.renewed).toBe(true);
    resetClock();
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 5. one run, end to end over HTTP                                    */
/* ------------------------------------------------------------------ */

describe("RP-I02 one run through every endpoint", () => {
  it("drives claim → start → ask → answer → pull → receipt → stop", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    expect(await runStateOf(world.pool, claimed.runId)).toBe("claimed");

    const started = await startVia(world, claimed);
    expect(started.disposition).toBe("running");
    expect(await runStateOf(world.pool, claimed.runId)).toBe("running");

    const request = await askVia(world, claimed);
    expect(request.disposition).toBe("waiting");
    expect(await orderOf(world.pool, world.design.id)).toMatchObject({ state: "waiting_input" });

    // A person sees it in the inbox before answering.
    const inboxBefore = await call(world.app, "GET", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox`, {
      token: bob,
    });
    expect(inboxBefore.status, inboxBefore.raw).toBe(200);
    const view = inboxBefore.body.inbox as Record<string, unknown>;
    expect((view.awaiting as unknown[]).length).toBe(1);
    expect(view.waiting).toBe(true);

    const version = (await orderOf(world.pool, world.design.id)).version;
    const answered = await answerVia(world, claimed.runId, request.requestId as string, version);
    expect(answered.status, answered.raw).toBe(201);
    const messageId = (answered.body.answer as Record<string, unknown>).messageId as string;
    expect((answered.body.answer as Record<string, unknown>).deliveryState).toBe("queued");

    const pulled = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox/pull`, {
      ...as(runnerAToken),
      body: { workerId: claimed.workerId, fence: claimed.fence, sessionId: "sess-0001" },
    });
    expect(pulled.status, pulled.raw).toBe(200);
    const messages = (pulled.body.pulled as Record<string, unknown>).messages as Array<Record<string, unknown>>;
    expect(messages.map((row) => row.messageId)).toEqual([messageId]);
    expect(messages[0]?.decision).toBe("allow");

    const receipt = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/runs/${claimed.runId}/inbox/${messageId}/receipt`,
      {
        ...as(runnerAToken),
        body: { workerId: claimed.workerId, fence: claimed.fence, outcome: "delivered" },
      },
    );
    expect(receipt.status, receipt.raw).toBe(200);
    expect((receipt.body.receipt as Record<string, unknown>).deliveryState).toBe("delivered");
    expect(await orderOf(world.pool, world.design.id)).toMatchObject({ state: "running" });

    const stopped = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
        containerId: "container-1",
        workerId: claimed.workerId,
        fence: claimed.fence,
      },
    });
    expect(stopped.status, stopped.raw).toBe(200);
    const proof = stopped.body.confirmation as Record<string, unknown>;
    expect(proof.disposition).toBe("released");
    expect(await activeLeases(world.pool)).toBe(0);
    await world.pool.end();
  });

  it("keeps the slot held when the exit is not definitive", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await startVia(world, claimed);
    const stopped = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "unknown",
        exitCode: null,
        source: "supervisor-observed",
        workerId: claimed.workerId,
        fence: claimed.fence,
      },
    });
    expect(stopped.status, stopped.raw).toBe(200);
    expect((stopped.body.confirmation as Record<string, unknown>).disposition).toBe("held");
    // A held run still occupies its slot: releasing it here would sell the same
    // seat twice.
    expect(await activeLeases(world.pool)).toBe(1);
    await world.pool.end();
  });

  it("names the same proof twice instead of writing it twice", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    const body = {
      jobId: "job-0001",
      status: "exited",
      exitCode: 0,
      source: "native-oci-exit",
      containerId: "container-1",
      workerId: claimed.workerId,
      fence: claimed.fence,
    };
    const first = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body,
    });
    const second = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body,
    });
    expect(first.status, first.raw).toBe(200);
    expect(second.status, second.raw).toBe(200);
    expect((second.body.confirmation as Record<string, unknown>).replayed).toBe(true);
    expect((second.body.confirmation as Record<string, unknown>).proofId).toBe(
      (first.body.confirmation as Record<string, unknown>).proofId,
    );
    await world.pool.end();
  });

  it("refuses a second, different proof for the same attempt", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
        containerId: "container-1",
        workerId: claimed.workerId,
        fence: claimed.fence,
      },
    });
    const conflicting = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/stopped`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "exited",
        exitCode: 3,
        source: "native-oci-exit",
        containerId: "container-1",
        workerId: claimed.workerId,
        fence: claimed.fence,
      },
    });
    expect(conflicting.status, conflicting.raw).toBe(409);
    const body = expectError(conflicting, "CONFLICT", { details: true });
    expect((body.details as Record<string, unknown>).reason).toBe("proof-conflict");
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 6. reconciliation over HTTP                                         */
/* ------------------------------------------------------------------ */

describe("RP-I02 reconciliation", () => {
  it("lets only the coordinator sweep expired leases", async () => {
    const world = await seed();
    const denied = await call(world.app, "POST", `${PROJECT_API_PREFIX}/coordinator/expired-leases`, {
      token: alice,
      body: {},
    });
    expect(denied.status, denied.raw).toBe(403);
    expectError(denied, "FORBIDDEN");

    const claimed = await claimVia(world, runnerAToken);
    setClock(at(61));
    const swept = await call(world.app, "POST", `${PROJECT_API_PREFIX}/coordinator/expired-leases`, {
      ...as(coordinatorToken),
      body: {},
    });
    expect(swept.status, swept.raw).toBe(200);
    expect(swept.body).toMatchObject({ scanned: 1 });
    expect(await runStateOf(world.pool, claimed.runId)).toBe("claimed");
    resetClock();
    await world.pool.end();
  });

  it("holds a run whose container state is unknown", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    await startVia(world, claimed);
    // The owner went quiet: the lease window has to pass before the supervisor
    // may speak for it.
    setClock(at(120));
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/reconciled`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "unknown",
        exitCode: null,
        source: "supervisor-observed",
        fence: claimed.fence,
        workerId: claimed.workerId,
      },
    });
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.runStateAfter).toBe("running");
    const rows = await world.pool.query<{ reconcile_state: string }>(
      "SELECT reconcile_state FROM runs WHERE id = $1",
      [claimed.runId],
    );
    expect(rows.rows[0]?.reconcile_state).toBe("held");
    resetClock();
    await world.pool.end();
  });

  it("refuses a runner's self-report as a reconciliation", async () => {
    const world = await seed();
    const claimed = await claimVia(world, runnerAToken);
    setClock(at(120));
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/reconciled`, {
      ...as(runnerAToken),
      body: {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        // The runner's own word is not an observation: only the host-side
        // sources may settle a run.
        source: "runner-reported",
        fence: claimed.fence,
        workerId: claimed.workerId,
      },
    });
    expect(reply.status, reply.raw).toBe(403);
    const body = expectError(reply, "FORBIDDEN", { details: true });
    expect((body.details as Record<string, unknown>).reason).toBe("untrusted-source");
    resetClock();
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 7. work order commands over HTTP                                    */
/* ------------------------------------------------------------------ */

describe("RP-I02 work order commands", () => {
  it("retries a failed order and replays the same command", async () => {
    const world = await seed({ dispatch: false });
    await world.pool.query("UPDATE work_orders SET state = 'failed', version = version + 1 WHERE id = $1", [
      world.design.id,
    ]);
    const order = await orderOf(world.pool, world.design.id);
    const body = {
      expectedVersion: order.version,
      reason: "上一次执行卡在环境准备，确认容器已退出后重排",
      commandKey: "retry-1",
    };
    const first = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retry`,
      { token: alice, body },
    );
    expect(first.status, first.raw).toBe(202);
    expect(first.body.workOrderId).toBe(world.design.id);

    // The same command, sent again: the retry already moved the version, so a
    // caller that retried its own request must still be answered with the first
    // result rather than with a stale-version error.
    const again = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retry`,
      { token: alice, body },
    );
    expect(again.status, again.raw).toBe(200);
    expect(again.body.replayed).toBe(true);
    await world.pool.end();
  });

  it("refuses a retry of a work order that is not blocked or failed", async () => {
    const world = await seed();
    const order = await orderOf(world.pool, world.design.id);
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retry`,
      { token: alice, body: { expectedVersion: order.version, reason: "想重排一次试试" } },
    );
    expect(reply.status, reply.raw).toBe(409);
    const body = expectError(reply, "CONFLICT", { details: true });
    // A queued order has nothing to retry: the retry gate is the order's own
    // state, checked before any run is considered.
    expect((body.details as Record<string, unknown>).reason).toBe("not-retryable");
    await world.pool.end();
  });

  it("refuses a runner whose grant was revoked", async () => {
    const world = await seed({ dispatch: false });
    await world.pool.query("UPDATE work_orders SET state = 'failed', version = version + 1 WHERE id = $1", [
      world.design.id,
    ]);
    const order = await orderOf(world.pool, world.design.id);
    const revoked = grantless(world);
    const reply = await call(
      revoked.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retry`,
      { ...as(runnerAToken), body: { expectedVersion: order.version, reason: "runner 想自己重排" } },
    );
    // Retry is a granted command, not a human-only one: the capability gate is
    // the grant itself. A disabled grant fails at the guard, before the order is
    // ever read, so this is a 403 and not a hint about the order's state.
    expect(reply.status, reply.raw).toBe(403);
    const body = expectError(reply, "FORBIDDEN");
    expect(String(body.message)).toContain("已禁用");
    await revoked.pool.end();
  });

  it("reads the retry history back", async () => {
    const world = await seed({ dispatch: false });
    await world.pool.query("UPDATE work_orders SET state = 'failed', version = version + 1 WHERE id = $1", [
      world.design.id,
    ]);
    const order = await orderOf(world.pool, world.design.id);
    await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retry`,
      { token: alice, body: { expectedVersion: order.version, reason: "确认容器已退出后重排" } },
    );
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/retries`,
      { token: alice },
    );
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.workOrderId).toBe(world.design.id);
    expect((reply.body.retries as unknown[]).length).toBe(1);
    await world.pool.end();
  });

  it("cancels a queued run and replays the cancel", async () => {
    const world = await seed();
    const order = await orderOf(world.pool, world.design.id);
    const body = { expectedVersion: order.version, reason: "需求变更，先停下来", commandKey: "cancel-1" };
    const first = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/cancel`,
      { token: alice, body },
    );
    expect(first.status, first.raw).toBe(202);
    expect(first.body.disposition).toBe("canceled-unclaimed");
    const again = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/cancel`,
      { token: alice, body },
    );
    expect(again.status, again.raw).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.requestId).toBe(first.body.requestId);
    await world.pool.end();
  });

  it("refuses a cancel with no reason", async () => {
    const world = await seed();
    const order = await orderOf(world.pool, world.design.id);
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/cancel`,
      { token: alice, body: { expectedVersion: order.version, reason: "  " } },
    );
    expect(reply.status, reply.raw).toBe(422);
    expectError(reply, "VALIDATION_FAILED", { details: true });
    await world.pool.end();
  });

  it("refuses a viewer cancelling", async () => {
    const world = await seed();
    const order = await orderOf(world.pool, world.design.id);
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.design.id}/cancel`,
      { token: dave, body: { expectedVersion: order.version, reason: "我只是想试试" } },
    );
    expect(reply.status, reply.raw).toBe(403);
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 8. the instance catalog                                             */
/* ------------------------------------------------------------------ */

function probeReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    configVersion: 1,
    status: "ready",
    reasonCode: null,
    failure: null,
    version: { harness: "0.172.0", agent: "0.172.0" },
    protocol: { mode: "codex", version: 1 },
    auth: { state: "verified", detail: null },
    model: { requested: "gpt-6.2-sol", effective: "gpt-6.2-sol", unlisted: false },
    capabilities: {
      "session.resume": true,
      "activity.stream": true,
      "approval.request": true,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": true,
    },
    missingCapabilities: [],
    message: "探测通过",
    probedAt: "2026-11-30T09:00:00.000Z",
    durationMs: 1400,
    detail: { executable: "/opt/codex/bin/codex" },
    ...overrides,
  };
}

describe("RP-I02 the instance catalog", () => {
  it("lists instances for a platform administrator", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/harness/instances`, { token: alice });
    expect(reply.status, reply.raw).toBe(200);
    const instances = reply.body.instances as Array<Record<string, unknown>>;
    expect(instances.map((row) => row.name)).toContain(INSTANCE_NAME);
    await world.pool.end();
  });

  it("refuses a stranger the catalog", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/harness/instances`, { token: stranger });
    expect(reply.status, reply.raw).toBe(403);
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });

  it("refuses a service identity the catalog", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/harness/instances`, {
      ...as(runnerAToken),
    });
    expect(reply.status, reply.raw).toBe(403);
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });

  it("registers another instance and reads it back", async () => {
    const world = await seed({ dispatch: false });
    const created = await call(world.app, "POST", `${PROJECT_API_PREFIX}/harness/instances`, {
      token: alice,
      body: {
        name: "codex-secondary",
        kind: "codex",
        config: instanceConfig({ model: "gpt-6.2-mini" }),
        capabilities: READY_CAPABILITIES,
      },
    });
    expect(created.status, created.raw).toBe(201);
    const instance = created.body.instance as Record<string, unknown>;
    expect(instance.name).toBe("codex-secondary");

    const read = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/harness/instances/${instance.id as string}`,
      { token: alice },
    );
    expect(read.status, read.raw).toBe(200);
    expect((read.body.instance as Record<string, unknown>).id).toBe(instance.id);
    await world.pool.end();
  });

  it("patches an instance and answers with the instance itself", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "PATCH",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}`,
      { token: alice, body: { expectedRevision: 1, enabled: false } },
    );
    expect(reply.status, reply.raw).toBe(200);
    // Flat on purpose: the Web shell's `createInstanceSaver` feeds this body
    // straight into `normalizeInstance`, so an `{instance: …}` envelope would
    // render an empty row.
    expect(reply.body.instance).toBeUndefined();
    expect(reply.body.id).toBe(world.instanceId);
    expect(reply.body.enabled).toBe(false);
    await world.pool.end();
  });

  it("refuses a patch with a stale revision", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "PATCH",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}`,
      { token: alice, body: { expectedRevision: 99, enabled: false } },
    );
    expect(reply.status, reply.raw).toBe(409);
    expectError(reply, "STALE_VERSION");
    await world.pool.end();
  });

  it("requests a probe and answers with a flat intent", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probe`,
      { token: alice, body: {} },
    );
    expect(reply.status, reply.raw).toBe(202);
    // Flat: `createProbeRequester` reads `probeId` and `configVersion` off the
    // top level and would otherwise poll probe `""` forever.
    expect(typeof reply.body.probeId).toBe("string");
    expect(reply.body.instanceId).toBe(world.instanceId);
    expect(reply.body.configVersion).toBe(1);
    expect(reply.body.probeStatus).toBe("requested");
    await world.pool.end();
  });

  it("records a probe from the runner that may report, and reads it back", async () => {
    const world = await seed({ dispatch: false });
    const created = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes`,
      {
        ...as(runnerAToken),
        body: {
          configHash: "b".repeat(64),
          probeNonce: "probe-1",
          report: probeReport(),
        },
      },
    );
    expect(created.status, created.raw).toBe(201);
    const probe = created.body.probe as Record<string, unknown>;
    expect(probe.accepted).toBe(true);

    const list = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes`,
      { token: alice },
    );
    expect(list.status, list.raw).toBe(200);
    expect((list.body.probes as unknown[]).length).toBe(1);

    const state = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probe-state`,
      { token: alice },
    );
    expect(state.status, state.raw).toBe(200);
    expect((state.body.state as Record<string, unknown>).status).toBe("ready");
    await world.pool.end();
  });

  it("refuses a probe reported by a human", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes`,
      {
        token: alice,
        body: { configHash: "b".repeat(64), probeNonce: "probe-1", report: probeReport() },
      },
    );
    expect(reply.status, reply.raw).toBe(403);
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });

  it("refuses a probe from a runner outside the reporting list", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes`,
      {
        ...as(runnerBToken),
        body: { configHash: "b".repeat(64), probeNonce: "probe-1", report: probeReport() },
      },
    );
    expect(reply.status, reply.raw).toBe(403);
    const body = expectError(reply, "FORBIDDEN");
    expect(String(body.message)).toContain("名单");
    await world.pool.end();
  });

  it("refuses a probe filled with something that looks like a secret", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes`,
      {
        ...as(runnerAToken),
        body: {
          configHash: "b".repeat(64),
          probeNonce: "probe-1",
          // The scanner looks for a credential-shaped *value*: a key that ends
          // in `-` right after the prefix, next to the quote that opens it.
          report: probeReport({ detail: { "sk-live": "1234567890" } }),
        },
      },
    );
    expect(reply.status, reply.raw).toBe(422);
    expectError(reply, "VALIDATION_FAILED", { details: true });
    await world.pool.end();
  });
});

/* ------------------------------------------------------------------ */
/* 9. input handling on the shared helpers                             */
/* ------------------------------------------------------------------ */

describe("RP-I02 request reading", () => {
  it("rejects a non-object body", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
      ...as(runnerAToken),
      body: [1, 2, 3],
    });
    expect(reply.status, reply.raw).toBe(422);
    expectError(reply, "VALIDATION_FAILED");
    await world.pool.end();
  });

  it("rejects a bad limit on the sweep", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/coordinator/expired-leases?limit=abc`, {
      ...as(coordinatorToken),
      body: {},
    });
    expect(reply.status, reply.raw).toBe(422);
    expectError(reply, "VALIDATION_FAILED", { details: true });
    await world.pool.end();
  });

  it("rejects a flag that is neither true nor false", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/harness/instances/${world.instanceId}/probes?acceptedOnly=maybe`,
      { token: alice },
    );
    expect(reply.status, reply.raw).toBe(422);
    expectError(reply, "VALIDATION_FAILED", { details: true });
    await world.pool.end();
  });

  it("404s a run that does not exist", async () => {
    const world = await seed({ dispatch: false });
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/runs/00000000-0000-4000-8000-000000000000/inbox`,
      { token: alice },
    );
    expect(reply.status, reply.raw).toBe(404);
    expectError(reply, "NOT_FOUND");
    await world.pool.end();
  });
});
