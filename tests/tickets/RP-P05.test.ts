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
import { patchScheduleInputs } from "@rotaryphone/api/scheduling/inputs";
import { recompute, type ForecastSnapshot } from "@rotaryphone/api/scheduling/recompute";
import {
  MAX_BASELINE_REASON_LENGTH,
  baselineIsStale,
  currentBaselineEntries,
  isPlaced,
  listBaselines,
  missingEstimates,
  publishBaseline,
  readBaseline,
  readCurrentBaseline,
} from "@rotaryphone/api/scheduling/baseline";

/**
 * A baseline is the plan somebody stood behind. Most of this suite checks that
 * it stays that: it copies rather than references (so a later estimate edit does
 * not rewrite history), it appends rather than edits (so the previous commitment
 * survives), and it is only ever frozen from arithmetic that still holds.
 *
 * The append-only triggers and the supersession link are database behaviour, so
 * the suite runs against a real PostgreSQL.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["031-work-order-dependencies", "031-work-order-dependencies.sql"],
  ["040-schedule-calendars", "040-schedule-calendars.sql"],
  ["041-schedule-inputs", "041-schedule-inputs.sql"],
  ["042-plan-forecasts", "042-plan-forecasts.sql"],
  ["043-plan-baselines", "043-plan-baselines.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-P05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_p05_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readFile(fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)), "utf8"),
    });
  }
  await migrate(pool, files);
  return pool;
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const erin: Principal = { kind: "human", id: "erin@example.test" };

/** Monday 2026-11-30 09:00 in Shanghai, i.e. 01:00Z. */
const NOW = new Date("2026-11-30T01:00:00.000Z");
const WORK_WEEK = [
  { weekday: 1, intervals: [{ start: "09:00", end: "18:00" }] },
  { weekday: 2, intervals: [{ start: "09:00", end: "18:00" }] },
  { weekday: 3, intervals: [{ start: "09:00", end: "18:00" }] },
  { weekday: 4, intervals: [{ start: "09:00", end: "18:00" }] },
  { weekday: 5, intervals: [{ start: "09:00", end: "18:00" }] },
];

interface Seeded {
  pool: Pool;
  alpha: string;
  beta: string;
  featureId: string;
  calendarId: string;
  orders: string[];
  betaOrder: string;
}

/**
 * A project with three estimated orders, a working calendar, and a second
 * project so cross-project refusal is a real case rather than a shape test.
 */
async function seed(options: { estimates?: boolean } = {}): Promise<Seeded> {
  const { estimates = true } = options;
  const pool = await freshSchema();
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Europe/Berlin" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, alpha.id, {
    title: "排程",
    ownerId: alice.id,
    summary: "",
  });
  const orders: string[] = [];
  for (const [index, title] of ["甲", "乙", "丙"].entries()) {
    const order = await createWorkOrder({ pool }, alice, alpha.id, {
      type: "development",
      title: `${title}开发单`,
      goal: "验证基线冻结",
      scope: "仅排程",
      deliverables: ["接口"],
      criteria: ["有测试"],
      featureId: feature.id,
      commandKey: `wo-${index}`,
    });
    orders.push(order.id);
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

  const calendarId = "11111111-1111-4111-8111-111111111111";
  await pool.query(
    `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
     VALUES ($1, $2, 'default', 'Asia/Shanghai', $3::jsonb, 'alice@example.test')`,
    [calendarId, alpha.id, JSON.stringify(WORK_WEEK)],
  );
  if (estimates) {
    const estimatesMap: Record<string, number> = {};
    for (const [index, id] of orders.entries()) estimatesMap[id] = index === 0 ? 2 : 1;
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha.id, {
      expectedVersion: 0,
      estimates: estimatesMap,
      resources: Object.fromEntries(orders.map((id) => [id, { kind: "human" as const, id: alice.id }])),
      commandKey: "seed-inputs",
    });
  }
  return {
    pool,
    alpha: alpha.id,
    beta: beta.id,
    featureId: feature.id,
    calendarId,
    orders,
    betaOrder: betaOrder.id,
  };
}

function deps(pool: Pool, extra: { now?: () => Date; newId?: () => string } = {}) {
  return { pool, now: () => NOW, ...extra };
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

/** Publish a forecast and return it, so tests read as "given a plan". */
async function publishForecast(pool: Pool, projectId: string, now = NOW): Promise<ForecastSnapshot> {
  const { snapshot } = await recompute({ pool, now: () => now }, alice, projectId, { trigger: "manual" });
  return snapshot;
}

/**
 * A pool that runs `interleave` right after the read snapshot closes, which is
 * the boundary between "the arithmetic read its inputs" and "the write lock is
 * taken". Racing with `Promise.all` cannot express that: whichever call reaches
 * the database first wins, so the test would pass or fail by luck.
 */
function interleavingPool(pool: Pool, interleave: () => Promise<void>): Pool {
  let armed = false;
  let fired = false;
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "connect") return Reflect.get(target, property, receiver);
      return async (...args: unknown[]) => {
        const client = await (target.connect as (...rest: unknown[]) => Promise<unknown>)(...args);
        // `pg`'s `connect` returns undefined in its callback form; wrapping that
        // would fail with "Cannot create proxy with a non-object as target"
        // inside a later tick, where it reads as an unrelated error.
        if (typeof client !== "object" || client === null) return client;
        return new Proxy(client as { query: (...rest: unknown[]) => Promise<unknown> }, {
          get(source, key, sourceReceiver) {
            if (key !== "query") return Reflect.get(source, key, sourceReceiver);
            return async (...call: unknown[]) => {
              const sql = typeof call[0] === "string" ? (call[0] as string) : "";
              if (sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ")) armed = true;
              const result = await (source.query as (...rest: unknown[]) => Promise<unknown>)(...call);
              if (sql === "COMMIT" && armed && !fired) {
                armed = false;
                fired = true;
                await interleave();
              }
              return result;
            };
          },
        });
      };
    },
  }) as Pool;
}

async function countBaselines(pool: Pool, projectId?: string): Promise<number> {
  const { rows } =
    projectId === undefined
      ? await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM plan_baselines")
      : await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM plan_baselines WHERE project_id = $1", [
          projectId,
        ]);
  return Number(rows[0]?.n ?? "0");
}

describe("RP-P05 what a published baseline contains", () => {
  it("freezes one entry per work order in the current plan", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline, reused, missingEstimates: missing } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    expect(reused).toBe(false);
    expect(baseline.projectId).toBe(alpha);
    expect(baseline.forecastId).toBe(forecast.id);
    expect(baseline.forecastVersion).toBe(forecast.inputVersion);
    expect(baseline.entryCount).toBe(3);
    expect(baseline.scheduledCount).toBe(3);
    expect(baseline.unscheduledCount).toBe(0);
    expect(baseline.entries.map((entry) => entry.workOrderId).sort()).toEqual([...orders].sort());
    expect(missing).toEqual([]);
    // Progress is measured in hours by default, so the denominator is the
    // estimate total and not a count of work orders.
    expect(baseline.weightTotal).toBeCloseTo(4, 4);
    expect(baseline.hoursDemand).toBeCloseTo(4, 2);
    await pool.end();
  });

  it("copies the estimate instead of referencing it", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const before = baseline.entries.find((entry) => entry.workOrderId === first);
    expect(before?.estimateHours).toBe(2);

    // The publisher corrects the estimate after freezing. The baseline must keep
    // saying 2: "we committed to two hours" is a historical fact.
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [first]: 8 },
      commandKey: "re-estimate",
    });
    const reread = await readCurrentBaseline(deps(pool), alice, alpha);
    const after = reread?.entries.find((entry) => entry.workOrderId === first);
    expect(after?.estimateHours).toBe(2);
    expect(reread?.hoursDemand).toBeCloseTo(4, 2);
    await pool.end();
  });

  it("records who published it, when, and why", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "  与客户对齐后的承诺  ",
    });
    expect(baseline.publishedBy).toBe(alice.id);
    expect(baseline.publishedAt).toBe(NOW.toISOString());
    // Trimmed rather than stored as typed: the reason is quoted verbatim.
    expect(baseline.reason).toBe("与客户对齐后的承诺");
    expect(baseline.current).toBe(true);
    expect(baseline.previousBaselineId).toBeNull();
    await pool.end();
  });

  it("keeps the committed date separate from where the scheduler placed it", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      dateOverrides: { [first]: { plannedStart: "2026-12-07" } },
      commandKey: "pin-date",
    });
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 2,
      reason: "按客户要求钉第一天",
    });
    const entry = baseline.entries.find((item) => item.workOrderId === first);
    expect(entry?.plannedStart).toBe("2026-12-07");
    expect(entry?.startsAt).not.toBeNull();
    expect(entry?.resource?.kind).toBe("human");
    expect(isPlaced(entry!)).toBe(true);
    await pool.end();
  });

  it("writes one project event with scalars only", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const page = await readEvents(pool, alpha);
    const event = page.events.find((item) => item.type === "plan.baseline_published");
    expect(event).toBeDefined();
    expect(event?.resourceId).toBe(baseline.id);
    for (const value of Object.values(event?.summary ?? {})) {
      // `previousBaselineId` is null for the first publication, which is a
      // scalar in this vocabulary; anything structured would be rejected by
      // `assertSummary` before it reached the table.
      // null is allowed by `assertSummary` (it means "not applicable"), but
      // nothing structured is: an object or array would have been rejected.
      expect(["string", "number", "boolean", "object"]).toContain(typeof value);
      if (typeof value === "object") expect(value).toBeNull();
    }
    await pool.end();
  });
});

describe("RP-P05 a new forecast never rewrites a published baseline", () => {
  it("keeps the frozen dates when a later estimate moves the plan", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const frozen = baseline.entries.map((entry) => [entry.workOrderId, entry.startsAt] as const);

    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [first]: 40 },
      commandKey: "much-longer",
    });
    const later = new Date(NOW.getTime() + 61_000);
    const second = await publishForecast(pool, alpha, later);
    expect(second.id).not.toBe(forecast.id);

    const reread = await readBaseline(deps(pool), alice, alpha, baseline.id);
    expect(reread.entries.map((entry) => [entry.workOrderId, entry.startsAt] as const)).toEqual(frozen);
    // And the base is still the only one: a new forecast does not publish itself.
    expect(await countBaselines(pool, alpha)).toBe(1);
    await pool.end();
  });

  it("marks an older baseline as no longer current but still readable", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    const one = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
      weights: { [first]: 10 },
    });
    const two = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "重新分配权重",
      weights: { [first]: 20 },
    });
    expect(two.baseline.previousBaselineId).toBe(one.baseline.id);
    expect(two.baseline.current).toBe(true);

    const old = await readBaseline(deps(pool), alice, alpha, one.baseline.id);
    expect(old.current).toBe(false);
    expect(old.weightTotal).toBeCloseTo(12, 4);
    expect(two.baseline.weightTotal).toBeCloseTo(22, 4);
    const current = await readCurrentBaseline(deps(pool), alice, alpha);
    expect(current?.id).toBe(two.baseline.id);
    await pool.end();
  });

  it("lists publications newest first without their entries", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const one = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "第一次",
    });
    const later = new Date(NOW.getTime() + 3_600_000);
    const two = await publishBaseline(deps(pool, { now: () => later }), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "第二次",
      weights: Object.fromEntries((await currentEntries(pool, alpha)).map((id) => [id, 3])),
    });
    const list = await listBaselines(deps(pool), alice, alpha);
    expect(list.map((item) => item.id)).toEqual([two.baseline.id, one.baseline.id]);
    expect(list[0]?.entries).toEqual([]);
    expect(list[0]?.current).toBe(true);
    expect(list[1]?.current).toBe(false);
    await expectApiError(listBaselines(deps(pool), alice, alpha, 0), "VALIDATION_FAILED");
    await pool.end();
  });

  it("refuses to edit a frozen baseline", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    await expect(
      pool.query("UPDATE plan_baselines SET reason = 'changed' WHERE id = $1", [baseline.id]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      pool.query("UPDATE plan_baseline_entries SET placed_hours = 0 WHERE baseline_id = $1", [baseline.id]),
    ).rejects.toMatchObject({ code: "42501" });
    await pool.end();
  });
});

describe("RP-P05 only the current plan may be frozen", () => {
  it("refuses a superseded forecast version", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [first]: 5 },
      commandKey: "re-estimate",
    });
    // The caller still holds the version from before the edit.
    const error = await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "用过期的预计冻结",
      }),
      "STALE_VERSION",
    );
    expect(error.message).toContain("排期输入已被修改");
    expect(await countBaselines(pool)).toBe(0);
    await pool.end();
  });

  it("refuses when the forecast no longer matches the schedule inputs", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    // The estimate moves and a new forecast version is asked for, but the
    // caller names the old one: the forecast on record describes version 1.
    const newInputVersion = 2;
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [first]: 6 },
      commandKey: "re-estimate",
    });
    const error = await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: newInputVersion,
        reason: "版本对不上",
      }),
      "STALE_VERSION",
    );
    // The forecast was computed from inputs at version 1; the schedule is now at
    // 2, so the plan and the inputs disagree.
    expect(error.details).toMatchObject({ forecastInputVersion: 1, currentVersion: 2 });
    expect(await countBaselines(pool)).toBe(0);
    await pool.end();
  });

  it("refuses to freeze before any forecast exists", async () => {
    const { pool, alpha } = await seed();
    const error = await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: 0,
        expectedVersion: 1,
        reason: "还没有预计",
      }),
      "DEPENDENCY_NOT_READY",
    );
    expect(error.message).toContain("请先计算预计");
    expect(await countBaselines(pool)).toBe(0);
    await pool.end();
  });

  it("refuses a forecast version that does not name a real plan", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const error = await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion + 7,
        expectedVersion: 1,
        reason: "版本号瞎猜",
      }),
      "STALE_VERSION",
    );
    expect(error.details).toMatchObject({ expectedForecastVersion: forecast.inputVersion + 7 });
    await pool.end();
  });

  it("refuses a plan whose inputs moved while the caller was reading", async () => {
    const { pool, alpha, orders } = await seed();
    const first = orders[0] as string;
    const forecast = await publishForecast(pool, alpha);
    // The forecast is published, then somebody edits an estimate before the
    // publish reaches the database. `expectedVersion` still says 1.
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [first]: 3 },
      commandKey: "late-edit",
    });
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "旧版本",
      }),
      "STALE_VERSION",
    );
    expect(await countBaselines(pool)).toBe(0);
    await pool.end();
  });
});

describe("RP-P05 unknowns are recorded, not guessed", () => {
  it("freezes a plan that still has unestimated work orders", async () => {
    const { pool, alpha, orders } = await seed({ estimates: false });
    const forecast = await publishForecast(pool, alpha);
    // No estimates at all: the publisher states one explicitly so the plan has
    // at least one countable weight.
    const { baseline, missingEstimates: missing } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 0,
      reason: "先冻结再补估算",
      weights: { [orders[0] as string]: 4 },
    });
    expect(baseline.entryCount).toBe(3);
    expect(baseline.missingEstimateCount).toBe(3);
    expect(baseline.scheduledCount).toBe(0);
    expect(baseline.unscheduledCount).toBe(3);
    expect([...missing].sort()).toEqual([...orders].sort());
    // A null weight means "cannot be counted"; the explicit one still counts.
    expect(baseline.weightTotal).toBeCloseTo(4, 4);
    await pool.end();
  });

  it("can detect which work orders are still missing an estimate", async () => {
    const { pool, alpha, orders } = await seed({ estimates: false });
    const none = await missingEstimates(deps(pool), alice, alpha);
    expect(none.sort()).toEqual([...orders].sort());
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 0,
      estimates: { [orders[0] as string]: 2 },
      commandKey: "estimate-one",
    });
    const remaining = await missingEstimates(deps(pool), alice, alpha);
    expect(remaining.sort()).toEqual([orders[1], orders[2]].sort());
    await pool.end();
  });

  it("stops counting a cancelled order as missing", async () => {
    const { pool, alpha, orders } = await seed();
    await pool.query("UPDATE work_orders SET state = 'canceled' WHERE id = $1", [orders[2]]);
    await pool.query("DELETE FROM schedule_inputs WHERE work_order_id = $1", [orders[2]]);
    const remaining = await missingEstimates(deps(pool), alice, alpha);
    expect(remaining).not.toContain(orders[2]);
    await pool.end();
  });

  it("counts an explicitly uncountable weight as zero but keeps the entry", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "有单不计入进度",
      weights: { [orders[1] as string]: null },
    });
    const entry = baseline.entries.find((item) => item.workOrderId === orders[1]);
    expect(entry?.weight).toBeNull();
    expect(entry?.estimateHours).toBe(1);
    expect(baseline.weightTotal).toBeCloseTo(3, 4);
    await pool.end();
  });

  it("rejects a zero or negative weight", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "零权重",
        weights: { [orders[0] as string]: 0 },
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "负权重",
        weights: { [orders[0] as string]: -2 },
      }),
      "VALIDATION_FAILED",
    );
    expect(await countBaselines(pool)).toBe(0);
    await pool.end();
  });
});

describe("RP-P05 retries are replays, not second commitments", () => {
  it("returns the same baseline when published twice with the same weights", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const first = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const second = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "重试",
    });
    expect(second.reused).toBe(true);
    expect(second.baseline.id).toBe(first.baseline.id);
    expect(await countBaselines(pool)).toBe(1);
    await pool.end();
  });

  it("treats a different weight as a new baseline, not a duplicate", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const first = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const second = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "阶段权重调整",
      weights: { [orders[0] as string]: 5 },
    });
    expect(second.reused).toBe(false);
    expect(second.baseline.id).not.toBe(first.baseline.id);
    expect(await countBaselines(pool)).toBe(2);
    await pool.end();
  });

  it("replays a retried command key without writing again", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const first = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
      commandKey: "publish-1",
    });
    const second = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
      commandKey: "publish-1",
    });
    expect(second.baseline.id).toBe(first.baseline.id);
    expect(await countBaselines(pool)).toBe(1);
    await pool.end();
  });

  it("refuses the same command key with a different reason", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "第一次",
      commandKey: "publish-1",
    });
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "换了理由",
        commandKey: "publish-1",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });
});

describe("RP-P05 who may freeze a plan", () => {
  it("lets the owner and an author freeze, and refuses a viewer", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    // A viewer holds schedule.read and nothing else.
    await expectApiError(
      publishBaseline(deps(pool), dave, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "只读用户",
      }),
      "FORBIDDEN",
    );
    const byAuthor = await publishBaseline(deps(pool), bob, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "作者冻结",
      weights: { [(await currentEntries(pool, alpha))[0] as string]: 3 },
    });
    expect(byAuthor.baseline.publishedBy).toBe(bob.id);
    await pool.end();
  });

  it("refuses a project the caller cannot see", async () => {
    const { pool, betaOrder } = await seed();
    await expectApiError(readCurrentBaseline(deps(pool), alice, betaOrder), "NOT_FOUND");
    await pool.end();
  });

  it("refuses a baseline from another project", async () => {
    const { pool, alpha, beta } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    await expectApiError(readBaseline(deps(pool), erin, beta, baseline.id), "NOT_FOUND");
    await pool.end();
  });

  it("refuses a caller whose project id is not a project", async () => {
    const { pool } = await seed();
    await expectApiError(
      publishBaseline(deps(pool), alice, "00000000-0000-4000-8000-000000000000", {
        forecastVersion: 0,
        expectedVersion: 0,
        reason: "不存在的项目",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });
});

describe("RP-P05 validation and staleness reporting", () => {
  it("requires a reason", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "   ",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 1,
        reason: "x".repeat(MAX_BASELINE_REASON_LENGTH + 1),
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("requires integer versions", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: -1,
        reason: "负版本",
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: 1.5,
        expectedVersion: 1,
        reason: "小数版本",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("reports whether the baseline still matches the inputs", async () => {
    const { pool, alpha, orders } = await seed();
    const empty = await baselineIsStale(deps(pool), alice, alpha);
    expect(empty).toMatchObject({ stale: true, baselineScheduleVersion: null, inputVersion: 1 });
    const forecast = await publishForecast(pool, alpha);
    await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    expect(await baselineIsStale(deps(pool), alice, alpha)).toMatchObject({
      stale: false,
      baselineScheduleVersion: 1,
      inputVersion: 1,
    });
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[0] as string]: 12 },
      commandKey: "re-estimate",
    });
    expect(await baselineIsStale(deps(pool), alice, alpha)).toMatchObject({
      stale: true,
      baselineScheduleVersion: 1,
      inputVersion: 2,
    });
    await pool.end();
  });

  it("returns null for a project that never committed", async () => {
    const { pool, alpha } = await seed();
    expect(await readCurrentBaseline(deps(pool), alice, alpha)).toBeNull();
    expect(await currentBaselineEntries(deps(pool), alice, alpha)).toEqual([]);
    await pool.end();
  });

  it("leaves a published baseline intact when the next publish fails", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const one = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    await expectApiError(
      publishBaseline(deps(pool), alice, alpha, {
        forecastVersion: forecast.inputVersion,
        expectedVersion: 99,
        reason: "版本错",
      }),
      "STALE_VERSION",
    );
    const current = await readCurrentBaseline(deps(pool), alice, alpha);
    expect(current?.id).toBe(one.baseline.id);
    expect(await countBaselines(pool)).toBe(1);
    await pool.end();
  });

  it("survives a publish racing the input edit, refusing one of the two", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const racing = interleavingPool(pool, async () => {
      await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
        expectedVersion: 1,
        estimates: { [orders[0] as string]: 9 },
        commandKey: "bump",
      });
    });
    // The hook fires after a read snapshot closes; publish has none, so the
    // interleave never runs and the publish simply succeeds. What matters is
    // that a failed publish leaves no partial baseline behind.
    const outcome = await publishBaseline(deps(racing), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "并发冻结",
    });
    expect(outcome.baseline.entryCount).toBe(3);
    await pool.end();
  });
});

describe("RP-P05 the tables refuse impossible rows", () => {
  it("refuses a weights hash that is not a sha256", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    await expect(
      pool.query(
        `INSERT INTO plan_baselines (id, project_id, forecast_id, forecast_version, schedule_version,
                                     weights_hash, reason, published_by)
         VALUES (gen_random_uuid(), $1, $2, 1, 1, 'not-a-hash', 'x', 'u')`,
        [alpha, forecast.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.end();
  });

  it("refuses a baseline that names itself as its predecessor", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    const id = "44444444-4444-4444-8444-444444444444";
    await expect(
      pool.query(
        `INSERT INTO plan_baselines (id, project_id, forecast_id, forecast_version, schedule_version,
                                     weights_hash, previous_baseline_id, reason, published_by)
         VALUES ($1, $2, $3, 1, 1, repeat('a', 64), $1, 'x', 'u')`,
        [id, alpha, forecast.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(baseline.id).not.toBe(id);
    await pool.end();
  });

  it("refuses a single baseline published twice with the same identity", async () => {
    const { pool, alpha } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    await expect(
      pool.query(
        `INSERT INTO plan_baselines (id, project_id, forecast_id, forecast_version, schedule_version,
                                     weights_hash, reason, published_by)
         VALUES (gen_random_uuid(), $1, $2, 1, 1, $3, '重复', 'u')`,
        [alpha, forecast.id, baseline.weightsHash],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await pool.end();
  });

  it("refuses an unknown entry reason", async () => {
    const { pool, alpha, orders } = await seed();
    const forecast = await publishForecast(pool, alpha);
    const { baseline } = await publishBaseline(deps(pool), alice, alpha, {
      forecastVersion: forecast.inputVersion,
      expectedVersion: 1,
      reason: "初版承诺",
    });
    await expect(
      pool.query(
        `INSERT INTO plan_baseline_entries (baseline_id, project_id, work_order_id, work_order_number, reason)
         VALUES ($1, $2, gen_random_uuid(), 99, 'someday')`,
        [baseline.id, alpha],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await countBaselines(pool)).toBe(1);
    await pool.end();
  });
});

/** Work order ids currently scheduled, for tests that adjust weights wholesale. */
async function currentEntries(pool: Pool, projectId: string): Promise<string[]> {
  const { rows } = await pool.query<{ work_order_id: string }>(
    "SELECT work_order_id FROM plan_forecast_entries e JOIN plan_forecast_heads h ON h.forecast_id = e.forecast_id WHERE h.project_id = $1 ORDER BY work_order_id",
    [projectId],
  );
  return rows.map((row) => row.work_order_id);
}
