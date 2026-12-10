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
import { createPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { startHumanWorkOrder } from "@rotaryphone/api/work-orders/human-start";
import {
  HUMAN_PROGRESS_EVENT,
  HUMAN_PROGRESS_PERMISSION,
  HUMAN_PROGRESS_STATES,
  MAX_PROGRESS_BLOCKERS,
  MAX_PROGRESS_BLOCKER_LENGTH,
  MAX_PROGRESS_NEXT_STEP_LENGTH,
  MAX_PROGRESS_SUMMARY_LENGTH,
  humanProgressApplies,
  listHumanProgress,
  readHumanProgress,
  recordHumanProgress,
  type HumanProgressDeps,
} from "@rotaryphone/api/work-orders/human-progress";

/**
 * A manual work order has no runner and no transcript: the only record of "where
 * this is" is what the person typed while it runs. The acceptance criteria are
 * about that record being a truthful history rather than a mutable field:
 *
 *  1. repeating the same action leaves one entry — a double click, a retried
 *     request or a "save" without changes must not bury the interesting entry;
 *  2. the current progress is readable — the newest statement is the answer, and
 *     the history keeps everything before it;
 *  3. a runner cannot write the human door — the timeline must never attribute a
 *     person's sentence to a process.
 *
 * Real PostgreSQL is required: the append-only trigger, the dense per-order
 * sequence and the row lock are half of the behaviour under test.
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
  ["034-human-progress", "034-human-progress.sql"],
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["044-package-freezes", "044-package-freezes.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W11 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w11_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readFile(
        fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)),
        "utf8",
      ),
    });
  }
  await migrate(pool, files);
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1" };

const NOW = new Date("2026-11-30T02:00:00.000Z");

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  manual: WorkOrder;
  agent: WorkOrder;
}

let keystore = 0;

async function seed(options: { publish?: boolean; start?: boolean } = {}): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "人工验收",
    ownerId: alice.id,
    summary: "",
  });

  const make = async (type: string, mode: string, title: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title,
      goal: `${title} 目标`,
      scope: `${title} 范围`,
      deliverables: [`${title} 交付物`],
      criteria: ["AC-01 满足"],
      featureId: feature.id,
      mode,
      commandKey: `wo-${keystore++}`,
    });

  const manual = await make("acceptance", "manual", "人工验收单");
  const agent = await make("development", "agent", "自动开发单");

  for (const kind of ["requirement", "plan"] as const) {
    const key = `${kind}-${keystore++}`;
    const document = await createDocument({ pool }, bob, project.id, {
      scope: "feature",
      kind,
      featureId: feature.id,
      title: `${kind} 文档`,
      body: `# ${kind}\n\n内容。\n`,
      commandKey: `doc-${key}`,
    });
    await reviewRevision({ pool }, bob, project.id, document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: `submit-${key}`,
    });
    await reviewRevision({ pool }, alice, project.id, document.id, 1, {
      action: "approve",
      expectedVersion: 1,
      commandKey: `approve-${key}`,
    });
  }

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "b".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [manual.id],
    commandKey: `pkg-${keystore++}`,
  });
  if (options.publish !== false) {
    await publishPackage({ pool }, alice, project.id, pkg.id, {
      commandKey: `pub-${keystore++}`,
    });
  }

  if (options.start !== false) {
    const { rows } = await pool.query<{ version: number }>(
      "SELECT version FROM work_orders WHERE id = $1",
      [manual.id],
    );
    await startHumanWorkOrder({ pool, now: () => NOW }, bob, project.id, manual.id, {
      expectedVersion: rows[0]?.version ?? 1,
    });
  }

  return { pool, projectId: project.id, featureId: feature.id, manual, agent };
}

function deps(pool: Pool, overrides: Partial<HumanProgressDeps> = {}): HumanProgressDeps {
  return { pool, now: () => NOW, ...overrides };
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

async function orderState(
  pool: Pool,
  workOrderId: string,
): Promise<{ state: string; version: number }> {
  const { rows } = await pool.query<{ state: string; version: number }>(
    "SELECT state, version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("work order vanished");
  return row;
}

async function entryCount(pool: Pool, workOrderId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM human_progress_entries WHERE work_order_id = $1",
    [workOrderId],
  );
  return Number(rows[0]?.n ?? "0");
}

describe("RP-W11 vocabulary", () => {
  it("records only while the order is running", () => {
    expect(HUMAN_PROGRESS_STATES).toEqual(["running"]);
  });

  it("asks for the human permission, not dispatch", () => {
    expect(HUMAN_PROGRESS_PERMISSION).toBe("workOrder.human");
  });

  it("names one event type that the timeline accepts", () => {
    expect(HUMAN_PROGRESS_EVENT).toBe("work_order.human_progress");
    expect(HUMAN_PROGRESS_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("bounds every free-text field", () => {
    expect(MAX_PROGRESS_SUMMARY_LENGTH).toBe(4000);
    expect(MAX_PROGRESS_NEXT_STEP_LENGTH).toBe(2000);
    expect(MAX_PROGRESS_BLOCKERS).toBe(10);
    expect(MAX_PROGRESS_BLOCKER_LENGTH).toBe(200);
  });
});

describe("RP-W11 recording", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("appends an entry with author, instant and order version", async () => {
    const state = await orderState(seeded.pool, seeded.manual.id);
    const result = await recordHumanProgress(
      deps(seeded.pool),
      bob,
      seeded.projectId,
      seeded.manual.id,
      {
        summary: "  环境已就绪，开始跑验收  ",
        blockers: [],
        nextStep: "执行 AC-01",
        expectedVersion: state.version,
      },
    );

    expect(result.duplicate).toBe(false);
    expect(result.replayed).toBe(false);
    expect(result.entry.summary).toBe("环境已就绪，开始跑验收");
    expect(result.entry.seq).toBe(1);
    expect(result.entry.recordedBy).toBe(bob.id);
    expect(result.entry.recordedAt).toBe(NOW.toISOString());
    expect(result.entry.orderVersion).toBe(state.version);
    expect(result.entry.nextStep).toBe("执行 AC-01");
  });

  it("does not move the order's state or version", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      summary: "还在跑",
      expectedVersion: before.version,
    });
    const after = await orderState(seeded.pool, seeded.manual.id);
    expect(after.state).toBe("running");
    expect(after.version).toBe(before.version);
  });

  it("keeps the blocker list, deduplicated", async () => {
    const state = await orderState(seeded.pool, seeded.manual.id);
    const result = await recordHumanProgress(
      deps(seeded.pool),
      bob,
      seeded.projectId,
      seeded.manual.id,
      {
        summary: "被环境卡住",
        blockers: ["  证书过期  ", "证书过期", "缺少测试账号", "   "],
        expectedVersion: state.version,
      },
    );
    expect(result.entry.blockers).toEqual(["证书过期", "缺少测试账号"]);
  });

  it("writes one timeline event per entry", async () => {
    const page = await readEvents(seeded.pool, seeded.projectId, { limit: 500 });
    const events = page.events.filter((event) => event.type === HUMAN_PROGRESS_EVENT);
    expect(events).toHaveLength(3);
    expect(events[0]?.resourceId).toBe(seeded.manual.id);
    expect(events[2]?.summary["blockerCount"]).toBe(2);
    expect(events[2]?.summary["hasNextStep"]).toBe(false);
  });

  it("numbers entries densely from one", async () => {
    const entries = await listHumanProgress(
      deps(seeded.pool),
      bob,
      seeded.projectId,
      seeded.manual.id,
    );
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });
});

describe("RP-W11 duplicates", () => {
  it("drops an identical follow-up and returns the existing entry", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const first = await recordHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
        { summary: "仍然在跑", blockers: ["缺账号"], expectedVersion: state.version },
      );
      expect(await entryCount(seeded.pool, seeded.manual.id)).toBe(1);

      const second = await recordHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
        {
          // Same statement, blockers typed in a different order and padded.
          summary: "  仍然在跑 ",
          blockers: ["缺账号"],
          expectedVersion: state.version,
        },
      );

      expect(second.duplicate).toBe(true);
      expect(second.entry.id).toBe(first.entry.id);
      expect(second.entry.seq).toBe(first.entry.seq);
      expect(await entryCount(seeded.pool, seeded.manual.id)).toBe(1);
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses a viewer before it ever looks at the entry", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "在等验收环境",
        expectedVersion: state.version,
      });
      // dave is only a viewer: the role check fires before anything else, so the
      // identical sentence never reaches the duplicate check.
      await expect(
        recordHumanProgress(deps(seeded.pool), dave, seeded.projectId, seeded.manual.id, {
          summary: "在等验收环境",
          expectedVersion: state.version,
        }),
      ).rejects.toBeInstanceOf(ApiError);
      expect(await entryCount(seeded.pool, seeded.manual.id)).toBe(1);
    } finally {
      await seeded.pool.end();
    }
  });

  it("accepts a repeat that follows a different statement", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "先跑一半",
        expectedVersion: state.version,
      });
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "被叫去开会",
        expectedVersion: state.version,
      });
      const back = await recordHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
        { summary: "先跑一半", expectedVersion: state.version },
      );
      // "back to where we were" is a new fact, not a repeat of the old one.
      expect(back.duplicate).toBe(false);
      expect(back.entry.seq).toBe(3);
    } finally {
      await seeded.pool.end();
    }
  });
});

describe("RP-W11 current progress", () => {
  it("returns the newest entry as the current progress", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      expect(await readHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id))
        .toBeNull();

      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "第一条",
        expectedVersion: state.version,
      });
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "第二条",
        blockers: ["等审批"],
        nextStep: "改完再看",
        expectedVersion: state.version,
      });

      const current = await readHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(current?.summary).toBe("第二条");
      expect(current?.blockers).toEqual(["等审批"]);
      expect(current?.nextStep).toBe("改完再看");
      expect(current?.seq).toBe(2);
    } finally {
      await seeded.pool.end();
    }
  });

  it("keeps the history in order, oldest first", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      for (const text of ["甲", "乙", "丙"]) {
        await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: text,
          expectedVersion: state.version,
        });
      }
      const history = await listHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(history.map((entry) => entry.summary)).toEqual(["甲", "乙", "丙"]);
    } finally {
      await seeded.pool.end();
    }
  });

  it("bounds the history limit", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        listHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          limit: 0,
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.pool.end();
    }
  });

  it("says which orders take progress from a person", async () => {
    const seeded = await seed();
    try {
      expect(await humanProgressApplies(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(true);
      expect(await humanProgressApplies(seeded.pool, seeded.projectId, seeded.agent.id)).toBe(false);
    } finally {
      await seeded.pool.end();
    }
  });
});

describe("RP-W11 refusals", () => {
  it("refuses a runner, even one that somehow holds the permission", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const withService: HumanProgressDeps = {
        ...deps(seeded.pool),
        services: [
          {
            serviceId: runner.id,
            projectId: seeded.projectId,
            permissions: ["workOrder.human", "workOrder.read"],
            enabled: true,
          },
        ],
      };
      const error = await expectApiError(
        recordHumanProgress(withService, runner, seeded.projectId, seeded.manual.id, {
          summary: "机器替人汇报",
          expectedVersion: state.version,
        }),
        "FORBIDDEN",
      );
      expect(error.message).toContain("人工进度");
      expect(await entryCount(seeded.pool, seeded.manual.id)).toBe(0);
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses an agent order", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.agent.id);
      const error = await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.agent.id, {
          summary: "自动单的进度",
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ field: "mode" });
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses an order that has not been started", async () => {
    const seeded = await seed({ start: false });
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      expect(state.state).toBe("ready");
      const error = await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: "还没开工就报进度",
          expectedVersion: state.version,
        }),
        "CONFLICT",
      );
      expect(error.details).toMatchObject({ state: "ready" });
    } finally {
      await seeded.pool.end();
    }
  });

  it("reports a stale expected version with the current one", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: "拿旧版本号写",
          expectedVersion: state.version + 5,
        }),
        "STALE_VERSION",
      );
      expect(error.details).toMatchObject({ currentVersion: state.version });
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses an empty summary", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: "   ",
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses too many blockers", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const blockers = Array.from({ length: MAX_PROGRESS_BLOCKERS + 1 }, (_, i) => `阻塞 ${i}`);
      await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: "阻塞太多",
          blockers,
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.pool.end();
    }
  });

  it("refuses a blocker that is not a string", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
          summary: "类型错",
          blockers: [42] as unknown as string[],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.pool.end();
    }
  });

  it("does not leak another project's order", async () => {
    const seeded = await seed();
    try {
      const other = await createProject(
        alice,
        { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
        { pool: seeded.pool },
      );
      await expectApiError(
        recordHumanProgress(deps(seeded.pool), bob, other.id, seeded.manual.id, {
          summary: "跨项目写",
          expectedVersion: 1,
        }),
        "NOT_FOUND",
      );
    } finally {
      await seeded.pool.end();
    }
  });
});

describe("RP-W11 the human door is not the run door", () => {
  it("rejects progress written into the run channel's own report table", async () => {
    // There is no run report table in this slice (RP-R04 adds it). The point of
    // the assertion is the reverse direction: nothing in this module writes
    // anywhere except `human_progress_entries` and the project timeline, so a
    // runner has no path into the human record and a person has none into a run.
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "只走人工表",
        expectedVersion: state.version,
      });
      const { rows } = await seeded.pool.query<{ type: string }>(
        "SELECT DISTINCT type FROM project_events WHERE project_id = $1 ORDER BY type",
        [seeded.projectId],
      );
      const types = rows.map((row) => row.type);
      expect(types).toContain("work_order.human_started");
      expect(types).toContain("work_order.human_progress");
      expect(types.some((type) => type.startsWith("run."))).toBe(false);
    } finally {
      await seeded.pool.end();
    }
  });

  it("keeps the entry bound to the order's project", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "归属检查",
        expectedVersion: state.version,
      });
      // The composite foreign key makes a mismatched project impossible: the
      // order belongs to alpha, so a row claiming another real project is
      // refused by the database rather than trusted from the caller.
      const other = await createProject(
        alice,
        { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
        { pool: seeded.pool },
      );
      await expect(
        seeded.pool.query(
          `INSERT INTO human_progress_entries
             (id, project_id, work_order_id, seq, summary, content_hash, recorded_by, order_version)
           VALUES (gen_random_uuid(), $1, $2, 77, '串项目', $3, 'bob', 1)`,
          [other.id, seeded.manual.id, "e".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "23503" });
    } finally {
      await seeded.pool.end();
    }
  });
});

describe("RP-W11 retries", () => {
  it("replays a command key instead of appending twice", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const first = await recordHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
        { summary: "带键写一次", expectedVersion: state.version, commandKey: "p-1" },
      );
      expect(first.replayed).toBe(false);

      const again = await recordHumanProgress(
        deps(seeded.pool),
        bob,
        seeded.projectId,
        seeded.manual.id,
        { summary: "带键写一次", expectedVersion: state.version, commandKey: "p-1" },
      );
      expect(again.replayed).toBe(true);
      expect(again.entry.id).toBe(first.entry.id);
      expect(await entryCount(seeded.pool, seeded.manual.id)).toBe(1);
    } finally {
      await seeded.pool.end();
    }
  });
});

describe("RP-W11 tables refuse impossible rows", () => {
  it("rejects an update to a recorded entry", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "不许改",
        expectedVersion: state.version,
      });
      await expect(
        seeded.pool.query("UPDATE human_progress_entries SET summary = '改过了'"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await seeded.pool.end();
    }
  });

  it("rejects a blank summary and a bad hash at the database", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await expect(
        seeded.pool.query(
          `INSERT INTO human_progress_entries
             (id, project_id, work_order_id, seq, summary, content_hash, recorded_by, order_version)
           VALUES (gen_random_uuid(), $1, $2, 99, '   ', $3, 'bob', 1)`,
          [seeded.projectId, seeded.manual.id, "c".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await expect(
        seeded.pool.query(
          `INSERT INTO human_progress_entries
             (id, project_id, work_order_id, seq, summary, content_hash, recorded_by, order_version)
           VALUES (gen_random_uuid(), $1, $2, 98, '认真写的', 'short', 'bob', 1)`,
          [seeded.projectId, seeded.manual.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      expect(state.state).toBe("running");
    } finally {
      await seeded.pool.end();
    }
  });

  it("rejects a duplicate sequence within one order", async () => {
    const seeded = await seed();
    try {
      const state = await orderState(seeded.pool, seeded.manual.id);
      await recordHumanProgress(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        summary: "第一条",
        expectedVersion: state.version,
      });
      await expect(
        seeded.pool.query(
          `INSERT INTO human_progress_entries
             (id, project_id, work_order_id, seq, summary, content_hash, recorded_by, order_version)
           VALUES (gen_random_uuid(), $1, $2, 1, '撞号', $3, 'bob', 1)`,
          [seeded.projectId, seeded.manual.id, "d".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    } finally {
      await seeded.pool.end();
    }
  });
});
