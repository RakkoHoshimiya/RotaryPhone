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
import { createPackage, type TaskPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { freezePackageRevision } from "@rotaryphone/api/packages/freeze";
import { replaceDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import {
  HUMAN_STARTABLE_STATES,
  HUMAN_STARTED_STATE,
  HUMAN_START_EVENT,
  HUMAN_START_PERMISSION,
  MAX_HUMAN_START_NOTE_LENGTH,
  humanStartAvailable,
  listHumanStarts,
  readHumanStart,
  startHumanWorkOrder,
  type HumanStartDeps,
} from "@rotaryphone/api/work-orders/human-start";

/**
 * Human work orders have no runner, so `ready → running` needs a person to press
 * a button. The three acceptance criteria are about that door being the *only*
 * door and about it not doing more than it says:
 *
 *  1. a human start consumes no instance slot — nothing in the harness catalog
 *     is read or written, so a project with zero instances can still start work;
 *  2. an agent order, or one that already moved on, cannot come through here —
 *     dispatch and this command are disjoint doors into `running`;
 *  3. the start is recorded (who, when, under which revision) without pretending
 *     the work is progressing or finished.
 *
 * Real PostgreSQL is required: the composite foreign keys, the append-only event
 * log and the row locks are half of the behaviour under test.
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
  ["044-package-freezes", "044-package-freezes.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W10 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w10_${process.pid}_${schemaCounter++}`;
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
const runner: Principal = { kind: "runner", id: "runner-1" };

const NOW = new Date("2026-11-30T02:00:00.000Z");

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  manual: WorkOrder;
  agent: WorkOrder;
  packageId: string;
}

let keystore = 0;

async function seed(options: { publish?: boolean } = {}): Promise<Seeded> {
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

  const docs: Record<string, { id: string; sha256: string }> = {};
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
    const state = await reviewRevision({ pool }, alice, project.id, document.id, 1, {
      action: "approve",
      expectedVersion: 1,
      commandKey: `approve-${key}`,
    });
    docs[kind] = { id: document.id, sha256: state.approvedSha as string };
  }

  // The manual order is an acceptance order, so a delivery package containing it
  // needs a verification profile; publishing without one is refused on purpose.
  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "b".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg: TaskPackage = await createPackage({ pool }, alice, project.id, {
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

  return { pool, projectId: project.id, featureId: feature.id, manual, agent, packageId: pkg.id };
}

function deps(pool: Pool, overrides: Partial<HumanStartDeps> = {}): HumanStartDeps {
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

async function orderState(pool: Pool, workOrderId: string): Promise<{ state: string; version: number }> {
  const { rows } = await pool.query<{ state: string; version: number }>(
    "SELECT state, version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("work order vanished");
  return row;
}

async function selectionCount(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM work_order_harness_selections");
  return Number(rows[0]?.n ?? "0");
}

describe("RP-W10 vocabulary", () => {
  it("starts from ready and lands in running", () => {
    expect(HUMAN_STARTABLE_STATES).toEqual(["ready"]);
    expect(HUMAN_STARTED_STATE).toBe("running");
  });

  it("asks for the human permission, not dispatch", () => {
    expect(HUMAN_START_PERMISSION).toBe("workOrder.human");
  });

  it("names one event type that the timeline accepts", () => {
    expect(HUMAN_START_EVENT).toBe("work_order.human_started");
    expect(HUMAN_START_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("bounds the optional note", () => {
    expect(MAX_HUMAN_START_NOTE_LENGTH).toBe(500);
  });
});

describe("RP-W10 starting", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("moves a published manual order to running", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    expect(before.state).toBe("ready");

    const result = await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
    });
    expect(result.fromState).toBe("ready");
    expect(result.toState).toBe("running");
    expect(result.version).toBe(before.version + 1);
    expect(result.startedBy).toBe(bob.id);
    expect(result.replayed).toBe(false);

    const after = await orderState(seeded.pool, seeded.manual.id);
    expect(after.state).toBe("running");
    expect(after.version).toBe(before.version + 1);
  });

  it("consumes no instance slot", async () => {
    // The order above is already running; a start must never have created a
    // harness selection, and there are no instances registered in this schema.
    expect(await selectionCount(seeded.pool)).toBe(0);
    const { rows } = await seeded.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM harness_instances");
    expect(Number(rows[0]?.n ?? "0")).toBe(0);
  });

  it("records who started it, when, and under which revision", async () => {
    const record = await readHumanStart(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id);
    expect(record).not.toBeNull();
    expect(record?.startedBy).toBe(bob.id);
    expect(record?.startedAt).toBe(NOW.toISOString());
    expect(record?.fromState).toBe("ready");
    expect(record?.toState).toBe("running");
    expect(record?.publishedRevision).toBe(1);
    expect(record?.note).toBeNull();
  });

  it("writes one timeline event carrying the start", async () => {
    const page = await readEvents(seeded.pool, seeded.projectId, { limit: 500 });
    const starts = page.events.filter((event) => event.type === HUMAN_START_EVENT);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.resourceId).toBe(seeded.manual.id);
    expect(starts[0]?.summary["startedBy"]).toBe(bob.id);
    expect(starts[0]?.summary["startedAt"]).toBe(NOW.toISOString());
    expect(starts[0]?.summary["toState"]).toBe("running");
  });

  it("keeps the note in the record when one was given", async () => {
    const other = await seed();
    try {
      const before = await orderState(other.pool, other.manual.id);
      await startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
        expectedVersion: before.version,
        note: "  等验收环境就绪才开始  ",
      });
      const record = await readHumanStart(deps(other.pool), bob, other.projectId, other.manual.id);
      expect(record?.note).toBe("等验收环境就绪才开始");
    } finally {
      await other.pool.end();
    }
  });

  it("does not move an order into review or done", async () => {
    const state = await orderState(seeded.pool, seeded.manual.id);
    expect(state.state).toBe("running");
    expect(["review", "done"]).not.toContain(state.state);
  });
});

describe("RP-W10 refusals", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("refuses an agent order", async () => {
    const before = await orderState(seeded.pool, seeded.agent.id);
    const error = await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.agent.id, {
        expectedVersion: before.version,
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "mode" });
    expect((await orderState(seeded.pool, seeded.agent.id)).state).toBe(before.state);
  });

  it("refuses a second start of the same order", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
    });
    const running = await orderState(seeded.pool, seeded.manual.id);
    const error = await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        expectedVersion: running.version,
      }),
      "CONFLICT",
    );
    expect(error.details).toMatchObject({ state: "running" });
    expect((await orderState(seeded.pool, seeded.manual.id)).version).toBe(running.version);
  });

  it("refuses a canceled order", async () => {
    const other = await seed();
    try {
      await other.pool.query("UPDATE work_orders SET state = 'canceled' WHERE id = $1", [other.manual.id]);
      const before = await orderState(other.pool, other.manual.id);
      await expectApiError(
        startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "CONFLICT",
      );
    } finally {
      await other.pool.end();
    }
  });

  it("refuses an unpublished manual order", async () => {
    const other = await seed({ publish: false });
    try {
      const before = await orderState(other.pool, other.manual.id);
      expect(before.state).toBe("draft");
      const error = await expectApiError(
        startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ field: "publishedRevision" });
    } finally {
      await other.pool.end();
    }
  });

  it("refuses a stale expected version", async () => {
    const other = await seed();
    try {
      const before = await orderState(other.pool, other.manual.id);
      const error = await expectApiError(
        startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
          expectedVersion: before.version + 5,
        }),
        "STALE_VERSION",
      );
      expect(error.details).toMatchObject({ currentVersion: before.version });
      expect((await orderState(other.pool, other.manual.id)).state).toBe("ready");
    } finally {
      await other.pool.end();
    }
  });

  it("refuses a viewer", async () => {
    const other = await seed();
    try {
      const before = await orderState(other.pool, other.manual.id);
      await expectApiError(
        startHumanWorkOrder(deps(other.pool), dave, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "FORBIDDEN",
      );
    } finally {
      await other.pool.end();
    }
  });

  it("refuses a stranger before revealing whether the order exists", async () => {
    const other = await seed();
    try {
      const before = await orderState(other.pool, other.manual.id);
      await expectApiError(
        startHumanWorkOrder(
          deps(other.pool),
          { kind: "human", id: "eve@example.test" },
          other.projectId,
          other.manual.id,
          { expectedVersion: before.version },
        ),
        "NOT_FOUND",
      );
    } finally {
      await other.pool.end();
    }
  });

  it("refuses a service principal, even one granted the human permission", async () => {
    const other = await seed();
    try {
      const before = await orderState(other.pool, other.manual.id);
      const withService: HumanStartDeps = {
        ...deps(other.pool),
        services: [
          {
            serviceId: runner.id,
            projectId: other.projectId,
            permissions: ["workOrder.human", "workOrder.read"],
            enabled: true,
          },
        ],
      };
      await expectApiError(
        startHumanWorkOrder(withService, runner, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "FORBIDDEN",
      );
      expect((await orderState(other.pool, other.manual.id)).state).toBe("ready");
    } finally {
      await other.pool.end();
    }
  });

  it("refuses a frozen package", async () => {
    const other = await seed();
    try {
      await freezePackageRevision(deps(other.pool), alice, other.projectId, other.packageId, 1, {
        reason: "发现缺陷",
        expectedVersion: 2,
      });
      const before = await orderState(other.pool, other.manual.id);
      const error = await expectApiError(
        startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "CONFLICT",
      );
      expect(error.details).toMatchObject({ packageId: other.packageId, revision: 1 });
      expect((await orderState(other.pool, other.manual.id)).state).toBe("ready");
    } finally {
      await other.pool.end();
    }
  });

  it("refuses an order whose prerequisite is unfinished", async () => {
    const other = await seed();
    try {
      const prereq = await createWorkOrder({ pool: other.pool }, alice, other.projectId, {
        type: "design",
        title: "前置设计",
        goal: "先出设计",
        scope: "设计",
        deliverables: ["设计稿"],
        criteria: ["AC-01"],
        featureId: other.featureId,
        mode: "manual",
        commandKey: `prereq-${keystore++}`,
      });
      await replaceDependencies({ pool: other.pool }, alice, other.projectId, other.manual.id, {
        dependencies: [{ dependsOnId: prereq.id }],
        commandKey: `deps-${keystore++}`,
      });
      const before = await orderState(other.pool, other.manual.id);
      const error = await expectApiError(
        startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
          expectedVersion: before.version,
        }),
        "DEPENDENCY_NOT_READY",
      );
      expect(error.details).toBeDefined();
      expect((await orderState(other.pool, other.manual.id)).state).toBe("ready");
    } finally {
      await other.pool.end();
    }
  });

  it("refuses an empty or malformed expected version", async () => {
    await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        expectedVersion: 0,
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        expectedVersion: 1.5,
      }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses an over-long note", async () => {
    await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        expectedVersion: 1,
        note: "x".repeat(MAX_HUMAN_START_NOTE_LENGTH + 1),
      }),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-W10 retries", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("replays the same command key instead of starting twice", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    const first = await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
      commandKey: "start-once",
    });
    const second = await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
      commandKey: "start-once",
    });
    expect(second.replayed).toBe(true);
    expect(second.version).toBe(first.version);
    expect((await orderState(seeded.pool, seeded.manual.id)).version).toBe(first.version);
  });

  it("refuses the same key with a different payload", async () => {
    await expectApiError(
      startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
        expectedVersion: 1,
        commandKey: "start-once",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
  });

  it("emits exactly one start event for a replayed command", async () => {
    const page = await readEvents(seeded.pool, seeded.projectId, { limit: 500 });
    expect(page.events.filter((event) => event.type === HUMAN_START_EVENT)).toHaveLength(1);
  });

  it("lists both starts after a rework sends the order back to ready", async () => {
    const other = await seed();
    try {
      const first = await orderState(other.pool, other.manual.id);
      await startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
        expectedVersion: first.version,
      });
      // Rework: running → ready happens through review in the real flow, but the
      // point here is that the earlier start is not erased by a later one.
      await other.pool.query("UPDATE work_orders SET state = 'ready', version = version + 1 WHERE id = $1", [
        other.manual.id,
      ]);
      const again = await orderState(other.pool, other.manual.id);
      await startHumanWorkOrder(deps(other.pool), bob, other.projectId, other.manual.id, {
        expectedVersion: again.version,
      });
      const starts = await listHumanStarts(deps(other.pool), bob, other.projectId, other.manual.id);
      expect(starts).toHaveLength(2);
      const [firstStart, secondStart] = starts;
      expect(firstStart).toBeDefined();
      expect(secondStart).toBeDefined();
      expect(Number(firstStart?.eventSeq)).toBeLessThan(Number(secondStart?.eventSeq));
    } finally {
      await other.pool.end();
    }
  });
});

describe("RP-W10 availability", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("is available for a ready manual order", async () => {
    expect(await humanStartAvailable(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(true);
  });

  it("is not available for an agent order", async () => {
    expect(await humanStartAvailable(seeded.pool, seeded.projectId, seeded.agent.id)).toBe(false);
  });

  it("is not available once started", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
    });
    expect(await humanStartAvailable(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(false);
  });

  it("is not available for an unknown order", async () => {
    expect(
      await humanStartAvailable(seeded.pool, seeded.projectId, "00000000-0000-4000-8000-000000000000"),
    ).toBe(false);
  });
});

describe("RP-W10 reads", () => {
  let seeded: Seeded;

  beforeAll(async () => {
    seeded = await seed();
  });

  afterAll(async () => {
    await seeded.pool.end();
  });

  it("returns null before anyone starts the order", async () => {
    expect(await readHumanStart(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id)).toBeNull();
    expect(await listHumanStarts(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id)).toEqual([]);
  });

  it("lets a reader see the start record", async () => {
    const before = await orderState(seeded.pool, seeded.manual.id);
    await startHumanWorkOrder(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id, {
      expectedVersion: before.version,
    });
    const record = await readHumanStart(deps(seeded.pool), dave, seeded.projectId, seeded.manual.id);
    expect(record?.startedBy).toBe(bob.id);
  });

  it("refuses a stranger", async () => {
    await expectApiError(
      readHumanStart(deps(seeded.pool), { kind: "human", id: "eve@example.test" }, seeded.projectId, seeded.manual.id),
      "NOT_FOUND",
    );
  });

  it("does not lose the start record when the order keeps moving", async () => {
    await seeded.pool.query("UPDATE work_orders SET state = 'review', version = version + 1 WHERE id = $1", [
      seeded.manual.id,
    ]);
    const record = await readHumanStart(deps(seeded.pool), bob, seeded.projectId, seeded.manual.id);
    expect(record).not.toBeNull();
    expect(record?.toState).toBe("running");
  });
});

describe("RP-W10 tables", () => {
  let pool: Pool;

  beforeAll(async () => {
    ({ pool } = await freshSchema(2));
  });

  afterAll(async () => {
    await pool.end();
  });

  it("refuses an event with a blank type", async () => {
    const project = await createProject(alice, { slug: "gamma", name: "Gamma", timeZone: "UTC" }, { pool });
    await expect(
      pool.query(
        `INSERT INTO project_events (project_id, seq, type, version) VALUES ($1, 1, '   ', 1)`,
        [project.id],
      ),
    ).rejects.toThrow(/project_events_type_not_blank/);
  });

  it("has no actual_start column to drift from the event log", async () => {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'work_orders' AND column_name IN ('actual_start', 'started_at', 'started_by')`,
    );
    expect(rows).toEqual([]);
  });
});
