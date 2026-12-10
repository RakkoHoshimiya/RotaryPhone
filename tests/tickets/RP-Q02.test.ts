import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { readEvents } from "@rotaryphone/api/events/project-log";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { freezePackageRevision } from "@rotaryphone/api/packages/freeze";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder, type DispatchDeps } from "@rotaryphone/api/dispatch/enqueue";
import {
  CLAIMED_RUN_STATE,
  CLAIM_EXECUTE_PERMISSION,
  CLAIM_MISS_REASONS,
  CLAIM_REJECTION_CODES,
  CLAIMABLE_RUN_STATE,
  DEFAULT_HOST_CAPACITY,
  LEASE_TTL_SECONDS,
  RUN_CLAIMED_EVENT,
  activeLeaseForRun,
  claimRun,
  hashOwner,
  isClaimMissReason,
  isClaimRejectionCode,
  listActiveLeases,
  listClaimRejections,
  mintFence,
  mintOwner,
  verifyOwner,
  type ClaimDeps,
  type ClaimOutcome,
} from "@rotaryphone/api/dispatch/claim";
import { capabilities } from "@rotaryphone/contracts";

/**
 * Claiming is the one place where "who is allowed to execute" becomes a
 * database fact. All four acceptance points are visible to SQL, so the suite
 * runs against a real PostgreSQL: a race is only a race on a real server.
 *
 *  1. two runners claiming the same queue with one slot produce exactly one
 *     owner — the partial unique index plus the capacity lock, not a check;
 *  2. a full host never hands out a second slot;
 *  3. a frozen package, a revoked grant and an unusable instance each refuse
 *     the claim *and* leave a diagnosis behind;
 *  4. every refusal writes no lease.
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
  ["051-run-leases", "051-run-leases.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 8): Promise<{ pool: Pool }> {
  const schema = `rp_q02_${process.pid}_${schemaCounter++}`;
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
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };
const runnerB: Principal = { kind: "runner", id: "runner-b@example.test" };

const SHA_HEAD = "c1".repeat(20);
const ADMINS = [alice.id];
const NOW = new Date("2026-11-30T12:00:00.000Z");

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
  pkgId: string;
  instance: HarnessInstanceView;
  runId: string;
}

/**
 * A project with one queued run: published planning package holding a single
 * `design` order, an instance selected and healthy, a baseline on record, and
 * the dispatch already done so the claim has something to pick up.
 */
async function seed(options: { dispatch?: boolean; concurrency?: number } = {}): Promise<Seeded> {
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
  await getPackage({ pool }, alice, project.id, pkg.id);

  const instance = await registerInstance({ pool, admins: ADMINS }, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig({ concurrency: options.concurrency ?? 1 }),
    capabilities: READY_CAPABILITIES,
  });
  await recordHealth({ pool, admins: ADMINS }, instance.id, {
    status: "ready",
    probedAt: new Date("2026-11-30T10:00:00.000Z"),
  });

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  await registerBaseline({ pool ,
      services: [{ serviceId: coordinator.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, coordinator, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: new Date("2026-11-30T09:00:00.000Z"),
  });

  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: (await readOrderRow(pool, design.id)).version,
    commandKey: "pick-1",
  });

  let runId = "";
  if (options.dispatch !== false) {
    const order = await readOrderRow(pool, design.id);
    const result = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
      expectedVersion: order.version,
      generation: order.generation,
      commandKey: "dispatch-1",
    });
    runId = result.runId;
  }

  return { pool, projectId: project.id, featureId: feature.id, design, pkgId: pkg.id, instance, runId };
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

function deps(pool: Pool, overrides: Partial<ClaimDeps> = {}): ClaimDeps {
  return { pool, now: () => NOW, ...overrides };
}

/** A runner's standing in the project, expressed the way the guard sees it. */
function grants(projectId: string, enabled = true): ServiceGrant[] {
  return [
    {
      serviceId: runnerA.id,
      projectId,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
      enabled,
    },
  ];
}

async function claimOnce(
  seeded: Seeded,
  principal: Principal = runnerA,
  overrides: Partial<ClaimDeps> = {},
  instances: string[] = ["codex-primary"],
): Promise<ClaimOutcome> {
  return claimRun(deps(seeded.pool, overrides), principal, {
    instances,
    workerId: "worker-1",
  });
}

async function leaseCount(pool: Pool): Promise<number> {
  const rows = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM run_leases");
  return Number(rows.rows[0]?.n ?? "0");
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

describe("RP-Q02 vocabulary", () => {
  it("lets only a runner claim, under the execute right and not the edit right", () => {
    // A person or the coordinator deciding *who runs* is a different door.
    expect(CLAIM_EXECUTE_PERMISSION).toBe("workOrder.dispatch");
    expect(CLAIM_EXECUTE_PERMISSION).not.toBe("workOrder.write");
  });

  it("claims queued runs and leaves them claimed, never running", () => {
    // Native confirmation is RP-Q04's; a claim alone must not look like execution.
    expect(CLAIMABLE_RUN_STATE).toBe("queued");
    expect(CLAIMED_RUN_STATE).toBe("claimed");
    expect(CLAIMED_RUN_STATE).not.toBe("running");
  });

  it("names every refusal and every empty answer", () => {
    expect([...CLAIM_REJECTION_CODES]).toEqual([
      "instance-unavailable",
      "package-frozen",
      "project-revoked",
      "order-not-queued",
      "spec-invalid",
    ]);
    expect([...CLAIM_MISS_REASONS]).toEqual(["capacity", "no-instance", "instance-busy", "empty"]);
    expect(isClaimRejectionCode("package-frozen")).toBe(true);
    expect(isClaimRejectionCode("nope")).toBe(false);
    expect(isClaimMissReason("capacity")).toBe(true);
    expect(isClaimMissReason("nope")).toBe(false);
  });

  it("defaults the host budget to two and the lease to a minute", () => {
    expect(DEFAULT_HOST_CAPACITY).toBe(2);
    expect(LEASE_TTL_SECONDS).toBe(60);
    expect(RUN_CLAIMED_EVENT).toBe("run.claimed");
  });
});

describe("RP-Q02 claiming", () => {
  it("hands back the frozen spec and a lease, and nothing else", async () => {
    const seeded = await seed();
    const outcome = await claimOnce(seeded);

    expect(outcome.reason).toBeNull();
    expect(outcome.rejected).toEqual([]);
    const claim = outcome.claim;
    expect(claim).not.toBeNull();
    if (claim === null) throw new Error("unreachable");

    expect(claim.runId).toBe(seeded.runId);
    expect(claim.workOrderId).toBe(seeded.design.id);
    expect(claim.instanceId).toBe(seeded.instance.id);
    expect(claim.attempt).toBe(1);
    expect(claim.workerId).toBe("worker-1");
    expect(claim.owner.startsWith("own_")).toBe(true);
    expect(claim.fence).toMatch(/^\d+$/);
    expect(claim.specHash).toMatch(/^[0-9a-f]{64}$/);
    expect(claim.spec.workOrderId).toBe(seeded.design.id);
    expect(claim.spec.repository.sha).toBe(SHA_HEAD);
    // The lease is exactly one TTL long, measured from the injected clock.
    expect(claim.issuedAt).toBe(NOW.toISOString());
    expect(claim.leaseUntil).toBe(new Date(NOW.getTime() + 60_000).toISOString());
    await seeded.pool.end();
  });

  it("moves the run to claimed and leaves the work order alone", async () => {
    const seeded = await seed();
    await claimOnce(seeded);

    const run = await seeded.pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [
      seeded.runId,
    ]);
    expect(run.rows[0]?.state).toBe("claimed");

    // Starting the work order is native confirmation, not a claim.
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("queued");
    await seeded.pool.end();
  });

  it("stores only the owner hash, never the token", async () => {
    const seeded = await seed();
    const outcome = await claimOnce(seeded);
    const claim = outcome.claim;
    if (claim === null) throw new Error("unreachable");

    const rows = await seeded.pool.query<{ owner_hash: string; worker_id: string; fence: string }>(
      "SELECT owner_hash, worker_id, fence FROM run_leases",
    );
    const lease = rows.rows[0];
    expect(lease?.owner_hash).toBe(hashOwner(claim.owner));
    expect(lease?.owner_hash).not.toContain(claim.owner);
    expect(verifyOwner(claim.owner, lease?.owner_hash ?? "")).toBe(true);
    expect(verifyOwner(`${claim.owner}x`, lease?.owner_hash ?? "")).toBe(false);
    expect(lease?.fence).toBe(claim.fence);
    await seeded.pool.end();
  });

  it("writes one claim event and clears prior refusals for that run", async () => {
    const seeded = await seed();

    // A first attempt while the order is blocked leaves a diagnosis behind.
    await seeded.pool.query("UPDATE work_orders SET state = 'blocked' WHERE id = $1", [
      seeded.design.id,
    ]);
    const refused = await claimOnce(seeded);
    expect(refused.claim).toBeNull();
    expect((await listClaimRejections(seeded.pool)).map((row) => row.code)).toEqual([
      "order-not-queued",
    ]);

    // The block lifts, and the very next claim clears the stale diagnosis.
    await seeded.pool.query("UPDATE work_orders SET state = 'queued' WHERE id = $1", [
      seeded.design.id,
    ]);
    const claimed = await claimOnce(seeded);
    expect(claimed.claim).not.toBeNull();
    expect(await listClaimRejections(seeded.pool)).toEqual([]);

    const events = await readEvents(seeded.pool, seeded.projectId, { limit: 50 });
    const claimEvents = events.events.filter((event) => event.type === RUN_CLAIMED_EVENT);
    expect(claimEvents).toHaveLength(1);
    expect(claimEvents[0]?.resourceId).toBe(seeded.runId);
    expect(claimEvents[0]?.summary.workerId).toBe("worker-1");
    expect(claimEvents[0]?.summary.attempt).toBe(1);
    await seeded.pool.end();
  });

  it("reads its own lease back with the expiry judged at the given instant", async () => {
    const seeded = await seed();
    await claimOnce(seeded);

    const live = await activeLeaseForRun(seeded.pool, seeded.runId, new Date(NOW.getTime() + 1_000));
    expect(live).not.toBeNull();
    expect(live?.attempt).toBe(1);
    expect(live?.expired).toBe(false);

    // An expired lease is still *active*: the clock is not evidence the job died.
    const stale = await activeLeaseForRun(seeded.pool, seeded.runId, new Date(NOW.getTime() + 61_000));
    expect(stale?.expired).toBe(true);
    expect(await listActiveLeases(seeded.pool)).toHaveLength(1);
    await seeded.pool.end();
  });
});

describe("RP-Q02 one owner per run", () => {
  it("gives exactly one owner when two runners race for one slot", async () => {
    const seeded = await seed();

    const attempts = await Promise.all([
      claimOnce(seeded, runnerA),
      claimOnce(seeded, runnerB),
    ]);

    const claimed = attempts.filter((outcome) => outcome.claim !== null);
    const empty = attempts.filter((outcome) => outcome.claim === null);
    expect(claimed).toHaveLength(1);
    expect(empty).toHaveLength(1);
    expect(empty[0]?.reason).toBe("empty");

    // The database agrees: one active lease, one claimed run.
    const active = await seeded.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM run_leases WHERE state = 'active'",
    );
    expect(Number(active.rows[0]?.n)).toBe(1);
    const runs = await seeded.pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [
      seeded.runId,
    ]);
    expect(runs.rows[0]?.state).toBe("claimed");
    await seeded.pool.end();
  });

  it("refuses a second claim for the same run even from the same worker", async () => {
    const seeded = await seed();
    expect((await claimOnce(seeded)).claim).not.toBeNull();

    const again = await claimOnce(seeded);
    expect(again.claim).toBeNull();
    expect(again.reason).toBe("empty");
    expect(await leaseCount(seeded.pool)).toBe(1);
    await seeded.pool.end();
  });

  it("does not let one worker present two instances to escape the slot budget", async () => {
    const seeded = await seed();
    const second = await registerInstance({ pool: seeded.pool, admins: ADMINS }, alice, {
      name: "codex-backup",
      kind: "codex",
      config: instanceConfig({ concurrency: 1 }),
      capabilities: READY_CAPABILITIES,
    });
    await recordHealth({ pool: seeded.pool, admins: ADMINS }, second.id, { status: "ready" });

    // One run, two instances offered. Still one claim, because a run belongs to
    // exactly one instance; offering more instances widens the search, not the yield.
    const outcome = await claimRun(deps(seeded.pool), runnerA, {
      instances: [seeded.instance.id, second.id],
      workerId: "worker-1",
    });
    expect(outcome.claim?.instanceId).toBe(seeded.instance.id);
    expect(await leaseCount(seeded.pool)).toBe(1);
    await seeded.pool.end();
  });
});

describe("RP-Q02 capacity", () => {
  it("stops at the host budget instead of exceeding it", async () => {
    const seeded = await seed();
    // Two runnable orders would need two slots; the host has one.
    await seeded.pool.query("UPDATE runner_capacity SET max_runs = 1 WHERE id = true");

    const first = await claimOnce(seeded);
    expect(first.claim).not.toBeNull();

    const second = await claimOnce(seeded);
    expect(second.claim).toBeNull();
    expect(second.reason).toBe("capacity");
    expect(await leaseCount(seeded.pool)).toBe(1);
    await seeded.pool.end();
  });

  it("stops at the instance budget even when the host has room", async () => {
    const seeded = await seed();
    // A second queued run on the same single-slot instance.
    const dev = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
      type: "design",
      title: "设计单二",
      goal: "再给一份设计",
      scope: "设计范围",
      deliverables: ["设计说明"],
      criteria: ["设计标准"],
      featureId: seeded.featureId,
      commandKey: "wo-design-2",
    });
    const pkg = await createPackage({ pool: seeded.pool }, alice, seeded.projectId, {
      featureId: seeded.featureId,
      kind: "planning",
      workOrderIds: [dev.id],
      commandKey: "pkg-2",
    });
    await publishPackage({ pool: seeded.pool }, alice, seeded.projectId, pkg.id, {
      commandKey: "pub-2",
    });
    await selectHarness({ pool: seeded.pool, admins: ADMINS }, alice, seeded.projectId, dev.id, {
      instanceId: seeded.instance.id,
      expectedVersion: (await readOrderRow(seeded.pool, dev.id)).version,
      commandKey: "pick-2",
    });
    const order = await readOrderRow(seeded.pool, dev.id);
    await dispatchWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, dev.id, {
      expectedVersion: order.version,
      generation: order.generation,
      commandKey: "dispatch-2",
    });

    const first = await claimOnce(seeded);
    expect(first.claim).not.toBeNull();

    const second = await claimOnce(seeded);
    expect(second.claim).toBeNull();
    // Two distinct answers, because the operator's fix differs: the instance is
    // full (wait for it), the host is not.
    expect(second.reason).toBe("instance-busy");
    expect(await leaseCount(seeded.pool)).toBe(1);
    await seeded.pool.end();
  });

  it("reads the budget from the singleton row, not from a constant", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE runner_capacity SET max_runs = 1 WHERE id = true");

    const boot = await seeded.pool.query<{ max_runs: number }>(
      "SELECT max_runs FROM runner_capacity WHERE id = true",
    );
    expect(boot.rows[0]?.max_runs).toBe(1);

    const claimed = await claimOnce(seeded);
    expect(claimed.claim).not.toBeNull();
    expect((await claimOnce(seeded)).reason).toBe("capacity");
    await seeded.pool.end();
  });
});

describe("RP-Q02 refusals name their reason", () => {
  it("refuses a frozen package and says which revision and why", async () => {
    const seeded = await seed();
    const pkg = await getPackage({ pool: seeded.pool }, alice, seeded.projectId, seeded.pkgId);
    await freezePackageRevision({ pool: seeded.pool }, alice, seeded.projectId, pkg.id, 1, {
      reason: "该修订有回归缺陷",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });

    const outcome = await claimOnce(seeded);
    expect(outcome.claim).toBeNull();
    expect(outcome.reason).toBe("empty");
    expect(outcome.rejected.map((entry) => entry.code)).toEqual(["package-frozen"]);
    expect(outcome.rejected[0]?.detail).toContain("该修订有回归缺陷");

    const recorded = await listClaimRejections(seeded.pool);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.attempts).toBe(1);
    expect(recorded[0]?.runId).toBe(seeded.runId);
    expect(await leaseCount(seeded.pool)).toBe(0);

    // The same stuck run shows once with a counter, not once per poll.
    await claimOnce(seeded);
    const aggregated = await listClaimRejections(seeded.pool);
    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]?.attempts).toBe(2);
    await seeded.pool.end();
  });

  it("refuses a run whose project no longer grants the runner", async () => {
    const seeded = await seed();

    const revoked = await claimOnce(seeded, runnerA, { services: grants(seeded.projectId, false) });
    expect(revoked.claim).toBeNull();
    expect(revoked.rejected.map((entry) => entry.code)).toEqual(["project-revoked"]);
    expect(await leaseCount(seeded.pool)).toBe(0);

    // A grant that is enabled but does not carry the execute right is the same no.
    const narrow = await claimOnce(seeded, runnerA, {
      services: [
        {
          serviceId: runnerA.id,
          projectId: seeded.projectId,
          permissions: ["workOrder.read"],
          enabled: true,
        },
      ],
    });
    expect(narrow.rejected.map((entry) => entry.code)).toEqual(["project-revoked"]);

    // Put right back: the very next claim succeeds.
    const allowed = await claimOnce(seeded, runnerA, { services: grants(seeded.projectId, true) });
    expect(allowed.claim).not.toBeNull();
    await seeded.pool.end();
  });

  it("refuses when no presented instance is usable", async () => {
    const seeded = await seed();
    await seeded.pool.query(
      "UPDATE harness_instance_health SET status = 'degraded', reason_code = 'AUTH_MISSING'",
    );

    const outcome = await claimOnce(seeded);
    expect(outcome.claim).toBeNull();
    expect(outcome.reason).toBe("no-instance");
    expect(await leaseCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses an instance the worker does not name and leaves the queue alone", async () => {
    const seeded = await seed();

    const outcome = await claimRun(deps(seeded.pool), runnerA, {
      instances: ["no-such-instance"],
      workerId: "worker-1",
    });
    expect(outcome.claim).toBeNull();
    expect(outcome.reason).toBe("no-instance");

    const runs = await seeded.pool.query<{ state: string }>("SELECT state FROM runs");
    expect(runs.rows[0]?.state).toBe("queued");
    await seeded.pool.end();
  });

  it("refuses a run whose order left the queue, and says where it went", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE work_orders SET state = 'blocked' WHERE id = $1", [
      seeded.design.id,
    ]);

    const outcome = await claimOnce(seeded);
    expect(outcome.claim).toBeNull();
    expect(outcome.rejected.map((entry) => entry.code)).toEqual(["order-not-queued"]);
    expect(outcome.rejected[0]?.detail).toContain("blocked");
    expect(await leaseCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses a spec that no longer hashes the same", async () => {
    const seeded = await seed();
    await seeded.pool.query(
      `UPDATE runs SET spec = jsonb_set(spec, '{goal}', '"偷改的目标"') WHERE id = $1`,
      [seeded.runId],
    );

    const outcome = await claimOnce(seeded);
    expect(outcome.claim).toBeNull();
    expect(outcome.rejected.map((entry) => entry.code)).toEqual(["spec-invalid"]);
    expect(await leaseCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });

  it("never hands a claim to anyone but a runner", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      claimRun(deps(seeded.pool), alice, { instances: ["codex-primary"], workerId: "w" }),
      "FORBIDDEN",
    );
    expect(error.message).toContain("Runner");
    await seeded.pool.end();
  });

  it("validates the worker id and the instance list before touching the queue", async () => {
    const seeded = await seed();

    const noWorker = claimRun(deps(seeded.pool), runnerA, { instances: ["codex-primary"], workerId: "  " });
    expect((await expectApiError(noWorker, "VALIDATION_FAILED")).details).toEqual({ field: "workerId" });

    const noInstances = claimRun(deps(seeded.pool), runnerA, { instances: [], workerId: "w" });
    expect((await expectApiError(noInstances, "VALIDATION_FAILED")).details).toEqual({
      field: "instances",
    });

    const tooMany = claimRun(deps(seeded.pool), runnerA, {
      instances: Array.from({ length: 17 }, (_, index) => `i-${index}`),
      workerId: "w",
    });
    await expectApiError(tooMany, "VALIDATION_FAILED");
    expect(await leaseCount(seeded.pool)).toBe(0);
    await seeded.pool.end();
  });
});

describe("RP-Q02 the tables refuse what the code refuses", () => {
  it("keeps one active lease per run at the schema level", async () => {
    const seeded = await seed();
    await claimOnce(seeded);

    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until)
         VALUES (gen_random_uuid(), $1, $2, $3, 2, 'worker-2', $4, 999, 'active', now(), now() + interval '60 seconds')`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_leases_one_active/);
    await seeded.pool.end();
  });

  it("refuses a lease whose window is empty or whose closure is inconsistent", async () => {
    const seeded = await seed();

    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'w', $4, 1, 'active', now(), now())`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_leases_window/);

    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until, closed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'w', $4, 1, 'active', now(), now() + interval '60 seconds', now())`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_leases_closed_consistency/);
    await seeded.pool.end();
  });

  it("keeps the capacity table a singleton with a sane budget", async () => {
    const seeded = await seed();

    await expect(
      seeded.pool.query("INSERT INTO runner_capacity (id, max_runs) VALUES (false, 2)"),
    ).rejects.toThrow(/runner_capacity_singleton/);
    await expect(seeded.pool.query("UPDATE runner_capacity SET max_runs = 0")).rejects.toThrow(
      /runner_capacity_positive/,
    );
    await expect(seeded.pool.query("UPDATE runner_capacity SET max_runs = 4096")).rejects.toThrow(
      /runner_capacity_sane/,
    );
    await seeded.pool.end();
  });

  it("mints fences that stay inside a JS-safe integer", () => {
    for (let index = 0; index < 200; index += 1) {
      const fence = Number(mintFence());
      expect(Number.isSafeInteger(fence)).toBe(true);
      expect(fence).toBeGreaterThanOrEqual(1);
      expect(fence).toBeLessThan(2 ** 47);
    }
    expect(mintOwner()).not.toBe(mintOwner());
  });
});
