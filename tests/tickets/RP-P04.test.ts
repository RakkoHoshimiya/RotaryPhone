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
import {
  DEFAULT_HORIZON_DAYS,
  RECOMPUTE_TRIGGERS,
  currentEntries,
  forecastBucket,
  forecastIsStale,
  inputFingerprint,
  listForecasts,
  readCurrentForecast,
  readForecast,
  recompute,
  type ForecastSnapshot,
} from "@rotaryphone/api/scheduling/recompute";

/**
 * Publishing a forecast is mostly about refusal: refusing to publish arithmetic
 * whose inputs moved, refusing to overwrite a snapshot somebody already quoted,
 * and refusing to call a retry a new answer.
 *
 * The append-only triggers and the head row are database behaviour, so the suite
 * runs against a real PostgreSQL rather than a fake pool.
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
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-P04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_p04_${process.pid}_${schemaCounter++}`;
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

/** Monday 2026-11-30 09:00 in Shanghai, i.e. 01:00Z. */
const NOW = new Date("2026-11-30T01:00:00.000Z");
/** Monday to Friday, 09:00-18:00 local. */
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
 * A project with three planned orders, a working calendar, and a second project
 * so cross-project reads are a real case rather than a shape test.
 */
async function seed(options: { calendar?: boolean; estimates?: boolean } = {}): Promise<Seeded> {
  const { calendar = true, estimates = true } = options;
  const { pool } = await freshSchema();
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
      goal: "验证预计发布",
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
  if (calendar) {
    await pool.query(
      `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
       VALUES ($1, $2, 'default', 'Asia/Shanghai', $3::jsonb, 'alice@example.test')`,
      [calendarId, alpha.id, JSON.stringify(WORK_WEEK)],
    );
  }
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

/**
 * A pool that runs `interleave` right after the read snapshot has been closed
 * and before the write transaction begins.
 *
 * Racing the two calls with `Promise.all` cannot express "the inputs changed
 * mid-computation": whichever request reaches the database first wins, so the
 * test would pass or fail by luck. The hook keys off the read snapshot's own
 * `COMMIT`, which is exactly the boundary the acceptance criterion describes —
 * the arithmetic has read its inputs, the write lock has not been taken yet.
 */
function interleavingPool(pool: Pool, interleave: () => Promise<void>): Pool {
  let armed = false;
  let fired = false;
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "connect") return Reflect.get(target, property, receiver);
      return async (...args: unknown[]) => {
        const client = await (target.connect as (...rest: unknown[]) => Promise<unknown>)(...args);
        // `pg`'s `connect` returns undefined in its callback form; wrapping
        // that would fail with a proxy-on-non-object error inside a later
        // tick, where it reads as an unrelated unhandled rejection.
        if (typeof client !== "object" || client === null) return client;
        const wrapped = new Proxy(client as { query: (...rest: unknown[]) => Promise<unknown> }, {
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
        return wrapped;
      };
    },
  }) as Pool;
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

function deps(pool: Pool, extra: { now?: () => Date; newId?: () => string } = {}) {
  return { pool, now: () => NOW, ...extra };
}

/** Counts snapshot rows without going through the module, so a bug there cannot hide one. */
async function countForecasts(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM plan_forecasts");
  return Number(rows[0]?.n ?? "0");
}

describe("RP-P04 what a published forecast contains", () => {
  it("names the three triggers and the default horizon", () => {
    expect([...RECOMPUTE_TRIGGERS]).toEqual(["manual", "input-change", "periodic"]);
    expect(DEFAULT_HORIZON_DAYS).toBe(180);
  });

  it("publishes a snapshot with one entry per work order", async () => {
    const { pool, alpha, orders } = await seed();
    const { snapshot, reused } = await recompute(deps(pool), alice, alpha, { trigger: "manual" });
    expect(reused).toBe(false);
    expect(snapshot.projectId).toBe(alpha);
    expect(snapshot.trigger).toBe("manual");
    expect(snapshot.entryCount).toBe(3);
    expect(snapshot.scheduledCount).toBe(3);
    expect(snapshot.unscheduledCount).toBe(0);
    expect(snapshot.entries.map((entry) => entry.workOrderId).sort()).toEqual([...orders].sort());
    // Two hours on the first order, one on each of the others: the demand is the
    // estimate total, not the calendar's capacity.
    expect(snapshot.hoursDemand).toBeCloseTo(4, 5);
    expect(snapshot.hoursPlaced).toBeCloseTo(4, 5);
    await pool.end();
  });

  it("leaves the schedule of an order without an estimate unknowable rather than guessed", async () => {
    const { pool, alpha } = await seed({ estimates: false });
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    expect(snapshot.scheduledCount).toBe(0);
    expect(snapshot.entries.every((entry) => entry.reason === "missing_estimate")).toBe(true);
    expect(snapshot.span.start).toBeNull();
    await pool.end();
  });

  it("reports no_calendar instead of inventing working hours", async () => {
    const { pool, alpha } = await seed({ calendar: false });
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    expect(snapshot.calendarId).toBeNull();
    expect(snapshot.entries.every((entry) => entry.reason === "no_calendar")).toBe(true);
    await pool.end();
  });

  it("records the clock it used, not just when it was written", async () => {
    const { pool, alpha } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    expect(snapshot.asOf).toBe(NOW.toISOString());
    expect(snapshot.asOfBucket).toBe("2026-11-30T01:00:00.000Z");
    await pool.end();
  });

  it("keeps every order in the snapshot, including one with no inputs yet", async () => {
    const { pool, alpha, featureId } = await seed({ estimates: true });
    const extra = await createWorkOrder({ pool }, alice, alpha, {
      type: "test",
      title: "后来加的测试单",
      goal: "验证新工单不会被漏掉",
      scope: "无",
      deliverables: ["报告"],
      criteria: ["跑过"],
      featureId,
      commandKey: "wo-late",
    });
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    const entry = snapshot.entries.find((item) => item.workOrderId === extra.id);
    expect(entry).toBeDefined();
    expect(entry?.reason).toBe("missing_estimate");
    await pool.end();
  });

  it("drops a cancelled order and any edge pointing at it", async () => {
    const { pool, alpha, orders } = await seed();
    const [first, second] = orders as [string, string];
    await pool.query("UPDATE work_orders SET state = 'canceled' WHERE id = $1", [first]);
    await pool.query(
      `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, created_by)
       VALUES ($1, $2, $3, 'alice@example.test')`,
      [alpha, second, first],
    );
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    expect(snapshot.entries.some((entry) => entry.workOrderId === first)).toBe(false);
    const kept = snapshot.entries.find((entry) => entry.workOrderId === second);
    expect(kept?.reason).toBe("scheduled");
    await pool.end();
  });

  it("writes one project event with scalars only", async () => {
    const { pool, alpha } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, { trigger: "periodic" });
    const page = await readEvents(pool, alpha);
    const event = page.events.find((item) => item.type === "plan.forecast_published");
    expect(event).toBeDefined();
    expect(event?.resourceId).toBe(snapshot.id);
    for (const value of Object.values(event?.summary ?? {})) {
      expect(["string", "number", "boolean"]).toContain(typeof value);
    }
    await pool.end();
  });
});

describe("RP-P04 retries are replays, not new answers", () => {
  it("returns the same snapshot when asked again in the same minute", async () => {
    const { pool, alpha } = await seed();
    const first = await recompute(deps(pool), alice, alpha, {});
    const second = await recompute(deps(pool), alice, alpha, {});
    expect(second.reused).toBe(true);
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(await countForecasts(pool)).toBe(1);
    await pool.end();
  });

  it("publishes a new snapshot once the minute has turned", async () => {
    const { pool, alpha } = await seed();
    const first = await recompute(deps(pool), alice, alpha, {});
    const later = new Date(NOW.getTime() + 61_000);
    const second = await recompute(deps(pool, { now: () => later }), alice, alpha, {});
    expect(second.reused).toBe(false);
    expect(second.snapshot.id).not.toBe(first.snapshot.id);
    expect(await countForecasts(pool)).toBe(2);
    await pool.end();
  });

  it("replays a retried command key without recomputing", async () => {
    const { pool, alpha } = await seed();
    const first = await recompute(deps(pool), alice, alpha, { commandKey: "publish-1" });
    const second = await recompute(deps(pool), alice, alpha, { commandKey: "publish-1" });
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(await countForecasts(pool)).toBe(1);
    await pool.end();
  });

  it("refuses the same command key with a different body", async () => {
    const { pool, alpha } = await seed();
    await recompute(deps(pool), alice, alpha, { commandKey: "publish-1", trigger: "manual" });
    await expectApiError(
      recompute(deps(pool), alice, alpha, { commandKey: "publish-1", trigger: "periodic" }),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });

  it("buckets an instant down to the minute", () => {
    expect(forecastBucket(new Date("2026-11-30T01:00:59.999Z")).toISOString()).toBe(
      "2026-11-30T01:00:00.000Z",
    );
    expect(forecastBucket(new Date("2026-11-30T01:01:00.000Z")).toISOString()).toBe(
      "2026-11-30T01:01:00.000Z",
    );
  });
});

describe("RP-P04 inputs that move during the arithmetic", () => {
  it("refuses to publish when the input version moved", async () => {
    const { pool, alpha, orders } = await seed();
    const racing = interleavingPool(pool, async () => {
      await patchScheduleInputs(
        { pool, now: () => NOW },
        alice,
        alpha,
        { expectedVersion: 1, estimates: { [orders[0] as string]: 9 }, commandKey: "bump" },
      );
    });
    const error = await expectApiError(recompute(deps(racing), alice, alpha, {}), "STALE_VERSION");
    expect(error.message).toContain("排期输入在计算期间发生了变化");
    expect(await countForecasts(pool)).toBe(0);
    await pool.end();
  });

  it("refuses to publish when the inputs changed without a version bump", async () => {
    const { pool, alpha, orders } = await seed();
    // Simulates the bug the hash exists to catch: a row edited behind the
    // version counter's back. The version still says 1, so only the fingerprint
    // can notice.
    const racing = interleavingPool(pool, async () => {
      await pool.query("UPDATE schedule_inputs SET estimate_hours = 7 WHERE work_order_id = $1", [
        orders[0],
      ]);
    });
    const error = await expectApiError(recompute(deps(racing), alice, alpha, {}), "STALE_VERSION");
    expect(error.message).toContain("版本号未变但内容已改");
    expect(await countForecasts(pool)).toBe(0);
    await pool.end();
  });

  it("fingerprints the inputs, the edges, the order states and the calendar", async () => {
    const base = {
      projectId: "p-1",
      inputVersion: 3,
      inputs: ["a"],
      edges: ["a->b"],
      orders: ["b:ready"],
      calendar: { id: "c-1", version: 1 },
      horizonDays: 30,
    };
    const hash = inputFingerprint(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(inputFingerprint(base)).toBe(hash);
    expect(inputFingerprint({ ...base, inputVersion: 4 })).not.toBe(hash);
    expect(inputFingerprint({ ...base, orders: ["b:done"] })).not.toBe(hash);
    expect(inputFingerprint({ ...base, edges: [] })).not.toBe(hash);
    expect(inputFingerprint({ ...base, calendar: { id: "c-1", version: 2 } })).not.toBe(hash);
  });
});

describe("RP-P04 old snapshots stay readable", () => {
  it("keeps the previous snapshot intact after a new one is published", async () => {
    const { pool, alpha, orders } = await seed();
    const first = await recompute(deps(pool), alice, alpha, {});
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[0] as string]: 8 },
      commandKey: "re-estimate",
    });
    const second = await recompute(deps(pool), alice, alpha, {});
    expect(second.snapshot.id).not.toBe(first.snapshot.id);

    const reread = await readForecast(deps(pool), alice, alpha, first.snapshot.id);
    expect(reread.id).toBe(first.snapshot.id);
    expect(reread.current).toBe(false);
    expect(reread.hoursDemand).toBeCloseTo(4, 5);
    expect(reread.entries.find((entry) => entry.workOrderId === orders[0])?.placedHours).toBeCloseTo(2, 5);

    const current = await readCurrentForecast(deps(pool), alice, alpha);
    expect(current?.id).toBe(second.snapshot.id);
    expect(current?.current).toBe(true);
    await pool.end();
  });

  it("refuses to update a published snapshot in place", async () => {
    const { pool, alpha } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    await expect(
      pool.query("UPDATE plan_forecasts SET horizon_days = 30 WHERE id = $1", [snapshot.id]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("UPDATE plan_forecast_entries SET placed_hours = 0 WHERE forecast_id = $1", [snapshot.id]),
    ).rejects.toThrow(/append-only/);
    await pool.end();
  });

  it("reports staleness against the input version", async () => {
    const { pool, alpha, orders } = await seed();
    expect((await forecastIsStale(deps(pool), alice, alpha)).stale).toBe(true);
    await recompute(deps(pool), alice, alpha, {});
    expect(await forecastIsStale(deps(pool), alice, alpha)).toEqual({
      stale: false,
      headVersion: 1,
      inputVersion: 1,
    });
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[1] as string]: 5 },
      commandKey: "bump-again",
    });
    expect((await forecastIsStale(deps(pool), alice, alpha)).stale).toBe(true);
    await pool.end();
  });

  it("lists publication history newest first", async () => {
    const { pool, alpha } = await seed();
    const first = await recompute(deps(pool), alice, alpha, {});
    const later = new Date(NOW.getTime() + 120_000);
    const second = await recompute(deps(pool, { now: () => later }), alice, alpha, {});
    const history = await listForecasts(deps(pool), alice, alpha);
    expect(history.map((item) => item.id)).toEqual([second.snapshot.id, first.snapshot.id]);
    expect(history.every((item) => item.entries.length === 0)).toBe(true);
    await pool.end();
  });

  it("answers null when nothing was ever published", async () => {
    const { pool, alpha } = await seed();
    expect(await readCurrentForecast(deps(pool), alice, alpha)).toBeNull();
    expect(await currentEntries(deps(pool), alice, alpha)).toEqual([]);
    await pool.end();
  });
});

describe("RP-P04 refusals and permissions", () => {
  it("refuses an unknown trigger", async () => {
    const { pool, alpha } = await seed();
    const error = await expectApiError(
      recompute(deps(pool), alice, alpha, { trigger: "cron" as never }),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("trigger");
    await pool.end();
  });

  it("refuses a horizon that cannot mean anything", async () => {
    const { pool, alpha } = await seed();
    for (const value of [0, -1, 1.5, 5000]) {
      await expectApiError(
        recompute(deps(pool), alice, alpha, { horizonDays: value as never }),
        "VALIDATION_FAILED",
      );
    }
    await pool.end();
  });

  it("lets a viewer read but not publish", async () => {
    const { pool, alpha } = await seed();
    await recompute(deps(pool), alice, alpha, {});
    const snapshot = await readCurrentForecast(deps(pool), dave, alpha);
    expect(snapshot).not.toBeNull();
    await expectApiError(recompute(deps(pool), dave, alpha, {}), "FORBIDDEN");
    await pool.end();
  });

  it("hides a project from somebody who is not a member", async () => {
    const { pool, alpha } = await seed();
    await expectApiError(recompute(deps(pool), erin, alpha, {}), "NOT_FOUND");
    await expectApiError(readCurrentForecast(deps(pool), erin, alpha), "NOT_FOUND");
    await pool.end();
  });

  it("hides another project's snapshot", async () => {
    const { pool, alpha, beta } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    await recompute(deps(pool, { now: () => NOW }), erin, beta, {}).catch(() => undefined);
    await expectApiError(readForecast(deps(pool), alice, beta, snapshot.id), "NOT_FOUND");
    await pool.end();
  });

  it("refuses a page size that is not a page size", async () => {
    const { pool, alpha } = await seed();
    for (const limit of [0, -3, 1.4, 101]) {
      await expectApiError(listForecasts(deps(pool), alice, alpha, limit), "VALIDATION_FAILED");
    }
    await pool.end();
  });

  it("keeps a project readable by its author", async () => {
    const { pool, alpha } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    expect((await readForecast(deps(pool), bob, alpha, snapshot.id)).id).toBe(snapshot.id);
    await pool.end();
  });
});

describe("RP-P04 migration shape", () => {
  it("creates the three tables and two append-only triggers", async () => {
    const { pool } = await freshSchema();
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('plan_forecasts','plan_forecast_entries','plan_forecast_heads')
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "plan_forecast_entries",
      "plan_forecast_heads",
      "plan_forecasts",
    ]);
    const triggers = await pool.query<{ tgname: string }>(
      // `pg_trigger` is a cluster-wide catalog, and every previous test run left
      // its own schema behind: without the regclass filter the same trigger name
      // comes back once per historical schema.
      `SELECT tgname FROM pg_trigger
        WHERE NOT tgisinternal
          AND tgrelid IN ('plan_forecasts'::regclass, 'plan_forecast_entries'::regclass)
          AND tgname IN ('plan_forecasts_no_update','plan_forecast_entries_no_update')
        ORDER BY tgname`,
    );
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      "plan_forecast_entries_no_update",
      "plan_forecasts_no_update",
    ]);
    await pool.end();
  });

  it("refuses a half-placed entry and a negative hour sum", async () => {
    const { pool } = await freshSchema();
    const project = await pool.query<{ id: string }>(
      `INSERT INTO projects (id, slug, name, time_zone, created_by)
       VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
    );
    const projectId = project.rows[0]!.id;
    const forecastId = "33333333-3333-4333-8333-333333333333";
    // More placed hours than demand: the snapshot claims to have scheduled work
    // that no estimate accounts for.
    await expect(
      pool.query(
        `INSERT INTO plan_forecasts (id, project_id, input_version, input_hash, trigger, as_of, as_of_bucket,
                                     horizon_days, computed_at, computed_by,
                                     entry_count, scheduled_count, unscheduled_count, hours_demand, hours_placed)
         VALUES ($1, $2, 0, repeat('a', 64), 'manual', now(), now(), 30, now(), 'u1', 1, 1, 0, 1, 2)`,
        [forecastId, projectId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    // Counts that do not add up are refused for the same reason: a report whose
    // totals disagree with its length is worse than no report.
    await expect(
      pool.query(
        `INSERT INTO plan_forecasts (id, project_id, input_version, input_hash, trigger, as_of, as_of_bucket,
                                     horizon_days, computed_at, computed_by,
                                     entry_count, scheduled_count, unscheduled_count, hours_demand, hours_placed)
         VALUES ($1, $2, 0, repeat('b', 64), 'manual', now(), now(), 30, now(), 'u1', 5, 1, 0, 1, 1)`,
        [forecastId, projectId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.end();
  });

  it("refuses an unknown entry reason", async () => {
    const { pool, alpha } = await seed();
    const { snapshot } = await recompute(deps(pool), alice, alpha, {});
    await expect(
      pool.query(
        `INSERT INTO plan_forecast_entries (forecast_id, project_id, work_order_id, reason, placed_hours)
         VALUES ($1, $2, gen_random_uuid(), 'maybe_later', 0)`,
        [snapshot.id, alpha],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.end();
  });
});
