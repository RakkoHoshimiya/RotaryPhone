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
import { replaceDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import {
  countWorkOrders,
  decodeWorkOrderCursor,
  encodeWorkOrderCursor,
  listWorkOrderPage,
  readProjectDependencyGraph,
  readWorkOrderDependencies,
  type WorkOrderListQuery,
  type WorkOrderPage,
} from "@rotaryphone/api/work-orders/query";

/**
 * The list is the only read that has to be *consistent with itself*: a page, its
 * dependency counters and the event watermark must come from one snapshot, or a
 * client resumes the event stream from a point before the rows it is showing.
 * That property only exists against a real PostgreSQL, so the whole suite is an
 * integration test.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["031-work-order-dependencies", "031-work-order-dependencies.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W09 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_w09_${process.pid}_${schemaCounter++}`;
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
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const erin: Principal = { kind: "human", id: "erin@example.test" };

interface Seeded {
  pool: Pool;
  alpha: { id: string };
  beta: { id: string };
  feature: { id: string };
  otherFeature: { id: string };
  /** WO-001..WO-006 in alpha, in number order: design, development, test, acceptance, development, design. */
  orders: WorkOrder[];
  betaOrder: WorkOrder;
}

async function seed(pool?: Pool): Promise<Seeded> {
  const seeded = pool === undefined ? (await freshSchema()).pool : pool;
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool: seeded });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: seeded });
  await seeded.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );

  const feature = await createFeature({ pool: seeded }, alice, alpha.id, {
    title: "列表与依赖",
    ownerId: alice.id,
    summary: "",
  });
  // A second feature so that "filter by feature" is not the same question as
  // "filter by owner": this one belongs to bob.
  const otherFeature = await createFeature({ pool: seeded }, alice, alpha.id, {
    title: "另一个功能",
    ownerId: bob.id,
    summary: "",
  });
  const betaFeature = await createFeature({ pool: seeded }, erin, beta.id, {
    title: "另一个项目",
    ownerId: erin.id,
  });

  const orders: WorkOrder[] = [];
  const plan: Array<[string, string]> = [
    ["design", feature.id],
    ["development", feature.id],
    ["test", feature.id],
    ["acceptance", feature.id],
    ["development", otherFeature.id],
    ["design", otherFeature.id],
  ];
  for (const [index, [type, featureId]] of plan.entries()) {
    orders.push(
      await createWorkOrder({ pool: seeded }, alice, alpha.id, {
        type: type as "design" | "development" | "test" | "acceptance",
        title: `${type} 单 ${index + 1}`,
        goal: `${type} 目标`,
        scope: `${type} 范围`,
        deliverables: [`${type} 交付物`],
        criteria: [`${type} 标准`],
        featureId,
        commandKey: `k-${index}`,
      }),
    );
  }
  const betaOrder = await createWorkOrder({ pool: seeded }, erin, beta.id, {
    type: "development",
    title: "beta 单",
    goal: "beta 目标",
    scope: "beta 范围",
    deliverables: ["beta 交付物"],
    criteria: ["beta 标准"],
    featureId: betaFeature.id,
    commandKey: "k-beta",
  });

  return { pool: seeded, alpha, beta, feature, otherFeature, orders, betaOrder };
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

function keys(page: WorkOrderPage): string[] {
  return page.workOrders.map((order) => order.key);
}

/** Moves orders into arbitrary states; the API has no endpoint for this yet (RP-W05 does). */
async function setState(pool: Pool, workOrderId: string, state: string): Promise<void> {
  await pool.query("UPDATE work_orders SET state = $2 WHERE id = $1::uuid", [workOrderId, state]);
}

describe("RP-W09 listing", () => {
  it("lists a whole project in number order with a watermark", async () => {
    const { pool, alpha, orders } = await seed();

    const page = await listWorkOrderPage({ pool }, alice, alpha.id);

    expect(keys(page)).toEqual(orders.map((order) => order.key));
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    // The watermark is the highest seq the project has produced, not "0".
    expect(Number(page.eventWatermark)).toBeGreaterThan(0);
    expect(page.workOrders[0]).toMatchObject({
      type: "design",
      title: "design 单 1",
      state: "draft",
      mode: "agent",
      ownerId: alice.id,
      prerequisites: 0,
      blocking: 0,
    });
    await pool.end();
  });

  it("narrows by one state and by a comma-separated set of states", async () => {
    const { pool, alpha, orders } = await seed();
    await setState(pool, orders[0]!.id, "ready");
    await setState(pool, orders[1]!.id, "running");
    await setState(pool, orders[2]!.id, "ready");

    const single = await listWorkOrderPage({ pool }, alice, alpha.id, { state: "ready" });
    expect(keys(single)).toEqual([orders[0]!.key, orders[2]!.key]);

    const both = await listWorkOrderPage({ pool }, alice, alpha.id, { states: "ready,running" });
    expect(keys(both)).toEqual([orders[0]!.key, orders[1]!.key, orders[2]!.key]);

    await pool.end();
  });

  it("narrows by type, by feature and by owner independently", async () => {
    const { pool, alpha, feature, otherFeature, orders } = await seed();

    const development = await listWorkOrderPage({ pool }, alice, alpha.id, { type: "development" });
    expect(keys(development)).toEqual([orders[1]!.key, orders[4]!.key]);

    const designOrTest = await listWorkOrderPage({ pool }, alice, alpha.id, { types: "design,test" });
    expect(keys(designOrTest)).toEqual([orders[0]!.key, orders[2]!.key, orders[5]!.key]);

    const byFeature = await listWorkOrderPage({ pool }, alice, alpha.id, { featureId: otherFeature.id });
    expect(keys(byFeature)).toEqual([orders[4]!.key, orders[5]!.key]);

    // Both features belong to different people, so owner and feature are
    // genuinely different questions here.
    const byOwner = await listWorkOrderPage({ pool }, alice, alpha.id, { owner: bob.id });
    expect(keys(byOwner)).toEqual([orders[4]!.key, orders[5]!.key]);
    expect(byOwner.workOrders.every((order) => order.featureId === otherFeature.id)).toBe(true);

    const alicesOrders = await listWorkOrderPage({ pool }, alice, alpha.id, { owner: alice.id });
    expect(keys(alicesOrders)).toEqual([orders[0]!.key, orders[1]!.key, orders[2]!.key, orders[3]!.key]);
    expect(alicesOrders.workOrders.every((order) => order.featureId === feature.id)).toBe(true);

    await pool.end();
  });

  it("combines every filter at once", async () => {
    const { pool, alpha, otherFeature, orders } = await seed();
    await setState(pool, orders[4]!.id, "ready");
    await setState(pool, orders[5]!.id, "running");

    const page = await listWorkOrderPage({ pool }, alice, alpha.id, {
      states: "ready,running",
      types: "development",
      featureId: otherFeature.id,
      owner: bob.id,
    });

    expect(keys(page)).toEqual([orders[4]!.key]);
    await pool.end();
  });

  it("rejects an unknown state or type instead of returning an empty page", async () => {
    const { pool, alpha } = await seed();

    const state = await expectApiError(
      listWorkOrderPage({ pool }, alice, alpha.id, { state: "runing" }),
      "VALIDATION_FAILED",
    );
    expect(state.details).toMatchObject({ field: "states", value: "runing" });

    const type = await expectApiError(
      listWorkOrderPage({ pool }, alice, alpha.id, { types: "development,deploy" }),
      "VALIDATION_FAILED",
    );
    expect(type.details).toMatchObject({ field: "types", value: "deploy" });

    const empty = await expectApiError(
      listWorkOrderPage({ pool }, alice, alpha.id, { states: " , " }),
      "VALIDATION_FAILED",
    );
    expect(empty.details).toMatchObject({ field: "states" });

    await pool.end();
  });

  it("rejects a bad limit and a bad cursor", async () => {
    const { pool, alpha } = await seed();

    for (const limit of [0, -1, 1.5, "many", 101]) {
      const error = await expectApiError(
        listWorkOrderPage({ pool }, alice, alpha.id, { limit }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ field: "limit" });
    }

    const blank = await expectApiError(
      listWorkOrderPage({ pool }, alice, alpha.id, { cursor: "" }),
      "VALIDATION_FAILED",
    );
    expect(blank.details).toMatchObject({ field: "cursor" });

    // Correctly encrypted, wrong contents: it must fail loudly rather than
    // decode to a number nobody meant.
    const forged = Buffer.from("wo:not-a-number", "utf8").toString("base64url");
    const bad = await expectApiError(
      listWorkOrderPage({ pool }, alice, alpha.id, { cursor: forged }),
      "VALIDATION_FAILED",
    );
    expect(bad.details).toMatchObject({ field: "cursor" });

    await pool.end();
  });

  it("pages without repeating or skipping a row", async () => {
    const { pool, alpha, orders } = await seed();

    const first = await listWorkOrderPage({ pool }, alice, alpha.id, { limit: 2 });
    expect(keys(first)).toEqual([orders[0]!.key, orders[1]!.key]);
    expect(first.hasMore).toBe(true);

    const second = await listWorkOrderPage({ pool }, alice, alpha.id, {
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(keys(second)).toEqual([orders[2]!.key, orders[3]!.key]);

    const third = await listWorkOrderPage({ pool }, alice, alpha.id, {
      limit: 2,
      cursor: second.nextCursor as string,
    });
    expect(keys(third)).toEqual([orders[4]!.key, orders[5]!.key]);
    // Exactly full: the extra row is missing, so there is nothing more.
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();

    await pool.end();
  });

  it("keeps a cursor valid when an order is drafted between pages", async () => {
    const { pool, alpha, feature, orders } = await seed();

    const first = await listWorkOrderPage({ pool }, alice, alpha.id, { limit: 3 });
    expect(keys(first)).toEqual([orders[0]!.key, orders[1]!.key, orders[2]!.key]);

    // A new order takes the next number, so it sorts *after* everything already
    // shown: the cursor still means "everything above WO-003".
    const inserted = await createWorkOrder({ pool }, alice, alpha.id, {
      type: "test",
      title: "插入的单",
      goal: "目标",
      scope: "范围",
      deliverables: ["交付物"],
      criteria: ["标准"],
      featureId: feature.id,
      commandKey: "k-inserted",
    });
    expect(inserted.number).toBe(7);

    const second = await listWorkOrderPage({ pool }, alice, alpha.id, {
      limit: 3,
      cursor: first.nextCursor as string,
    });
    expect(keys(second)).toEqual([orders[3]!.key, orders[4]!.key, orders[5]!.key]);

    const third = await listWorkOrderPage({ pool }, alice, alpha.id, {
      limit: 3,
      cursor: second.nextCursor as string,
    });
    expect(keys(third)).toEqual([inserted.key]);

    const everything = [
      ...keys(first),
      ...keys(second),
      ...keys(third),
    ];
    expect(new Set(everything).size).toBe(7);

    await pool.end();
  });

  it("round-trips its own cursor format and nothing else", () => {
    expect(decodeWorkOrderCursor(encodeWorkOrderCursor(42))).toBe(42);
    expect(() => decodeWorkOrderCursor("42")).toThrow(ApiError);
    expect(() => decodeWorkOrderCursor(encodeWorkOrderCursor(0))).toThrow(ApiError);
  });

  it("reports the watermark it read at, not a later one", async () => {
    const { pool, alpha, feature } = await seed();

    const before = await listWorkOrderPage({ pool }, alice, alpha.id);
    await createWorkOrder({ pool }, alice, alpha.id, {
      type: "design",
      title: "之后建的单",
      goal: "目标",
      scope: "范围",
      deliverables: ["交付物"],
      criteria: ["标准"],
      featureId: feature.id,
      commandKey: "k-later",
    });
    const after = await listWorkOrderPage({ pool }, alice, alpha.id);

    expect(Number(after.eventWatermark)).toBeGreaterThan(Number(before.eventWatermark));

    // And the events at or below the watermark are exactly the ones the page
    // was consistent with.
    const events = await readEvents(pool, alpha.id, { after: before.eventWatermark });
    expect(events.events.length).toBeGreaterThan(0);

    await pool.end();
  });

  it("counts prerequisites and distinguishes the ones that still block", async () => {
    const { pool, alpha, orders } = await seed();
    await replaceDependencies({ pool }, alice, alpha.id, orders[3]!.id, {
      dependencies: [{ dependsOnId: orders[0]!.id }, { dependsOnId: orders[1]!.id }],
      commandKey: "dep-1",
    });
    await setState(pool, orders[0]!.id, "done");

    const page = await listWorkOrderPage({ pool }, alice, alpha.id);
    const acceptance = page.workOrders.find((order) => order.id === orders[3]!.id);
    expect(acceptance).toMatchObject({ prerequisites: 2, blocking: 1 });

    // The predecessor itself waits for nobody.
    const design = page.workOrders.find((order) => order.id === orders[0]!.id);
    expect(design).toMatchObject({ prerequisites: 0, blocking: 0 });

    await pool.end();
  });

  it("hides another project's work orders from a member of this one", async () => {
    const { pool, alpha, beta, betaOrder } = await seed();

    const page = await listWorkOrderPage({ pool }, alice, alpha.id);
    expect(page.workOrders.map((order) => order.id)).not.toContain(betaOrder.id);

    // Being a member of alpha grants nothing in beta.
    await expectApiError(listWorkOrderPage({ pool }, alice, beta.id), "NOT_FOUND");
    // And a stranger sees nothing at all.
    await expectApiError(listWorkOrderPage({ pool }, erin, alpha.id), "NOT_FOUND");

    await pool.end();
  });

  it("lets a viewer read but not a stranger", async () => {
    const { pool, alpha } = await seed();

    const page = await listWorkOrderPage({ pool }, dave, alpha.id);
    expect(page.workOrders.length).toBe(6);

    await expectApiError(listWorkOrderPage({ pool }, erin, alpha.id), "NOT_FOUND");
    await pool.end();
  });

  it("counts what the project holds", async () => {
    const { pool, alpha } = await seed();
    expect(await countWorkOrders({ pool }, alice, alpha.id)).toBe(6);
    await expectApiError(countWorkOrders({ pool }, erin, alpha.id), "NOT_FOUND");
    await pool.end();
  });
});

describe("RP-W09 dependency view", () => {
  it("shows both directions with enough identity to render", async () => {
    const { pool, alpha, orders } = await seed();
    await replaceDependencies({ pool }, alice, alpha.id, orders[2]!.id, {
      dependencies: [{ dependsOnId: orders[0]!.id, requiredArtifacts: ["design.md"] }],
      commandKey: "dep-2",
    });
    await replaceDependencies({ pool }, alice, alpha.id, orders[3]!.id, {
      dependencies: [{ dependsOnId: orders[2]!.id }],
      commandKey: "dep-3",
    });

    const view = await readWorkOrderDependencies({ pool }, alice, alpha.id, orders[2]!.id);

    expect(view.key).toBe(orders[2]!.key);
    expect(view.prerequisites).toEqual([
      {
        workOrderId: orders[0]!.id,
        key: orders[0]!.key,
        title: "design 单 1",
        type: "design",
        state: "draft",
        ownerId: alice.id,
        finished: false,
        requiredArtifacts: ["design.md"],
      },
    ]);
    expect(view.dependents.map((node) => node.key)).toEqual([orders[3]!.key]);
    expect(view.unblocked).toBe(false);
    expect(Number(view.eventWatermark)).toBeGreaterThan(0);

    await pool.end();
  });

  it("reports an order with no edges as unblocked and empty", async () => {
    const { pool, alpha, orders } = await seed();

    const view = await readWorkOrderDependencies({ pool }, alice, alpha.id, orders[0]!.id);
    expect(view.prerequisites).toEqual([]);
    expect(view.dependents).toEqual([]);
    expect(view.unblocked).toBe(true);

    await pool.end();
  });

  it("becomes unblocked once every prerequisite is done", async () => {
    const { pool, alpha, orders } = await seed();
    await replaceDependencies({ pool }, alice, alpha.id, orders[2]!.id, {
      dependencies: [{ dependsOnId: orders[0]!.id }, { dependsOnId: orders[1]!.id }],
      commandKey: "dep-4",
    });

    expect((await readWorkOrderDependencies({ pool }, alice, alpha.id, orders[2]!.id)).unblocked).toBe(false);

    await setState(pool, orders[0]!.id, "done");
    expect((await readWorkOrderDependencies({ pool }, alice, alpha.id, orders[2]!.id)).unblocked).toBe(false);

    await setState(pool, orders[1]!.id, "done");
    const view = await readWorkOrderDependencies({ pool }, alice, alpha.id, orders[2]!.id);
    expect(view.unblocked).toBe(true);
    expect(view.prerequisites.every((node) => node.finished)).toBe(true);

    await pool.end();
  });

  it("hides the view for an order the caller cannot see", async () => {
    const { pool, alpha, beta, orders, betaOrder } = await seed();

    await expectApiError(
      readWorkOrderDependencies({ pool }, alice, alpha.id, betaOrder.id),
      "NOT_FOUND",
    );
    await expectApiError(
      readWorkOrderDependencies({ pool }, alice, beta.id, betaOrder.id),
      "NOT_FOUND",
    );
    const missing = await expectApiError(
      readWorkOrderDependencies({ pool }, alice, alpha.id, "00000000-0000-4000-8000-000000000000"),
      "NOT_FOUND",
    );
    expect(missing.message).toContain("工单不存在");

    // The viewer can still read.
    const view = await readWorkOrderDependencies({ pool }, dave, alpha.id, orders[0]!.id);
    expect(view.key).toBe(orders[0]!.key);

    await pool.end();
  });

  it("exposes the whole graph as edges", async () => {
    const { pool, alpha, orders } = await seed();
    await replaceDependencies({ pool }, alice, alpha.id, orders[2]!.id, {
      dependencies: [{ dependsOnId: orders[0]!.id }, { dependsOnId: orders[1]!.id }],
      commandKey: "dep-5",
    });
    await replaceDependencies({ pool }, alice, alpha.id, orders[3]!.id, {
      dependencies: [{ dependsOnId: orders[2]!.id }],
      commandKey: "dep-6",
    });

    const graph = await readProjectDependencyGraph({ pool }, alice, alpha.id);

    expect(graph.edges).toEqual(
      [
        { workOrderId: orders[2]!.id, dependsOnId: orders[0]!.id },
        { workOrderId: orders[2]!.id, dependsOnId: orders[1]!.id },
        { workOrderId: orders[3]!.id, dependsOnId: orders[2]!.id },
      ].sort((a, b) => a.workOrderId.localeCompare(b.workOrderId) || a.dependsOnId.localeCompare(b.dependsOnId)),
    );
    expect(Number(graph.eventWatermark)).toBeGreaterThan(0);

    await expectApiError(readProjectDependencyGraph({ pool }, erin, alpha.id), "NOT_FOUND");
    await pool.end();
  });
});

describe("RP-W09 query shape", () => {
  it("treats an empty filter list as absent only when it was not given", async () => {
    const { pool, alpha } = await seed();

    const absent: WorkOrderListQuery = {};
    expect(keys(await listWorkOrderPage({ pool }, alice, alpha.id, absent)).length).toBe(6);

    // An explicitly blank single value is still a client error: it means the
    // caller built the query wrong, and an unfiltered page would hide that.
    await expectApiError(listWorkOrderPage({ pool }, alice, alpha.id, { type: "" }), "VALIDATION_FAILED");
    await pool.end();
  });

  it("leaves an order without a feature unowned rather than guessing", async () => {
    const { pool, alpha } = await seed();
    await pool.query("UPDATE work_orders SET feature_id = NULL WHERE work_order_key = 'WO-006'");

    const page = await listWorkOrderPage({ pool }, alice, alpha.id);
    const orphan = page.workOrders.find((order) => order.key === "WO-006");
    expect(orphan?.featureId).toBeNull();
    expect(orphan?.ownerId).toBeNull();

    // And an owner filter cannot match it, because there is nobody to match.
    const byOwner = await listWorkOrderPage({ pool }, alice, alpha.id, { owner: alice.id });
    expect(byOwner.workOrders.map((order) => order.key)).not.toContain("WO-006");

    await pool.end();
  });
});
