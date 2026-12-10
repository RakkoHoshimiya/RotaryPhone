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
import {
  dependencyReadiness,
  readDependencies,
  replaceDependencies,
  type DependencyView,
} from "@rotaryphone/api/work-orders/replace-dependencies";
import {
  DependencyCycleError,
  SelfDependencyError,
  dependencyStatus,
  dependentsOf,
  findCycle,
  assertAcyclic,
  isReady,
  normaliseEdges,
  prerequisitesOf,
  transitivePrerequisites,
  type DependencyEdge,
} from "@rotaryphone/domain";

/**
 * Cycles, cross-project edges and readiness all depend on database behaviour
 * (composite keys, the project row lock, the receipt table), so this suite runs
 * against a real PostgreSQL. The domain half is exercised in the same file
 * because the whole point of the feature is that the *same* graph rules apply
 * whether they are checked in memory or against stored edges.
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
      `RP-W03 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_w03_${process.pid}_${schemaCounter++}`;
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
  /** Four work orders in alpha, WO-001..WO-004. */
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
    title: "依赖图",
    ownerId: alice.id,
    summary: "",
  });
  const betaFeature = await createFeature({ pool: seeded }, erin, beta.id, {
    title: "另一个项目",
    ownerId: erin.id,
  });

  const orders: WorkOrder[] = [];
  for (const type of ["design", "development", "test", "acceptance"] as const) {
    orders.push(
      await createWorkOrder({ pool: seeded }, alice, alpha.id, {
        type,
        title: `${type} 单`,
        goal: `${type} 目标`,
        scope: `${type} 范围`,
        deliverables: [`${type} 交付物`],
        criteria: [`${type} 标准`],
        featureId: feature.id,
        commandKey: `k-${type}`,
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

  return { pool: seeded, alpha, beta, orders, betaOrder };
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

function ids(view: DependencyView): string[] {
  return view.dependencies.map((dependency) => dependency.dependsOnId).sort();
}

describe("RP-W03 graph rules", () => {
  it("drops duplicate edges and sorts them", () => {
    const edges = normaliseEdges([
      { orderId: "b", dependsOnId: "a" },
      { orderId: "b", dependsOnId: "a" },
    ]);
    expect(edges).toEqual([{ orderId: "b", dependsOnId: "a" }]);
  });

  it("refuses a self edge instead of ignoring it", () => {
    expect(() => normaliseEdges([{ orderId: "a", dependsOnId: "a" }])).toThrow(SelfDependencyError);
  });

  it("finds no cycle in a chain or a diamond", () => {
    expect(
      findCycle([
        { orderId: "c", dependsOnId: "b" },
        { orderId: "b", dependsOnId: "a" },
      ]),
    ).toBeNull();
    // a is a prerequisite of both b and c, and both feed d: a diamond, not a loop.
    expect(
      findCycle([
        { orderId: "b", dependsOnId: "a" },
        { orderId: "c", dependsOnId: "a" },
        { orderId: "d", dependsOnId: "b" },
        { orderId: "d", dependsOnId: "c" },
      ]),
    ).toBeNull();
  });

  it("reports the cycle as a closed path", () => {
    const cycle = findCycle([
      { orderId: "b", dependsOnId: "a" },
      { orderId: "c", dependsOnId: "b" },
      { orderId: "a", dependsOnId: "c" },
    ]);
    expect(cycle).not.toBeNull();
    const path = cycle as string[];
    expect(path[0]).toBe(path[path.length - 1]);
    expect(new Set(path).size).toBe(path.length - 1);
  });

  it("finds a long cycle without recursing", () => {
    // 4000 nodes: a recursive walk would overflow the stack, and an overflow
    // inside a validator reads as "valid".
    const length = 4000;
    const edges: DependencyEdge[] = [];
    for (let index = 0; index < length; index += 1) {
      edges.push({ orderId: `n${index}`, dependsOnId: `n${(index + 1) % length}` });
    }
    const cycle = findCycle(edges);
    expect(cycle).not.toBeNull();
    expect((cycle as string[]).length).toBe(length + 1);
  });

  it("throws with the path when asserting acyclic", () => {
    expect(() =>
      assertAcyclic([
        { orderId: "a", dependsOnId: "b" },
        { orderId: "b", dependsOnId: "a" },
      ]),
    ).toThrow(DependencyCycleError);
  });

  it("inverts the relation for the reverse lookups", () => {
    const edges: DependencyEdge[] = [
      { orderId: "b", dependsOnId: "a" },
      { orderId: "c", dependsOnId: "a" },
      { orderId: "d", dependsOnId: "c" },
    ];
    expect(prerequisitesOf(edges, "b")).toEqual(["a"]);
    expect(dependentsOf(edges, "a")).toEqual(["b", "c"]);
    expect(transitivePrerequisites(edges, "d")).toEqual(["c", "a"]);
  });

  it("stays cycle-safe in the transitive walk", () => {
    const edges: DependencyEdge[] = [
      { orderId: "a", dependsOnId: "b" },
      { orderId: "b", dependsOnId: "a" },
    ];
    expect(transitivePrerequisites(edges, "a")).toEqual(["b", "a"]);
  });
});

describe("RP-W03 readiness", () => {
  it("is ready when every prerequisite is done", () => {
    const status = dependencyStatus(
      [{ workOrderId: "a" }, { workOrderId: "b", requiredArtifacts: ["build.log"] }],
      [
        { workOrderId: "a", state: "done" },
        { workOrderId: "b", state: "done", artifacts: [{ name: "build.log", verified: true }] },
      ],
    );
    expect(status).toEqual({ status: "ready", reasons: [] });
    expect(isReady(status)).toBe(true);
  });

  it("separates a missing predecessor from an unverified artefact", () => {
    const unfinished = dependencyStatus([{ workOrderId: "a" }], [{ workOrderId: "a", state: "running" }]);
    expect(unfinished.status).toBe("missing");
    expect(unfinished.reasons[0]?.code).toBe("not-done");

    const unverified = dependencyStatus(
      [{ workOrderId: "a", requiredArtifacts: ["build.log"] }],
      [{ workOrderId: "a", state: "done", artifacts: [{ name: "build.log" }] }],
    );
    expect(unverified.status).toBe("unverified");
    expect(unverified.reasons[0]?.code).toBe("artifact-unverified");
  });

  it("reports a required artefact that was never produced", () => {
    const status = dependencyStatus(
      [{ workOrderId: "a", requiredArtifacts: ["missing.log"] }],
      [{ workOrderId: "a", state: "done", artifacts: [{ name: "build.log", verified: true }] }],
    );
    expect(status.status).toBe("unverified");
    expect(status.reasons[0]?.code).toBe("artifact-absent");
  });

  it("lets missing win over unverified", () => {
    // While a predecessor is unfinished its artefacts may not exist yet, so
    // asking about them would report two problems where there is one.
    const status = dependencyStatus(
      [
        { workOrderId: "a", requiredArtifacts: ["build.log"] },
        { workOrderId: "b" },
      ],
      [
        { workOrderId: "a", state: "done", artifacts: [] },
        { workOrderId: "b", state: "running" },
      ],
    );
    expect(status.status).toBe("missing");
    expect(status.reasons.map((reason) => reason.workOrderId)).toEqual(["b"]);
  });

  it("reports every reason instead of the first", () => {
    const status = dependencyStatus(
      [{ workOrderId: "a" }, { workOrderId: "b" }, { workOrderId: "c" }],
      [{ workOrderId: "a", state: "blocked" }],
    );
    expect(status.reasons).toHaveLength(3);
    expect(status.reasons.map((reason) => reason.code)).toEqual(["not-done", "not-found", "not-found"]);
  });
});

describe("RP-W03 replacing edges", () => {
  it("stores, reads back and reverses a set of edges", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second, third] = orders as [WorkOrder, WorkOrder, WorkOrder];

    const view = await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id, requiredArtifacts: ["design.md"] }],
      commandKey: "deps-1",
    });
    expect(ids(view)).toEqual([first.id]);
    expect(view.dependencies[0]?.requiredArtifacts).toEqual(["design.md"]);

    // The edge shows up on the *other* order as a dependent, without a second row.
    const upstream = await readDependencies({ pool }, alice, alpha.id, first.id);
    expect(upstream.dependencies).toEqual([]);
    expect(upstream.dependents).toEqual([{ workOrderId: second.id }]);

    // A replacement is wholesale: the design edge disappears.
    const replaced = await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: third.id }],
      commandKey: "deps-2",
    });
    expect(ids(replaced)).toEqual([third.id]);

    await pool.end();
  });

  it("clears the set when given an empty array", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id }],
      commandKey: "deps-1",
    });
    const cleared = await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [],
      commandKey: "deps-2",
    });
    expect(cleared.dependencies).toEqual([]);
    await pool.end();
  });

  it("refuses a self edge before touching the database", async () => {
    const { pool, alpha, orders } = await seed();
    const [first] = orders as [WorkOrder];
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, first.id, {
        dependencies: [{ dependsOnId: first.id }],
        commandKey: "deps-self",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses a cycle created by one new edge", async () => {
    const { pool, alpha, orders } = await seed();
    const [a, b, c] = orders as [WorkOrder, WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, b.id, {
      dependencies: [{ dependsOnId: a.id }],
      commandKey: "b-a",
    });
    await replaceDependencies({ pool }, alice, alpha.id, c.id, {
      dependencies: [{ dependsOnId: b.id }],
      commandKey: "c-b",
    });

    // c -> a closes a -> b -> c. The offending edge is not itself circular.
    const error = await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, a.id, {
        dependencies: [{ dependsOnId: c.id }],
        commandKey: "a-c",
      }),
      "VALIDATION_FAILED",
    );
    const details = error.details as { cycle?: string[] };
    expect(details.cycle).toBeDefined();
    expect((details.cycle as string[])[0]).toBe((details.cycle as string[])[(details.cycle as string[]).length - 1]);

    // Nothing was written: a's edges are still empty.
    const view = await readDependencies({ pool }, alice, alpha.id, a.id);
    expect(view.dependencies).toEqual([]);
    await pool.end();
  });

  it("refuses a cross-project edge as not found", async () => {
    const { pool, alpha, beta, orders, betaOrder } = await seed();
    const [first] = orders as [WorkOrder];
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, first.id, {
        dependencies: [{ dependsOnId: betaOrder.id }],
        commandKey: "cross",
      }),
      "NOT_FOUND",
    );
    // The reverse direction is equally refused, and says nothing about beta.
    await expectApiError(
      replaceDependencies({ pool }, erin, beta.id, betaOrder.id, {
        dependencies: [{ dependsOnId: first.id }],
        commandKey: "cross",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("refuses an unknown work order", async () => {
    const { pool, alpha } = await seed();
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, "00000000-0000-4000-8000-000000000000", {
        dependencies: [],
        commandKey: "unknown",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("bumps the order version and writes one event", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    const before = await pool.query<{ version: number }>("SELECT version FROM work_orders WHERE id = $1", [second.id]);
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id }],
      commandKey: "deps-1",
    });
    const after = await pool.query<{ version: number }>("SELECT version FROM work_orders WHERE id = $1", [second.id]);
    expect(after.rows[0]?.version).toBe((before.rows[0]?.version ?? 0) + 1);

    const page = await readEvents(pool, alpha.id, {});
    const types = page.events.map((event) => event.type);
    expect(types).toContain("work_order.dependencies_replaced");

    await pool.end();
  });

  it("replays an identical command instead of rewiring twice", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    const payload = { dependencies: [{ dependsOnId: first.id }], commandKey: "same-key" };
    await replaceDependencies({ pool }, alice, alpha.id, second.id, payload);
    const eventsAfterFirst = (await readEvents(pool, alpha.id, {})).events.filter(
      (event) => event.type === "work_order.dependencies_replaced",
    ).length;

    const replayed = await replaceDependencies({ pool }, alice, alpha.id, second.id, payload);
    expect(ids(replayed)).toEqual([first.id]);
    const eventsAfterSecond = (await readEvents(pool, alpha.id, {})).events.filter(
      (event) => event.type === "work_order.dependencies_replaced",
    ).length;
    expect(eventsAfterSecond).toBe(eventsAfterFirst);

    // Same key, different payload: the receipt refuses rather than silently
    // applying a second meaning to one operation.
    const { third } = { third: orders[2] as WorkOrder };
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, second.id, {
        dependencies: [{ dependsOnId: third.id }],
        commandKey: "same-key",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });

  it("keeps the graph acyclic under concurrent rewrites", async () => {
    const { pool, alpha, orders } = await seed();
    const [a, b] = orders as [WorkOrder, WorkOrder];
    // Two writers each add one half of a would-be cycle at the same time.
    const results = await Promise.allSettled([
      replaceDependencies({ pool }, alice, alpha.id, a.id, {
        dependencies: [{ dependsOnId: b.id }],
        commandKey: "concurrent-a",
      }),
      replaceDependencies({ pool }, alice, alpha.id, b.id, {
        dependencies: [{ dependsOnId: a.id }],
        commandKey: "concurrent-b",
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

    const edges = await pool.query<{ work_order_id: string; depends_on_id: string }>(
      "SELECT work_order_id, depends_on_id FROM work_order_dependencies WHERE project_id = $1",
      [alpha.id],
    );
    expect(
      findCycle(edges.rows.map((row) => ({ orderId: row.work_order_id, dependsOnId: row.depends_on_id }))),
    ).toBeNull();
    await pool.end();
  });

  it("refuses a viewer and a non-member", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await expectApiError(
      replaceDependencies({ pool }, dave, alpha.id, second.id, {
        dependencies: [{ dependsOnId: first.id }],
        commandKey: "viewer",
      }),
      "FORBIDDEN",
    );
    await expectApiError(
      replaceDependencies(
        { pool },
        { kind: "human", id: "stranger@example.test" },
        alpha.id,
        second.id,
        { dependencies: [{ dependsOnId: first.id }], commandKey: "stranger" },
      ),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("rejects a malformed dependency payload", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, second.id, {
        dependencies: [{ dependsOnId: "not-a-uuid" }],
        commandKey: "bad",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, second.id, {
        dependencies: [
          { dependsOnId: first.id },
          { dependsOnId: first.id },
        ],
        commandKey: "dup",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      replaceDependencies({ pool }, alice, alpha.id, second.id, {
        dependencies: [{ dependsOnId: first.id, requiredArtifacts: ["a[0].log"] }],
        commandKey: "glob",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });
});

describe("RP-W03 readiness from stored edges", () => {
  it("is ready with no prerequisites", async () => {
    const { pool, alpha, orders } = await seed();
    const [first] = orders as [WorkOrder];
    const verdict = await dependencyReadiness({ pool }, alice, alpha.id, first.id);
    expect(verdict.status).toBe("ready");
    expect(verdict.dependencies).toEqual([]);
    await pool.end();
  });

  it("waits for a predecessor that is not done", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id }],
      commandKey: "deps",
    });
    const verdict = await dependencyReadiness({ pool }, alice, alpha.id, second.id);
    expect(verdict.status).toBe("missing");
    expect(verdict.reasons[0]).toMatchObject({ workOrderId: first.id, code: "not-done", kind: "missing" });
    await pool.end();
  });

  it("treats a done predecessor with no required artefact as satisfied", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id }],
      commandKey: "deps",
    });
    await pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [first.id]);
    const verdict = await dependencyReadiness({ pool }, alice, alpha.id, second.id);
    expect(verdict.status).toBe("ready");
    await pool.end();
  });

  it("refuses to call a required artefact verified when it cannot be seen", async () => {
    // The artefact table belongs to RP-W13. Until it exists this deployment can
    // only say "no visible artefact", and that must read as unverified — never
    // as satisfied.
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id, requiredArtifacts: ["build.log"] }],
      commandKey: "deps",
    });
    await pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [first.id]);
    const verdict = await dependencyReadiness({ pool }, alice, alpha.id, second.id);
    expect(verdict.status).toBe("unverified");
    expect(verdict.reasons[0]).toMatchObject({ code: "artifact-absent", artifact: "build.log" });
    await pool.end();
  });

  it("reads a done predecessor's verified artefact as ready", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await pool.query(`
      CREATE TABLE work_order_artifacts (
        project_id uuid NOT NULL,
        work_order_id uuid NOT NULL,
        name text NOT NULL,
        sha256 text,
        verified boolean,
        PRIMARY KEY (project_id, work_order_id, name)
      )
    `);
    await pool.query(
      "INSERT INTO work_order_artifacts (project_id, work_order_id, name, sha256, verified) VALUES ($1,$2,$3,$4,$5)",
      [alpha.id, first.id, "build.log", "a".repeat(64), true],
    );
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id, requiredArtifacts: ["build.log"] }],
      commandKey: "deps",
    });
    await pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [first.id]);
    const verdict = await dependencyReadiness({ pool }, alice, alpha.id, second.id);
    expect(verdict.status).toBe("ready");
    await pool.end();
  });
});

describe("RP-W03 migration shape", () => {
  it("declares the dependency table with both composite keys", async () => {
    const { pool } = await freshSchema();
    const columns = await pool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'work_order_dependencies'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "project_id",
      "work_order_id",
      "depends_on_id",
      "required_artifacts",
      "created_by",
      "created_at",
    ]);
    expect(columns.rows.find((row) => row.column_name === "required_artifacts")?.data_type).toBe("jsonb");
    await pool.end();
  });

  it("refuses a self edge at the column level", async () => {
    const { pool, alpha, orders } = await seed();
    const [first] = orders as [WorkOrder];
    await expect(
      pool.query(
        "INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, created_by) VALUES ($1,$2,$2,$3)",
        [alpha.id, first.id, alice.id],
      ),
    ).rejects.toThrow(/work_order_dependencies_no_self/);
    await pool.end();
  });

  it("refuses an artefact name carrying a glob", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await expect(
      pool.query(
        "INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by) VALUES ($1,$2,$3,$4::jsonb,$5)",
        [alpha.id, second.id, first.id, JSON.stringify(["*.log"]), alice.id],
      ),
    ).rejects.toThrow(/work_order_dependencies_artifact_shape/);
    await pool.end();
  });

  it("cascades when a work order is deleted", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [WorkOrder, WorkOrder];
    await replaceDependencies({ pool }, alice, alpha.id, second.id, {
      dependencies: [{ dependsOnId: first.id }],
      commandKey: "deps",
    });
    await pool.query("DELETE FROM work_orders WHERE id = $1", [first.id]);
    const remaining = await pool.query("SELECT 1 FROM work_order_dependencies WHERE project_id = $1", [alpha.id]);
    expect(remaining.rowCount).toBe(0);
    await pool.end();
  });
});
