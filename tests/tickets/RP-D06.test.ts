import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { updateMember } from "@rotaryphone/api/projects/membership";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createDocument, type DocumentDeps } from "@rotaryphone/api/documents/revision";
import {
  IMPLEMENTATION_CARD_KEY,
  comparePlannedPaths,
  readCurrentImplementationCard,
  readImplementationCard,
  saveImplementationCard,
  validateCardForStorage,
} from "@rotaryphone/api/documents/implementation-card";
import {
  cardFingerprint,
  normalisePlanPath,
  validateImplementationCard,
} from "@rotaryphone/contracts/documents/implementation-card";

/**
 * The card is inside the revision, so the interesting failures are the ones where
 * a card would be *accepted* and later be unusable: a path that names the
 * author's laptop, a plan with no pseudocode to review, a card stored on a
 * document that is not a plan.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["022-document-revisions", "022-document-revisions.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-D06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_d06_${process.pid}_${schemaCounter++}`;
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
const reader: Principal = { kind: "human", id: "reader@example.test" };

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

const MINIMAL_CARD = {
  summary: "功能页展示预计何时开始，以及必须先完成的工单",
  libraries: [
    { name: "Fastify", purpose: "提供只读接口" },
    { name: "pg", purpose: "查询排期快照" },
  ],
  libraryRationale: "请求复用项目鉴权，API 输出与计划页使用同一快照",
  flow: ["读取功能排期", "确认读权限", "返回快照与未满足依赖"],
  pseudocode: "读取功能排期(查看者, 功能):\n    确认查看者有该功能所属项目的读权限\n    返回可追踪到计划版本和工单的链接",
  plannedPaths: ["apps/api/src/schedule/read-model.ts", "apps/web/src/features/FeatureSchedule.tsx"],
  tests: ["无计划", "有日期", "依赖逾期", "跨项目拒绝"],
  rollback: "隐藏新增展示入口并保留旧读 API",
  risks: ["读模型与写模型不一致"],
};

interface Ctx {
  pool: Pool;
  deps: DocumentDeps;
  projectId: string;
  documentId: string;
  featureId: string;
}

async function seed(kind: "plan" | "requirement" = "plan"): Promise<Ctx> {
  const { pool } = await freshSchema();
  const deps: DocumentDeps = { pool };
  const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
  await updateMember(deps, alice, project.id, bob.id, { role: "author", expectedVersion: 1 });
  await updateMember(deps, alice, project.id, reader.id, { role: "viewer", expectedVersion: 2 });
  const feature = await createFeature(deps, alice, project.id, { title: "排期展示", ownerId: alice.id });
  const document = await createDocument(deps, alice, project.id, {
    scope: "feature",
    kind,
    featureId: feature.id,
    title: kind === "plan" ? "排期展示实施方案" : "排期展示需求",
    body: "# 方案\n\n展示预计开始时间。\n",
    commandKey: "doc-create",
  });
  return { pool, deps, projectId: project.id, documentId: document.id, featureId: feature.id };
}

describe("RP-D06 path normalisation", () => {
  it("accepts project-relative paths and folds the noise", () => {
    expect(normalisePlanPath("./apps/api/src/x.ts")).toBe("apps/api/src/x.ts");
    expect(normalisePlanPath("apps//api/./src/x.ts")).toBe("apps/api/src/x.ts");
    expect(normalisePlanPath("apps\\api\\src\\x.ts")).toBe("apps/api/src/x.ts");
    expect(normalisePlanPath("  apps/api/src/x.ts/  ")).toBe("apps/api/src/x.ts");
  });

  it("rejects absolute, escaping and command-shaped paths", () => {
    expect(normalisePlanPath("/etc/passwd")).toBeNull();
    expect(normalisePlanPath("C:\\Users\\me\\x.ts")).toBeNull();
    expect(normalisePlanPath("~/notes.ts")).toBeNull();
    expect(normalisePlanPath("apps/../../etc/passwd")).toBeNull();
    expect(normalisePlanPath("apps/api/src/*.ts")).toBeNull();
    expect(normalisePlanPath("apps/api/src/x.ts; rm -rf /")).toBeNull();
    expect(normalisePlanPath("https://example.test/x.ts")).toBeNull();
    expect(normalisePlanPath("")).toBeNull();
    expect(normalisePlanPath(42)).toBeNull();
  });
});

describe("RP-D06 card validation", () => {
  it("accepts the minimal card", () => {
    const { card, errors } = validateImplementationCard({
      libraries: [{ name: "pg", purpose: "查询" }],
      flow: ["读取"],
      pseudocode: "读取():\n    返回",
    });
    expect(errors).toEqual({});
    expect(card?.plannedPaths).toEqual([]);
    expect(card?.flow).toEqual(["读取"]);
  });

  it("requires pseudocode", () => {
    const { card, errors } = validateImplementationCard({
      libraries: [{ name: "pg", purpose: "查询" }],
      flow: ["读取"],
    });
    expect(card).toBeNull();
    expect(errors.pseudocode).toContain("伪代码");
  });

  it("rejects an illegal planned path with the field index", () => {
    const { card, errors } = validateImplementationCard({
      ...MINIMAL_CARD,
      plannedPaths: ["apps/api/src/ok.ts", "../../etc/passwd"],
    });
    expect(card).toBeNull();
    expect(errors["plannedPaths[1]"]).toContain("相对路径");
  });

  it("rejects an over-long body field", () => {
    const { card, errors } = validateImplementationCard({
      ...MINIMAL_CARD,
      libraryRationale: "很长".repeat(3000),
    });
    expect(card).toBeNull();
    expect(errors.libraryRationale).toContain("4000");
  });

  it("reports every problem at once", () => {
    const { errors } = validateImplementationCard({
      libraries: [],
      flow: "",
      plannedPaths: ["/abs"],
    });
    expect(Object.keys(errors).sort()).toEqual(["flow", "libraries", "plannedPaths[0]", "pseudocode"]);
  });

  it("rejects a bare library string", () => {
    const { errors } = validateImplementationCard({ ...MINIMAL_CARD, libraries: ["Fastify"] });
    expect(errors["libraries[0]"]).toContain("purpose");
  });

  it("rejects duplicate libraries and duplicate paths", () => {
    const { errors } = validateImplementationCard({
      ...MINIMAL_CARD,
      libraries: [
        { name: "pg", purpose: "a" },
        { name: "PG", purpose: "b" },
      ],
      plannedPaths: ["apps/a.ts", "./apps/a.ts"],
    });
    expect(errors["libraries[1].name"]).toBe("重复项");
    expect(errors["plannedPaths[1]"]).toBe("重复项");
  });

  it("fingerprints equal cards equally regardless of path order", () => {
    const a = validateImplementationCard(MINIMAL_CARD).card;
    const b = validateImplementationCard({
      ...MINIMAL_CARD,
      plannedPaths: [...MINIMAL_CARD.plannedPaths].reverse(),
    }).card;
    expect(a).not.toBeNull();
    expect(cardFingerprint(a!)).toBe(cardFingerprint(b!));
    expect(cardFingerprint(validateImplementationCard({ ...MINIMAL_CARD, summary: "改了" }).card!)).not.toBe(
      cardFingerprint(a!),
    );
  });

  it("throws a validation error for storage with the first field", () => {
    try {
      validateCardForStorage({ flow: ["x"], libraries: [] });
      throw new Error("unreachable");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.code).toBe("VALIDATION_FAILED");
      expect(apiError.details).toMatchObject({ fields: expect.arrayContaining(["pseudocode"]) });
    }
  });

  it("compares planned paths against what a candidate touched", () => {
    const diff = comparePlannedPaths(
      ["apps/api/src/a.ts", "apps/api/src/b.ts", "apps/web/src/c.tsx"],
      ["apps/api/src/a.ts", "apps/api/src/b.ts", "apps/api/src/extra.ts"],
    );
    expect(diff.matched).toEqual(["apps/api/src/a.ts", "apps/api/src/b.ts"]);
    expect(diff.missing).toEqual(["apps/web/src/c.tsx"]);
    expect(diff.unplanned).toEqual(["apps/api/src/extra.ts"]);
  });
});

describe("RP-D06 persistence", () => {
  it("stores the card in a new revision and reads it back", async () => {
    const ctx = await seed();
    const saved = await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 1,
      card: MINIMAL_CARD,
      commandKey: "card-1",
    });
    expect(saved.rev).toBe(2);

    const read = await readImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, 2);
    expect(read?.card.flow).toEqual(MINIMAL_CARD.flow);
    expect(read?.card.plannedPaths).toEqual(MINIMAL_CARD.plannedPaths);
    expect(read?.sha256).toBe(saved.sha256);
    await ctx.pool.end();
  });

  it("carries the previous body forward when only the card changes", async () => {
    const ctx = await seed();
    await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 1,
      card: MINIMAL_CARD,
      commandKey: "card-1",
    });
    const revision = await readImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, 2);
    expect(revision).not.toBeNull();
    const detail = await import("@rotaryphone/api/documents/revision").then((module) =>
      module.getRevision(ctx.deps, alice, ctx.projectId, ctx.documentId, 2),
    );
    expect(detail.body).toContain("展示预计开始时间");
    await ctx.pool.end();
  });

  it("keeps other structured keys when the card is rewritten", async () => {
    const ctx = await seed();
    await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 1,
      card: { ...MINIMAL_CARD, pseudocode: "第二版" },
      body: "# 方案 v2\n",
      commandKey: "card-2",
    });
    const { getRevision } = await import("@rotaryphone/api/documents/revision");
    const detail = await getRevision(ctx.deps, alice, ctx.projectId, ctx.documentId, 2);
    expect(detail.structured[IMPLEMENTATION_CARD_KEY]).toMatchObject({ pseudocode: "第二版" });
    await ctx.pool.end();
  });

  it("refuses a card on a requirement document", async () => {
    const ctx = await seed("requirement");
    const error = await expectApiError(
      saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
        expectedVersion: 1,
        card: MINIMAL_CARD,
        commandKey: "wrong-kind",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("plan");
    await ctx.pool.end();
  });

  it("refuses a stale expectedVersion", async () => {
    const ctx = await seed();
    await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 1,
      card: MINIMAL_CARD,
      commandKey: "card-1",
    });
    await expectApiError(
      saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
        expectedVersion: 1,
        card: MINIMAL_CARD,
        commandKey: "card-stale",
      }),
      "STALE_VERSION",
    );
    await ctx.pool.end();
  });

  it("refuses a malformed card before writing anything", async () => {
    const ctx = await seed();
    await expectApiError(
      saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
        expectedVersion: 1,
        card: { libraries: [], flow: [] },
        commandKey: "bad",
      }),
      "VALIDATION_FAILED",
    );
    const rows = await ctx.pool.query("SELECT count(*)::int AS n FROM document_revisions WHERE document_id = $1", [
      ctx.documentId,
    ]);
    expect(rows.rows[0]?.n).toBe(1);
    await ctx.pool.end();
  });

  it("lets a viewer read the approved card only", async () => {
    const ctx = await seed();
    await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 1,
      card: MINIMAL_CARD,
      commandKey: "card-1",
    });
    await ctx.pool.query("UPDATE documents SET status = 'approved', approved_rev = 2 WHERE id = $1", [
      ctx.documentId,
    ]);
    await saveImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, {
      expectedVersion: 2,
      card: { ...MINIMAL_CARD, summary: "候选版" },
      commandKey: "card-2",
    });

    const forWriter = await readCurrentImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId);
    expect(forWriter?.rev).toBe(3);
    expect(forWriter?.card.summary).toBe("候选版");

    const forReader = await readCurrentImplementationCard(ctx.deps, reader, ctx.projectId, ctx.documentId);
    expect(forReader?.rev).toBe(2);
    expect(forReader?.card.summary).toBe(MINIMAL_CARD.summary);

    await expectApiError(
      readImplementationCard(ctx.deps, reader, ctx.projectId, ctx.documentId, 3),
      "NOT_FOUND",
    );
    await ctx.pool.end();
  });

  it("returns null when the revision carries no card", async () => {
    const ctx = await seed();
    expect(await readImplementationCard(ctx.deps, alice, ctx.projectId, ctx.documentId, 1)).toBeNull();
    await ctx.pool.end();
  });

  it("refuses to write a card for a viewer", async () => {
    const ctx = await seed();
    await expectApiError(
      saveImplementationCard(ctx.deps, reader, ctx.projectId, ctx.documentId, {
        expectedVersion: 1,
        card: MINIMAL_CARD,
        commandKey: "bob",
      }),
      "FORBIDDEN",
    );
    await ctx.pool.end();
  });

  it("refuses a card in another project", async () => {
    const ctx = await seed();
    const other = await createProject(alice, { slug: "beta", name: "Beta" }, { pool: ctx.pool });
    await expectApiError(
      saveImplementationCard(ctx.deps, alice, other.id, ctx.documentId, {
        expectedVersion: 1,
        card: MINIMAL_CARD,
        commandKey: "cross",
      }),
      "NOT_FOUND",
    );
    await ctx.pool.end();
  });
});
