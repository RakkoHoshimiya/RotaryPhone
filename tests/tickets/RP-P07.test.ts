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
import { replaceDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import { startHumanWorkOrder } from "@rotaryphone/api/work-orders/human-start";
import { patchScheduleInputs } from "@rotaryphone/api/scheduling/inputs";
import { recompute, type ForecastSnapshot } from "@rotaryphone/api/scheduling/recompute";
import { publishBaseline } from "@rotaryphone/api/scheduling/baseline";
import {
  DEFAULT_SCHEDULE_PAGE_SIZE,
  MAX_SCHEDULE_PAGE_SIZE,
  SCHEDULE_REASONS,
  UNPLACED_REASONS,
  readFeatureSchedule,
  readProjectSchedule,
} from "@rotaryphone/api/scheduling/query";

/**
 * The read side of the plan.
 *
 * Three separate facts have to survive being put on one screen: what we
 * committed to (the baseline), what we now think (the forecast), and what
 * actually happened (the event ledger). The fragile part is not the arithmetic
 * but the honesty of the joins — a view that silently fills in a missing
 * commitment, or quietly resolves "cannot be placed" into "not scheduled yet",
 * turns a question about a slipped date into a lie.
 *
 * So this suite is mostly about absence: null where there is no commitment,
 * null where nothing actually happened, and a reason that names the upstream
 * work order rather than an opaque uuid.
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
  // A human start checks the package freeze ledger, so the tables that ledger
  // joins against have to exist even though this suite never freezes a package.
  ["022-document-revisions", "022-document-revisions.sql"],
  ["023-document-review", "023-document-review.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["032-task-package-drafts", "032-task-package-drafts.sql"],
  ["033-package-publications", "033-package-publications.sql"],
  ["044-package-freezes", "044-package-freezes.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-P07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_p07_${process.pid}_${schemaCounter++}`;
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
const mallory: Principal = { kind: "human", id: "mallory@example.test" };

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
  orders: string[];
  betaOrder: string;
}

/**
 * Three estimated orders in one feature, a calendar, and a second project so a
 * cross-project read is a real refusal rather than a shape check.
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
      goal: "验证排期读接口",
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

  await pool.query(
    `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
     VALUES ($1, $2, 'default', 'Asia/Shanghai', $3::jsonb, 'alice@example.test')`,
    ["11111111-1111-4111-8111-111111111111", alpha.id, JSON.stringify(WORK_WEEK)],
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
    orders,
    betaOrder: betaOrder.id,
  };
}

function deps(pool: Pool, extra: { now?: () => Date } = {}) {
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

/** Publish a forecast, so a test reads as "given a current estimate". */
async function publishForecast(pool: Pool, projectId: string, now = NOW): Promise<ForecastSnapshot> {
  const { snapshot } = await recompute({ pool, now: () => now }, alice, projectId, { trigger: "manual" });
  return snapshot;
}

/** Publish a baseline on top of the current forecast. */
async function publishBaselineOn(pool: Pool, projectId: string, reason = "首次排期") {
  const forecast = await publishForecast(pool, projectId);
  const { baseline } = await publishBaseline(deps(pool), alice, projectId, {
    forecastVersion: forecast.inputVersion,
    expectedVersion: forecast.inputVersion,
    reason,
  });
  return { forecast, baseline };
}

describe("RP-P07 vocabulary", () => {
  it("lists the reasons the scheduler can produce", () => {
    expect(SCHEDULE_REASONS).toHaveLength(10);
    expect(SCHEDULE_REASONS).toContain("no_capacity");
    expect(SCHEDULE_REASONS).toContain("missing_estimate");
  });

  it("separates unplaced reasons from the placed ones", () => {
    // `scheduled` is a placement; `completed` and `in_progress` already exist.
    expect(UNPLACED_REASONS).not.toContain("scheduled");
    expect(UNPLACED_REASONS).not.toContain("completed");
    expect(UNPLACED_REASONS).not.toContain("in_progress");
    expect(UNPLACED_REASONS).toContain("no_capacity");
    expect(UNPLACED_REASONS).toContain("dependency_unknown");
  });

  it("keeps the page limits sane", () => {
    expect(DEFAULT_SCHEDULE_PAGE_SIZE).toBeGreaterThan(0);
    expect(MAX_SCHEDULE_PAGE_SIZE).toBeGreaterThanOrEqual(DEFAULT_SCHEDULE_PAGE_SIZE);
  });
});

describe("RP-P07 without a baseline", () => {
  it("answers null for the baseline rather than inventing an empty plan", async () => {
    const { pool, alpha, orders } = await seed();
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.baselineId).toBeNull();
    expect(view.baselineScheduleVersion).toBeNull();
    expect(view.entries).toHaveLength(orders.length);
    expect(view.entries.every((entry) => entry.baseline === null)).toBe(true);
    await pool.end();
  });

  it("answers null for the forecast when nothing was computed yet", async () => {
    const { pool, alpha } = await seed();
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.forecastId).toBeNull();
    expect(view.forecastStale).toBe(true);
    expect(view.entries.every((entry) => entry.forecast === null)).toBe(true);
    await pool.end();
  });

  it("still reports the work orders, so the page is not blank", async () => {
    const { pool, alpha } = await seed({ estimates: false });
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.entries).toHaveLength(3);
    expect(view.entries[0]?.key).toBe("WO-001");
    expect(view.entries[0]?.state).toBe("draft");
    await pool.end();
  });
});

describe("RP-P07 baseline, forecast and actual side by side", () => {
  it("returns the committed dates and the current estimate together", async () => {
    const { pool, alpha } = await seed();
    const { baseline } = await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);

    expect(view.baselineId).toBe(baseline.id);
    const entry = view.entries[0];
    expect(entry?.baseline?.startsAt).not.toBeNull();
    expect(entry?.forecast?.startsAt).not.toBeNull();
    // Immediately after publication they agree, so there is nothing to explain.
    expect(entry?.deviation).toEqual({ deltaHours: 0, deltaDays: 0, late: false });
    await pool.end();
  });

  it("reports a later re-estimate as a positive deviation from the commitment", async () => {
    const { pool, alpha, orders } = await seed();
    await publishBaselineOn(pool, alpha);
    // Double the first order's estimate: the committed date cannot move, but the
    // current estimate has to.
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[0] as string]: 20 },
      commandKey: "re-estimate",
    });
    await publishForecast(pool, alpha, new Date(NOW.getTime() + 60_000));
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    const entry = view.entries.find((item) => item.workOrderId === orders[0]);
    expect(entry?.baseline?.estimateHours).toBe(2);
    expect(entry?.deviation).not.toBeNull();
    expect(entry?.deviation?.late).toBe(true);
    expect(entry?.deviation?.deltaHours).toBeGreaterThan(0);
    await pool.end();
  });

  it("marks the baseline stale once the inputs move past it", async () => {
    const { pool, alpha, orders } = await seed();
    const { baseline } = await publishBaselineOn(pool, alpha);
    const fresh = await readProjectSchedule(deps(pool), alice, alpha);
    expect(fresh.baselineStale).toBe(false);

    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[1] as string]: 6 },
      commandKey: "move-inputs",
    });
    const stale = await readProjectSchedule(deps(pool), alice, alpha);
    expect(stale.baselineId).toBe(baseline.id);
    expect(stale.baselineStale).toBe(true);
    await pool.end();
  });

  it("carries the project time zone, not a UTC assumption", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.timeZone).toBe("Asia/Shanghai");
    // Wire values are instants; the zone is only for display.
    expect(view.entries[0]?.baseline?.startsAt).toMatch(/Z$/);
    expect(view.entries[0]?.baseline?.startLocalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await pool.end();
  });
});

describe("RP-P07 no capacity keeps the commitment", () => {
  it("keeps the baseline date when the current plan cannot place the order", async () => {
    const { pool, alpha, orders } = await seed();
    const { baseline } = await publishBaselineOn(pool, alpha);
    const committed = baseline.entries.find((entry) => entry.workOrderId === orders[0]);
    expect(committed?.startsAt).not.toBeNull();

    // 2000 hours will not fit in a 180-day horizon, so the current estimate has
    // no date at all — the exact case where a naive join would erase history.
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[0] as string]: 2000 },
      commandKey: "over-budget",
    });
    await publishForecast(pool, alpha, new Date(NOW.getTime() + 60_000));
    const view = await readProjectSchedule(deps(pool), alice, alpha);

    const entry = view.entries.find((item) => item.workOrderId === orders[0]);
    expect(entry?.forecast?.reason).toBe("no_capacity");
    expect(entry?.forecast?.startsAt).toBeNull();
    // The commitment is untouched: it is a record of what we said, not a cache.
    expect(entry?.baseline?.startsAt).toBe(committed?.startsAt);
    expect(view.baselineId).toBe(baseline.id);
    expect(view.unscheduledIds).toContain(orders[0]);
    await pool.end();
  });

  it("reports no deviation when the current plan has no date to compare", async () => {
    const { pool, alpha, orders } = await seed();
    await publishBaselineOn(pool, alpha);
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 1,
      estimates: { [orders[0] as string]: 2000 },
      commandKey: "over-budget",
    });
    await publishForecast(pool, alpha, new Date(NOW.getTime() + 60_000));
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    const entry = view.entries.find((item) => item.workOrderId === orders[0]);
    // "Unplaced now" is not a number of days later, so there is no deviation.
    expect(entry?.deviation).toBeNull();
    await pool.end();
  });

  it("lists unplaced orders by id", async () => {
    const { pool, alpha } = await seed({ estimates: false });
    const forecast = await publishForecast(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.forecastId).toBe(forecast.id);
    expect(view.unscheduledIds).toHaveLength(3);
    expect(view.missingEstimateIds).toHaveLength(3);
    await pool.end();
  });
});

describe("RP-P07 a reason names its upstream work order", () => {
  it("resolves a blocking predecessor into a clickable row", async () => {
    const { pool, alpha, orders } = await seed({ estimates: false });
    const [first, second] = [orders[0] as string, orders[1] as string];
    // Estimate only the dependent: the predecessor's missing estimate makes the
    // dependent's start unknowable, which is the reason the reader must be able
    // to trace back to the order that caused it.
    await patchScheduleInputs({ pool, now: () => NOW }, alice, alpha, {
      expectedVersion: 0,
      estimates: { [second]: 3 },
      resources: { [second]: { kind: "human", id: alice.id } },
      commandKey: "only-dependent",
    });
    await replaceDependencies({ pool }, alice, alpha, second, {
      dependencies: [{ dependsOnId: first }],
      commandKey: "dep",
    });
    await publishForecast(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);

    const dependent = view.entries.find((entry) => entry.workOrderId === second);
    expect(dependent?.forecast?.reason).toBe("dependency_unknown");
    expect(dependent?.blockingIds).toEqual([first]);
    expect(dependent?.blockedBy).toHaveLength(1);
    expect(dependent?.blockedBy[0]?.workOrderId).toBe(first);
    expect(dependent?.blockedBy[0]?.key).toBe("WO-001");
    expect(dependent?.blockedBy[0]?.state).toBe("draft");
    await pool.end();
  });

  it("keeps the ordering by work order number so the page is stable", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    const numbers = view.entries.map((entry) => entry.number);
    expect(numbers).toEqual([...numbers].sort((left, right) => left - right));
    await pool.end();
  });

  it("pages with a keyset cursor instead of an offset", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const first = await readProjectSchedule(deps(pool), alice, alpha, { limit: 2 });
    expect(first.entries).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe("2");

    const second = await readProjectSchedule(deps(pool), alice, alpha, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.entries).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
    expect(second.entries[0]?.number).toBe(3);
    await pool.end();
  });

  it("filters by feature and by state", async () => {
    const { pool, alpha, featureId } = await seed();
    await publishBaselineOn(pool, alpha);
    const byFeature = await readProjectSchedule(deps(pool), alice, alpha, { featureId });
    expect(byFeature.entries).toHaveLength(3);

    const byState = await readProjectSchedule(deps(pool), alice, alpha, { states: ["ready"] });
    expect(byState.entries).toHaveLength(0);

    const draftOnly = await readProjectSchedule(deps(pool), alice, alpha, { states: ["draft"] });
    expect(draftOnly.entries).toHaveLength(3);
    await pool.end();
  });
});

describe("RP-P07 actual time comes from the ledger", () => {
  it("has no actual start when nothing recorded one", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(view.entries[0]?.actual).toEqual({
      startedAt: null,
      endedAt: null,
      source: "none",
      startEventSeq: null,
    });
    await pool.end();
  });

  it("reports the start a human actually recorded", async () => {
    const { pool, alpha, orders } = await seed();
    const target = orders[0] as string;
    // A manual order that has been published: the precondition for a human
    // start, without dragging the whole package pipeline into this fixture.
    await pool.query(
      "UPDATE work_orders SET mode = 'manual', state = 'ready', published_revision = 1 WHERE id = $1",
      [target],
    );
    await publishBaselineOn(pool, alpha);
    await startHumanWorkOrder(deps(pool), alice, alpha, target, {
      expectedVersion: 1,
      commandKey: "start-one",
    });

    const view = await readProjectSchedule(deps(pool), alice, alpha);
    const entry = view.entries.find((item) => item.workOrderId === target);
    expect(entry?.actual.source).toBe("events");
    // The start instant is the ledger's own clock: it records when the event
    // was written, not what a caller's injected clock believed the time was.
    expect(entry?.actual.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/);
    expect(Number.isNaN(Date.parse(entry?.actual.startedAt ?? ""))).toBe(false);
    expect(entry?.actual.startEventSeq).not.toBeNull();
    // Nothing closes a work order yet, and a guessed end time would be a lie.
    expect(entry?.actual.endedAt).toBeNull();
    await pool.end();
  });

  it("keeps the first start when the command is retried", async () => {
    const { pool, alpha, orders } = await seed();
    const target = orders[0] as string;
    await pool.query(
      "UPDATE work_orders SET mode = 'manual', state = 'ready', published_revision = 1 WHERE id = $1",
      [target],
    );
    await publishBaselineOn(pool, alpha);
    await startHumanWorkOrder(deps(pool), alice, alpha, target, {
      expectedVersion: 1,
      commandKey: "start-twice",
    });
    const first = await readProjectSchedule(deps(pool), alice, alpha);
    const startedAt = first.entries.find((item) => item.workOrderId === target)?.actual.startedAt;
    expect(startedAt).not.toBeNull();

    // A second attempt is refused by the state machine, so the ledger keeps
    // exactly one start and the reported instant does not move.
    await startHumanWorkOrder(deps(pool), alice, alpha, target, {
      expectedVersion: 2,
      commandKey: "start-twice",
    }).catch(() => undefined);
    const again = await readProjectSchedule(deps(pool), alice, alpha);
    expect(again.entries.find((item) => item.workOrderId === target)?.actual.startedAt).toBe(startedAt);
    await pool.end();
  });
});

describe("RP-P07 feature schedule", () => {
  it("answers null for the baseline of a feature with no committed plan", async () => {
    const { pool, alpha, featureId } = await seed();
    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId);
    expect(view.baseline).toBeNull();
    expect(view.progress.hasBaseline).toBe(false);
    expect(view.progress.percent).toBeNull();
    await pool.end();
  });

  it("never returns more rows than the caller asked for", async () => {
    // `readOrders` 内部按 `limit + 1` 取，多出来的那条用来判断 `hasMore`。
    // 调用方不截断的话，这一页会多渲染一条 —— 更糟的是 `featureProgress`
    // 按这页的行算，多一条就改变分母，进度数字跟着错。
    const { pool, alpha, featureId } = await seed();
    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId, { limit: 2 });
    expect(view.entries.length).toBeLessThanOrEqual(2);
    await pool.end();
  });

  it("computes progress from the weights the baseline froze", async () => {
    const { pool, alpha, featureId, orders } = await seed();
    const { baseline } = await publishBaselineOn(pool, alpha);
    await pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [orders[0]]);

    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId);
    expect(view.baseline?.id).toBe(baseline.id);
    // Estimates 2/1/1, so finishing the 2-hour order is half the weight.
    expect(view.progress.totalWeight).toBeCloseTo(4, 5);
    expect(view.progress.doneWeight).toBeCloseTo(2, 5);
    expect(view.progress.percent).toBeCloseTo(50, 5);
    expect(view.progress.requiredCount).toBe(3);
    await pool.end();
  });

  it("shows the plan version the percentage belongs to", async () => {
    const { pool, alpha, featureId } = await seed();
    const { baseline } = await publishBaselineOn(pool, alpha);
    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId);
    expect(view.baseline?.scheduleVersion).toBe(baseline.scheduleVersion);
    expect(view.baseline?.weightsHash).toBe(baseline.weightsHash);
    await pool.end();
  });

  it("keeps a cancelled required order in the denominator", async () => {
    const { pool, alpha, featureId, orders } = await seed();
    await publishBaselineOn(pool, alpha);
    await pool.query("UPDATE work_orders SET state = 'canceled' WHERE id = $1", [orders[0]]);

    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId);
    // Cancelling a committed order removes nothing from the promise; only an
    // approved scope change may shrink the denominator.
    expect(view.progress.totalWeight).toBeCloseTo(4, 5);
    expect(view.progress.percent).toBeCloseTo(0, 5);
    expect(view.entries.find((entry) => entry.workOrderId === orders[0])?.baseline).not.toBeNull();
    await pool.end();
  });

  it("names the orders still missing an estimate", async () => {
    const { pool, alpha, featureId } = await seed({ estimates: false });
    await publishForecast(pool, alpha);
    const view = await readFeatureSchedule(deps(pool), alice, alpha, featureId);
    expect(view.missingEstimateIds).toHaveLength(3);
    expect(view.unscheduledIds).toHaveLength(3);
    await pool.end();
  });

  it("refuses a feature from another project as not found", async () => {
    const { pool, alpha, featureId } = await seed();
    await expectApiError(readFeatureSchedule(deps(pool), erin, alpha, featureId), "NOT_FOUND");
    await pool.end();
  });
});

describe("RP-P07 permissions and validation", () => {
  it("lets a viewer read the plan", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), dave, alpha);
    expect(view.entries).toHaveLength(3);
    await pool.end();
  });

  it("refuses somebody who is not a member", async () => {
    const { pool, alpha } = await seed();
    await expectApiError(readProjectSchedule(deps(pool), mallory, alpha), "NOT_FOUND");
    await pool.end();
  });

  it("refuses a cross-project read", async () => {
    const { pool, alpha, beta, betaOrder } = await seed();
    // Erin is a member of beta only, so alpha is invisible rather than empty.
    await expectApiError(readProjectSchedule(deps(pool), erin, alpha), "NOT_FOUND");
    const own = await readProjectSchedule(deps(pool), erin, beta);
    expect(own.entries.map((entry) => entry.workOrderId)).toEqual([betaOrder]);
    await pool.end();
  });

  it("refuses a nonsense limit and cursor", async () => {
    const { pool, alpha } = await seed();
    const badLimit = await expectApiError(
      readProjectSchedule(deps(pool), alice, alpha, { limit: 0 }),
      "VALIDATION_FAILED",
    );
    expect(badLimit.message).toContain("limit");

    const badCursor = await expectApiError(
      readProjectSchedule(deps(pool), alice, alpha, { cursor: "abc" }),
      "VALIDATION_FAILED",
    );
    expect(badCursor.message).toContain("游标");
    await pool.end();
  });

  it("reports the event watermark a client can subscribe from", async () => {
    const { pool, alpha } = await seed();
    await publishBaselineOn(pool, alpha);
    const view = await readProjectSchedule(deps(pool), alice, alpha);
    expect(Number(view.eventWatermark)).toBeGreaterThan(0);
    await pool.end();
  });
});
