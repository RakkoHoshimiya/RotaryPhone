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
import { createWorkOrder } from "@rotaryphone/api/work-orders/draft";
import { readEvents } from "@rotaryphone/api/events/project-log";
import {
  MAX_ESTIMATE_HOURS,
  RESOURCE_KINDS,
  patchScheduleInputs,
  readScheduleInputs,
  scheduleInputHistory,
  toForecastInput,
  type PatchScheduleInputsInput,
} from "@rotaryphone/api/scheduling/inputs";

/**
 * The version compare-and-set, the composite foreign keys and the append-only
 * trigger are database behaviour, so this suite runs against a real PostgreSQL.
 *
 * The cases are grouped by the three acceptance criteria from the plan plus the
 * one rule that is easy to get wrong: a plan date and a dispatch hold are two
 * different fields, and moving the former must never do the latter.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["040-schedule-calendars", "040-schedule-calendars.sql"],
  ["041-schedule-inputs", "041-schedule-inputs.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-P02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_p02_${process.pid}_${schemaCounter++}`;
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
const runner: Principal = { kind: "runner", id: "runner-1" };

interface Seeded {
  pool: Pool;
  schema: string;
  alpha: string;
  beta: string;
  alphaOrders: string[];
  betaOrder: string;
}

/**
 * Two projects so that "cross-project" is a real case rather than a shape test:
 * alpha has alice/bob/dave as owner/author/viewer, beta has only erin.
 */
async function seed(): Promise<Seeded> {
  const { pool, schema } = await freshSchema();
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Europe/Berlin" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, alpha.id, {
    title: "排期输入",
    ownerId: alice.id,
    summary: "",
  });
  const alphaOrders: string[] = [];
  for (const [index, title] of ["甲", "乙", "丙"].entries()) {
    const order = await createWorkOrder({ pool }, alice, alpha.id, {
      type: "development",
      title: `${title}开发单`,
      goal: "让排期输入可编辑",
      scope: "仅排期输入",
      deliverables: ["接口"],
      criteria: ["有测试"],
      featureId: feature.id,
      commandKey: `wo-${index}`,
    });
    alphaOrders.push(order.id);
  }
  const betaFeature = await createFeature({ pool }, erin, beta.id, { title: "另一个项目", ownerId: erin.id });
  const betaOrder = await createWorkOrder({ pool }, erin, beta.id, {
    type: "development",
    title: "别的项目开发单",
    goal: "验证跨项目拒绝",
    scope: "无",
    deliverables: ["x"],
    criteria: ["y"],
    featureId: betaFeature.id,
    commandKey: "wo-beta",
  });
  return { pool, schema, alpha: alpha.id, beta: beta.id, alphaOrders, betaOrder: betaOrder.id };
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

function patch(overrides: Partial<PatchScheduleInputsInput> = {}): PatchScheduleInputsInput {
  return { expectedVersion: 0, commandKey: `key-${Math.random().toString(16).slice(2)}`, ...overrides };
}

describe("RP-P02 shape of the input surface", () => {
  it("names the two resource kinds the plan allows", () => {
    expect([...RESOURCE_KINDS]).toEqual(["human", "harness"]);
  });

  it("starts a project at version 0 with no inputs", async () => {
    const { pool, alpha } = await seed();
    const inputs = await readScheduleInputs({ pool }, alice, alpha);
    expect(inputs.version).toBe(0);
    expect(inputs.inputs).toEqual([]);
    await pool.end();
  });

  it("refuses a patch that touches no work order", async () => {
    const { pool, alpha } = await seed();
    const error = await expectApiError(
      patchScheduleInputs({ pool }, alice, alpha, patch({ expectedVersion: 0 })),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("至少要修改一个工单");
    await pool.end();
  });

  it("refuses a negative or zero estimate", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    for (const value of [-3, 0, -0.5]) {
      const error = await expectApiError(
        patchScheduleInputs(
          { pool },
          alice,
          alpha,
          patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: value } }),
        ),
        "VALIDATION_FAILED",
      );
      expect(error.message).toContain("必须大于 0 小时");
    }
    // A refuted patch leaves the version alone, so the next attempt starts where
    // the caller thinks it is.
    expect((await readScheduleInputs({ pool }, alice, alpha)).version).toBe(0);
    await pool.end();
  });

  it("refuses an unreasonably large estimate", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const error = await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: MAX_ESTIMATE_HOURS + 1 } }),
      ),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain(String(MAX_ESTIMATE_HOURS));
    await pool.end();
  });

  it("refuses a work order from another project", async () => {
    const { pool, alpha, betaOrder } = await seed();
    await expectApiError(
      patchScheduleInputs({ pool }, alice, alpha, patch({ expectedVersion: 0, estimates: { [betaOrder]: 2 } })),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("refuses a human resource from another project", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const error = await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({
          expectedVersion: 0,
          resources: { [alphaOrders[0] as string]: { kind: "human", id: erin.id } },
        }),
      ),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("必须是本项目成员");
    expect((error.details as { outsiders?: string[] }).outsiders).toEqual([erin.id]);
    await pool.end();
  });

  it("refuses a viewer's write and a service identity entirely", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    await expectApiError(
      patchScheduleInputs(
        { pool },
        dave,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 2 } }),
      ),
      "FORBIDDEN",
    );
    await expectApiError(
      patchScheduleInputs(
        { pool },
        runner,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 2 } }),
      ),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("refuses a date override that names neither field", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const error = await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, dateOverrides: { [alphaOrders[0] as string]: {} } }),
      ),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("plannedStart 或 notBefore");
    await pool.end();
  });
});

describe("RP-P02 writing inputs", () => {
  it("stores an estimate, a plan date, a hold and a resource in one patch", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    const result = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({
        expectedVersion: 0,
        estimates: { [order]: 3.5 },
        dateOverrides: { [order]: { plannedStart: "2026-12-07", notBefore: "2026-12-08T01:00:00.000Z" } },
        resources: { [order]: { kind: "human", id: bob.id } },
      }),
    );

    expect(result.version).toBe(1);
    const input = result.inputs[0];
    expect(input?.workOrderId).toBe(order);
    expect(input?.estimateHours).toBe(3.5);
    // The plan date comes back as the same calendar string it was written as:
    // handing back a Date would lose the "calendar date" meaning across zones.
    expect(input?.plannedStart).toBe("2026-12-07");
    expect(input?.notBefore).toBe("2026-12-08T01:00:00.000Z");
    expect(input?.resource).toEqual({ kind: "human", id: bob.id });
    await pool.end();
  });

  it("accepts a harness resource without a project membership check", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const result = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({
        expectedVersion: 0,
        resources: { [alphaOrders[0] as string]: { kind: "harness", id: "deepseek-primary" } },
      }),
    );
    expect(result.inputs[0]?.resource).toEqual({ kind: "harness", id: "deepseek-primary" });
    await pool.end();
  });

  it("clears an estimate with null and reports the order as unscheduled", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, estimates: { [order]: 4 } }),
    );
    const cleared = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 1, estimates: { [order]: null } }),
    );
    expect(cleared.inputs[0]?.estimateHours).toBeNull();
    // "Unknown" must be explicit: the forecast reports a reason rather than
    // inventing a duration.
    expect(toForecastInput(cleared.inputs[0]!).unscheduled).toBe(true);
    await pool.end();
  });

  it("lets a plan date be cleared and keeps the clearing in the log", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, dateOverrides: { [order]: { plannedStart: "2026-12-07" } } }),
    );
    const cleared = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 1, dateOverrides: { [order]: { plannedStart: null } } }),
    );
    expect(cleared.inputs[0]?.plannedStart).toBeNull();

    const history = await scheduleInputHistory({ pool }, alice, alpha, order);
    const planned = history.filter((entry) => entry.field === "planned_start");
    // The current value table cannot express "this date was removed"; only the
    // log can, which is the whole reason the log exists.
    expect(planned).toHaveLength(2);
    expect(planned[0]?.newValue).toBeNull();
    expect(planned[0]?.oldValue).toBe("2026-12-07");
    expect(planned[1]?.newValue).toBe("2026-12-07");
    expect(planned[1]?.oldValue).toBeNull();
    await pool.end();
  });

  it("keeps a plan date out of dispatch and a hold out of the plan", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    const planned = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, dateOverrides: { [order]: { plannedStart: "2026-12-07" } } }),
    );
    // Moving a plan is not the same act as holding dispatch.
    expect(planned.inputs[0]?.notBefore).toBeNull();

    const held = await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 1, dateOverrides: { [order]: { notBefore: "2026-12-09T00:00:00.000Z" } } }),
    );
    expect(held.inputs[0]?.notBefore).toBe("2026-12-09T00:00:00.000Z");
    // …and vice versa: naming a hold does not move the plan.
    expect(held.inputs[0]?.plannedStart).toBe("2026-12-07");
    await pool.end();
  });

  it("refuses an impossible calendar date", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, dateOverrides: { [alphaOrders[0] as string]: { plannedStart: "2026-02-30" } } }),
      ),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("writes a project event carrying the new schedule version", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 2 } }),
    );
    const page = await readEvents(pool, alpha);
    const event = page.events.find((entry) => entry.type === "schedule.inputs_updated");
    expect(event).toBeDefined();
    expect((event?.summary as { scheduleVersion?: number }).scheduleVersion).toBe(1);
    await pool.end();
  });
});

describe("RP-P02 stale versions", () => {
  it("refuses a patch built on an outdated version", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 2 } }),
    );
    const error = await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[1] as string]: 5 } }),
      ),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion?: number }).currentVersion).toBe(1);
    // The refused patch changed nothing.
    const inputs = await readScheduleInputs({ pool }, alice, alpha);
    expect(inputs.inputs).toHaveLength(1);
    await pool.end();
  });

  it("lets exactly one of two concurrent patches at the same version through", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const results = await Promise.allSettled([
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 1 } }),
      ),
      patchScheduleInputs(
        { pool },
        bob,
        alpha,
        patch({ expectedVersion: 0, estimates: { [alphaOrders[0] as string]: 2 } }),
      ),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as ApiError;
    expect(reason.code).toBe("STALE_VERSION");
    // One winner means one version bump, which is what makes the conflict
    // visible to whichever client retries.
    expect((await readScheduleInputs({ pool }, alice, alpha)).version).toBe(1);
    await pool.end();
  });

  it("replays the same command key instead of applying it twice", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    const body = patch({ expectedVersion: 0, commandKey: "same-key", estimates: { [order]: 2 } });
    const first = await patchScheduleInputs({ pool }, alice, alpha, body);
    const second = await patchScheduleInputs({ pool }, alice, alpha, body);
    expect(second.version).toBe(first.version);
    expect((await readScheduleInputs({ pool }, alice, alpha)).version).toBe(1);
    await pool.end();
  });

  it("refuses the same command key with a different payload", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, commandKey: "same-key", estimates: { [order]: 2 } }),
    );
    await expectApiError(
      patchScheduleInputs(
        { pool },
        alice,
        alpha,
        patch({ expectedVersion: 0, commandKey: "same-key", estimates: { [order]: 3 } }),
      ),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });
});

describe("RP-P02 storage rules", () => {
  it("rejects a negative estimate and an unpaired resource at the column level", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    await expect(
      pool.query("INSERT INTO schedule_inputs (project_id, work_order_id, estimate_hours, updated_by) VALUES ($1,$2,$3,'t')", [
        alpha,
        order,
        -1,
      ]),
    ).rejects.toThrow(/schedule_inputs_estimate_positive/);
    await expect(
      pool.query(
        "INSERT INTO schedule_inputs (project_id, work_order_id, resource_kind, updated_by) VALUES ($1,$2,'human','t')",
        [alpha, order],
      ),
    ).rejects.toThrow(/schedule_inputs_resource_paired/);
    await pool.end();
  });

  it("cannot be rewritten once written", async () => {
    const { pool, alpha, alphaOrders } = await seed();
    const order = alphaOrders[0] as string;
    await patchScheduleInputs(
      { pool },
      alice,
      alpha,
      patch({ expectedVersion: 0, estimates: { [order]: 2 } }),
    );
    // The log is evidence: an operator must not be able to erase the record that
    // they moved a committed date.
    await expect(pool.query("UPDATE schedule_input_changes SET new_value = '9'")).rejects.toThrow(/append-only/);
    await pool.end();
  });

  it("declares the columns the plan asks for", async () => {
    const { pool } = await seed();
    const columns = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name IN ('schedule_input_state','schedule_inputs','schedule_input_changes')
        ORDER BY table_name, ordinal_position`,
    );
    const byTable = new Map<string, string[]>();
    for (const row of columns.rows) {
      const list = byTable.get(row.table_name) ?? [];
      list.push(row.column_name);
      byTable.set(row.table_name, list);
    }
    expect(byTable.get("schedule_inputs")).toEqual(
      expect.arrayContaining([
        "project_id",
        "work_order_id",
        "estimate_hours",
        "planned_start",
        "not_before",
        "resource_kind",
        "resource_id",
        "version",
        "updated_by",
        "updated_at",
      ]),
    );
    expect(byTable.get("schedule_input_changes")).toEqual(
      expect.arrayContaining(["id", "project_id", "work_order_id", "field", "old_value", "new_value", "version", "changed_by", "changed_at"]),
    );
    expect(byTable.get("schedule_input_state")).toEqual(expect.arrayContaining(["project_id", "version", "updated_by", "updated_at"]));
    await pool.end();
  });

  it("indexes the plan date and the resource lookups", async () => {
    const { pool, schema } = await seed();
    const indexes = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'schedule_inputs'",
      [schema],
    );
    const names = indexes.rows.map((row) => row.indexname);
    expect(names).toContain("schedule_inputs_by_start");
    expect(names).toContain("schedule_inputs_by_resource");
    await pool.end();
  });
});
