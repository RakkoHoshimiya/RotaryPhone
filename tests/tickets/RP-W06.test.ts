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
  registerInstance,
  recordHealth,
  updateInstance,
  type HarnessInstanceConfig,
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import {
  assertReason,
  harnessSelectionHistory,
  readHarnessSelection,
  requireHarnessSelection,
  resolveModel,
  resolveReasoningEffort,
  selectHarness,
} from "@rotaryphone/api/work-orders/select-harness";
import { capabilities } from "@rotaryphone/contracts";

/**
 * Harness selection touches four things at once — the work-order row lock, the
 * receipt table, the frozen instance version and the audit history — so the
 * suite runs against a real PostgreSQL rather than a hand-written stub. The
 * three acceptance points (no disabled instance, no change while queued, an
 * audit row when a ready order is moved) are each a database-visible fact.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_w06_${process.pid}_${schemaCounter++}`;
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

const ADMINS = [alice.id];

const FULL_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

function instanceConfig(overrides: Partial<HarnessInstanceConfig> = {}): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 2,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    ...overrides,
  };
}

interface Seeded {
  pool: Pool;
  alpha: { id: string };
  beta: { id: string };
  order: WorkOrder;
  betaOrder: WorkOrder;
  /** Ready, enabled codex instance. */
  codex: HarnessInstanceView;
  /** Ready, enabled deepseek instance — the reassignment target. */
  deepseek: HarnessInstanceView;
}

async function seed(pool?: Pool): Promise<Seeded> {
  const seeded = pool === undefined ? (await freshSchema()).pool : pool;
  const deps = { pool: seeded, admins: ADMINS };

  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool: seeded });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: seeded });

  await seeded.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );

  const feature = await createFeature({ pool: seeded }, alice, alpha.id, {
    title: "执行实例选择",
    ownerId: alice.id,
    summary: "",
  });
  const betaFeature = await createFeature({ pool: seeded }, erin, beta.id, {
    title: "另一个项目",
    ownerId: erin.id,
  });

  const order = await createWorkOrder({ pool: seeded }, alice, alpha.id, {
    type: "development",
    title: "实现执行实例选择",
    goal: "把工单绑定到确定的实例与配置版本",
    scope: "只做选择，不派工",
    deliverables: ["select-harness.ts"],
    criteria: ["排队中的工单不可改实例"],
    featureId: feature.id,
    commandKey: "k-order",
  });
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

  const codex = await registerInstance(deps, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig(),
    capabilities: FULL_CAPABILITIES,
  });
  const deepseek = await registerInstance(deps, alice, {
    name: "deepseek-primary",
    kind: "deepseek-acp",
    config: instanceConfig({ executable: "/opt/dsh/bin/dsh", model: "deepseek-v4-flash" }),
    capabilities: FULL_CAPABILITIES,
  });
  // A freshly registered instance is `unknown`; only a probe result makes it
  // dispatchable, so the seed has to say so explicitly.
  await recordHealth(deps, codex.id, { status: "ready" });
  await recordHealth(deps, deepseek.id, { status: "ready" });

  return { pool: seeded, alpha, beta, order, betaOrder, codex, deepseek };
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

async function orderState(pool: Pool, projectId: string, workOrderId: string): Promise<{ state: string; version: number }> {
  const { rows } = await pool.query<{ state: string; version: number }>(
    "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2",
    [projectId, workOrderId],
  );
  return rows[0] as { state: string; version: number };
}

describe("RP-W06 pure rules", () => {
  it("keeps the instance's configured default model when none is given", () => {
    expect(resolveModel(undefined, { model: "gpt-6.2-sol" } as never)).toBe("gpt-6.2-sol");
  });

  it("refuses to invent a model when neither the caller nor the instance has one", () => {
    expect(() => resolveModel(null, { model: "" } as never)).toThrow(/必须为工单指定模型/);
  });

  it("refuses a model name that would not survive being passed to a process", () => {
    expect(() => resolveModel("bad model; rm -rf /", { model: "x" } as never)).toThrow(/模型名不合法/);
  });

  it("normalises an absent reasoning effort to null rather than the empty string", () => {
    expect(resolveReasoningEffort(null, { reasoningEffort: null } as never)).toBeNull();
    expect(resolveReasoningEffort(undefined, { reasoningEffort: "low" } as never)).toBe("low");
  });

  it("caps and trims the audit reason", () => {
    expect(assertReason("  capacity  ".trim())).toBe("capacity");
    expect(assertReason("")).toBeNull();
    expect(() => assertReason("x".repeat(501))).toThrow(/reason/);
  });
});

describe("RP-W06 selecting an instance", () => {
  it("pins the instance and its config version on the order", async () => {
    const { pool, alpha, order, codex } = await seed();
    const selected = await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      configRevision: 1,
      expectedVersion: 1,
      commandKey: "k-select",
    });

    expect(selected.instanceId).toBe(codex.id);
    expect(selected.configVersion).toBe(1);
    expect(selected.model).toBe("gpt-6.2-sol");
    expect(selected.reasoningEffort).toBe("high");
    await pool.end();
  });

  it("advances the order version so a second stale write cannot slip through", async () => {
    const { pool, alpha, order, codex, deepseek } = await seed();
    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });

    const state = await orderState(pool, alpha.id, order.id);
    expect(state.version).toBe(2);

    const error = await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: deepseek.id,
        expectedVersion: 1,
        commandKey: "k-stale",
      }),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion: number }).currentVersion).toBe(2);
    await pool.end();
  });

  it("refuses a disabled instance instead of letting dispatch find out later", async () => {
    const { pool, alpha, order, codex } = await seed();
    await updateInstance({ pool, admins: ADMINS }, alice, codex.id, {
      expectedRevision: 1,
      enabled: false,
    });

    const error = await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: codex.id,
        expectedVersion: 1,
        commandKey: "k-disabled",
      }),
      "CONFLICT",
    );
    expect(error.message).toMatch(/已停用/);
    await pool.end();
  });

  it("refuses an instance nobody has probed", async () => {
    const { pool, alpha, order } = await seed();
    const fresh = await registerInstance(
      { pool, admins: ADMINS },
      alice,
      { name: "codex-unprobed", kind: "codex", config: instanceConfig() },
    );

    const error = await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: fresh.id,
        expectedVersion: 1,
        commandKey: "k-unprobed",
      }),
      "CONFLICT",
    );
    expect(error.message).toMatch(/不可派发/);
    await pool.end();
  });

  it("refuses a stale config revision rather than freezing reviewed-out parameters", async () => {
    const { pool, alpha, order, codex } = await seed();
    await updateInstance({ pool, admins: ADMINS }, alice, codex.id, {
      expectedRevision: 1,
      config: instanceConfig({ concurrency: 4 }),
    });

    const error = await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: codex.id,
        configRevision: 1,
        expectedVersion: 1,
        commandKey: "k-stale-config",
      }),
      "STALE_VERSION",
    );
    expect(error.message).toMatch(/配置已更新到版本 2/);
    await pool.end();
  });

  it("refuses a human-executed order, which has no machine to choose", async () => {
    const { pool, alpha, order, codex } = await seed();
    await pool.query("UPDATE work_orders SET mode = 'manual' WHERE project_id = $1 AND id = $2", [
      alpha.id,
      order.id,
    ]);

    const error = await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: codex.id,
        expectedVersion: 1,
        commandKey: "k-manual",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.message).toMatch(/人工作业/);
    await pool.end();
  });
});

describe("RP-W06 states that must not change", () => {
  for (const state of ["queued", "running", "waiting_input", "canceling"] as const) {
    it(`refuses a reassignment while the order is ${state}`, async () => {
      const { pool, alpha, order, codex, deepseek } = await seed();
      await pool.query("UPDATE work_orders SET state = $3 WHERE project_id = $1 AND id = $2", [
        alpha.id,
        order.id,
        state,
      ]);

      const error = await expectApiError(
        selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
          instanceId: deepseek.id,
          expectedVersion: 1,
          commandKey: `k-${state}`,
        }),
        "CONFLICT",
      );
      expect((error.details as { state: string }).state).toBe(state);

      // Nothing was written: a refused reassignment must not leave a selection
      // row behind that a later dispatch would silently pick up.
      const { rows } = await pool.query("SELECT 1 FROM work_order_harness_selections WHERE work_order_id = $1", [
        order.id,
      ]);
      expect(rows).toHaveLength(0);
      expect(codex.id).toBeTruthy();
      await pool.end();
    });
  }

  it("refuses to move a finished order, whose evidence belongs to its machine", async () => {
    const { pool, alpha, order, deepseek } = await seed();
    await pool.query("UPDATE work_orders SET state = 'done' WHERE project_id = $1 AND id = $2", [
      alpha.id,
      order.id,
    ]);

    await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
        instanceId: deepseek.id,
        expectedVersion: 1,
        commandKey: "k-done",
      }),
      "CONFLICT",
    );
    await pool.end();
  });
});

describe("RP-W06 audit trail", () => {
  it("records who moved a ready order, and from where", async () => {
    const { pool, alpha, order, codex, deepseek } = await seed();
    await pool.query("UPDATE work_orders SET state = 'ready' WHERE project_id = $1 AND id = $2", [
      alpha.id,
      order.id,
    ]);

    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });
    const moved = await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: deepseek.id,
      expectedVersion: 2,
      reason: "codex 并发已满",
      commandKey: "k-move",
    });
    expect(moved.instanceId).toBe(deepseek.id);
    expect(moved.model).toBe("deepseek-v4-flash");

    const history = await harnessSelectionHistory({ pool, admins: ADMINS }, alice, alpha.id, order.id);
    expect(history).toHaveLength(2);
    const [latest] = history;
    expect(latest?.instanceId).toBe(deepseek.id);
    expect(latest?.previousInstanceId).toBe(codex.id);
    expect(latest?.previousConfigVersion).toBe(1);
    expect(latest?.orderState).toBe("ready");
    expect(latest?.reason).toBe("codex 并发已满");
    expect(latest?.actor).toBe(alice.id);
    await pool.end();
  });

  it("keeps the history append-only", async () => {
    const { pool, alpha, order, codex } = await seed();
    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });

    await expect(
      pool.query("UPDATE work_order_harness_history SET reason = '改过' WHERE project_id = $1", [alpha.id]),
    ).rejects.toThrow(/append-only/);
    await pool.end();
  });

  it("emits one project event per selection with scalars only", async () => {
    const { pool, alpha, order, codex } = await seed();
    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });

    const page = await readEvents(pool, alpha.id, {});
    const selected = page.events.filter((event) => event.type === "work_order.harness_selected");
    expect(selected).toHaveLength(1);
    expect(selected[0]?.summary).toMatchObject({ instanceId: codex.id, configVersion: 1 });
    await pool.end();
  });
});

describe("RP-W06 idempotency and authority", () => {
  it("replays the same command key without writing a second history row", async () => {
    const { pool, alpha, order, codex } = await seed();
    const input = {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-replay",
    };
    const first = await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, input);
    const second = await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, input);
    expect(second.instanceId).toBe(first.instanceId);

    const history = await harnessSelectionHistory({ pool, admins: ADMINS }, alice, alpha.id, order.id);
    expect(history).toHaveLength(1);
    await pool.end();
  });

  it("refuses an author, who may write drafts but not dispatch", async () => {
    const { pool, alpha, order, codex } = await seed();
    await expectApiError(
      selectHarness({ pool, admins: ADMINS }, bob, alpha.id, order.id, {
        instanceId: codex.id,
        expectedVersion: 1,
        commandKey: "k-bob",
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("hides an order in another project behind a 404", async () => {
    const { pool, alpha, betaOrder, codex } = await seed();
    await expectApiError(
      selectHarness({ pool, admins: ADMINS }, alice, alpha.id, betaOrder.id, {
        instanceId: codex.id,
        expectedVersion: 1,
        commandKey: "k-foreign",
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("returns null before any selection has been made", async () => {
    const { pool, alpha, order } = await seed();
    expect(await readHarnessSelection({ pool, admins: ADMINS }, alice, alpha.id, order.id)).toBeNull();
    await pool.end();
  });

  it("tells dispatch that a missing selection is a dependency problem", async () => {
    const { pool, alpha, order, codex } = await seed();
    const client = await pool.connect();
    try {
      await expect(
        requireHarnessSelection(client, alpha.id, order.id),
      ).rejects.toMatchObject({ code: "DEPENDENCY_NOT_READY" });
    } finally {
      client.release();
    }

    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });
    const again = await pool.connect();
    try {
      const resolved = await requireHarnessSelection(again, alpha.id, order.id);
      expect(resolved.selection.instanceId).toBe(codex.id);
      expect(resolved.capabilities["approval.request"]).toBe(true);
    } finally {
      again.release();
    }
    await pool.end();
  });
});

describe("RP-W06 migration shape", () => {
  it("creates the selection and history tables", async () => {
    const { pool, schema } = await freshSchema();
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name LIKE 'work_order_harness%'
        ORDER BY table_name`,
      [schema],
    );
    expect(rows.map((row) => row.table_name)).toEqual([
      "work_order_harness_history",
      "work_order_harness_selections",
    ]);
    await pool.end();
  });

  it("refuses a selection pointing at a config version that was never frozen", async () => {
    const { pool, alpha, order, codex } = await seed();
    await expect(
      pool.query(
        `INSERT INTO work_order_harness_selections
                (project_id, work_order_id, instance_id, config_version, model, selected_by)
         VALUES ($1, $2, $3::uuid, 99, 'm', 'x')`,
        [alpha.id, order.id, codex.id],
      ),
    ).rejects.toThrow(/work_order_harness_config_fk/);
    await pool.end();
  });

  it("refuses to delete an instance a work order still points at", async () => {
    const { pool, alpha, order, codex } = await seed();
    await selectHarness({ pool, admins: ADMINS }, alice, alpha.id, order.id, {
      instanceId: codex.id,
      expectedVersion: 1,
      commandKey: "k-first",
    });

    await expect(
      pool.query("DELETE FROM harness_instances WHERE id = $1::uuid", [codex.id]),
    ).rejects.toThrow(/work_order_harness/);
    await pool.end();
  });
});
