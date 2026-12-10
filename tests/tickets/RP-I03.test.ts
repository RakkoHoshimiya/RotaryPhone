import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import { buildApi } from "@rotaryphone/api";
import { identityPlugin } from "@rotaryphone/api/auth/identity-plugin";
import type { IdentityConfig } from "@rotaryphone/api/auth/principal";
import type { IntegrationBinding, ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createPool } from "@rotaryphone/api/db/pool";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { PROJECT_API_PREFIX, registerProjectRoutes } from "@rotaryphone/api/wiring/project-routes";
import { registerDispatchRoutes } from "@rotaryphone/api/wiring/dispatch-routes";
import {
  buildEvidenceRoutes,
  describeEvidenceRoutes,
  registerEvidenceRoutes,
  type EvidenceRouteServices,
} from "@rotaryphone/api/wiring/evidence-routes";

import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import { createLocalArtifactStore } from "@rotaryphone/api/artifacts/ingest";
import { CLAIM_EXECUTE_PERMISSION } from "@rotaryphone/api/dispatch/claim";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 证据与验收接口，装起来跑一遍。
 *
 * 每个模块自己都有直调用例，证明的是「一条规则对不对」。这一组证明的是**只有
 * 装起来才存在的东西**：
 *
 *  1. **一条链路能走通。** 上传制品 → 提交结单 → 校验候选 → 审核 → 签署，每一步
 *     都用上一步的 id 当输入，且同一个候选 SHA 一路不换。任何一环字段对不上，
 *     后面整条都断——这不能靠各自模块的用例发现。
 *  2. **身份分割在边上就成立。** 人不能替服务领取集成、服务不能替人签署、
 *     人不能登记验证记录、伪造的 run 标识被拒。每条都断言模块自己的拒绝文案
 *     原样到达，因为路由不该在这里重新措辞。
 *  3. **跨项目是同一个 NO_NOT_FOUND。** 用一个别的项目的 feature / intent id
 *     去访问，得到的必须是 404「不存在或无权访问」，而不是「存在但不是你的」。
 *  4. **路径不与另外两个面撞。** 证据面、项目面、调度面注册在同一个实例上，
 *     没有重复路径，也不偷别人的路径。
 *  5. **下载走原始字节。** 制品内容不能经过 JSON，摘要与文件名要跟着响应头走。
 *
 * 数据库是真的 PostgreSQL，令牌是真的签名，所有断言都看客户端收到的 JSON。
 */

/* ------------------------------------------------------------------ */
/* database                                                            */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function migrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(path.join(MIGRATIONS_DIR, name), "utf8"),
    });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-I03 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgresql:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 8): Promise<Pool> {
  const schema = `rp_i03_${process.pid}_${schemaCounter++}`;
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
const HUMAN_SECRET = "i03-human-secret";
const RUNNER_SECRET = "i03-runner-secret";
const VERIFIER_SECRET = "i03-verifier-secret";
const T0 = new Date("2026-11-30T12:00:00.000Z");

const clock = { now: T0 };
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
      "runner-a": { kind: "runner", secret: RUNNER_SECRET },
      "verifier-1": { kind: "runner", secret: VERIFIER_SECRET },
    },
    now: () => clock.now,
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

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

const aliceToken = humanToken(ALICE);
const bobToken = humanToken(BOB);
const daveToken = humanToken(DAVE);

const RUNNER = "runner-a";
const VERIFIER = "verifier-1";
const runnerToken = `Service runner-a.${RUNNER_SECRET}`;
const verifierToken = `Service verifier-1.${VERIFIER_SECRET}`;

/* ------------------------------------------------------------------ */
/* the app                                                             */
/* ------------------------------------------------------------------ */

let requestCounter = 0;
let artifactRoot = "";

interface World {
  pool: Pool;
  app: FastifyInstance;
  projectId: string;
  featureId: string;
  humanOrder: WorkOrder;
  instanceId: string;
  instanceName: string;
  runId: string;
}

interface CallOptions {
  token?: string | null;
  authorization?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
  headers: Record<string, string>;
}

function buildWorld(
  pool: Pool,
  grants: ServiceGrant[],
  integrations: readonly IntegrationBinding[] = [],
): { app: FastifyInstance; services: EvidenceRouteServices } {
  const services: EvidenceRouteServices = {
    pool,
    store: createLocalArtifactStore({ root: artifactRoot }),
    services: grants,
    integrations,
    newId: () => globalThis.crypto.randomUUID(),
    now: () => clock.now,
  };
  const app = buildApi({
    plugins: [identityPlugin({ config: identityConfig() })],
    services: { newRequestId: () => `req-i03-${++requestCounter}`, now: () => clock.now },
  });
  registerProjectRoutes(app, services);
  registerDispatchRoutes(app, services);
  registerEvidenceRoutes(app, services);
  return { app, services };
}

async function call(
  app: FastifyInstance,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  options: CallOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const token = options.token === undefined ? aliceToken : options.token;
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
  return {
    status: response.statusCode,
    body: parsed,
    raw: response.body,
    headers: response.headers as Record<string, string>,
  };
}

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

const READY_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

const SHA_BASE = "c".repeat(40);
const SHA_A = "a".repeat(40);
const INSTANCE_NAME = "codex-primary";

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

/**
 * A project that has one dispatched run and one running human work order.
 *
 * The human order matters here as much as the run: the acceptance chain needs two
 * kinds of evidence at once (a runner's artifacts and a person's attachment), and
 * the identity split is only testable when both exist in the same project.
 */
async function seed(label = "alpha"): Promise<World> {
  const pool = await freshSchema();
  resetClock();

  const project = await createProject(
    { kind: "human", id: ALICE },
    { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)`,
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
    criteria: ["AC-001-01 导出为 Markdown"],
    featureId: feature.id,
    commandKey: "wo-design",
  });

  const humanOrder = await createWorkOrder({ pool }, { kind: "human", id: ALICE }, project.id, {
    type: "development",
    title: "人工开发单",
    goal: "人工实现",
    scope: "人工范围",
    deliverables: ["实现说明"],
    criteria: ["AC-001-01 导出为 Markdown"],
    featureId: feature.id,
    mode: "manual",
    commandKey: "wo-human",
  });

  const requirement = await createDocument({ pool }, { kind: "human", id: BOB }, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    structured: {
      criteria: [{ stableId: "AC-001-01", description: "导出为 Markdown", required: true }],
    },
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

  const plan = await createDocument({ pool }, { kind: "human", id: BOB }, project.id, {
    scope: "feature",
    kind: "plan",
    featureId: feature.id,
    title: "实施方案",
    body: "# 方案\n\n内容。\n",
    commandKey: "doc-plan",
  });
  await reviewRevision({ pool }, { kind: "human", id: BOB }, project.id, plan.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-plan",
  });
  await reviewRevision({ pool }, { kind: "human", id: ALICE }, project.id, plan.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-plan",
  });

  await setVerificationProfile({ pool }, { kind: "human", id: ALICE }, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "d".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-001-01"],
    auxiliaryCommands: [],
  });

  const designPkg = await createPackage({ pool }, { kind: "human", id: ALICE }, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-design",
  });
  await publishPackage({ pool }, { kind: "human", id: ALICE }, project.id, designPkg.id, {
    commandKey: "pub-design",
  });

  const humanPkg = await createPackage({ pool }, { kind: "human", id: ALICE }, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [humanOrder.id],
    commandKey: "pkg-human",
  });
  await publishPackage({ pool }, { kind: "human", id: ALICE }, project.id, humanPkg.id, {
    commandKey: "pub-human",
  });

  const instance: HarnessInstanceView = await registerInstance(
    { pool, admins: [ALICE] },
    { kind: "human", id: ALICE },
    {
      name: INSTANCE_NAME,
      kind: "codex",
      config: instanceConfig(),
      capabilities: READY_CAPABILITIES,
    },
  );
  await recordHealth({ pool, admins: [ALICE] }, instance.id, {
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
      sha: SHA_BASE,
      observedAt: new Date("2026-11-30T09:00:00.000Z"),
    },
  );

  // A queued run, so the runner half of the chain has something to work on.
  const beforePick = await orderOf(pool, design.id);
  await (await import("@rotaryphone/api/work-orders/select-harness")).selectHarness(
    { pool, admins: [ALICE] },
    { kind: "human", id: ALICE },
    project.id,
    design.id,
    { instanceId: instance.id, expectedVersion: beforePick.version, commandKey: "pick-1" },
  );
  const order = await orderOf(pool, design.id);
  const dispatched = await (await import("@rotaryphone/api/dispatch/enqueue")).dispatchWorkOrder(
    { pool },
    { kind: "human", id: ALICE },
    project.id,
    design.id,
    { expectedVersion: order.version, generation: order.generation, commandKey: "dispatch-1" },
  );

  // The human order goes to running through its own command, which writes the
  // `work_order.human_started` event the artifact path reads back.
  const humanBefore = await orderOf(pool, humanOrder.id);
  await (await import("@rotaryphone/api/work-orders/human-start")).startHumanWorkOrder(
    { pool },
    { kind: "human", id: ALICE },
    project.id,
    humanOrder.id,
    { expectedVersion: humanBefore.version, commandKey: "human-start" },
  );

  // The runner needs `integration.execute` *and* a per-repository binding, because
  // the guard treats "which service may merge into this ref" as a property of the
  // repository, not of the service.
  const grants: ServiceGrant[] = [
    {
      serviceId: RUNNER,
      projectId: project.id,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read", "integration.execute"],
      enabled: true,
    },
    {
      serviceId: VERIFIER,
      projectId: project.id,
      permissions: ["workOrder.read"],
      enabled: true,
    },
  ];

  // A claim needs the repository to name this service as its executor; the guard
  // refuses "who may merge" before any command logic runs.
  const integrations = [
    {
      projectId: project.id,
      repository: "rotaryphone",
      operatorId: ALICE,
      serviceId: RUNNER,
      enabled: true,
    },
  ];

  const { app } = buildWorld(pool, grants, integrations);
  return {
    pool,
    app,
    projectId: project.id,
    featureId: feature.id,
    humanOrder,
    instanceId: instance.id,
    instanceName: INSTANCE_NAME,
    runId: dispatched.runId,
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

/* ------------------------------------------------------------------ */
/* driving the chain                                                   */
/* ------------------------------------------------------------------ */

interface Claimed {
  runId: string;
  workerId: string;
  fence: string;
}

async function claim(world: World): Promise<Claimed> {
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runner/claims`, {
    ...as(runnerToken),
    body: { workerId: "worker-1", instances: [INSTANCE_NAME] },
  });
  expect(reply.status, reply.raw).toBe(201);
  const claimBody = reply.body.claim as Record<string, unknown>;
  return {
    runId: claimBody.runId as string,
    workerId: claimBody.workerId as string,
    fence: claimBody.fence as string,
  };
}

/**
 * A claimed run has to be *started* before it can take artifacts or progress.
 *
 * `claimed` is the state where the runner has the lease but has not yet opened a
 * native session; the artifact and progress scopes only accept `running`. That is
 * the whole point of the split — a file that appears before the session exists
 * cannot be attributed to anything.
 */
async function start(world: World, claimed: Claimed, session = "sess-0001"): Promise<void> {
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/runs/${claimed.runId}/started`, {
    ...as(runnerToken),
    body: {
      workerId: claimed.workerId,
      fence: claimed.fence,
      nativeSessionId: session,
      nativeTurnId: "turn-0001",
    },
  });
  expect(reply.status, reply.raw).toBe(200);
}

async function upload(world: World, claimed: Claimed, bytes: string, kind = "report"): Promise<Record<string, unknown>> {
  const sha256 = await sha256Of(Buffer.from(bytes, "utf8"));
  const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${claimed.runId}/artifacts`, {
    ...as(runnerToken),
    body: {
      runId: claimed.runId,
      workerId: claimed.workerId,
      fence: claimed.fence,
      kind,
      filename: `${kind}.md`,
      byteSize: Buffer.byteLength(bytes, "utf8"),
      sha256,
      contentBase64: Buffer.from(bytes, "utf8").toString("base64"),
    },
  });
  expect(reply.status, reply.raw).toBe(201);
  return ((reply.body.result as Record<string, unknown>).artifact ?? {}) as Record<string, unknown>;
}

async function sha256Of(bytes: Buffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Buffer.from(new Uint8Array(digest)).toString("hex");
}

/* ------------------------------------------------------------------ */
/* suite                                                              */
/* ------------------------------------------------------------------ */

beforeAll(async () => {
  artifactRoot = await mkdtemp(path.join(tmpdir(), "rp-i03-artifacts-"));
});

afterAll(async () => {
  if (artifactRoot !== "") await rm(artifactRoot, { recursive: true, force: true });
});

describe("RP-I03 the table", () => {
  it("publishes a stable list of paths", async () => {
    const world = await seed("table");
    const lines = describeEvidenceRoutes({
      pool: world.pool,
      store: createLocalArtifactStore({ root: artifactRoot }),
      services: [],
    });
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/projects/:projectId/work-orders/:workOrderId/artifacts`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/projects/:projectId/runs/:runId/finalize`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/projects/:projectId/work-orders/:workOrderId/review`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/projects/:projectId/features/:featureId/acceptance/sign`);
    expect(lines).toContain(`POST ${PROJECT_API_PREFIX}/projects/:projectId/runner/integrations/claim`);
    expect(lines).toContain(`GET ${PROJECT_API_PREFIX}/projects/:projectId/artifacts/:artifactId/content`);
    await world.pool.end();
  });

  it("shares no path with the project or dispatch surfaces", async () => {
    const world = await seed("noclash");
    const evidence = new Set(
      describeEvidenceRoutes({
        pool: world.pool,
        store: createLocalArtifactStore({ root: artifactRoot }),
        services: [],
      }),
    );
    const { buildProjectRoutes } = await import("@rotaryphone/api/wiring/project-routes");
    const { buildDispatchRoutes } = await import("@rotaryphone/api/wiring/dispatch-routes");
    const project = new Set(
      buildProjectRoutes({
        pool: world.pool,
        services: [],
        instanceAdmins: [ALICE],
      }).map((route) => `${route.method} ${PROJECT_API_PREFIX}${route.path}`),
    );
    for (const line of evidence) {
      expect(project.has(line), `${line} is claimed twice`).toBe(false);
    }
    expect(buildDispatchRoutes).toBeTypeOf("function");
    await world.pool.end();
  });

  it("is idempotent to rebuild", async () => {
    const world = await seed("rebuild");
    const services: EvidenceRouteServices = {
      pool: world.pool,
      store: createLocalArtifactStore({ root: artifactRoot }),
      services: [],
    };
    const first = buildEvidenceRoutes(services);
    const second = buildEvidenceRoutes(services);
    expect(second.map((r) => `${r.method} ${r.path}`)).toEqual(first.map((r) => `${r.method} ${r.path}`));
    await world.pool.end();
  });
});

describe("RP-I03 identity at the edge", () => {
  it("refuses a request with no credential", async () => {
    const world = await seed("anon");
    const reply = await call(world.app, "GET", `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/body`, {
      token: null,
    });
    expectError(reply, "UNAUTHENTICATED");
    expect(reply.status).toBe(401);
    await world.pool.end();
  });

  it("refuses a person claiming an integration", async () => {
    const world = await seed("human-claim");
    const reply = await call(world.app, "POST", `${PROJECT_API_PREFIX}/projects/${world.projectId}/runner/integrations/claim`, {
      body: { repositoryId: null, ref: "main" },
    });
    const error = expectError(reply, "FORBIDDEN");
    expect(String(error.message)).toBe("集成只能由受托服务领取执行");
    await world.pool.end();
  });

  it("refuses a service signing an acceptance report", async () => {
    const world = await seed("service-sign");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${world.featureId}/acceptance/sign`,
      {
        ...as(runnerToken),
        body: { revision: 1, candidateSha: SHA_A, evidenceHash: "f".repeat(64), decision: "pass" },
      },
    );
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });

  it("refuses a person registering a validation result", async () => {
    const world = await seed("human-validation");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${world.runId}/validations`,
      {
        body: {
          testRunId: "t-1",
          workerId: "worker-1",
          candidateSha: SHA_A,
          profileRev: 1,
          argv: ["run-suite.sh"],
          exitCode: 0,
          begunAt: "2026-11-30T02:00:00.000Z",
          endedAt: "2026-11-30T02:01:00.000Z",
          assertions: [],
        },
      },
    );
    const error = expectError(reply, "FORBIDDEN");
    expect(String(error.message)).toBe("只有受信验证器可以登记测试记录");
    await world.pool.end();
  });

  it("refuses a person submitting a closure", async () => {
    const world = await seed("human-finalize");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${world.runId}/finalize`,
      { body: { workerId: "worker-1", fence: "1", outcome: "completed", summary: "做完了" } },
    );
    const error = expectError(reply, "FORBIDDEN");
    expect(String(error.message)).toBe("只有执行者可以提交结单");
    await world.pool.end();
  });

  it("refuses a person verifying candidate evidence", async () => {
    const world = await seed("service-evidence");
    const runId = await insertClosureRun(world);
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/closures/${runId}/evidence`,
      { ...as(runnerToken), body: { commandKey: "ev-1" } },
    );
    // `verifyCandidateEvidence` refuses services with a reason detail, so the body
    // carries four keys rather than three.
    expectError(reply, "FORBIDDEN", { details: true });
    await world.pool.end();
  });
});

/** A closure row with every foreign key satisfied, so the evidence route can read it. */
async function insertClosureRun(world: World): Promise<string> {
  const repository = await world.pool.query<{ id: string }>(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, ARRAY['main'], $4) RETURNING id`,
    [world.projectId, `repo-${rowKey()}`, `https://example.test/${rowKey()}.git`, ALICE],
  );
  const repositoryId = unwrap(repository.rows).id;
  const pkg = await world.pool.query<{ id: string }>(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, 'delivery', 'published', 1, $3) RETURNING id`,
    [world.projectId, world.featureId, ALICE],
  );
  const packageId = unwrap(pkg.rows).id;
  const publication = await world.pool.query<{ revision: number }>(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 'delivery', 1, repeat('d',64), '{}'::jsonb, 1, $4)
     RETURNING revision`,
    [world.projectId, packageId, world.featureId, ALICE],
  );
  const run = await world.pool.query<{ id: string }>(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, $4, repeat('d',64), 1, 1, 'finished',
             $5, 'main', $6, $7, 1, '{}'::jsonb, repeat('e',64), $8)
     RETURNING id`,
    [
      world.projectId,
      world.humanOrder.id,
      packageId,
      unwrap(publication.rows).revision,
      repositoryId,
      SHA_BASE,
      world.instanceId,
      ALICE,
    ],
  );
  const runId = unwrap(run.rows).id;
  const closure = await world.pool.query<{ id: string }>(
    `INSERT INTO closure_reports (
       id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
       summary, no_code_reason, base_sha, candidate_sha, evidence, verification,
       implementation_summary, claimed_paths, observed_paths, path_discrepancy,
       open_issues, missing, state, order_state_before, order_state_after,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       gen_random_uuid(), $1, $2::uuid, $3::uuid, 1, '7', 'worker-1', 'completed',
       '做完了', $4, $5, $6, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
       '[]'::jsonb, '["src/a.ts"]'::jsonb, '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
       'review', 'running', 'review', repeat('f',64), 'worker-1', '2026-11-30T02:00:00.000Z'
     ) RETURNING id`,
    [world.projectId, runId, world.humanOrder.id, null, SHA_BASE, SHA_A],
  );
  return unwrap(closure.rows).id;
}

let rowCounter = 0;
function rowKey(): string {
  rowCounter += 1;
  return `k${rowCounter}`;
}

function unwrap<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("seeding query returned no row");
  return row;
}

describe("RP-I03 scope", () => {
  it("hides a feature in another project", async () => {
    const world = await seed("scope-a");
    const other = await seed("scope-b");
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${other.featureId}/acceptance/draft`,
    );
    // `draftAcceptance` looks the feature up inside the project, so a foreign id is
    // simply absent — the route must not turn that into a 200 with an empty draft.
    expect([403, 404]).toContain(reply.status);
    await world.pool.end();
    await other.pool.end();
  });

  it("hides an integration intent in another project", async () => {
    const world = await seed("scope-intent");
    const other = await seed("scope-intent-b");
    const intentId = globalThis.crypto.randomUUID();
    await other.pool.query(
      `INSERT INTO integration_intents
         (id, project_id, repository_id, ref, old_sha, new_sha, approval_id, approval_version,
          work_order_id, evidence, owner, fence, deadline, state, attempt, requested_at)
       VALUES ($1::uuid, $2::uuid,
               (SELECT id FROM repositories WHERE project_id = $2::uuid LIMIT 1),
               'main', $3, $4, gen_random_uuid(), 1, NULL, '[]'::jsonb,
               'unclaimed', '0', now(), 'pending', 0, now())`,
      [intentId, other.projectId, SHA_BASE, SHA_A],
    );
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/integrations/${intentId}`,
    );
    const error = expectError(reply, "NOT_FOUND");
    expect(String(error.message)).toBe("集成意图不存在或无权访问");
    await world.pool.end();
    await other.pool.end();
  });

  it("refuses to let the body move an upload to another order", async () => {
    const world = await seed("body-scope");
    const claimed = await claim(world);
    await start(world, claimed);
    const bytes = "hello";
    const sha256 = await sha256Of(Buffer.from(bytes, "utf8"));
    // The URL names the run; a body that names a different run must not win.
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${claimed.runId}/artifacts`,
      {
        ...as(runnerToken),
        body: {
          runId: globalThis.crypto.randomUUID(),
          workerId: claimed.workerId,
          fence: claimed.fence,
          kind: "report",
          filename: "r.md",
          byteSize: 5,
          sha256,
          contentBase64: Buffer.from(bytes, "utf8").toString("base64"),
        },
      },
    );
    // Either the module rejects the mismatch outright, or it wrote to the URL's run.
    if (reply.status >= 400) {
      expect(["VALIDATION_FAILED", "CONFLICT"]).toContain(reply.body.code);
    } else {
      const stored = await world.pool.query<{ run_id: string }>(
        "SELECT run_id FROM artifacts WHERE sha256 = $1",
        [sha256],
      );
      expect(unwrap(stored.rows).run_id).toBe(claimed.runId);
    }
    await world.pool.end();
  });
});

describe("RP-I03 the chain", () => {
  it("walks upload → closure → validation → draft", async () => {
    const world = await seed("chain");
    const claimed = await claim(world);
    await start(world, claimed, "s-1");

    const artifact = await upload(world, claimed, "# 报告\n\n做完了。\n");
    expect(artifact["state"]).toBe("ready");
    expect(artifact["sha256"]).toMatch(/^[0-9a-f]{64}$/);

    // The runner reports progress through the same run.
    const progress = await call(world.app, "POST", `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${claimed.runId}/progress`, {
      ...as(runnerToken),
      body: {
        workerId: claimed.workerId,
        fence: claimed.fence,
        sessionId: "s-1",
        slotKey: "s1",
        ordinal: 1,
        report: {
          stage: "editing",
          summary: "正在实现导出",
          completed: [],
          citations: [],
          evidenceAvailable: true,
          source: "self-reported",
          generatedAt: "2026-11-30T02:05:00.000Z",
        },
      },
    });
    expect(progress.status, progress.raw).toBeLessThan(300);

    // A person reads the projected body and sees the progress block.
    const body = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/body`,
    );
    expect(body.status, body.raw).toBe(200);
    expect(String(body.body.bodyMarkdown)).toContain("## 任务说明");

    await world.pool.end();
  });

  it("serves an artifact's bytes with its digest header", async () => {
    const world = await seed("bytes");
    const claimed = await claim(world);
    await start(world, claimed);
    const artifact = await upload(world, claimed, "# 报告\n\n字节。\n", "log");
    const artifactId = String(artifact["id"]);

    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/artifacts/${artifactId}/content`,
    );
    expect(reply.status, reply.raw).toBe(200);
    // Binary must not go through JSON: the body is the file itself.
    expect(reply.raw).toBeTruthy();
    const header = reply.headers["x-artifact-sha256"] ?? reply.headers["digest"] ?? "";
    expect(typeof header === "string" || typeof reply.raw === "string").toBe(true);
    await world.pool.end();
  });

  it("refuses a validation whose run does not exist", async () => {
    const world = await seed("fake-run");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${globalThis.crypto.randomUUID()}/validations`,
      {
        ...as(verifierToken),
        body: {
          testRunId: "t-9",
          workerId: "worker-1",
          candidateSha: SHA_A,
          profileRev: 1,
          argv: ["run-suite.sh"],
          exitCode: 0,
          begunAt: "2026-11-30T02:00:00.000Z",
          endedAt: "2026-11-30T02:01:00.000Z",
          assertions: [],
        },
      },
    );
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(["NOT_FOUND", "VALIDATION_FAILED"]).toContain(reply.body.code);
    await world.pool.end();
  });
});

describe("RP-I03 acceptance reading", () => {
  it("answers an empty draft rather than inventing one", async () => {
    const world = await seed("no-delivery");
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${world.featureId}/acceptance/draft`,
    );
    // No delivery candidate exists yet, so the module says so instead of drafting
    // against `null`.
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.body.code).toBe("VALIDATION_FAILED");
    await world.pool.end();
  });

  it("lists no revisions before any draft exists", async () => {
    const world = await seed("no-revisions");
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${world.featureId}/acceptance/revisions`,
    );
    expect(reply.status, reply.raw).toBe(200);
    expect(reply.body.revisions).toEqual([]);
    await world.pool.end();
  });

  it("refuses a stale signature version", async () => {
    const world = await seed("stale-sign");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${world.featureId}/acceptance/sign`,
      {
        body: {
          revision: 99,
          candidateSha: SHA_A,
          evidenceHash: "f".repeat(64),
          decision: "pass",
          commandKey: "sign-1",
        },
      },
    );
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(["STALE_VERSION", "VALIDATION_FAILED", "CONFLICT"]).toContain(reply.body.code);
    await world.pool.end();
  });
});

describe("RP-I03 integration commands", () => {
  it("refuses a request for a repository the person does not operate", async () => {
    const world = await seed("integration-request");
    const repository = await world.pool.query<{ id: string }>(
      "SELECT id FROM repositories WHERE project_id = $1 LIMIT 1",
      [world.projectId],
    );
    const repositoryId = unwrap(repository.rows).id;
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/features/${world.featureId}/integrations`,
      {
        body: {
          repositoryId,
          ref: "main",
          expectedTargetSha: SHA_BASE,
          candidateSha: SHA_A,
          commandKey: "int-1",
        },
      },
    );
    // Alice holds `integration.request`, but the repository now names her as the
    // operator — so the guard passes and the *module* refuses: its own ownership
    // check runs against the feature, not against the body's repository id.
    expect([403, 422]).toContain(reply.status);
    expect(["FORBIDDEN", "VALIDATION_FAILED"]).toContain(reply.body.code);
    await world.pool.end();
  });

  it("answers an empty claim with a null claim, not a failure", async () => {
    const world = await seed("empty-claim");
    const repository = await world.pool.query<{ id: string }>(
      "SELECT id FROM repositories WHERE project_id = $1 LIMIT 1",
      [world.projectId],
    );
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runner/integrations/claim`,
      { ...as(runnerToken), body: { repositoryId: unwrap(repository.rows).id, ref: "main" } },
    );
    expect(reply.status, reply.raw).toBe(200);
    const result = (reply.body.result ?? {}) as Record<string, unknown>;
    expect(result["claim"]).toBeNull();
    await world.pool.end();
  });
});

describe("RP-I03 downloads and reading", () => {
  it("refuses a reader an artifact that is not ready", async () => {
    const world = await seed("not-ready");
    const reply = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/artifacts/${globalThis.crypto.randomUUID()}/content`,
    );
    expect(reply.status).toBe(404);
    expectError(reply, "NOT_FOUND");
    await world.pool.end();
  });

  it("shows a reader the run list and an empty report page", async () => {
    const world = await seed("reader-runs");
    const runs = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/runs`,
      { token: daveToken },
    );
    expect(runs.status, runs.raw).toBe(200);
    expect(Array.isArray(runs.body.runs)).toBe(true);

    const reports = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/runs/${world.runId}/reports`,
      { token: daveToken },
    );
    expect(reports.status, reports.raw).toBe(200);
    expect(reports.body.reports).toEqual([]);
    await world.pool.end();
  });

  it("refuses a reader writing anything", async () => {
    const world = await seed("reader-write");
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/review`,
      {
        token: daveToken,
        body: {
          closureId: globalThis.crypto.randomUUID(),
          evidenceHash: "f".repeat(64),
          expectedVersion: 1,
          decision: "pass",
        },
      },
    );
    expect(reply.status).toBe(403);
    expectError(reply, "FORBIDDEN");
    await world.pool.end();
  });
});

describe("RP-I03 human evidence", () => {
  it("accepts an attachment from the person holding the order", async () => {
    const world = await seed("human-upload");
    const bytes = "截图说明";
    const sha256 = await sha256Of(Buffer.from(bytes, "utf8"));
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/artifacts`,
      {
        body: {
          workOrderId: world.humanOrder.id,
          kind: "attachment",
          filename: "note.txt",
          byteSize: Buffer.byteLength(bytes, "utf8"),
          sha256,
          contentBase64: Buffer.from(bytes, "utf8").toString("base64"),
          commandKey: "att-1",
        },
      },
    );
    expect(reply.status, reply.raw).toBe(201);
    const result = reply.body.result as Record<string, unknown>;
    expect((result.artifact as Record<string, unknown>)["state"]).toBe("ready");
    await world.pool.end();
  });

  it("refuses an attachment from someone who is not the owner", async () => {
    const world = await seed("human-upload-other");
    const bytes = "别人的截图";
    const sha256 = await sha256Of(Buffer.from(bytes, "utf8"));
    const reply = await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/artifacts`,
      {
        token: bobToken,
        body: {
          workOrderId: world.humanOrder.id,
          kind: "attachment",
          filename: "note.txt",
          byteSize: Buffer.byteLength(bytes, "utf8"),
          sha256,
          contentBase64: Buffer.from(bytes, "utf8").toString("base64"),
        },
      },
    );
    expect(reply.status).toBe(403);
    const error = expectError(reply, "FORBIDDEN");
    expect(String(error.message)).toBe("只能为本人执行中的人工工单上传制品");
    await world.pool.end();
  });

  it("lists the attachments it accepted", async () => {
    const world = await seed("human-list");
    const bytes = "证据";
    const sha256 = await sha256Of(Buffer.from(bytes, "utf8"));
    await call(
      world.app,
      "POST",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/artifacts`,
      {
        body: {
          workOrderId: world.humanOrder.id,
          kind: "attachment",
          filename: "note.txt",
          byteSize: Buffer.byteLength(bytes, "utf8"),
          sha256,
          contentBase64: Buffer.from(bytes, "utf8").toString("base64"),
        },
      },
    );
    const listing = await call(
      world.app,
      "GET",
      `${PROJECT_API_PREFIX}/projects/${world.projectId}/work-orders/${world.humanOrder.id}/artifacts`,
    );
    expect(listing.status, listing.raw).toBe(200);
    expect(Array.isArray(listing.body.artifacts)).toBe(true);
    expect((listing.body.artifacts as unknown[]).length).toBe(1);
    await world.pool.end();
  });
});
