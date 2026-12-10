import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage, type TaskPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { freezePackageRevision } from "@rotaryphone/api/packages/freeze";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  updateInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { patchScheduleInputs } from "@rotaryphone/api/scheduling/inputs";
import { replaceDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import { capabilities } from "@rotaryphone/contracts";
import {
  DEFAULT_DISPATCH_PAGE_SIZE,
  DISPATCH_BLOCKER_CODES,
  DISPATCH_VIEW_PERMISSION,
  MAX_DISPATCH_PAGE_SIZE,
  listPublishedPackages,
  readDispatchRevision,
  type DispatchViewDeps,
} from "@rotaryphone/api/packages/dispatch-view";

/**
 * The dispatch view is what a coordinator reads before it starts a run, so it has
 * to answer three questions with facts rather than prose:
 *
 *  - is this revision visible to *this* caller at all;
 *  - for each order, why can it not start (a closed, machine-readable code);
 *  - and does the answer leak anything it should not (credentials, or the
 *    authorization history behind a freeze).
 *
 * Every one of those is a database fact — health rows, freeze rows, dependency
 * edges, baselines — so the suite runs against real PostgreSQL rather than a
 * stub. The acceptance criteria this pins down: an unauthorized caller sees
 * nothing, blocked orders come back with an actionable reason, and a freeze is
 * visible only as "no new dispatch", never with its reason or author.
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
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["040-schedule-calendars", "040-schedule-calendars.sql"],
  ["041-schedule-inputs", "041-schedule-inputs.sql"],
  ["044-package-freezes", "044-package-freezes.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W08 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w08_${process.pid}_${schemaCounter++}`;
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
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const erin: Principal = { kind: "human", id: "erin@example.test" };
/** Baselines are recorded by the repository sync identity, never by a person. */
const sync: Principal = { kind: "coordinator", id: "sync@example.test" };

/** Monday 09:00 in Shanghai — the "now" every date rule is judged against. */
const NOW = new Date("2026-11-30T01:00:00.000Z");

const ADMINS = [alice.id];

const FULL_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

function instanceConfig(overrides: Partial<HarnessInstanceConfig> = {}): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 2,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    ...overrides,
  };
}

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  dev1: WorkOrder;
  dev2: WorkOrder;
  pkg: TaskPackage;
  sha256: string;
  codex: HarnessInstanceView;
  repositoryId: string;
  baselineSha: string;
}

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });
  // A second project only exists so "another project's package" is a real id.
  await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool });

  const make = async (type: string, criteria: string[], key: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title: `${type} ${key}`,
      goal: `${type} 目标`,
      scope: `${type} 范围`,
      deliverables: [`${type} 交付物`],
      criteria,
      featureId: feature.id,
      commandKey: key,
    });

  const design = await make("design", ["设计标准"], "design-1");
  const dev1 = await make("development", ["AC-01 通过"], "dev-1");
  const dev2 = await make("development", ["AC-02 通过"], "dev-2");

  await approveDocument(pool, project.id, feature.id, "requirement", "req-1");
  await approveDocument(pool, project.id, feature.id, "plan", "plan-1");

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "b".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01", "AC-02"],
    auxiliaryCommands: [],
  });

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/rotary/rotaryphone.git",
    allowedRefs: ["main"],
  });
  const observed = await registerBaseline({ pool, now: () => NOW ,
      services: [{ serviceId: sync.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, sync, project.id, repository.id, {
    ref: "main",
    sha: "c".repeat(40),
  });

  const deps = { pool, admins: ADMINS };
  const codex = await registerInstance(deps, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig(),
    capabilities: FULL_CAPABILITIES,
  });
  await recordHealth(deps, codex.id, { status: "ready" });

  // Selection happens while the order is still a draft; publishing is what
  // freezes the text and moves it to `ready`.
  await selectHarness(deps, alice, project.id, dev1.id, {
    instanceId: codex.id,
    expectedVersion: 1,
    commandKey: "k-select",
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [dev1.id, dev2.id],
    commandKey: "pkg-delivery",
  });
  const published = await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });
  const settled = await getPackage({ pool }, alice, project.id, pkg.id);

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    dev1,
    dev2,
    pkg: settled,
    sha256: published.sha256,
    codex,
    repositoryId: repository.id,
    baselineSha: observed.baseline.sha,
  };
}

async function approveDocument(
  pool: Pool,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan" | "acceptance_report",
  key: string,
): Promise<void> {
  const document = await createDocument({ pool }, bob, projectId, {
    scope: "feature",
    kind,
    featureId,
    title: `${kind} 文档`,
    body: `# ${kind}\n\n内容 ${key}。\n`,
    commandKey: `doc-${key}`,
  });
  await reviewRevision({ pool }, bob, projectId, document.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: `submit-${key}`,
  });
  const state = await reviewRevision({ pool }, alice, projectId, document.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: `approve-${key}`,
  });
  expect(state.approvedSha).not.toBeNull();
}

/** Adds one more published package so paging has something to page over. */
async function addPublishedPlanningPackage(pool: Pool, projectId: string): Promise<TaskPackage> {
  const feature = await createFeature({ pool }, alice, projectId, {
    title: "功能 B",
    ownerId: alice.id,
    summary: "",
  });
  await approveDocument(pool, projectId, feature.id, "requirement", "req-b");
  const order = await createWorkOrder({ pool }, alice, projectId, {
    type: "design",
    title: "design b",
    goal: "b 目标",
    scope: "b 范围",
    deliverables: ["b 交付物"],
    criteria: ["b 标准"],
    featureId: feature.id,
    commandKey: "design-b",
  });
  const pkg = await createPackage({ pool }, alice, projectId, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [order.id],
    commandKey: "pkg-b",
  });
  await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-b" });
  return getPackage({ pool }, alice, projectId, pkg.id);
}

function deps(pool: Pool, overrides: Partial<DispatchViewDeps> = {}): DispatchViewDeps {
  return { pool, now: () => NOW, ...overrides };
}

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    const apiError = error as ApiError;
    expect(apiError.code).toBe(code);
    return apiError;
  }
  throw new Error("unreachable");
}

async function setOrderState(pool: Pool, workOrderId: string, state: string): Promise<void> {
  await pool.query("UPDATE work_orders SET state = $2 WHERE id = $1", [workOrderId, state]);
}

async function bumpGeneration(pool: Pool, workOrderId: string): Promise<void> {
  await pool.query("UPDATE work_orders SET generation = generation + 1 WHERE id = $1", [workOrderId]);
}

function codesOf(order: { blockers: readonly { code: string }[] }): string[] {
  return order.blockers.map((blocker) => blocker.code).sort();
}

describe("RP-W08 vocabulary", () => {
  it("reads published packages under the read permission, not the write one", () => {
    // A coordinator reads; it never authors. Giving the view a write permission
    // would make "can I see what to run" and "may I change it" one question.
    expect(DISPATCH_VIEW_PERMISSION).toBe("package.read");
  });

  it("closes the blocker list so a coordinator can branch on it", () => {
    expect(DISPATCH_BLOCKER_CODES).toEqual([
      "noHarness",
      "harnessDisabled",
      "harnessUnhealthy",
      "noBaseline",
      "dependencyUnmet",
      "notBefore",
      "frozen",
      "alreadyInFlight",
      "orderClosed",
      "orderNotReady",
      "staleText",
      "packageSuperseded",
    ]);
    // No duplicates: a code is an identity, not a label.
    expect(new Set(DISPATCH_BLOCKER_CODES).size).toBe(DISPATCH_BLOCKER_CODES.length);
  });

  it("bounds the page size", () => {
    expect(DEFAULT_DISPATCH_PAGE_SIZE).toBe(20);
    expect(MAX_DISPATCH_PAGE_SIZE).toBe(100);
  });
});

describe("RP-W08 the dispatchable revision", () => {
  it("returns the order fields a coordinator needs to start a run", async () => {
    const { pool, projectId, pkg, sha256, dev1 } = await seed();

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(view.packageId).toBe(pkg.id);
    expect(view.revision).toBe(1);
    expect(view.sha256).toBe(sha256);
    expect(view.kind).toBe("delivery");
    expect(view.policyVersion).toBe(1);
    expect(view.orders).toHaveLength(2);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);
    expect(order).toBeDefined();
    expect(order?.key).toBe("WO-002");
    expect(order?.goal).toBe("development 目标");
    expect(order?.deliverables).toEqual(["development 交付物"]);
    expect(order?.criteria).toEqual(["AC-01 通过"]);
    // The version a `dispatch` command must echo back, and the generation the
    // package froze. Both are on the wire because the caller must send one and
    // check the other.
    // 1 -> 2 when the instance was selected, 2 -> 3 when the package published
    // it; the coordinator must echo the number it read, not the one it assumed.
    expect(order?.version).toBe(3);
    expect(order?.generation).toBe(1);
    expect(order?.state).toBe("ready");
    expect(order?.publishedRevision).toBe(1);
    await pool.end();
  });

  it("names the dispatchable orders and the blocked ones separately", async () => {
    const { pool, projectId, pkg, dev1, dev2 } = await seed();

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    // dev1 has a healthy instance; dev2 was never assigned one.
    expect(view.dispatchableIds).toEqual([dev1.id]);
    expect(view.blockedIds).toEqual([dev2.id]);
    expect(codesOf(view.orders.find((item) => item.workOrderId === dev2.id)!)).toEqual(["noHarness"]);
    await pool.end();
  });

  it("carries the selected instance identity but never its configuration", async () => {
    const { pool, projectId, pkg, dev1, codex } = await seed();

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(order?.harness).toEqual({
      instanceId: codex.id,
      instanceName: "codex-primary",
      kind: "codex",
      configVersion: 1,
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    });

    // A coordinator copies *which* instance, never how to reach it. Anything
    // here that looked like a path, an env name or a credential handle would be
    // a secret channel to the runner.
    const wire = JSON.stringify(view);
    expect(wire).not.toContain("/opt/codex");
    expect(wire).not.toContain("CODEX_HOME");
    expect(wire).not.toContain("envRefs");
    expect(wire).not.toContain("credentialRef");
    expect(wire).not.toContain("executable");
    await pool.end();
  });

  it("offers the project baselines so a run can be pinned to a commit", async () => {
    const { pool, projectId, pkg, repositoryId, baselineSha } = await seed();

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(view.baselines).toHaveLength(1);
    expect(view.baselines[0]).toMatchObject({
      repositoryId,
      repositoryName: "rotaryphone",
      ref: "main",
      sha: baselineSha,
    });
    await pool.end();
  });

  it("lets a reader see the package but not a stranger from another project", async () => {
    const { pool, projectId, pkg } = await seed();

    // `dave` is a viewer: reading is exactly what a viewer may do.
    const asViewer = await readDispatchRevision(deps(pool), dave, projectId, pkg.id, 1);
    expect(asViewer.packageId).toBe(pkg.id);

    // `erin` owns another project; the id must be indistinguishable from absent.
    const error = await expectApiError(
      readDispatchRevision(deps(pool), erin, projectId, pkg.id, 1),
      "NOT_FOUND",
    );
    expect(error.details).toBeUndefined();
    await pool.end();
  });

  it("refuses a revision that was never published", async () => {
    const { pool, projectId, pkg } = await seed();

    const error = await expectApiError(
      readDispatchRevision(deps(pool), alice, projectId, pkg.id, 9),
      "NOT_FOUND",
    );
    expect(error.message).toContain("第 9 版");
    await pool.end();
  });

  it("refuses a malformed revision number instead of coercing it", async () => {
    const { pool, projectId, pkg } = await seed();

    await expectApiError(readDispatchRevision(deps(pool), alice, projectId, pkg.id, 0), "VALIDATION_FAILED");
    await expectApiError(
      readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1.5),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });
});

describe("RP-W08 actionable blockers", () => {
  it("explains a missing instance as noHarness", async () => {
    const { pool, projectId, pkg, dev2 } = await seed();

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev2.id);

    expect(order?.harness).toBeNull();
    expect(order?.blockers).toHaveLength(1);
    expect(order?.blockers[0]).toMatchObject({ code: "noHarness", detail: { workOrderId: dev2.id } });
    expect(order?.blockers[0]?.message).toContain("执行实例");
    await pool.end();
  });

  it("distinguishes a disabled instance from a healthy one", async () => {
    const { pool, projectId, pkg, dev1, codex } = await seed();

    await updateInstance({ pool, admins: ADMINS }, alice, codex.id, {
      expectedRevision: codex.revision,
      enabled: false,
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(codesOf(order!)).toEqual(["harnessDisabled"]);
    expect(view.dispatchableIds).toEqual([]);
    await pool.end();
  });

  it("distinguishes an unhealthy instance and carries its reason code", async () => {
    const { pool, projectId, pkg, dev1, codex } = await seed();

    await recordHealth({ pool, admins: ADMINS }, codex.id, {
      status: "unavailable",
      reasonCode: "AUTH_MISSING",
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const blocker = view.orders.find((item) => item.workOrderId === dev1.id)?.blockers[0];

    expect(blocker?.code).toBe("harnessUnhealthy");
    expect(blocker?.detail).toMatchObject({ status: "unavailable", reasonCode: "AUTH_MISSING" });
    expect(blocker?.message).toContain("AUTH_MISSING");
    await pool.end();
  });

  it("blocks every order when the project has no baseline", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await pool.query("DELETE FROM repository_baseline_heads");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(view.baselines).toEqual([]);
    expect(codesOf(order!)).toEqual(["noBaseline"]);
    expect(view.dispatchableIds).toEqual([]);
    await pool.end();
  });

  it("blocks on unfinished prerequisites and names them", async () => {
    const { pool, projectId, pkg, dev1, dev2 } = await seed();
    await replaceDependencies({ pool }, alice, projectId, dev1.id, {
      dependencies: [{ dependsOnId: dev2.id }],
      commandKey: "dep-1",
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(codesOf(order!)).toEqual(["dependencyUnmet"]);
    expect(order?.dependencies).toEqual([
      {
        workOrderId: dev2.id,
        key: "WO-003",
        title: "development dev-2",
        state: "ready",
        satisfied: false,
        requiredArtifacts: [],
      },
    ]);
    await pool.end();
  });

  it("clears the dependency blocker once the prerequisite is done", async () => {
    const { pool, projectId, pkg, dev1, dev2 } = await seed();
    await replaceDependencies({ pool }, alice, projectId, dev1.id, {
      dependencies: [{ dependsOnId: dev2.id }],
      commandKey: "dep-1",
    });
    await setOrderState(pool, dev2.id, "done");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(codesOf(order!)).toEqual([]);
    expect(order?.dependencies[0]?.satisfied).toBe(true);
    expect(view.dispatchableIds).toEqual([dev1.id]);
    await pool.end();
  });

  it("blocks an order whose notBefore has not arrived yet", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await patchScheduleInputs({ pool, now: () => NOW }, alice, projectId, {
      expectedVersion: 0,
      dateOverrides: { [dev1.id]: { notBefore: "2026-12-05T00:00:00.000Z" } },
      commandKey: "sched-1",
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(codesOf(order!)).toEqual(["notBefore"]);
    expect(order?.notBefore).toBe("2026-12-05T00:00:00.000Z");
    await pool.end();
  });

  it("blocks an order that already has a run in flight", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await setOrderState(pool, dev1.id, "running");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(codesOf(view.orders.find((item) => item.workOrderId === dev1.id)!)).toEqual([
      "alreadyInFlight",
    ]);
    await pool.end();
  });

  it("blocks an order that has already finished", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await setOrderState(pool, dev1.id, "done");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(codesOf(view.orders.find((item) => item.workOrderId === dev1.id)!)).toEqual(["orderClosed"]);
    await pool.end();
  });

  it("reports an unstartable state as orderNotReady rather than as a closed one", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await setOrderState(pool, dev1.id, "blocked");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(codesOf(view.orders.find((item) => item.workOrderId === dev1.id)!)).toEqual(["orderNotReady"]);
    await pool.end();
  });

  it("catches text that was re-published under the frozen package", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await bumpGeneration(pool, dev1.id);

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    expect(codesOf(order!)).toEqual(["staleText"]);
    expect(order?.blockers[0]?.detail).toMatchObject({ generation: 2, frozenGeneration: 1 });
    await pool.end();
  });

  it("collects every blocker instead of stopping at the first", async () => {
    const { pool, projectId, pkg, dev1, dev2 } = await seed();
    await pool.query("DELETE FROM repository_baseline_heads");
    await replaceDependencies({ pool }, alice, projectId, dev1.id, {
      dependencies: [{ dependsOnId: dev2.id }],
      commandKey: "dep-1",
    });
    await setOrderState(pool, dev1.id, "blocked");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    // A coordinator that only saw the first reason would fix one thing, retry,
    // and hit the next; a complete list lets it decide whether to wait at all.
    expect(codesOf(view.orders.find((item) => item.workOrderId === dev1.id)!)).toEqual([
      "dependencyUnmet",
      "noBaseline",
      "orderNotReady",
    ]);
    await pool.end();
  });
});

describe("RP-W08 a freeze stops dispatch without leaking its history", () => {
  it("blocks new dispatch on a frozen revision", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "旧调用点有缺陷，停止新派工",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(codesOf(view.orders.find((item) => item.workOrderId === dev1.id)!)).toEqual(["frozen"]);
    expect(view.dispatchableIds).toEqual([]);
    await pool.end();
  });

  it("withholds the freeze reason and author from the dispatch view", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "内部事故复盘编号 INC-42，只有负责人需要知道",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    // Acceptance: a freeze is visible only through the authorization history
    // endpoint. A dispatch poll must not become a side channel to that history.
    const wire = JSON.stringify(view);
    expect(wire).toContain("frozen");
    expect(wire).not.toContain("INC-42");
    expect(wire).not.toContain("停止新派工");
    // The publisher is on the wire (it is part of the publication, not of the
    // freeze); the *freezer* is not, and neither is why they did it.
    expect(wire).not.toContain("frozenBy");
    await pool.end();
  });

  it("keeps an in-flight order visible so a human can deal with it", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });
    await setOrderState(pool, dev1.id, "running");

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);
    const order = view.orders.find((item) => item.workOrderId === dev1.id);

    // Freezing never hides or terminates a run; it only refuses new ones.
    expect(order).toBeDefined();
    expect(order?.state).toBe("running");
    expect(codesOf(order!)).toContain("alreadyInFlight");
    await pool.end();
  });
});

describe("RP-W08 package-level state", () => {
  it("marks a superseded package as un-dispatchable as a whole", async () => {
    const { pool, projectId, pkg, dev1 } = await seed();
    await pool.query("UPDATE task_packages SET state = 'superseded' WHERE id = $1", [pkg.id]);

    const view = await readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1);

    expect(view.packageState).toBe("superseded");
    expect(view.blockers.map((blocker) => blocker.code)).toEqual(["packageSuperseded"]);
    // The package-level blocker is separate from the per-order ones: dev1 is
    // still individually startable, it is the agreement that was withdrawn.
    expect(view.orders.find((item) => item.workOrderId === dev1.id)?.dispatchable).toBe(true);
    expect(view.blockers[0]?.message).toContain("已被新修订替代");
    await pool.end();
  });

  it("refuses to serve a publication whose snapshot was edited behind its hash", async () => {
    const { pool, projectId, pkg } = await seed();

    // Step around the append-only trigger the way a hand-run fix-up would; the
    // read path has to notice on its own.
    await pool.query("ALTER TABLE package_publications DISABLE TRIGGER package_publications_no_update");
    await pool.query(
      "UPDATE package_publications SET snapshot = jsonb_set(snapshot, '{orders,0,goal}', '\"偷改的目标\"') WHERE package_id = $1",
      [pkg.id],
    );
    await pool.query("ALTER TABLE package_publications ENABLE TRIGGER package_publications_no_update");

    const error = await expectApiError(
      readDispatchRevision(deps(pool), alice, projectId, pkg.id, 1),
      "INTERNAL",
    );
    expect(error.message).toContain("哈希不一致");
    await pool.end();
  });
});

describe("RP-W08 listing published packages", () => {
  it("lists only packages that have a publication behind them", async () => {
    const { pool, projectId, pkg, featureId, design } = await seed();
    // A draft that was never published must not appear: there is nothing to run.
    await createPackage({ pool }, alice, projectId, {
      featureId,
      kind: "planning",
      workOrderIds: [design.id],
      commandKey: "pkg-draft-only",
    });

    const page = await listPublishedPackages(deps(pool), alice, projectId, {});

    expect(page.packages).toHaveLength(1);
    expect(page.packages[0]?.packageId).toBe(pkg.id);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    await pool.end();
  });

  it("summarises the package without pretending to have checked each order", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();

    const page = await listPublishedPackages(deps(pool), alice, projectId, {});
    const summary = page.packages[0];

    expect(summary).toMatchObject({
      packageId: pkg.id,
      kind: "delivery",
      revision: 1,
      sha256,
      packageState: "published",
      orderCount: 2,
      readyCount: 2,
      blockers: [],
    });
    // `maybeDispatchable` is named for what it is: the cheap half of the
    // verdict. dev2 has no instance, and the list must not claim otherwise.
    expect(summary?.maybeDispatchable).toBe(true);
    await pool.end();
  });

  it("pages with a keyset cursor and reaches every package exactly once", async () => {
    const { pool, projectId, pkg } = await seed();
    const second = await addPublishedPlanningPackage(pool, projectId);

    const first = await listPublishedPackages(deps(pool), alice, projectId, { limit: 1 });
    expect(first.packages).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();

    const next = await listPublishedPackages(deps(pool), dave, projectId, {
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(next.packages).toHaveLength(1);
    expect(next.hasMore).toBe(false);

    const ids = [first.packages[0]?.packageId, next.packages[0]?.packageId].sort();
    expect(ids).toEqual([pkg.id, second.id].sort());
    await pool.end();
  });

  it("refuses an unknown state instead of silently listing something else", async () => {
    const { pool, projectId } = await seed();

    const error = await expectApiError(
      listPublishedPackages(deps(pool), alice, projectId, { state: "draft" }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "state" });
    await pool.end();
  });

  it("rejects a page size outside the supported range", async () => {
    const { pool, projectId } = await seed();

    await expectApiError(listPublishedPackages(deps(pool), alice, projectId, { limit: 0 }), "VALIDATION_FAILED");
    await expectApiError(
      listPublishedPackages(deps(pool), alice, projectId, { limit: MAX_DISPATCH_PAGE_SIZE + 1 }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("rejects a cursor that is not one of its own", async () => {
    const { pool, projectId } = await seed();

    await expectApiError(
      listPublishedPackages(deps(pool), alice, projectId, { cursor: "not-a-cursor" }),
      "VALIDATION_FAILED",
    );
    const forged = Buffer.from(`pv:2026-01-01T00:00:00.000Z:${"z".repeat(36)}`, "utf8").toString(
      "base64url",
    );
    await expectApiError(
      listPublishedPackages(deps(pool), alice, projectId, { cursor: forged }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("hides another project's packages from a non-member", async () => {
    const { pool, projectId } = await seed();

    await expectApiError(listPublishedPackages(deps(pool), erin, projectId, {}), "NOT_FOUND");
    await pool.end();
  });
});
