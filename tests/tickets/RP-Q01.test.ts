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
import { readEvents } from "@rotaryphone/api/events/project-log";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage, type TaskPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { freezePackageRevision } from "@rotaryphone/api/packages/freeze";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import { replaceDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import {
  selectHarness,
  HARNESS_SELECTION_PERMISSION,
} from "@rotaryphone/api/work-orders/select-harness";
import {
  ACTIVE_RUN_EXISTS,
  ACTIVE_RUN_STATES,
  DISPATCH_PERMISSION,
  INITIAL_RUN_STATE,
  MAX_RUN_PAGE_SIZE,
  RUN_ENQUEUED_EVENT,
  RUN_SPEC_SCHEMA_VERSION,
  activeRunForOrder,
  dispatchWorkOrder,
  listRuns,
  readRun,
  runSpecHash,
  verifyRunSpec,
  type DispatchDeps,
  type RunSpec,
} from "@rotaryphone/api/dispatch/enqueue";
import { capabilities } from "@rotaryphone/contracts";

/**
 * Dispatch is where a plan becomes an instruction a machine may follow. Four
 * acceptance points are all database-visible facts, so the suite runs on a real
 * PostgreSQL:
 *
 *  1. two operators dispatching the same order at the same time end with exactly
 *     one active run — the partial unique index, not a check-then-insert;
 *  2. replaying the same command key and payload returns the original run id;
 *  3. no instance / no baseline / frozen package each produce a distinguishable,
 *     explainable refusal rather than a generic failure;
 *  4. a refusal at any of those doors writes no run row at all.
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
  ["050-run-queue", "050-run-queue.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q01 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q01_${process.pid}_${schemaCounter++}`;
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
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };

const SHA_HEAD = "c1".repeat(20);
const ADMINS = [alice.id];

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

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  dev: WorkOrder;
  pkg: TaskPackage;
  instance: HarnessInstanceView;
  repositoryId: string;
}

/**
 * A project with one dispatchable order: a published planning package holding a
 * single `design` order that has an instance selected, a baseline on record and
 * a ready health row.
 *
 * Everything below the order — package, documents, baseline — is set up through
 * the real modules, because the dispatch path reads their rows rather than a
 * fixture shaped like them.
 */
async function seed(options: { withBaseline?: boolean; withHealth?: boolean } = {}): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  const design = await createWorkOrder({ pool }, alice, project.id, {
    type: "design",
    title: "设计单",
    goal: "给出设计",
    scope: "设计范围",
    deliverables: ["设计说明"],
    criteria: ["设计标准"],
    featureId: feature.id,
    commandKey: "wo-design",
  });
  const dev = await createWorkOrder({ pool }, alice, project.id, {
    type: "development",
    title: "开发单",
    goal: "实现",
    scope: "开发范围",
    deliverables: ["代码"],
    criteria: ["AC-01 通过"],
    featureId: feature.id,
    commandKey: "wo-dev",
  });

  const requirement = await createDocument({ pool }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    commandKey: "doc-req",
  });
  await reviewRevision({ pool }, bob, project.id, requirement.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-req",
  });
  await reviewRevision({ pool }, alice, project.id, requirement.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-req",
  });

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "d".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-1",
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });
  const settled = await getPackage({ pool }, alice, project.id, pkg.id);

  const instance = await registerInstance({ pool, admins: ADMINS }, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig(),
    capabilities: READY_CAPABILITIES,
  });
  if (options.withHealth !== false) {
    await recordHealth({ pool, admins: ADMINS }, instance.id, {
      status: "ready",
      probedAt: new Date("2026-11-30T10:00:00.000Z"),
    });
  }

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  if (options.withBaseline !== false) {
    await registerBaseline({ pool ,
      services: [{ serviceId: coordinator.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, coordinator, project.id, repository.id, {
      ref: "main",
      sha: SHA_HEAD,
      observedAt: new Date("2026-11-30T09:00:00.000Z"),
    });
  }

  // Publishing left the order `ready`; giving it an instance bumps its version
  // once more, so the caller dispatches against what a page would hold.
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: (await readOrderRow(pool, design.id)).version,
    commandKey: "pick-1",
  });

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    dev,
    pkg: settled,
    instance,
    repositoryId: repository.id,
  };
}

interface OrderRowState {
  version: number;
  generation: number;
  state: string;
  publishedRevision: number | null;
}

async function readOrderRow(pool: Pool, workOrderId: string): Promise<OrderRowState> {
  const rows = await pool.query<{
    version: number;
    generation: number;
    state: string;
    published_revision: number | null;
  }>("SELECT version, generation, state, published_revision FROM work_orders WHERE id = $1", [workOrderId]);
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return {
    version: row.version,
    generation: row.generation,
    state: row.state,
    publishedRevision: row.published_revision,
  };
}

function deps(pool: Pool, overrides: Partial<DispatchDeps> = {}): DispatchDeps {
  return { pool, ...overrides };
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

async function runCount(pool: Pool, workOrderId?: string): Promise<number> {
  const rows =
    workOrderId === undefined
      ? await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM runs")
      : await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM runs WHERE work_order_id = $1", [workOrderId]);
  return Number(rows.rows[0]?.n ?? "0");
}

async function dispatchOnce(
  seeded: Seeded,
  key: string,
  overrides: { expectedVersion?: number; generation?: number } = {},
) {
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  return dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
    expectedVersion: overrides.expectedVersion ?? order.version,
    generation: overrides.generation ?? order.generation,
    commandKey: key,
  });
}

describe("RP-Q01 vocabulary", () => {
  it("dispatches under the dispatch permission, not the write permission", () => {
    // Editing the plan and deciding who runs it are different rights.
    expect(DISPATCH_PERMISSION).toBe("workOrder.dispatch");
    expect(DISPATCH_PERMISSION).not.toBe("workOrder.write");
  });

  it("names the one conflict code and the four states that occupy an order", () => {
    expect(ACTIVE_RUN_EXISTS).toBe("ACTIVE_RUN_EXISTS");
    expect(ACTIVE_RUN_STATES).toEqual(["queued", "claimed", "running", "stopping"]);
    // The three terminal states must not hold the slot.
    expect(ACTIVE_RUN_STATES).not.toContain("finished");
    expect(ACTIVE_RUN_STATES).not.toContain("lost");
    expect(ACTIVE_RUN_STATES).not.toContain("canceled");
  });

  it("starts runs queued and versions the spec shape", () => {
    expect(INITIAL_RUN_STATE).toBe("queued");
    expect(RUN_SPEC_SCHEMA_VERSION).toBe(1);
    expect(RUN_ENQUEUED_EVENT).toBe("run.enqueued");
    expect(HARNESS_SELECTION_PERMISSION).toBe("workOrder.dispatch");
  });

  it("bounds the page size so one poll cannot read the whole queue", () => {
    expect(MAX_RUN_PAGE_SIZE).toBe(100);
  });
});

describe("RP-Q01 enqueueing", () => {
  it("writes a queued run and freezes the spec it was dispatched with", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const result = await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      generation: before.generation,
      commandKey: "dispatch-1",
    });

    expect(result.state).toBe("queued");
    expect(result.reused).toBe(false);
    expect(result.workOrderId).toBe(seeded.design.id);
    expect(result.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(result.queueSeq)).toBeGreaterThan(0);

    const run = await readRun(deps(seeded.pool), alice, seeded.projectId, result.runId);
    expect(run.state).toBe("queued");
    expect(run.workOrderId).toBe(seeded.design.id);
    expect(run.packageId).toBe(seeded.pkg.id);
    expect(run.publicationRevision).toBe(1);
    expect(run.generation).toBe(before.generation);
    expect(run.orderVersion).toBe(before.version);
    expect(run.instanceId).toBe(seeded.instance.id);
    expect(run.baseline.sha).toBe(SHA_HEAD);
    expect(run.baseline.ref).toBe("main");
    await seeded.pool.end();
  });

  it("moves the order to queued and bumps its version exactly once", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const result = await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      generation: before.generation,
      commandKey: "dispatch-1",
    });

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe("queued");
    expect(after.version).toBe(before.version + 1);
    expect(result.workOrderVersion).toBe(after.version);
    // Dispatch is not a text change: the generation must not move.
    expect(after.generation).toBe(before.generation);
    await seeded.pool.end();
  });

  it("freezes the whole instruction: text, documents, commit and instance config", async () => {
    const seeded = await seed();

    const result = await dispatchOnce(seeded, "dispatch-1");
    const run = await readRun(deps(seeded.pool), alice, seeded.projectId, result.runId);
    const spec: RunSpec = run.spec;

    expect(spec.schemaVersion).toBe(RUN_SPEC_SCHEMA_VERSION);
    expect(spec.workOrderId).toBe(seeded.design.id);
    expect(spec.title).toBe("设计单");
    expect(spec.goal).toBe("给出设计");
    expect(spec.deliverables).toEqual(["设计说明"]);
    expect(spec.criteria).toEqual(["设计标准"]);
    expect(spec.featureId).toBe(seeded.featureId);
    expect(spec.package.packageId).toBe(seeded.pkg.id);
    expect(spec.package.revision).toBe(1);
    expect(spec.documents.map((doc) => doc.kind)).toContain("requirement");
    expect(spec.repository.sha).toBe(SHA_HEAD);
    expect(spec.harness.instanceId).toBe(seeded.instance.id);
    expect(spec.harness.configVersion).toBe(seeded.instance.configVersion);
    expect(spec.harness.model).toBe("gpt-6.2-sol");
    expect(spec.harness.concurrency).toBe(1);
    // The spec carries references, never material.
    expect(JSON.stringify(spec)).not.toMatch(/"(secret|password|token)"\s*:/i);
    expect(spec.harness.credentialRef).toBe("codex-primary");
    await seeded.pool.end();
  });

  it("records the dispatch on the project timeline", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    const page = await readEvents(seeded.pool, seeded.projectId, { limit: 50 });
    const event = page.events.find((entry) => entry.type === RUN_ENQUEUED_EVENT);
    expect(event).toBeDefined();
    expect(event?.resourceId).toBe(result.runId);
    expect(event?.summary.specHash).toBe(result.specHash);
    expect(event?.summary.workOrderId).toBe(seeded.design.id);
    await seeded.pool.end();
  });

  it("gives each run its own dense queue position", async () => {
    const seeded = await seed();
    const first = await dispatchOnce(seeded, "dispatch-1");

    // A second dispatchable order in the same project: another design order in
    // its own planning package, since a planning package only accepts design.
    const design2 = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
      type: "design",
      title: "设计单二",
      goal: "给出第二个设计",
      scope: "设计范围",
      deliverables: ["设计说明"],
      criteria: ["设计标准"],
      featureId: seeded.featureId,
      commandKey: "wo-design-2",
    });
    const pkg = await createPackage({ pool: seeded.pool }, alice, seeded.projectId, {
      featureId: seeded.featureId,
      kind: "planning",
      workOrderIds: [design2.id],
      commandKey: "pkg-2",
    });
    await publishPackage({ pool: seeded.pool }, alice, seeded.projectId, pkg.id, { commandKey: "pub-2" });
    await selectHarness({ pool: seeded.pool, admins: ADMINS }, alice, seeded.projectId, design2.id, {
      instanceId: seeded.instance.id,
      expectedVersion: (await readOrderRow(seeded.pool, design2.id)).version,
      commandKey: "pick-2",
    });
    const secondOrder = await readOrderRow(seeded.pool, design2.id);
    const second = await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, design2.id, {
      expectedVersion: secondOrder.version,
      generation: secondOrder.generation,
      commandKey: "dispatch-2",
    });
    expect(Number(second.queueSeq)).toBeGreaterThan(Number(first.queueSeq));
    await seeded.pool.end();
  });
});

describe("RP-Q01 duplicate protection", () => {
  it("refuses a second dispatch while a run is in flight", async () => {
    const seeded = await seed();
    await dispatchOnce(seeded, "dispatch-1");

    const stale = await readOrderRow(seeded.pool, seeded.design.id);
    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: stale.version,
        generation: stale.generation,
        commandKey: "dispatch-2",
      }),
      "CONFLICT",
    );
    expect((error.details as { code?: string }).code).toBe(ACTIVE_RUN_EXISTS);
    expect(await runCount(seeded.pool, seeded.design.id)).toBe(1);
    await seeded.pool.end();
  });

  it("leaves exactly one active run when two operators race", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    // Two independent identities, two independent command keys, one instant.
    const attempts = await Promise.allSettled([
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: before.version,
        generation: before.generation,
        commandKey: "race-alice",
      }),
      dispatchWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.design.id, {
        expectedVersion: before.version,
        generation: before.generation,
        commandKey: "race-bob",
      }),
    ]);

    const fulfilled = attempts.filter((entry) => entry.status === "fulfilled");
    const rejected = attempts.filter((entry) => entry.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ApiError);

    const active = await seeded.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM runs WHERE work_order_id = $1 AND state = ANY($2::text[])",
      [seeded.design.id, [...ACTIVE_RUN_STATES]],
    );
    expect(Number(active.rows[0]?.n)).toBe(1);
    await seeded.pool.end();
  });

  it("replays the original run id for the same key and payload", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const first = await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      generation: before.generation,
      commandKey: "same-key",
    });
    const replay = await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      generation: before.generation,
      commandKey: "same-key",
    });

    expect(replay.runId).toBe(first.runId);
    expect(replay.reused).toBe(true);
    expect(await runCount(seeded.pool, seeded.design.id)).toBe(1);
    // A replay must not advance the order a second time.
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.version).toBe(before.version + 1);
    await seeded.pool.end();
  });

  it("refuses the same key with a different payload", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    await dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      generation: before.generation,
      commandKey: "mismatch-key",
    });

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: before.version,
        generation: before.generation,
        note: "换了备注",
        commandKey: "mismatch-key",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
    expect(error.code).toBe("IDEMPOTENCY_MISMATCH");
    await seeded.pool.end();
  });
});

describe("RP-Q01 refusals keep the queue clean", () => {
  it("refuses a manual order: it has no machine to hand to", async () => {
    const seeded = await seed();
    const manual = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
      type: "development",
      title: "人工单",
      goal: "人工完成",
      scope: "人工范围",
      deliverables: ["人工成果"],
      criteria: ["人工标准"],
      featureId: seeded.featureId,
      mode: "manual",
      commandKey: "wo-manual",
    });
    const order = await readOrderRow(seeded.pool, manual.id);

    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, manual.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-manual",
      }),
      "VALIDATION_FAILED",
    );
    expect(await runCount(seeded.pool, manual.id)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses a closed order and an order that is not ready", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE work_orders SET state = 'done', version = version + 1 WHERE id = $1", [
      seeded.design.id,
    ]);
    const done = await readOrderRow(seeded.pool, seeded.design.id);
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: done.version,
        generation: done.generation,
        commandKey: "dispatch-done",
      }),
      "CONFLICT",
    );

    const draftOrder = await readOrderRow(seeded.pool, seeded.dev.id);
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.dev.id, {
        expectedVersion: draftOrder.version,
        generation: draftOrder.generation,
        commandKey: "dispatch-draft",
      }),
      "CONFLICT",
    );
    expect(await runCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses a stale version and a stale generation, each with the real value", async () => {
    const seeded = await seed();
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const versionError = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version + 5,
        generation: order.generation,
        commandKey: "stale-version",
      }),
      "STALE_VERSION",
    );
    expect((versionError.details as { currentVersion?: number }).currentVersion).toBe(order.version);

    const generationError = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation + 5,
        commandKey: "stale-generation",
      }),
      "STALE_VERSION",
    );
    expect((generationError.details as { currentGeneration?: number }).currentGeneration).toBe(
      order.generation,
    );
    expect(await runCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses a frozen package with its own code", async () => {
    const seeded = await seed();
    const current = await getPackage({ pool: seeded.pool }, alice, seeded.projectId, seeded.pkg.id);
    await freezePackageRevision(deps(seeded.pool), alice, seeded.projectId, seeded.pkg.id, 1, {
      reason: "旧修订有缺陷",
      expectedVersion: current.version,
      commandKey: "freeze-1",
    });

    const order = await readOrderRow(seeded.pool, seeded.design.id);
    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-frozen",
      }),
      "CONFLICT",
    );
    expect((error.details as { code?: string }).code).toBe("PACKAGE_FROZEN");
    expect((error.details as { revision?: number }).revision).toBe(1);
    expect(await runCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses a project with no baseline on record", async () => {
    const seeded = await seed({ withBaseline: false });
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-no-baseline",
      }),
      "DEPENDENCY_NOT_READY",
    );
    expect(error.message).toContain("基线");
    expect(await runCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses an order that never chose an instance", async () => {
    const seeded = await seed();
    await seeded.pool.query("DELETE FROM work_order_harness_selections WHERE work_order_id = $1", [
      seeded.design.id,
    ]);
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-no-instance",
      }),
      "DEPENDENCY_NOT_READY",
    );
    expect(error.message).toContain("执行实例");
    await seeded.pool.end();
  });

  it("refuses an instance that is not ready", async () => {
    const seeded = await seed();
    // The instance was healthy when chosen; a later probe downgraded it. A
    // `degraded`/`unknown` health must never read as "it is fine".
    await seeded.pool.query(
      `UPDATE harness_instance_health
          SET status = 'degraded', reason_code = 'AUTH_MISSING', updated_at = now()
        WHERE instance_id = $1`,
      [seeded.instance.id],
    );
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-unknown-health",
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("不可派发");
    await seeded.pool.end();
  });

  it("refuses an instance that has been disabled", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE harness_instances SET enabled = false WHERE id = $1", [seeded.instance.id]);
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-disabled",
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("停用");
    await seeded.pool.end();
  });

  it("refuses while a prerequisite is unfinished, naming the blocker", async () => {
    const seeded = await seed();
    await replaceDependencies({ pool: seeded.pool }, alice, seeded.projectId, seeded.design.id, {
      dependencies: [{ dependsOnId: seeded.dev.id }],
      commandKey: "deps-1",
    });
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-blocked",
      }),
      "DEPENDENCY_NOT_READY",
    );
    const reasons = (error.details as { reasons?: { workOrderId: string; code: string }[] }).reasons;
    expect(reasons?.map((reason) => reason.workOrderId)).toContain(seeded.dev.id);
    await seeded.pool.end();
  });

  it("refuses before notBefore", async () => {
    const seeded = await seed();
    await seeded.pool.query(
      `INSERT INTO schedule_inputs (project_id, work_order_id, not_before, version, updated_by)
       VALUES ($1,$2,$3,1,$4)`,
      [seeded.projectId, seeded.design.id, "2999-01-01T00:00:00.000Z", alice.id],
    );
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const error = await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-early",
      }),
      "DEPENDENCY_NOT_READY",
    );
    expect(error.message).toContain("尚未到可开始时间");
    await seeded.pool.end();
  });

  it("hides an order from someone outside the project", async () => {
    const seeded = await seed();
    const outsider: Principal = { kind: "human", id: "outsider@example.test" };
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), outsider, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "dispatch-outsider",
      }),
      "NOT_FOUND",
    );
    await seeded.pool.end();
  });

  it("lets a viewer read the queue but not add to it", async () => {
    const seeded = await seed();
    await dispatchOnce(seeded, "dispatch-1");
    const page = await listRuns(deps(seeded.pool), dave, seeded.projectId, {});
    expect(page.runs).toHaveLength(1);

    const order = await readOrderRow(seeded.pool, seeded.design.id);
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), dave, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        generation: order.generation,
        commandKey: "viewer-dispatch",
      }),
      "FORBIDDEN",
    );
    await seeded.pool.end();
  });

  it("rejects a malformed request before touching any row", async () => {
    const seeded = await seed();
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: 0,
        generation: 1,
        commandKey: "bad-version",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: 1,
        generation: 1,
        commandKey: "",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      dispatchWorkOrder(deps(seeded.pool), alice, seeded.projectId, "not-a-uuid", {
        expectedVersion: 1,
        generation: 1,
        commandKey: "bad-id",
      }),
      "VALIDATION_FAILED",
    );
    expect(await runCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });
});

describe("RP-Q01 spec integrity", () => {
  it("hashes the whole spec, so two different instructions never share a hash", async () => {
    const seeded = await seed();
    const first = await dispatchOnce(seeded, "dispatch-1");
    const specA = (await readRun(deps(seeded.pool), alice, seeded.projectId, first.runId)).spec;

    const changed: RunSpec = { ...specA, goal: "换一个目标" };
    expect(runSpecHash(changed)).not.toBe(runSpecHash(specA));
    expect(verifyRunSpec({ spec: specA, specHash: runSpecHash(specA) })).toEqual(specA);
    await seeded.pool.end();
  });

  it("refuses to hand back a spec that no longer matches its hash", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    await seeded.pool.query(
      "UPDATE runs SET spec = jsonb_set(spec, '{goal}', '\"偷改的目标\"') WHERE id = $1",
      [result.runId],
    );
    const error = await expectApiError(readRun(deps(seeded.pool), alice, seeded.projectId, result.runId), "INTERNAL");
    expect(error.message).toContain("哈希不一致");
    await seeded.pool.end();
  });

  it("refuses a spec that smuggles credential material in", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    // The table itself is the last line of defence: even code that bypasses the
    // builder cannot persist a spec carrying a secret.
    await expect(
      seeded.pool.query("UPDATE runs SET spec = jsonb_set(spec, '{token}', '\"abc\"') WHERE id = $1", [
        result.runId,
      ]),
    ).rejects.toThrow(/runs_spec_no_secrets/);
    await seeded.pool.end();
  });
});

describe("RP-Q01 reading the queue", () => {
  it("finds the active run for an order and forgets it once it is terminal", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    const active = await activeRunForOrder(seeded.pool, seeded.projectId, seeded.design.id);
    expect(active?.id).toBe(result.runId);
    expect(active?.state).toBe("queued");

    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [result.runId]);
    expect(await activeRunForOrder(seeded.pool, seeded.projectId, seeded.design.id)).toBeNull();
    await seeded.pool.end();
  });

  it("allows a second run once the first one finished", async () => {
    const seeded = await seed();
    const first = await dispatchOnce(seeded, "dispatch-1");
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [first.runId]);
    await seeded.pool.query("UPDATE work_orders SET state = 'ready', version = version + 1 WHERE id = $1", [
      seeded.design.id,
    ]);

    const second = await dispatchOnce(seeded, "dispatch-2");
    expect(second.runId).not.toBe(first.runId);
    expect(await runCount(seeded.pool, seeded.design.id)).toBe(2);
    await seeded.pool.end();
  });

  it("pages the queue newest first and stops on the cursor", async () => {
    const seeded = await seed();
    const first = await dispatchOnce(seeded, "dispatch-1");
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [first.runId]);
    await seeded.pool.query("UPDATE work_orders SET state = 'ready', version = version + 1 WHERE id = $1", [
      seeded.design.id,
    ]);
    const second = await dispatchOnce(seeded, "dispatch-2");

    const page = await listRuns(deps(seeded.pool), alice, seeded.projectId, { limit: 1 });
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]?.id).toBe(second.runId);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(second.queueSeq);

    const next = await listRuns(deps(seeded.pool), alice, seeded.projectId, {
      limit: 1,
      cursor: page.nextCursor ?? undefined,
    });
    expect(next.runs.map((run) => run.id)).toEqual([first.runId]);
    expect(next.hasMore).toBe(false);
    await seeded.pool.end();
  });

  it("filters by order and by state", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    const byOrder = await listRuns(deps(seeded.pool), alice, seeded.projectId, {
      workOrderId: seeded.design.id,
    });
    expect(byOrder.runs.map((run) => run.id)).toEqual([result.runId]);

    const queued = await listRuns(deps(seeded.pool), alice, seeded.projectId, { state: "queued" });
    expect(queued.runs).toHaveLength(1);

    const finished = await listRuns(deps(seeded.pool), alice, seeded.projectId, { state: "finished" });
    expect(finished.runs).toHaveLength(0);

    await expectApiError(
      listRuns(deps(seeded.pool), alice, seeded.projectId, { state: "nonsense" }),
      "VALIDATION_FAILED",
    );
    await seeded.pool.end();
  });
});

describe("RP-Q01 the table refuses what the code refuses", () => {
  it("holds one active run per order through the partial unique index", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    // Bypass the module and try to insert a second active run directly.
    await expect(
      seeded.pool.query(
        `INSERT INTO runs (id, project_id, work_order_id, package_id, publication_revision,
                           publication_sha256, generation, order_version, state,
                           baseline_repository_id, baseline_ref, baseline_sha,
                           instance_id, instance_config_version, spec, spec_hash, enqueued_by)
         SELECT $1, project_id, work_order_id, package_id, publication_revision,
                publication_sha256, generation, order_version, 'claimed',
                baseline_repository_id, baseline_ref, baseline_sha,
                instance_id, instance_config_version, spec, spec_hash, enqueued_by
           FROM runs WHERE id = $2`,
        ["11111111-1111-4111-8111-111111111111", result.runId],
      ),
    ).rejects.toThrow(/runs_one_active_per_order/);
    await seeded.pool.end();
  });

  it("accepts a second terminal run for the same order", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [result.runId]);
    await expect(
      seeded.pool.query(
        `INSERT INTO runs (id, project_id, work_order_id, package_id, publication_revision,
                           publication_sha256, generation, order_version, state,
                           baseline_repository_id, baseline_ref, baseline_sha,
                           instance_id, instance_config_version, spec, spec_hash, enqueued_by)
         SELECT $1, project_id, work_order_id, package_id, publication_revision,
                publication_sha256, generation, order_version, 'finished',
                baseline_repository_id, baseline_ref, baseline_sha,
                instance_id, instance_config_version, spec, spec_hash, enqueued_by
           FROM runs WHERE id = $2`,
        ["22222222-2222-4222-8222-222222222222", result.runId],
      ),
    ).resolves.toBeDefined();
    await seeded.pool.end();
  });

  it("refuses a short baseline SHA: a run must name the whole commit", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    await expect(
      seeded.pool.query("UPDATE runs SET baseline_sha = $2 WHERE id = $1", [result.runId, "c1c1c1c"]),
    ).rejects.toThrow(/runs_baseline_sha_is_complete/);
    await seeded.pool.end();
  });

  it("refuses a run that points at a publication revision that does not exist", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    await expect(
      seeded.pool.query("UPDATE runs SET publication_revision = 9 WHERE id = $1", [result.runId]),
    ).rejects.toThrow(/runs_publication_fk/);
    await seeded.pool.end();
  });

  it("refuses a state outside the run vocabulary", async () => {
    const seeded = await seed();
    const result = await dispatchOnce(seeded, "dispatch-1");

    await expect(
      seeded.pool.query("UPDATE runs SET state = 'paused' WHERE id = $1", [result.runId]),
    ).rejects.toThrow(/runs_state_known/);
    await seeded.pool.end();
  });
});
