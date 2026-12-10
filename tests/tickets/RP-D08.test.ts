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
import { createMilestone } from "@rotaryphone/api/milestones/mutations";
import {
  countFeatures,
  countFeaturesByOwner,
  decodeFeatureCursor,
  encodeFeatureCursor,
  escapeLike,
  getFeatureDetail,
  listFeatures,
  type FeaturePage,
} from "@rotaryphone/api/features/query";
import { createDocument, saveRevision } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";

/**
 * The plan page renders this list and every feature page renders this detail, so
 * the properties that matter are the ones a page cannot check for itself:
 * a page of results that neither repeats nor skips, an approved revision that
 * still names the bytes somebody signed, and `null` where nothing is agreed yet.
 * All three are database behaviour, so the suite runs against real PostgreSQL.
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
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-D08 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d08_${process.pid}_${schemaCounter++}`;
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

interface Seeded {
  pool: Pool;
  alpha: { id: string };
  beta: { id: string };
  milestone: { id: string };
  /** FEAT-001..FEAT-005 — three owned by alice, two by bob. */
  features: { id: string; key: string }[];
}

async function seed(pool?: Pool): Promise<Seeded> {
  const seeded = pool === undefined ? (await freshSchema()).pool : pool;
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool: seeded });
  const beta = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: seeded });
  await seeded.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [alpha.id, bob.id, alice.id, dave.id],
  );
  const milestone = await createMilestone({ pool: seeded }, alice, alpha.id, {
    title: "第一期",
    ownerId: alice.id,
  });

  const plan: Array<{ title: string; ownerId: string; milestone?: boolean }> = [
    { title: "排程页面显示未定日期项", ownerId: alice.id, milestone: true },
    { title: "工单看板筛选", ownerId: alice.id },
    { title: "成员角色维护", ownerId: bob.id },
    { title: "文档版本对比", ownerId: bob.id, milestone: true },
    { title: "实例探测反馈", ownerId: alice.id },
  ];
  const features: { id: string; key: string }[] = [];
  for (const entry of plan) {
    const feature = await createFeature({ pool: seeded }, alice, alpha.id, {
      title: entry.title,
      ownerId: entry.ownerId,
      summary: `${entry.title} 的摘要`,
      ...(entry.milestone === true ? { milestoneId: milestone.id } : {}),
    });
    features.push({ id: feature.id, key: feature.key });
  }

  return { pool: seeded, alpha, beta, milestone, features };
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

function keys(page: FeaturePage): string[] {
  return page.features.map((feature) => feature.key);
}

/**
 * Creates a document of some kind on a feature, then submits and approves its
 * first revision through the real review path, because the detail must show what
 * an actual approval produced — not what a convenient UPDATE would produce.
 */
async function approveDocument(
  pool: Pool,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan" | "acceptance_report",
  body: string,
  key: string,
): Promise<{ id: string; sha256: string }> {
  const document = await createDocument({ pool }, bob, projectId, {
    scope: "feature",
    kind,
    featureId,
    title: `${kind} 文档`,
    body,
    commandKey: `doc-${key}`,
  });
  await reviewRevision({ pool }, bob, projectId, document.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: `submit-${key}`,
  });
  const state = await reviewRevision({ pool }, alice, projectId, document.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: `approve-${key}`,
  });
  expect(state.approvedSha).not.toBeNull();
  return { id: document.id, sha256: state.approvedSha as string };
}

describe("RP-D08 searching", () => {
  it("matches the title and the key in the same box", async () => {
    const { pool, alpha, features } = await seed();

    const byTitle = await listFeatures({ pool }, alice, alpha.id, { q: "看板" });
    expect(keys(byTitle)).toEqual([features[1]!.key]);

    const byKey = await listFeatures({ pool }, alice, alpha.id, { q: "FEAT-004" });
    expect(keys(byKey)).toEqual([features[3]!.key]);

    // Case-insensitive on both sides: people type `feat-004` too.
    const lower = await listFeatures({ pool }, alice, alpha.id, { q: "feat-004" });
    expect(keys(lower)).toEqual([features[3]!.key]);

    await pool.end();
  });

  it("treats LIKE wildcards as literal text", async () => {
    const { pool, alpha } = await seed();
    await createFeature({ pool }, alice, alpha.id, {
      title: "覆盖率必须 > 50%",
      ownerId: alice.id,
    });
    await createFeature({ pool }, alice, alpha.id, {
      title: "命名用 a_b 形式",
      ownerId: alice.id,
    });

    // Without escaping, `%` matches every title and `_` matches any character.
    const percent = await listFeatures({ pool }, alice, alpha.id, { q: "50%" });
    expect(percent.features.map((feature) => feature.title)).toEqual(["覆盖率必须 > 50%"]);

    const underscore = await listFeatures({ pool }, alice, alpha.id, { q: "a_b" });
    expect(underscore.features.map((feature) => feature.title)).toEqual(["命名用 a_b 形式"]);

    expect(escapeLike("50%_")).toBe("50\\%\\_");
    await pool.end();
  });

  it("ignores a blank search and rejects an absurd one", async () => {
    const { pool, alpha, features } = await seed();

    const blank = await listFeatures({ pool }, alice, alpha.id, { q: "   " });
    expect(keys(blank)).toEqual(features.map((feature) => feature.key));

    const long = await expectApiError(
      listFeatures({ pool }, alice, alpha.id, { q: "排".repeat(201) }),
      "VALIDATION_FAILED",
    );
    expect(long.details).toMatchObject({ field: "q" });

    await pool.end();
  });
});

describe("RP-D08 filtering", () => {
  it("filters by owner and by milestone, including the unset case", async () => {
    const { pool, alpha, milestone, features } = await seed();

    const byOwner = await listFeatures({ pool }, alice, alpha.id, { ownerId: bob.id });
    expect(keys(byOwner)).toEqual([features[2]!.key, features[3]!.key]);

    const byMilestone = await listFeatures({ pool }, alice, alpha.id, { milestoneId: milestone.id });
    expect(keys(byMilestone)).toEqual([features[0]!.key, features[3]!.key]);

    const unset = await listFeatures({ pool }, alice, alpha.id, { milestoneId: "none" });
    expect(keys(unset)).toEqual([features[1]!.key, features[2]!.key, features[4]!.key]);

    await pool.end();
  });

  it("rejects a malformed milestone id instead of returning nothing", async () => {
    const { pool, alpha } = await seed();
    const error = await expectApiError(
      listFeatures({ pool }, alice, alpha.id, { milestoneId: "第一期" }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "milestoneId" });
    await pool.end();
  });

  it("counts by owner and in total", async () => {
    const { pool, alpha } = await seed();

    expect(await countFeatures({ pool }, alice, alpha.id)).toBe(5);
    const byOwner = await countFeaturesByOwner({ pool }, alice, alpha.id);
    expect(byOwner).toEqual([
      { ownerId: alice.id, total: 3 },
      { ownerId: bob.id, total: 2 },
    ]);

    await expectApiError(countFeatures({ pool }, erin, alpha.id), "NOT_FOUND");
    await pool.end();
  });
});

describe("RP-D08 paging", () => {
  it("pages through without repeating a row", async () => {
    const { pool, alpha, features } = await seed();

    const first = await listFeatures({ pool }, alice, alpha.id, { limit: 2 });
    expect(keys(first)).toEqual([features[0]!.key, features[1]!.key]);
    expect(first.hasMore).toBe(true);

    const second = await listFeatures({ pool }, alice, alpha.id, {
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(keys(second)).toEqual([features[2]!.key, features[3]!.key]);

    const third = await listFeatures({ pool }, alice, alpha.id, {
      limit: 2,
      cursor: second.nextCursor as string,
    });
    expect(keys(third)).toEqual([features[4]!.key]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();

    await pool.end();
  });

  it("keeps the same filter consistent across pages even when a row is added", async () => {
    const { pool, alpha, features } = await seed();

    // The filter, not just the ordering, has to survive a concurrent insert:
    // paging a filtered list is where offset cursors lose a row.
    const first = await listFeatures({ pool }, alice, alpha.id, { ownerId: alice.id, limit: 2 });
    expect(keys(first)).toEqual([features[0]!.key, features[1]!.key]);

    const added = await createFeature({ pool }, alice, alpha.id, {
      title: "后加的功能",
      ownerId: alice.id,
    });
    expect(added.number).toBe(6);

    const second = await listFeatures({ pool }, alice, alpha.id, {
      ownerId: alice.id,
      limit: 2,
      cursor: first.nextCursor as string,
    });
    // Keyset paging makes a narrow promise, and this is it: the row added
    // *after* the cursor is seen, and nothing already shown comes back. An
    // offset cursor would instead have shifted the window and re-shown FEAT-003
    // while dropping it from the first page.
    expect(keys(second)).toEqual([features[4]!.key, added.key]);

    const everything = [...keys(first), ...keys(second)];
    expect(everything).toEqual([features[0]!.key, features[1]!.key, features[4]!.key, added.key]);
    expect(new Set(everything).size).toBe(4);
    // Every row of the filter appears exactly once across the two pages.
    const allForAlice = await listFeatures({ pool }, alice, alpha.id, { ownerId: alice.id });
    expect(allForAlice.features.map((feature) => feature.key).sort()).toEqual([...everything].sort());

    await pool.end();
  });

  it("round-trips its cursor and rejects anything else", async () => {
    const { pool, alpha } = await seed();

    expect(decodeFeatureCursor(encodeFeatureCursor(7))).toBe(7);
    expect(() => decodeFeatureCursor("7")).toThrow(ApiError);

    for (const cursor of ["", "abc", Buffer.from("feat:x", "utf8").toString("base64url")]) {
      const error = await expectApiError(listFeatures({ pool }, alice, alpha.id, { cursor }), "VALIDATION_FAILED");
      expect(error.details).toMatchObject({ field: "cursor" });
    }

    for (const limit of [0, -2, 2.5, "很多", 101]) {
      const error = await expectApiError(listFeatures({ pool }, alice, alpha.id, { limit }), "VALIDATION_FAILED");
      expect(error.details).toMatchObject({ field: "limit" });
    }

    await pool.end();
  });
});

describe("RP-D08 detail", () => {
  it("returns null for a plan that has not been approved yet", async () => {
    const { pool, alpha, features } = await seed();

    const detail = await getFeatureDetail({ pool }, alice, alpha.id, features[0]!.id);

    expect(detail.feature.key).toBe(features[0]!.key);
    expect(detail.plan).toBeNull();
    expect(detail.requirement).toBeNull();
    expect(detail.acceptanceReport).toBeNull();
    expect(detail.approvedDocuments).toEqual([]);
    expect(Number(detail.eventWatermark)).toBeGreaterThan(0);

    await pool.end();
  });

  it("returns the approved revision and its hash", async () => {
    const { pool, alpha, features } = await seed();
    const approved = await approveDocument(pool, alpha.id, features[0]!.id, "plan", "# 方案\n\n第一版。\n", "plan-1");

    const detail = await getFeatureDetail({ pool }, alice, alpha.id, features[0]!.id);

    expect(detail.plan).toMatchObject({
      documentId: approved.id,
      kind: "plan",
      revision: 1,
      sha256: approved.sha256,
      status: "approved",
    });
    // Nothing else was approved, so the other kinds stay null.
    expect(detail.requirement).toBeNull();

    await pool.end();
  });

  it("keeps showing the approved revision after a newer draft is saved", async () => {
    const { pool, alpha, features } = await seed();
    const approved = await approveDocument(pool, alpha.id, features[0]!.id, "requirement", "# 需求\n\n第一版。\n", "req-1");

    // Somebody edits on: the document is `draft` again with a second revision,
    // but the signed text is still the first one.
    await saveRevision({ pool }, bob, alpha.id, approved.id, {
      expectedVersion: 1,
      body: "# 需求\n\n第二版，还没批。\n",
      commandKey: "rev-2",
    });

    const detail = await getFeatureDetail({ pool }, alice, alpha.id, features[0]!.id);

    expect(detail.requirement).toMatchObject({
      revision: 1,
      sha256: approved.sha256,
    });
    // The pointer moved (status is draft now) but the cited revision did not.
    expect(detail.requirement?.status).toBe("draft");

    await pool.end();
  });

  it("reports every approved kind, not just the three named fields", async () => {
    const { pool, alpha, features } = await seed();
    const requirement = await approveDocument(pool, alpha.id, features[1]!.id, "requirement", "# 需求\n", "req-2");
    const report = await approveDocument(pool, alpha.id, features[1]!.id, "acceptance_report", "# 验收\n", "acc-1");

    const detail = await getFeatureDetail({ pool }, alice, alpha.id, features[1]!.id);

    expect(detail.requirement?.documentId).toBe(requirement.id);
    expect(detail.acceptanceReport?.documentId).toBe(report.id);
    expect(detail.plan).toBeNull();
    expect(detail.approvedDocuments.map((ref) => ref.kind).sort()).toEqual(["acceptance_report", "requirement"]);

    await pool.end();
  });

  it("carries the parent and the children", async () => {
    const { pool, alpha, features } = await seed();
    const child = await createFeature({ pool }, alice, alpha.id, {
      title: "子功能",
      ownerId: alice.id,
      parentId: features[0]!.id,
    });

    const parentDetail = await getFeatureDetail({ pool }, alice, alpha.id, features[0]!.id);
    expect(parentDetail.children.map((node) => node.key)).toEqual([child.key]);
    expect(parentDetail.parent).toBeNull();

    const childDetail = await getFeatureDetail({ pool }, alice, alpha.id, child.id);
    expect(childDetail.parent).toMatchObject({ key: features[0]!.key, title: "排程页面显示未定日期项" });
    expect(childDetail.children).toEqual([]);

    await pool.end();
  });

  it("hides another project's feature from a member of this one", async () => {
    const { pool, alpha, beta, features } = await seed();

    // A feature that exists in alpha is not addressable through beta.
    await expectApiError(getFeatureDetail({ pool }, erin, beta.id, features[0]!.id), "NOT_FOUND");
    // And a member of alpha is not a member of beta.
    await expectApiError(getFeatureDetail({ pool }, alice, beta.id, features[0]!.id), "NOT_FOUND");
    // Nor can a stranger enumerate alpha.
    await expectApiError(listFeatures({ pool }, erin, alpha.id), "NOT_FOUND");

    const missing = await expectApiError(
      getFeatureDetail({ pool }, alice, alpha.id, "00000000-0000-4000-8000-000000000000"),
      "NOT_FOUND",
    );
    expect(missing.message).toContain("功能不存在");

    await pool.end();
  });

  it("lets a viewer read, because reading the plan does not grant editing", async () => {
    const { pool, alpha, features } = await seed();

    const page = await listFeatures({ pool }, dave, alpha.id);
    expect(page.features.length).toBe(5);

    const detail = await getFeatureDetail({ pool }, dave, alpha.id, features[0]!.id);
    expect(detail.feature.key).toBe(features[0]!.key);

    await pool.end();
  });
});
