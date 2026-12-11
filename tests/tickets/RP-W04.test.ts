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
  KINDS_ACCEPT,
  KINDS_REQUIRING_APPROVAL,
  MAX_PACKAGE_ITEMS,
  PACKAGE_KINDS,
  createPackage,
  getPackage,
  isPackageKind,
  isPackageState,
  listPackages,
  updatePackageDraft,
} from "@rotaryphone/api/packages/draft";

/**
 * The kind/contents rule and the single-draft index are database behaviour, so
 * this suite runs against a real PostgreSQL. The point of the suite is that a
 * package's label is checked against the *orders it points at*, not against what
 * the request claims about them.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["032-task-package-drafts", "032-task-package-drafts.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_w04_${process.pid}_${schemaCounter++}`;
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

interface Seeded {
  pool: Pool;
  project: { id: string };
  /** Two features in the same project; packages must stay inside one. */
  featureA: string;
  featureB: string;
  design1: WorkOrder;
  design2: WorkOrder;
  dev1: WorkOrder;
  dev2: WorkOrder;
  test1: WorkOrder;
  /** A work order that lives in featureB. */
  foreign: WorkOrder;
}

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const featureA = await createFeature({ pool }, alice, project.id, { title: "功能 A", ownerId: alice.id, summary: "" });
  const featureB = await createFeature({ pool }, alice, project.id, { title: "功能 B", ownerId: alice.id, summary: "" });

  const make = async (type: string, featureId: string, key: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title: `${type} ${key}`,
      goal: `${type} 目标`,
      scope: `${type} 范围`,
      deliverables: [`${type} 交付物`],
      criteria: [`${type} 标准`],
      featureId,
      commandKey: key,
    });

  return {
    pool,
    project,
    featureA: featureA.id,
    featureB: featureB.id,
    design1: await make("design", featureA.id, "design-1"),
    design2: await make("design", featureA.id, "design-2"),
    dev1: await make("development", featureA.id, "dev-1"),
    dev2: await make("development", featureA.id, "dev-2"),
    test1: await make("test", featureA.id, "test-1"),
    foreign: await make("design", featureB.id, "foreign-design"),
  };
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

describe("RP-W04 kinds", () => {
  it("knows the three kinds and what each one accepts", () => {
    expect(PACKAGE_KINDS).toEqual(["planning", "delivery", "change"]);
    expect(KINDS_ACCEPT.planning).toEqual(["design"]);
    expect(KINDS_ACCEPT.delivery).toEqual(["development", "test", "acceptance"]);
    expect(KINDS_ACCEPT.change).toEqual(KINDS_ACCEPT.delivery);
    expect(KINDS_REQUIRING_APPROVAL).toEqual(["change"]);
  });

  it("recognises kinds and states without trusting the caller", () => {
    expect(isPackageKind("planning")).toBe(true);
    expect(isPackageKind("Planning")).toBe(false);
    expect(isPackageKind("epic")).toBe(false);
    expect(isPackageState("draft")).toBe(true);
    expect(isPackageState("archived")).toBe(false);
  });
});

describe("RP-W04 create", () => {
  it("creates a planning draft holding design orders in the given order", async () => {
    const { pool, project, featureA, design2, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design2.id, design1.id],
      commandKey: "pkg-1",
    });
    expect(created.kind).toBe("planning");
    expect(created.state).toBe("draft");
    expect(created.revision).toBe(0);
    expect(created.version).toBe(1);
    expect(created.requiresApproval).toBe(false);
    // The selection order is the reading order of the plan; ordinals are dense.
    expect(created.items.map((item) => item.workOrderId)).toEqual([design2.id, design1.id]);
    expect(created.items.map((item) => item.ordinal)).toEqual([0, 1]);
    expect(created.items.map((item) => item.key)).toEqual([design2.key, design1.key]);
    await pool.end();
  });

  it("creates a delivery draft holding development and test orders", async () => {
    const { pool, project, featureA, dev1, dev2, test1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "delivery",
      workOrderIds: [dev1.id, dev2.id, test1.id],
      commandKey: "pkg-1",
    });
    expect(created.kind).toBe("delivery");
    expect(created.items).toHaveLength(3);
    expect(created.requiresApproval).toBe(false);
    await pool.end();
  });

  it("marks a change draft as needing an approval", async () => {
    const { pool, project, featureA, dev1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "change",
      workOrderIds: [dev1.id],
      commandKey: "pkg-1",
    });
    // The scope check belongs to RP-W07; the draft says so instead of pretending
    // it has already been applied.
    expect(created.requiresApproval).toBe(true);
    await pool.end();
  });

  it("refuses a design order in a delivery package", async () => {
    const { pool, project, featureA, design1, dev1 } = await seed();
    const error = await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "delivery",
        workOrderIds: [design1.id, dev1.id],
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    const details = error.details as { offending?: { workOrderId: string; type: string }[] };
    expect(details.offending).toEqual([{ workOrderId: design1.id, type: "design" }]);
    await pool.end();
  });

  it("refuses a development order in a planning package", async () => {
    const { pool, project, featureA, design1, dev1 } = await seed();
    await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id, dev1.id],
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses a work order from another feature", async () => {
    const { pool, project, featureA, design1, foreign } = await seed();
    const error = await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id, foreign.id],
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { foreign?: string[] }).foreign).toEqual([foreign.id]);
    await pool.end();
  });

  it("refuses the same work order twice instead of collapsing it", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const error = await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id, design1.id],
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("workOrderIds[1]");
    await pool.end();
  });

  it("refuses an empty selection", async () => {
    const { pool, project, featureA } = await seed();
    await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [],
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses more items than the cap", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const tooMany = Array.from({ length: MAX_PACKAGE_ITEMS + 1 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    );
    tooMany[0] = design1.id;
    await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: tooMany,
        commandKey: "pkg-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses a work order that lives in another project", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const other = await createProject(alice, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool });
    const otherFeature = await createFeature({ pool }, alice, other.id, { title: "别的功能", ownerId: alice.id });
    const otherOrder = await createWorkOrder({ pool }, alice, other.id, {
      type: "design",
      title: "别处的设计",
      goal: "目标",
      scope: "范围",
      criteria: ["标准"],
      featureId: otherFeature.id,
      commandKey: "other-design",
    });
    await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id, otherOrder.id],
        commandKey: "pkg-1",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("keeps one draft per feature and kind", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const first = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    const error = await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design2.id],
        commandKey: "pkg-2",
      }),
      "CONFLICT",
    );
    expect((error.details as { packageId?: string }).packageId).toBe(first.id);

    // A different kind in the same feature is a different slot.
    const delivery = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "delivery",
      workOrderIds: [
        (
          await createWorkOrder({ pool }, alice, project.id, {
            type: "development",
            title: "开发",
            goal: "目标",
            scope: "范围",
            deliverables: ["交付物"],
            criteria: ["标准"],
            featureId: featureA,
            commandKey: "dev-inline",
          })
        ).id,
      ],
      commandKey: "pkg-3",
    });
    expect(delivery.kind).toBe("delivery");
    await pool.end();
  });

  it("replays an identical command instead of drafting twice", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const payload = {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "same",
    };
    const first = await createPackage({ pool }, alice, project.id, payload);
    const second = await createPackage({ pool }, alice, project.id, payload);
    expect(second.id).toBe(first.id);

    const events = (await readEvents(pool, project.id, {})).events.filter((event) => event.type === "package.drafted");
    expect(events).toHaveLength(1);

    // Same key, different content: one key cannot mean two things.
    await expectApiError(
      createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design2.id],
        commandKey: "same",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });

  it("refuses a viewer and a non-member", async () => {
    const { pool, project, featureA, design1 } = await seed();
    await expectApiError(
      createPackage({ pool }, dave, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id],
        commandKey: "viewer",
      }),
      "FORBIDDEN",
    );
    await expectApiError(
      createPackage({ pool }, { kind: "human", id: "stranger@example.test" }, project.id, {
        featureId: featureA,
        kind: "planning",
        workOrderIds: [design1.id],
        commandKey: "stranger",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });
});

describe("RP-W04 edit", () => {
  it("replaces the selection and bumps the version", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    const updated = await updatePackageDraft({ pool }, alice, project.id, created.id, {
      workOrderIds: [design2.id, design1.id],
      expectedVersion: 1,
      commandKey: "edit-1",
    });
    expect(updated.items.map((item) => item.workOrderId)).toEqual([design2.id, design1.id]);
    expect(updated.items.map((item) => item.ordinal)).toEqual([0, 1]);
    expect(updated.version).toBe(2);
    await pool.end();
  });

  it("refuses a stale version", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await updatePackageDraft({ pool }, alice, project.id, created.id, {
      workOrderIds: [design2.id],
      expectedVersion: 1,
      commandKey: "edit-1",
    });
    const error = await expectApiError(
      updatePackageDraft({ pool }, alice, project.id, created.id, {
        workOrderIds: [design1.id],
        expectedVersion: 1,
        commandKey: "edit-2",
      }),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion?: number }).currentVersion).toBe(2);
    await pool.end();
  });

  it("re-checks the kind when only the kind changes", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    // Nothing about the selection changed, but the label did — and the label is
    // what the selection has to satisfy.
    await expectApiError(
      updatePackageDraft({ pool }, alice, project.id, created.id, {
        kind: "delivery",
        expectedVersion: 1,
        commandKey: "edit-1",
      }),
      "VALIDATION_FAILED",
    );
    const unchanged = await getPackage({ pool }, alice, project.id, created.id);
    expect(unchanged.kind).toBe("planning");
    expect(unchanged.version).toBe(1);
    await pool.end();
  });

  it("refuses an edit that mixes features", async () => {
    const { pool, project, featureA, featureB, design1, foreign } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await expectApiError(
      updatePackageDraft({ pool }, alice, project.id, created.id, {
        featureId: featureB,
        workOrderIds: [design1.id, foreign.id],
        expectedVersion: 1,
        commandKey: "edit-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses an edit to a published package", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    // Publication belongs to RP-W05; here it stands in as the state change that
    // must freeze the draft.
    await pool.query("UPDATE task_packages SET state = 'published', revision = 1 WHERE id = $1", [created.id]);
    await expectApiError(
      updatePackageDraft({ pool }, alice, project.id, created.id, {
        workOrderIds: [design1.id],
        expectedVersion: 1,
        commandKey: "edit-1",
      }),
      "CONFLICT",
    );
    await pool.end();
  });

  it("refuses an empty patch", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await expectApiError(
      updatePackageDraft({ pool }, alice, project.id, created.id, {
        expectedVersion: 1,
        commandKey: "edit-1",
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("writes an event for the edit", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await updatePackageDraft({ pool }, alice, project.id, created.id, {
      workOrderIds: [design1.id, design2.id],
      expectedVersion: 1,
      commandKey: "edit-1",
    });
    const types = (await readEvents(pool, project.id, {})).events.map((event) => event.type);
    expect(types).toContain("package.drafted");
    expect(types).toContain("package.draft_updated");
    await pool.end();
  });
});

describe("RP-W04 read", () => {
  it("lists the packages of one feature only", async () => {
    const { pool, project, featureA, featureB, design1, foreign } = await seed();
    await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await createPackage({ pool }, alice, project.id, {
      featureId: featureB,
      kind: "planning",
      workOrderIds: [foreign.id],
      commandKey: "pkg-2",
    });
    const ofA = await listPackages({ pool }, alice, project.id, featureA);
    expect(ofA).toHaveLength(1);
    expect(ofA[0]?.featureId).toBe(featureA);
    await pool.end();
  });

  it("reads a feature's packages in a constant number of queries", async () => {
    // 原来是「先查 id 列表，再对每个 id 调 readPackage」—— 后者自己又查两次，
    // 一个功能有 N 个包就是 2N+1 次往返。批量之后应当与包数量无关。
    const { pool, project, featureA, design1, dev1, test1 } = await seed();
    // 同一功能同一 kind 只能有一个草稿包；且 kind 与工单类型必须匹配
    // （planning 放设计单、delivery 放开发单、change 放测试单）。
    const combos = [
      { kind: "planning" as const, order: design1.id },
      { kind: "delivery" as const, order: dev1.id },
      { kind: "change" as const, order: test1.id },
    ];
    for (const { kind, order } of combos) {
      await createPackage({ pool }, alice, project.id, {
        featureId: featureA,
        kind,
        workOrderIds: [order],
        commandKey: `pkg-${kind}`,
      });
    }

    const poolWithCount = pool as unknown as {
      query: (...args: unknown[]) => Promise<unknown>;
    };
    const original = poolWithCount.query.bind(pool);
    let queries = 0;
    poolWithCount.query = (...args: unknown[]): Promise<unknown> => {
      queries += 1;
      return original(...args);
    };

    const listed = await listPackages({ pool }, alice, project.id, featureA);
    expect(listed).toHaveLength(3);
    // 一次鉴权 + 一次包 + 一次条目（鉴权本身也走池）。
    expect(queries).toBeLessThanOrEqual(3);
    await pool.end();
  });

  it("hides a package from another project", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    const other = await createProject(alice, { slug: "gamma", name: "Gamma", timeZone: "Asia/Shanghai" }, { pool });
    await expectApiError(getPackage({ pool }, alice, other.id, created.id), "NOT_FOUND");
    await pool.end();
  });
});

describe("RP-W04 migration shape", () => {
  it("declares both tables with their keys", async () => {
    const { pool } = await freshSchema();
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name LIKE 'task_package%'
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(["task_package_items", "task_packages"]);

    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'task_packages'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "id",
      "project_id",
      "feature_id",
      "kind",
      "state",
      "revision",
      "version",
      "created_by",
      "created_at",
      "updated_at",
    ]);
    await pool.end();
  });

  it("refuses a duplicate ordinal inside one package", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await expect(
      pool.query(
        "INSERT INTO task_package_items (project_id, package_id, work_order_id, ordinal) VALUES ($1,$2,$3,0)",
        [project.id, created.id, design2.id],
      ),
    ).rejects.toThrow(/task_package_items_ordinal_unique/);
    await pool.end();
  });

  it("refuses a kind outside the known set at the column level", async () => {
    const { pool, project, featureA } = await seed();
    await expect(
      pool.query(
        `INSERT INTO task_packages (id, project_id, feature_id, kind, created_by)
         VALUES ('00000000-0000-4000-8000-0000000000ff', $1, $2, 'epic', 'alice')`,
        [project.id, featureA],
      ),
    ).rejects.toThrow(/task_packages_kind_known/);
    await pool.end();
  });

  it("allows only one live draft per feature and kind in the database", async () => {
    const { pool, project, featureA, design1, design2 } = await seed();
    await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    // Bypassing the API proves the index, not just the friendly pre-check.
    await expect(
      pool.query(
        `INSERT INTO task_packages (id, project_id, feature_id, kind, state, created_by)
         VALUES ('00000000-0000-4000-8000-0000000000aa', $1, $2, 'planning', 'draft', 'alice')`,
        [project.id, featureA],
      ),
    ).rejects.toThrow(/task_packages_single_draft/);
    void design2;
    await pool.end();
  });

  it("cascades the items away with the package", async () => {
    const { pool, project, featureA, design1 } = await seed();
    const created = await createPackage({ pool }, alice, project.id, {
      featureId: featureA,
      kind: "planning",
      workOrderIds: [design1.id],
      commandKey: "pkg-1",
    });
    await pool.query("DELETE FROM task_packages WHERE id = $1", [created.id]);
    const remaining = await pool.query("SELECT 1 FROM task_package_items WHERE package_id = $1", [created.id]);
    expect(remaining.rowCount).toBe(0);
    await pool.end();
  });
});
