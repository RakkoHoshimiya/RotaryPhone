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
import { createPackage, getPackage, type TaskPackage } from "@rotaryphone/api/packages/draft";
import {
  publishPackage,
  readPublication,
  setVerificationProfile,
} from "@rotaryphone/api/packages/publish";
import {
  ACTIVE_RUN_STATES,
  FREEZE_PERMISSION,
  MAX_FREEZE_REASON_LENGTH,
  assertOrderNotFrozen,
  assertRevisionNotFrozen,
  freezePackageRevision,
  frozenOrderBlocker,
  isRevisionFrozen,
  listFreezes,
  readFreeze,
  type FreezeDeps,
} from "@rotaryphone/api/packages/freeze";

/**
 * Freezing is the command that separates "this text is still the agreement"
 * from "this text may still be handed to a runner". The three acceptance
 * criteria are all about that separation holding under use:
 *
 *  1. the publication hash is unchanged by a freeze — the frozen revision is
 *     still the same document, so a run that already started under it can be
 *     explained with the same bytes;
 *  2. dispatch and claim share one predicate — both doors consult the same
 *     function, so a freeze cannot be walked around by asking the other door;
 *  3. existing runs are not stopped — freezing writes evidence (the states it
 *     saw) and touches no work order.
 *
 * Everything here needs real PostgreSQL: the append-only triggers, the
 * (package, revision) uniqueness and the composite foreign keys are half of the
 * behaviour under test.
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
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w07_${process.pid}_${schemaCounter++}`;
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

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  dev1: WorkOrder;
  dev2: WorkOrder;
  pkg: TaskPackage;
  sha256: string;
}

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  const make = async (type: string, criteria: string[], key: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title: `${type} ${key}`,
      goal: `${type} 目标`,
      scope: `${type} 范围`,
      deliverables: [`${type} 交付物`],
      criteria,
      featureId: feature.id,
      commandKey: key,
    });

  const design = await make("design", ["设计标准"], "design-1");
  const dev1 = await make("development", ["AC-01 通过"], "dev-1");
  const dev2 = await make("development", ["AC-02 通过"], "dev-2");

  const requirement = await createDocument({ pool }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    commandKey: "doc-req",
  });
  await reviewRevision({ pool }, bob, project.id, requirement.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-req",
  });
  await reviewRevision({ pool }, alice, project.id, requirement.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-req",
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-1",
  });
  const published = await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });
  // Publishing bumps the package version, so re-read it: every freeze below is
  // an optimistic write against the version a page would actually be holding.
  const settled = await getPackage({ pool }, alice, project.id, pkg.id);

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    dev1,
    dev2,
    pkg: settled,
    sha256: published.sha256,
  };
}

function deps(pool: Pool, overrides: Partial<FreezeDeps> = {}): FreezeDeps {
  return { pool, ...overrides };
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

async function packageVersion(pool: Pool, packageId: string): Promise<number> {
  const rows = await pool.query<{ version: number }>("SELECT version FROM task_packages WHERE id = $1", [packageId]);
  return rows.rows[0]?.version ?? -1;
}

describe("RP-W07 vocabulary", () => {
  it("closes revisions under the dispatch permission, not the write permission", () => {
    // An author drafts package text; an operator stops dispatch. Freezing is the
    // second one, so an author must not be able to do it.
    expect(FREEZE_PERMISSION).toBe("workOrder.dispatch");
  });

  it("names the states that count as already in flight", () => {
    expect(ACTIVE_RUN_STATES).toEqual(["queued", "running", "waiting_input", "canceling"]);
    // draft/ready are not in flight; review/blocked/failed/done/canceled neither.
    expect(ACTIVE_RUN_STATES).not.toContain("ready");
    expect(ACTIVE_RUN_STATES).not.toContain("draft");
  });

  it("bounds the reason so it stays a sentence and not a document", () => {
    expect(MAX_FREEZE_REASON_LENGTH).toBe(500);
  });
});

describe("RP-W07 freezing a revision", () => {
  it("freezes a published revision and records who did it and why", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();

    const result = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "旧调用点有缺陷，停止新派工",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });

    expect(result.reused).toBe(false);
    expect(result.alreadyFrozen).toBe(false);
    expect(result.freeze.packageId).toBe(pkg.id);
    expect(result.freeze.revision).toBe(1);
    expect(result.freeze.sha256).toBe(sha256);
    expect(result.freeze.reason).toBe("旧调用点有缺陷，停止新派工");
    expect(result.freeze.frozenBy).toBe(alice.id);
    expect(Number.isNaN(Date.parse(result.freeze.frozenAt))).toBe(false);
    await pool.end();
  });

  it("leaves the publication hash and the publication row untouched", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
      commandKey: "freeze-1",
    });

    const publication = await readPublication({ pool }, alice, projectId, pkg.id);
    expect(publication.revision).toBe(1);
    expect(publication.sha256).toBe(sha256);
    // Reading it still verifies: a freeze that changed the text would make this
    // throw "哈希不一致" instead.
    const again = await readPublication({ pool }, alice, projectId, pkg.id, 1);
    expect(again.sha256).toBe(sha256);
    await pool.end();
  });

  it("records the states it saw so a later reader knows which orders were in flight", async () => {
    const { pool, projectId, design, pkg } = await seed();
    // A runner has already started this order before the freeze lands.
    await pool.query("UPDATE work_orders SET state = 'running' WHERE id = $1", [design.id]);

    const result = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    expect(result.freeze.states[design.id]).toBe("running");
    expect(result.activeIds).toEqual([design.id]);
    await pool.end();
  });

  it("does not move a single work order", async () => {
    const { pool, projectId, design, pkg } = await seed();
    await pool.query("UPDATE work_orders SET state = 'running' WHERE id = $1", [design.id]);

    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    const rows = await pool.query<{ state: string }>("SELECT state FROM work_orders WHERE id = $1", [design.id]);
    // Freezing is not cancelling. Whoever owns the run decides what happens to
    // it (RP-Q05); this command only stops the next one from starting.
    expect(rows.rows[0]?.state).toBe("running");
    await pool.end();
  });

  it("bumps the package version so a page holding an old token notices", async () => {
    const { pool, projectId, pkg } = await seed();
    expect(await packageVersion(pool, pkg.id)).toBe(pkg.version);

    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    expect(await packageVersion(pool, pkg.id)).toBe(pkg.version + 1);
    const after = await getPackage({ pool }, alice, projectId, pkg.id);
    // The package itself stays `published`: a frozen revision is still the
    // agreement, it just cannot be handed out again.
    expect(after.state).toBe("published");
    expect(after.revision).toBe(1);
    await pool.end();
  });

  it("publishes a freeze event carrying the revision, the hash and the reason", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    const page = await readEvents(pool, projectId);
    const frozen = page.events.filter((event) => event.type === "package.frozen");
    expect(frozen).toHaveLength(1);
    expect(frozen[0]?.resourceId).toBe(pkg.id);
    expect(frozen[0]?.summary).toMatchObject({
      revision: 1,
      sha256,
      reason: "停止新派工",
    });
    await pool.end();
  });

  it("lets a viewer read the freeze but not create one", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    const freeze = await readFreeze(deps(pool), dave, projectId, pkg.id, 1);
    expect(freeze?.revision).toBe(1);
    expect(await isRevisionFrozen(pool, projectId, pkg.id, 1)).toBe(true);

    await expectApiError(
      freezePackageRevision(deps(pool), dave, projectId, pkg.id, 1, {
        reason: "读的人想冻结",
        expectedVersion: pkg.version + 1,
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("refuses an author, who may draft the text but not stop dispatch", async () => {
    const { pool, projectId, pkg } = await seed();
    await expectApiError(
      freezePackageRevision(deps(pool), bob, projectId, pkg.id, 1, {
        reason: "作者想冻结",
        expectedVersion: pkg.version,
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("hides a package the caller cannot see", async () => {
    const { pool, projectId, pkg } = await seed();
    await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, "00000000-0000-4000-8000-000000000000", 1, {
        reason: "停止新派工",
        expectedVersion: pkg.version,
      }),
      "NOT_FOUND",
    );
    await pool.end();
  });
});

describe("RP-W07 refusals", () => {
  it("refuses a revision that was never published", async () => {
    const { pool, projectId, pkg } = await seed();
    const error = await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 7, {
        reason: "停止新派工",
        expectedVersion: pkg.version,
      }),
      "NOT_FOUND",
    );
    expect(error.message).toContain("第 7 版");
    await pool.end();
  });

  it("refuses a stale expected version", async () => {
    const { pool, projectId, pkg } = await seed();
    const error = await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "停止新派工",
        expectedVersion: 99,
      }),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion?: number }).currentVersion).toBe(2);
    expect(await isRevisionFrozen(pool, projectId, pkg.id, 1)).toBe(false);
    await pool.end();
  });

  it("refuses an empty reason", async () => {
    const { pool, projectId, pkg } = await seed();
    await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "   ",
        expectedVersion: pkg.version,
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses an over-long reason", async () => {
    const { pool, projectId, pkg } = await seed();
    await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "长".repeat(MAX_FREEZE_REASON_LENGTH + 1),
        expectedVersion: pkg.version,
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses a revision number that is not a positive integer", async () => {
    const { pool, projectId, pkg } = await seed();
    await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 0, {
        reason: "停止新派工",
        expectedVersion: pkg.version,
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses to confirm a freeze when the stored text no longer matches its hash", async () => {
    const { pool, projectId, pkg } = await seed();
    // Step around the append-only trigger the way a hand-run fix-up would; the
    // read path has to still notice.
    await pool.query("ALTER TABLE package_publications DISABLE TRIGGER package_publications_no_update");
    await pool.query(
      "UPDATE package_publications SET snapshot = jsonb_set(snapshot, '{orders,0,goal}', '\"偷改的目标\"') WHERE package_id = $1",
      [pkg.id],
    );
    await pool.query("ALTER TABLE package_publications ENABLE TRIGGER package_publications_no_update");

    const error = await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "停止新派工",
        expectedVersion: pkg.version,
      }),
      "INTERNAL",
    );
    expect(error.message).toContain("哈希不一致");
    expect(await isRevisionFrozen(pool, projectId, pkg.id, 1)).toBe(false);
    await pool.end();
  });
});

describe("RP-W07 idempotency", () => {
  it("replays the same decision instead of writing a second freeze", async () => {
    const { pool, projectId, pkg } = await seed();
    const first = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });
    const second = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version + 1,
    });

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.alreadyFrozen).toBe(true);
    expect(second.freeze.id).toBe(first.freeze.id);

    const rows = await pool.query<{ count: string }>("SELECT count(*) FROM package_freezes WHERE package_id = $1", [
      pkg.id,
    ]);
    expect(rows.rows[0]?.count).toBe("1");
    await pool.end();
  });

  it("refuses a second, different reason for the same revision", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "第一次的理由",
      expectedVersion: pkg.version,
    });

    const error = await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "第二次的理由",
        expectedVersion: pkg.version + 1,
      }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("第一次的理由");
    expect(error.message).toContain("第一次的理由");
    await pool.end();
  });

  it("replays a retry with the same command key without a second freeze", async () => {
    const { pool, projectId, pkg } = await seed();
    const first = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
      commandKey: "cmd-freeze",
    });
    const second = await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
      commandKey: "cmd-freeze",
    });

    // A receipt replay hands back the outcome recorded the first time, so the
    // `reused` flag still reads false — what matters is that it is the *same*
    // freeze and that nothing was written twice. Note the second call carries a
    // now-stale expectedVersion and still succeeds: receipts are checked before
    // versions precisely so a retried command is not rejected by its own effect.
    expect(second.freeze.id).toBe(first.freeze.id);
    expect(second.freeze.frozenAt).toBe(first.freeze.frozenAt);
    expect(await packageVersion(pool, pkg.id)).toBe(pkg.version + 1);
    const rows = await pool.query<{ count: string }>("SELECT count(*) FROM package_freezes WHERE package_id = $1", [
      pkg.id,
    ]);
    expect(rows.rows[0]?.count).toBe("1");
    await pool.end();
  });

  it("refuses a command key reused with a different request", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
      commandKey: "cmd-freeze",
    });

    await expectApiError(
      freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
        reason: "换了个理由",
        expectedVersion: pkg.version + 1,
        commandKey: "cmd-freeze",
      }),
      "IDEMPOTENCY_MISMATCH",
    );
    await pool.end();
  });

  it("lets a later revision be frozen on its own terms", async () => {
    const { pool, projectId, pkg, design } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "第一版停止",
      expectedVersion: pkg.version,
    });

    // Republishing after the fix is a *new revision only because the text
    // changed* — republishing identical content replays the old one, which is a
    // different (and correct) behaviour. So the fix lands in the order first.
    await pool.query("UPDATE work_orders SET goal = '修好之后的 目标' WHERE id = $1", [design.id]);
    const republished = await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-2" });
    expect(republished.revision).toBe(2);
    expect(await isRevisionFrozen(pool, projectId, pkg.id, 2)).toBe(false);

    const freezes = await listFreezes(deps(pool), alice, projectId, pkg.id);
    expect(freezes.map((freeze) => freeze.revision)).toEqual([1]);
    expect(freezes[0]?.reason).toBe("第一版停止");
    await pool.end();
  });
});

describe("RP-W07 publishing does not drag a started order back", () => {
  it("refuses to republish when an order has already left draft/ready", async () => {
    // 发布要把每张工单推到 `ready`。不锁、也不看状态的话，一张已经被派工推到
    // `queued` 的工单会被覆写回 `ready` —— 同一条工单于是可以再被派一次。
    const seeded = await seed();
    const { pool, projectId, design, pkg } = seeded;
    await publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-1" });

    // 模拟并发的派工：工单已经进入 queued。
    await pool.query("UPDATE work_orders SET state = 'queued' WHERE id = $1", [design.id]);
    // 正文改动，让这次发布成为新修订而不是重放。
    await pool.query("UPDATE work_orders SET goal = '改过之后的目标' WHERE id = $1", [design.id]);

    // 发布前的状态校验先拦住了它（报错更精确地指出是哪张单、什么状态）。
    // 新增的 `AND state IN ('draft','ready')` 与 FOR UPDATE 是第二道闸门，
    // 专门对付「校验通过之后、写回之前被人推进」的那个窄窗口。
    await expect(
      publishPackage({ pool }, alice, projectId, pkg.id, { commandKey: "pub-2" }),
    ).rejects.toThrow(/只有草稿工单/);

    // 工单没有被拖回 ready。
    const state = await pool.query<{ state: string }>(
      "SELECT state FROM work_orders WHERE id = $1",
      [design.id],
    );
    expect(state.rows[0]?.state).toBe("queued");
    await pool.end();
  });
});

describe("RP-W07 the shared dispatch and claim predicate", () => {
  it("refuses a frozen revision by package and revision", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    // Nothing to throw when the revision is open: the same function is what
    // dispatch calls before every run.
    await expect(
      assertRevisionNotFrozen(pool, { projectId, packageId: pkg.id, revision: 2 }),
    ).resolves.toBeUndefined();

    const error = await expectApiError(
      assertRevisionNotFrozen(pool, { projectId, packageId: pkg.id, revision: 1 }),
      "CONFLICT",
    );
    expect((error.details as { revision?: number }).revision).toBe(1);
    await pool.end();
  });

  it("refuses a frozen order through the revision it was published under", async () => {
    const { pool, projectId, design, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    const blocker = await frozenOrderBlocker(pool, projectId, design.id);
    expect(blocker?.packageId).toBe(pkg.id);
    expect(blocker?.revision).toBe(1);

    const error = await expectApiError(assertOrderNotFrozen(pool, projectId, design.id), "CONFLICT");
    expect((error.details as { workOrderId?: string }).workOrderId).toBe(design.id);
    await pool.end();
  });

  it("leaves unrelated orders dispatchable", async () => {
    const seeded = await seed();
    await freezePackageRevision(deps(seeded.pool), alice, seeded.projectId, seeded.pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: seeded.pkg.version,
    });

    // dev1 is in no package at all, so no freeze applies to it.
    expect(await frozenOrderBlocker(seeded.pool, seeded.projectId, seeded.dev1.id)).toBeNull();
    await expect(assertOrderNotFrozen(seeded.pool, seeded.projectId, seeded.dev1.id)).resolves.toBeUndefined();
    await seeded.pool.end();
  });

  it("answers the same way under the order's own lock", async () => {
    const seeded = await seed();
    await freezePackageRevision(deps(seeded.pool), alice, seeded.projectId, seeded.pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: seeded.pkg.version,
    });

    // Claim runs inside the transaction that will write the lease, so the
    // predicate has to work on a client too — not just on the pool.
    const client = await seeded.pool.connect();
    try {
      await client.query("BEGIN");
      await expectApiError(assertOrderNotFrozen(client, seeded.projectId, seeded.design.id), "CONFLICT");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    await seeded.pool.end();
  });
});

describe("RP-W07 the tables refuse impossible rows", () => {
  it("refuses two freezes for one revision", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();
    await pool.query(
      `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
       VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, 1, $3, '一个理由', $4)`,
      [projectId, pkg.id, sha256, alice.id],
    );
    await expect(
      pool.query(
        `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
         VALUES ('22222222-2222-4222-8222-222222222222', $1, $2, 1, $3, '另一个理由', $4)`,
        [projectId, pkg.id, sha256, alice.id],
      ),
    ).rejects.toThrow(/package_freezes_identity|duplicate key/);
    await pool.end();
  });

  it("refuses a malformed hash", async () => {
    const { pool, projectId, pkg } = await seed();
    await expect(
      pool.query(
        `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
         VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, 1, 'nothex', '理由', $3)`,
        [projectId, pkg.id, alice.id],
      ),
    ).rejects.toThrow(/package_freezes_sha_shape/);
    await pool.end();
  });

  it("refuses a blank reason and a revision below one", async () => {
    const { pool, projectId, pkg, sha256 } = await seed();
    await expect(
      pool.query(
        `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
         VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, 1, $3, '   ', $4)`,
        [projectId, pkg.id, sha256, alice.id],
      ),
    ).rejects.toThrow(/package_freezes_reason_not_blank/);
    await expect(
      pool.query(
        `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
         VALUES ('11111111-1111-4111-8111-111111111112', $1, $2, 0, $3, '理由', $4)`,
        [projectId, pkg.id, sha256, alice.id],
      ),
    ).rejects.toThrow(/package_freezes_revision_positive/);
    await pool.end();
  });

  it("forbids editing or deleting a freeze", async () => {
    const { pool, projectId, pkg } = await seed();
    await freezePackageRevision(deps(pool), alice, projectId, pkg.id, 1, {
      reason: "停止新派工",
      expectedVersion: pkg.version,
    });

    // A freeze is a statement made at a point in time; rewriting it would erase
    // the record that dispatch was closed.
    await expect(
      pool.query("UPDATE package_freezes SET reason = '改过的理由' WHERE package_id = $1", [pkg.id]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM package_freezes WHERE package_id = $1", [pkg.id])).rejects.toThrow(
      /append-only/,
    );
    await pool.end();
  });
});
