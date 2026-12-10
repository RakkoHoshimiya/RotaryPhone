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
import { createPackage, updatePackageDraft, type TaskPackage } from "@rotaryphone/api/packages/draft";
import {
  PUBLICATION_POLICY_VERSION,
  PUBLICATION_STATES,
  listPublications,
  publishPackage,
  readPublication,
  readPublicationForOrder,
  readVerificationProfileFor,
  setVerificationProfile,
  snapshotHash,
  type PackagePublication,
  type PublicationSnapshot,
} from "@rotaryphone/api/packages/publish";

/**
 * Publication is where a task package stops being a selection and becomes a
 * record. Everything that matters about it is database behaviour — append-only
 * rows, a revision counter that cannot go backwards, a hash that has to match
 * on read — so this suite runs against real PostgreSQL.
 *
 * The acceptance criteria this pins down:
 *  - concurrent publication leaves exactly one revision;
 *  - a development order without an approved implementation plan cannot be
 *    published;
 *  - the stored hash stays consistent with the stored snapshot, and a hand
 *    edited snapshot is refused rather than served.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["022-document-revisions", "022-document-revisions.sql"],
  ["023-document-review", "023-document-review.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["031-work-order-dependencies", "031-work-order-dependencies.sql"],
  ["032-task-package-drafts", "032-task-package-drafts.sql"],
  ["033-package-publications", "033-package-publications.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w05_${process.pid}_${schemaCounter++}`;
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

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  dev1: WorkOrder;
  dev2: WorkOrder;
}

async function seed(): Promise<Seeded> {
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

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design: await make("design", ["设计标准"], "design-1"),
    dev1: await make("development", ["AC-01 通过"], "dev-1"),
    dev2: await make("development", ["AC-02 通过"], "dev-2"),
  };
}

async function approveDocument(
  pool: Pool,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan" | "acceptance_report",
  key: string,
): Promise<{ id: string; sha256: string }> {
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
  return { id: document.id, sha256: state.approvedSha as string };
}

async function registerProfile(pool: Pool, projectId: string, assertions = ["AC-01", "AC-02"]): Promise<void> {
  await setVerificationProfile({ pool }, alice, projectId, {
    profileRev: 3,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "b".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: assertions,
    auxiliaryCommands: ["npm run lint"],
  });
}

async function planningPackage(
  pool: Pool,
  projectId: string,
  featureId: string,
  design: WorkOrder,
  commandKey = "pkg-planning",
): Promise<TaskPackage> {
  // The key is part of the test: reusing one replays the receipt and hands back
  // the earlier package, which is correct but not what a "new draft" test wants.
  return createPackage({ pool }, alice, projectId, {
    featureId,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey,
  });
}

async function deliveryPackage(pool: Pool, projectId: string, featureId: string, ids: string[]): Promise<TaskPackage> {
  return createPackage({ pool }, alice, projectId, {
    featureId,
    kind: "delivery",
    workOrderIds: ids,
    commandKey: `pkg-delivery-${ids.join("-")}`,
  });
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

describe("RP-W05 policy", () => {
  it("names the publication policy version and the package states", () => {
    expect(PUBLICATION_POLICY_VERSION).toBe(1);
    expect(PUBLICATION_STATES).toEqual(["draft", "published", "superseded"]);
  });

  it("hashes the snapshot independently of key order", () => {
    const base: PublicationSnapshot = {
      packageId: "p",
      projectId: "j",
      featureId: "f",
      kind: "planning",
      revision: 1,
      policyVersion: 1,
      documents: [],
      verification: null,
      pilot: null,
      orders: [],
      dependencies: [],
    };
    const reordered: PublicationSnapshot = JSON.parse(
      JSON.stringify({
        dependencies: [],
        orders: [],
        pilot: null,
        verification: null,
        documents: [],
        policyVersion: 1,
        revision: 1,
        kind: "planning",
        featureId: "f",
        projectId: "j",
        packageId: "p",
      }),
    ) as PublicationSnapshot;
    expect(snapshotHash(reordered)).toBe(snapshotHash(base));
  });

  it("changes the hash when anything a runner could act on changes", () => {
    const order = {
      workOrderId: "w",
      number: 1,
      key: "WO-001",
      type: "development",
      title: "t",
      goal: "g",
      scope: "s",
      deliverables: ["d"],
      criteria: ["c"],
      inputs: {},
      mode: "agent",
      generation: 1,
    };
    const base: PublicationSnapshot = {
      packageId: "p",
      projectId: "j",
      featureId: "f",
      kind: "delivery",
      revision: 1,
      policyVersion: 1,
      documents: [],
      verification: null,
      pilot: null,
      orders: [order],
      dependencies: [],
    };
    const hashes = new Set([
      snapshotHash(base),
      snapshotHash({ ...base, orders: [{ ...order, goal: "改过的目标" }] }),
      snapshotHash({ ...base, orders: [{ ...order, criteria: ["c", "AC-09"] }] }),
      snapshotHash({ ...base, policyVersion: 2 }),
      snapshotHash({
        ...base,
        dependencies: [{ workOrderId: "w", dependsOnId: "x", requiredArtifacts: [] }],
      }),
    ]);
    expect(hashes.size).toBe(5);
  });
});

describe("RP-W05 refusals", () => {
  it("refuses a planning package without an approved requirement", async () => {
    const { pool, projectId, featureId, design } = await seed();
    const pkg = await planningPackage(pool, projectId, featureId, design);
    const error = await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "DEPENDENCY_NOT_READY",
    );
    expect((error.details as { missing?: string[] }).missing).toEqual(["requirement"]);
    await pool.end();
  });

  it("refuses a delivery package when the implementation plan is not approved", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await registerProfile(pool, projectId);
    const pkg = await deliveryPackage(pool, projectId, featureId, [dev1.id]);

    const error = await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "DEPENDENCY_NOT_READY",
    );
    expect((error.details as { missing?: string[] }).missing).toEqual(["plan"]);
    await pool.end();
  });

  it("refuses a test package when the project has no verification profile", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    const pkg = await deliveryPackage(pool, projectId, featureId, [dev1.id]);

    const error = await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "DEPENDENCY_NOT_READY",
    );
    expect((error.details as { field?: string }).field).toBe("verification");
    await pool.end();
  });

  it("refuses a verification profile with no required assertions", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    await registerProfile(pool, projectId, []);
    const pkg = await deliveryPackage(pool, projectId, featureId, [dev1.id]);

    await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses when a required assertion is named by no work order", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    // AC-09 is required by the profile but no criterion mentions it, so a green
    // suite would prove nothing about it.
    await registerProfile(pool, projectId, ["AC-01", "AC-09"]);
    const pkg = await deliveryPackage(pool, projectId, featureId, [dev1.id]);

    const error = await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { uncovered?: string[] }).uncovered).toEqual(["AC-09"]);
    await pool.end();
  });

  it("refuses a change package without pilot roles", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    await registerProfile(pool, projectId);
    const pkg = await createPackage({ pool }, alice, projectId, {
      featureId,
      kind: "change",
      workOrderIds: [dev1.id],
      commandKey: "pkg-change",
    });

    await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses a pilot whose two roles are the same person", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    await registerProfile(pool, projectId);
    const pkg = await createPackage({ pool }, alice, projectId, {
      featureId,
      kind: "change",
      workOrderIds: [dev1.id],
      commandKey: "pkg-change",
    });

    await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, {
        pilot: { caseMaintainer: "bob@example.test", ruleChangeApprover: "bob@example.test" },
        commandKey: "pub-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses to publish a package whose work order has already moved on", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await pool.query("UPDATE work_orders SET state = 'running' WHERE id = $1", [design.id]);

    const error = await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "CONFLICT",
    );
    expect((error.details as { state?: string }).state).toBe("running");
    await pool.end();
  });

  it("refuses a viewer, and hides a package that is not in this project", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    await expectApiError(
      publishPackage({ pool }, dave, projectId, pkg.id, { commandKey: "pub-1" }),
      "FORBIDDEN",
    );
    await expectApiError(
      publishPackage({ pool }, alice, projectId, "00000000-0000-4000-8000-000000000000", {
        commandKey: "pub-1",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });
});

describe("RP-W05 publishing", () => {
  it("publishes a planning package, freezes its text and moves the orders to ready", async () => {
    const { pool, projectId, featureId, design } = await seed();
    const requirement = await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    const result = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    expect(result.revision).toBe(1);
    expect(result.reused).toBe(false);
    expect(result.readyIds).toEqual([design.id]);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

    const publication = await readPublication({ pool }, alice, projectId, pkg.id);
    expect(publication.revision).toBe(1);
    expect(publication.sha256).toBe(result.sha256);
    expect(publication.policyVersion).toBe(PUBLICATION_POLICY_VERSION);
    expect(publication.documents).toEqual([
      { documentId: requirement.id, kind: "requirement", revision: 1, sha256: requirement.sha256 },
    ]);
    // The frozen order keeps the goal, the scope and the evidence requirement:
    // those are exactly what a runner would otherwise have to re-read live.
    expect(publication.snapshot.orders[0]).toMatchObject({
      workOrderId: design.id,
      key: design.key,
      goal: "design 目标",
      scope: "design 范围",
      deliverables: ["design 交付物"],
      criteria: ["设计标准"],
    });
    expect(publication.snapshot.verification).toBeNull();

    const orders = await pool.query<{ state: string; published_revision: number }>(
      "SELECT state, published_revision FROM work_orders WHERE id = $1",
      [design.id],
    );
    expect(orders.rows[0]).toEqual({ state: "ready", published_revision: 1 });

    const packages = await pool.query<{ state: string; revision: number }>(
      "SELECT state, revision FROM task_packages WHERE id = $1",
      [pkg.id],
    );
    expect(packages.rows[0]).toEqual({ state: "published", revision: 1 });

    const events = await readEvents(pool, projectId, {});
    const published = events.events.filter((event) => event.type === "package.published");
    expect(published).toHaveLength(1);
    expect(published[0]?.summary).toMatchObject({ revision: 1, kind: "planning", policyVersion: 1 });
    await pool.end();
  });

  it("freezes the verification profile and the pilot roles into the snapshot", async () => {
    const { pool, projectId, featureId, dev1 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    // dev1's criterion names AC-01 only, so the profile must require exactly that.
    await registerProfile(pool, projectId, ["AC-01"]);
    const pkg = await createPackage({ pool }, alice, projectId, {
      featureId,
      kind: "change",
      workOrderIds: [dev1.id],
      commandKey: "pkg-change",
    });

    await publishPackage({ pool }, alice, projectId, pkg.id, {
      pilot: { caseMaintainer: "bob@example.test", ruleChangeApprover: "carol@example.test" },
      commandKey: "pub-1",
    });

    const publication = await readPublication({ pool }, alice, projectId, pkg.id);
    expect(publication.verification).toMatchObject({
      profileRev: 3,
      trustedEntry: "run-suite.sh",
      requiredAssertions: ["AC-01"],
      // Candidate-repository self-tests are recorded to be shown, never run.
      auxiliaryCommands: ["npm run lint"],
    });
    expect(publication.pilot).toEqual({
      caseMaintainer: "bob@example.test",
      ruleChangeApprover: "carol@example.test",
    });
  });

  it("keeps an order out of readyIds while a dependency is unfinished", async () => {
    const { pool, projectId, featureId, dev1, dev2 } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    await approveDocument(pool, projectId, featureId, "plan", "plan-1");
    await registerProfile(pool, projectId);
    const pkg = await deliveryPackage(pool, projectId, featureId, [dev1.id, dev2.id]);
    await pool.query(
      "INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by) VALUES ($1,$2,$3,'[]'::jsonb,$4)",
      [projectId, dev2.id, dev1.id, alice.id],
    );

    const result = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    // dev2 waits on dev1, so only dev1 can start. Both are published; readiness
    // is a separate question from publication.
    expect(result.readyIds).toEqual([dev1.id]);
    const publication = await readPublication({ pool }, alice, projectId, pkg.id);
    expect(publication.snapshot.dependencies).toEqual([
      { workOrderId: dev2.id, dependsOnId: dev1.id, requiredArtifacts: [] },
    ]);

    // Dropping the edge is a real content change, so it republishes as revision
    // 2 and both orders become startable. (Marking dev1 done would also unblock
    // dev2, but a done order cannot be re-pointed at new package text — the
    // gate above refuses it, which is its own test.)
    await pool.query("DELETE FROM work_order_dependencies WHERE work_order_id = $1", [dev2.id]);
    const again = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-2" });
    expect(again.reused).toBe(false);
    expect(again.revision).toBe(2);
    expect(again.readyIds).toEqual([dev1.id, dev2.id]);
    await pool.end();
  });

  it("frees the single-draft slot so the feature can be packaged again", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    const next = await planningPackage(pool, projectId, featureId, design, "pkg-planning-2");
    expect(next.id).not.toBe(pkg.id);
    expect(next.state).toBe("draft");
    expect(next.revision).toBe(0);
    await pool.end();
  });

  it("refuses to publish an empty or superseded package", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await pool.query("DELETE FROM task_package_items WHERE package_id = $1", [pkg.id]);

    await expectApiError(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });
});

describe("RP-W05 idempotency", () => {
  it("returns the same revision for a replayed command key", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    const first = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    const second = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    expect(second).toEqual(first);

    const rows = await pool.query("SELECT 1 FROM package_publications WHERE package_id = $1", [pkg.id]);
    expect(rows.rowCount).toBe(1);
    await pool.end();
  });

  it("treats identical content under a new command key as the same revision", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    const first = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    const second = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-2" });
    expect(second.revision).toBe(first.revision);
    expect(second.sha256).toBe(first.sha256);
    expect(second.reused).toBe(true);
    await pool.end();
  });

  it("leaves exactly one revision when two publishers race", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    const results = await Promise.allSettled([
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "race-a" }),
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "race-b" }),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof publishPackage>>> =>
        result.status === "fulfilled",
    );
    // The loser either waits and sees the same content (reused) or fails on the
    // lock; what must never happen is two revisions of the same agreement.
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect(fulfilled.every((result) => result.value.revision === 1)).toBe(true);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ApiError);
    }

    const rows = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM package_publications WHERE package_id = $1",
      [pkg.id],
    );
    expect(rows.rows[0]?.count).toBe("1");
    await pool.end();
  });
});

describe("RP-W05 history", () => {
  it("keeps the earlier revision readable and hash-consistent after a new one", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);

    const first = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });
    // Simulate an author correcting the order's goal. Because the work order is
    // already ready, the correction has to go through a re-publish to be part of
    // the record at all; updating the row alone would leave the publication
    // claiming text the order no longer has.
    await pool.query("UPDATE work_orders SET goal = '改过的目标' WHERE id = $1", [design.id]);
    const second = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-2" });
    expect(second.revision).toBe(2);
    expect(second.sha256).not.toBe(first.sha256);

    const older = await readPublication({ pool }, alice, projectId, pkg.id, 1);
    expect(older.sha256).toBe(first.sha256);
    expect(older.snapshot.orders[0]?.goal).toBe("design 目标");

    const all = await listPublications({ pool }, alice, projectId, pkg.id);
    expect(all.map((publication) => publication.revision)).toEqual([2, 1]);
    expect(all[0]?.snapshot.orders[0]?.goal).toBe("改过的目标");
    await pool.end();
  });

  it("refuses a snapshot that was edited underneath the hash", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    // The append-only trigger blocks this, which is the point — so the test has
    // to step around it the way a hand-run fix-up script would (superuser
    // disables the trigger, edits, re-enables). The read path must still notice.
    await pool.query("ALTER TABLE package_publications DISABLE TRIGGER package_publications_no_update");
    await pool.query(
      "UPDATE package_publications SET snapshot = jsonb_set(snapshot, '{orders,0,goal}', '\"偷改的目标\"') WHERE package_id = $1",
      [pkg.id],
    );
    await pool.query("ALTER TABLE package_publications ENABLE TRIGGER package_publications_no_update");

    const error = await expectApiError(
      readPublication({ pool }, alice, projectId, pkg.id),
      "INTERNAL",
    );
    expect(error.message).toContain("哈希不一致");
    await pool.end();
  });

  it("forbids editing a publication row at all", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    await expect(
      pool.query("UPDATE package_publications SET sha256 = $2 WHERE package_id = $1", [
        pkg.id,
        "c".repeat(64),
      ]),
    ).rejects.toThrow(/append-only/);
    await pool.end();
  });

  it("will not let a package's revision counter go backwards", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    await expect(
      pool.query("UPDATE task_packages SET revision = 0 WHERE id = $1", [pkg.id]),
    ).rejects.toThrow(/cannot go backwards/);
    await pool.end();
  });

  it("finds the publication a work order was dispatched under", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    const result = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    const publication: PackagePublication | null = await readPublicationForOrder(
      { pool },
      alice,
      projectId,
      design.id,
    );
    expect(publication?.packageId).toBe(pkg.id);
    expect(publication?.sha256).toBe(result.sha256);
    await pool.end();
  });
});

describe("RP-W05 verification profile", () => {
  it("records the profile once per project and reads it back", async () => {
    const { pool, projectId } = await seed();
    const profile = await readVerificationProfileFor({ pool }, alice, projectId);
    expect(profile).toBeNull();

    await registerProfile(pool, projectId);
    const stored = await readVerificationProfileFor({ pool }, alice, projectId);
    expect(stored).toMatchObject({
      profileRev: 3,
      suiteRef: "suites/acceptance",
      requiredAssertions: ["AC-01", "AC-02"],
      updatedBy: alice.id,
    });
    await pool.end();
  });

  it("only lets an owner register it", async () => {
    const { pool, projectId } = await seed();
    await expectApiError(
      setVerificationProfile({ pool }, bob, projectId, {
        profileRev: 1,
        imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
        suiteRef: "s",
        suiteDigest: "b".repeat(64),
        trustedEntry: "run.sh",
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("refuses a mutable image reference and a bad digest", async () => {
    const { pool, projectId } = await seed();
    await expectApiError(
      setVerificationProfile({ pool }, alice, projectId, {
        profileRev: 1,
        imageDigest: "ghcr.io/rotaryphone/verify:latest",
        suiteRef: "s",
        suiteDigest: "b".repeat(64),
        trustedEntry: "run.sh",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      setVerificationProfile({ pool }, alice, projectId, {
        profileRev: 1,
        imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
        suiteRef: "s",
        suiteDigest: "not-a-digest",
        trustedEntry: "run.sh",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });
});

describe("RP-W05 schema", () => {
  it("rejects a duplicate revision number and a bad hash shape", async () => {
    const { pool, projectId, featureId, design } = await seed();
    await approveDocument(pool, projectId, featureId, "requirement", "req-1");
    const pkg = await planningPackage(pool, projectId, featureId, design);
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    const row = await pool.query<{ id: string }>(
      "SELECT id FROM package_publications WHERE package_id = $1",
      [pkg.id],
    );
    await expect(
      pool.query(
        `INSERT INTO package_publications (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
         VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, $3, 'planning', 1, $4, '{}'::jsonb, 1, 'x')`,
        [projectId, pkg.id, featureId, "d".repeat(64)],
      ),
    ).rejects.toThrow(/package_publications_identity/);

    await expect(
      pool.query(
        `INSERT INTO package_publications (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
         VALUES ('22222222-2222-4222-8222-222222222222', $1, $2, $3, 'planning', 9, 'short', '{}'::jsonb, 1, 'x')`,
        [projectId, pkg.id, featureId],
      ),
    ).rejects.toThrow(/package_publications_sha_shape|invalid input/);
    expect(row.rowCount).toBe(1);
    await pool.end();
  });
});
