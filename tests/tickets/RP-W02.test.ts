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
import {
  REQUIRED_PARTS,
  assertDraftShape,
  assertExecutionMode,
  assertWorkOrderType,
  createWorkOrder,
  formatWorkOrderKey,
  getWorkOrder,
  listWorkOrders,
  normaliseList,
  updateDraft,
  type CreateWorkOrderInput,
} from "@rotaryphone/api/work-orders/draft";

/**
 * Number allocation, the compare-and-set on `version` and the composite foreign
 * keys are database behaviour, so this suite runs against a real PostgreSQL.
 * The point of the suite is that the four types are enforced by *what they must
 * say*, not by four parallel code paths.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_w02_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({ id, sql: await readFile(fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)), "utf8") });
  }
  await migrate(pool, files);
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const erin: Principal = { kind: "human", id: "erin@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coord-1" };

interface Seeded {
  pool: Pool;
  alpha: { id: string };
  beta: { id: string };
  alphaFeature: string;
  betaFeature: string;
}

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Europe/Berlin" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );
  const alphaFeature = await createFeature(
    { pool },
    alice,
    alpha.id,
    { title: "排期页面显示未排期项", ownerId: alice.id, summary: "" },
  );
  const betaFeature = await createFeature({ pool }, erin, beta.id, { title: "另一个项目", ownerId: erin.id });
  return { pool, alpha, beta, alphaFeature: alphaFeature.id, betaFeature: betaFeature.id };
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

/** The four samples the acceptance criteria ask for, one per type. */
function sample(type: string, overrides: Partial<CreateWorkOrderInput> = {}): CreateWorkOrderInput {
  return {
    type,
    title: `${type} 样例`,
    goal: `${type} 想要的结果`,
    scope: `${type} 允许改动的范围`,
    deliverables: [`${type} 交付物`],
    criteria: [`${type} 验收标准`],
    featureId: "placeholder",
    commandKey: `key-${type}`,
    ...overrides,
  };
}

describe("RP-W02 four samples", () => {
  it("creates one work order of each type", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const created = [];
    for (const type of ["design", "development", "test", "acceptance"] as const) {
      created.push(
        await createWorkOrder({ pool }, alice, alpha.id, sample(type, { featureId: alphaFeature, commandKey: `k-${type}` })),
      );
    }
    expect(created.map((order) => order.type)).toEqual(["design", "development", "test", "acceptance"]);
    expect(created.map((order) => order.key)).toEqual(["WO-001", "WO-002", "WO-003", "WO-004"]);
    expect(created.every((order) => order.state === "draft")).toBe(true);
    expect(created.every((order) => order.generation === 1 && order.version === 1)).toBe(true);
    await pool.end();
  });

  it("names the required parts per type", async () => {
    expect(REQUIRED_PARTS.design).toEqual(["goal", "scope", "criteria"]);
    expect(REQUIRED_PARTS.development).toContain("deliverables");
    expect(REQUIRED_PARTS.test).toContain("deliverables");
    expect(REQUIRED_PARTS.acceptance).toContain("deliverables");
  });

  it("accepts a design order with no deliverable listed", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder(
      { pool },
      alice,
      alpha.id,
      sample("design", { featureId: alphaFeature, deliverables: [], commandKey: "k-design" }),
    );
    expect(order.deliverables).toEqual([]);
    expect(order.criteria).toHaveLength(1);
    await pool.end();
  });
});

describe("RP-W02 refusals", () => {
  it("refuses a development order with no deliverable", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const error = await expectApiError(
      createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature, deliverables: [] })),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("开发单");
    expect((error.details as { missing?: string[] }).missing).toContain("deliverables");
    // A rejected request does not consume a number.
    const list = await listWorkOrders({ pool }, alice, alpha.id);
    expect(list).toHaveLength(0);
    await pool.end();
  });

  it("refuses a test order with no criteria", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const error = await expectApiError(
      createWorkOrder({ pool }, alice, alpha.id, sample("test", { featureId: alphaFeature, criteria: [] })),
      "VALIDATION_FAILED",
    );
    expect((error.details as { missing?: string[] }).missing).toEqual(["criteria"]);
    await pool.end();
  });

  it("refuses a feature from another project", async () => {
    const { pool, alpha, betaFeature } = await seed();
    const error = await expectApiError(
      createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: betaFeature })),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("featureId");
    await pool.end();
  });

  it("refuses an unknown type", () => {
    expect(() => assertWorkOrderType("chore")).toThrow(/未知的工单类型/);
    expect(() => assertWorkOrderType(undefined)).toThrow(/未知的工单类型/);
  });

  it("refuses an unknown execution mode", () => {
    expect(() => assertExecutionMode("robot")).toThrow(/未知的执行模式/);
    expect(assertExecutionMode(undefined)).toBe("agent");
  });

  it("refuses duplicate or empty list entries", () => {
    expect(() => normaliseList(["a", "a"], "deliverables")).toThrow(/重复项/);
    expect(() => normaliseList(["a", "  "], "deliverables")).toThrow(/不能为空/);
    expect(() => normaliseList("a", "deliverables")).toThrow(/必须是字符串数组/);
    expect(() => normaliseList(Array.from({ length: 21 }, (_, index) => `i${index}`), "criteria")).toThrow(/最多 20 项/);
  });

  it("refuses to edit a published order's draft", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await pool.query("UPDATE work_orders SET published_revision = 1 WHERE id = $1", [order.id]);
    const error = await expectApiError(
      updateDraft({ pool }, alice, alpha.id, order.id, {
        expectedVersion: 1,
        title: "改过的标题",
        commandKey: "edit-after-publish",
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("已发布");
    await pool.end();
  });

  it("refuses an edit that would empty a mandatory field", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    const error = await expectApiError(
      updateDraft({ pool }, alice, alpha.id, order.id, {
        expectedVersion: 1,
        deliverables: [],
        commandKey: "empty-deliverables",
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("deliverables");
    await pool.end();
  });
});

describe("RP-W02 draft editing", () => {
  it("bumps the version and keeps the number and key", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    const updated = await updateDraft({ pool }, alice, alpha.id, order.id, {
      expectedVersion: 1,
      criteria: ["新标准一", "新标准二"],
      commandKey: "edit-1",
    });
    expect(updated.version).toBe(2);
    expect(updated.number).toBe(order.number);
    expect(updated.key).toBe(order.key);
    expect(updated.criteria).toEqual(["新标准一", "新标准二"]);
    expect(updated.deliverables).toEqual(order.deliverables);
    await pool.end();
  });

  it("rejects a stale expectedVersion", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 1, title: "第一改", commandKey: "e1" });
    const error = await expectApiError(
      updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 1, title: "第二改", commandKey: "e2" }),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion?: number }).currentVersion).toBe(2);
    await pool.end();
  });

  it("replays the same command key instead of applying it twice", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    const first = await updateDraft({ pool }, alice, alpha.id, order.id, {
      expectedVersion: 1,
      title: "重试标题",
      commandKey: "same-key",
    });
    const replay = await updateDraft({ pool }, alice, alpha.id, order.id, {
      expectedVersion: 1,
      title: "重试标题",
      commandKey: "same-key",
    });
    expect(replay.version).toBe(first.version);
    await pool.end();
  });

  it("refuses a command key reused with a different payload", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 1, title: "一个标题", commandKey: "shared" });
    const error = await expectApiError(
      updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 2, title: "另一个标题", commandKey: "shared" }),
      "IDEMPOTENCY_MISMATCH",
    );
    expect(error.code).toBe("IDEMPOTENCY_MISMATCH");
    await pool.end();
  });

  it("records an empty-patch request as a validation error", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await expectApiError(
      updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 1, commandKey: "empty" }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });
});

describe("RP-W02 numbering and concurrency", () => {
  it("allocates consecutive numbers under the project lock", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        createWorkOrder({ pool }, alice, alpha.id, sample("development", {
          featureId: alphaFeature,
          title: `并发 ${index}`,
          commandKey: `concurrent-${index}`,
        })),
      ),
    );
    const numbers = results.map((order) => order.number).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(results.map((order) => order.key)).size).toBe(6);
    await pool.end();
  });

  it("formats keys with the same padding as feature keys", () => {
    expect(formatWorkOrderKey(1)).toBe("WO-001");
    expect(formatWorkOrderKey(120)).toBe("WO-120");
    expect(() => formatWorkOrderKey(0)).toThrow(TypeError);
  });
});

describe("RP-W02 authority and isolation", () => {
  it("refuses a viewer's draft", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    await expectApiError(
      createWorkOrder({ pool }, dave, alpha.id, sample("development", { featureId: alphaFeature })),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("refuses a coordinator's draft: services do not author plans", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    await expectApiError(
      createWorkOrder({ pool }, coordinator, alpha.id, sample("development", { featureId: alphaFeature })),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("hides a work order from another project", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await expectApiError(getWorkOrder({ pool }, erin, alpha.id, order.id), "NOT_FOUND");
    await pool.end();
  });

  it("lists only this project's orders, filtered", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    await createWorkOrder({ pool }, alice, alpha.id, sample("design", { featureId: alphaFeature, commandKey: "l1" }));
    await createWorkOrder({ pool }, alice, alpha.id, sample("test", { featureId: alphaFeature, commandKey: "l2" }));
    const all = await listWorkOrders({ pool }, alice, alpha.id);
    expect(all).toHaveLength(2);
    const tests = await listWorkOrders({ pool }, alice, alpha.id, { type: "test" });
    expect(tests.map((order) => order.type)).toEqual(["test"]);
    const drafts = await listWorkOrders({ pool }, alice, alpha.id, { state: "draft" });
    expect(drafts).toHaveLength(2);
    await pool.end();
  });
});

describe("RP-W02 events and migration shape", () => {
  it("appends creation and edit events", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await updateDraft({ pool }, alice, alpha.id, order.id, { expectedVersion: 1, title: "改过", commandKey: "ev" });
    const page = await readEvents(pool, alpha.id, { after: "0", limit: 50 });
    const types = page.events.map((event) => event.type);
    expect(types).toContain("work_order.created");
    expect(types).toContain("work_order.draft_updated");
    await pool.end();
  });

  it("rejects a state the domain table does not know", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await expect(
      pool.query("UPDATE work_orders SET state = 'archived' WHERE id = $1", [order.id]),
    ).rejects.toThrow(/work_orders_state_known/);
    await pool.end();
  });

  it("rejects a key that does not match the shape", async () => {
    const { pool, alpha, alphaFeature } = await seed();
    const order = await createWorkOrder({ pool }, alice, alpha.id, sample("development", { featureId: alphaFeature }));
    await expect(
      pool.query("UPDATE work_orders SET work_order_key = 'WO-1' WHERE id = $1", [order.id]),
    ).rejects.toThrow(/work_orders_key_shape/);
    await pool.end();
  });

  it("enforces the composite project/feature foreign key in the database", async () => {
    const { pool, alpha, betaFeature } = await seed();
    await expect(
      pool.query(
        `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope, feature_id, created_by)
         VALUES (gen_random_uuid(), $1, 99, 'WO-099', 'design', 't', 'g', 's', $2, 'x')`,
        [alpha.id, betaFeature],
      ),
    ).rejects.toThrow(/work_orders_feature_same_project/);
    await pool.end();
  });

  it("keeps the type list and the database constraint in step", async () => {
    const { pool } = await seed();
    const result = await pool.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'work_orders'::regclass AND contype = 'c'`,
    );
    const typeConstraint = result.rows.find((row) => row.conname === "work_orders_type_known");
    expect(typeConstraint?.def).toContain("design");
    expect(typeConstraint?.def).toContain("acceptance");
    for (const type of ["design", "development", "test", "acceptance"]) {
      expect(typeConstraint?.def).toContain(type);
    }
    await pool.end();
  });
});

describe("RP-W02 pure draft rules", () => {
  it("reports every missing part at once", () => {
    try {
      assertDraftShape({ type: "development", title: "t", goal: "  ", scope: "", deliverables: [], criteria: [] });
      throw new Error("should have thrown");
    } catch (error) {
      const missing = (error as ApiError).details as { missing: string[] };
      expect(missing.missing.sort()).toEqual(["criteria", "deliverables", "goal", "scope"]);
    }
  });

  it("lets a design order pass with no deliverables but not with no criteria", () => {
    expect(() =>
      assertDraftShape({ type: "design", title: "t", goal: "g", scope: "s", deliverables: [], criteria: ["c"] }),
    ).not.toThrow();
    expect(() =>
      assertDraftShape({ type: "design", title: "t", goal: "g", scope: "s", deliverables: [], criteria: [] }),
    ).toThrow(/需求设计单/);
  });
});
