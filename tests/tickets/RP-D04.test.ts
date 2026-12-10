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
import {
  createDocument,
  saveRevision,
  hashDocument,
  type Document,
  type RevisionDetail,
} from "@rotaryphone/api/documents/revision";
import {
  assertExpectedSha,
  assertReason,
  getReviewState,
  listApprovedRevisions,
  requireApprovedRevision,
  reviewRevision,
} from "@rotaryphone/api/documents/review";

/**
 * Approval is the boundary between "a document somebody wrote" and "the text
 * dispatch is allowed to act on", so these tests are mostly about what must
 * *not* happen: a reader signing, an author signing their own text, an approved
 * body being rewritten underneath its hash, or a rejection with no reason.
 *
 * The suite runs against real PostgreSQL because the guarantees live there too
 * (append-only triggers, the partial unique approval index, composite foreign
 * keys into `document_revisions`).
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
      `RP-D04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d04_${process.pid}_${schemaCounter++}`;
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
const carol: Principal = { kind: "human", id: "carol@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };

interface Seeded {
  pool: Pool;
  projectId: string;
  document: Document;
  /** bob is the author: writes and submits, but may not sign. */
  author: Principal;
  /** carol is an admin: the reviewer. */
  reviewer: Principal;
  /** dave is a viewer: reads only. */
  reader: Principal;
}

async function seed(pool?: Pool): Promise<Seeded> {
  const seeded = pool === undefined ? (await freshSchema()).pool : pool;
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool: seeded },
  );
  await seeded.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1, $2, 'author', $5), ($1, $3, 'admin', $5), ($1, $4, 'viewer', $5)`,
    [project.id, bob.id, carol.id, dave.id, alice.id],
  );
  const feature = await createFeature({ pool: seeded }, alice, project.id, {
    title: "批准流程",
    ownerId: alice.id,
    summary: "",
  });
  const document = await createDocument({ pool: seeded }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求草稿",
    body: "# 需求\n\n第一版正文。\n",
    commandKey: "k-doc",
  });
  return {
    pool: seeded,
    projectId: project.id,
    document,
    author: bob,
    reviewer: carol,
    reader: dave,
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

async function approve(
  seeded: Seeded,
  rev: number,
  key: string,
): Promise<void> {
  await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, rev, {
    action: "submit",
    expectedVersion: rev,
    commandKey: `submit-${key}`,
  });
  await reviewRevision({ pool: seeded.pool }, seeded.reviewer, seeded.projectId, seeded.document.id, rev, {
    action: "approve",
    expectedVersion: rev,
    commandKey: `approve-${key}`,
  });
}

describe("RP-D04 review input rules", () => {
  it("requires a reason to reject and accepts one without", () => {
    expect(() => assertReason("reject", undefined)).toThrow(/退回必须说明理由/);
    expect(() => assertReason("reject", "   ")).toThrow(/退回必须说明理由/);
    expect(assertReason("reject", "缺少回滚方案")).toBe("缺少回滚方案");
    expect(assertReason("approve", undefined)).toBeNull();
  });

  it("caps the reason length", () => {
    expect(() => assertReason("reject", "x".repeat(2001))).toThrow(/不能超过/);
  });

  it("only accepts a full lower-case sha as the reviewed hash", () => {
    expect(assertExpectedSha(undefined)).toBeNull();
    expect(assertExpectedSha("a".repeat(64))).toBe("a".repeat(64));
    expect(() => assertExpectedSha("abc")).toThrow(/64 位/);
    expect(() => assertExpectedSha("A".repeat(64))).toThrow(/64 位/);
  });
});

describe("RP-D04 submit and approve", () => {
  it("moves a draft into review, then approves it and pins the hash", async () => {
    const seeded = await seed();
    const draft = await reviewRevision(
      { pool: seeded.pool },
      seeded.author,
      seeded.projectId,
      seeded.document.id,
      1,
      { action: "submit", reason: "请评审", expectedVersion: 1, commandKey: "k-submit" },
    );
    expect(draft.status).toBe("in_review");
    expect(draft.approvedRev).toBeNull();

    const approved = await reviewRevision(
      { pool: seeded.pool },
      seeded.reviewer,
      seeded.projectId,
      seeded.document.id,
      1,
      { action: "approve", expectedVersion: 1, commandKey: "k-approve" },
    );
    expect(approved.status).toBe("approved");
    expect(approved.approvedRev).toBe(1);
    expect(approved.approvedSha).toBe(hashDocument("# 需求\n\n第一版正文。\n", {}));
    expect(approved.decisions).toHaveLength(2);
    expect(approved.decisions.filter((decision) => decision.current)).toHaveLength(1);
    expect(approved.decisions.find((decision) => decision.current)?.reason).toBeNull();
    await seeded.pool.end();
  });

  it("refuses to approve something nobody submitted", async () => {
    const seeded = await seed();
    await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reviewer, seeded.projectId, seeded.document.id, 1, {
        action: "approve",
        expectedVersion: 1,
        commandKey: "k-early",
      }),
      "CONFLICT",
    );
    await seeded.pool.end();
  });

  it("records the reviewer and the reason on a rejection, and returns the document to draft", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });
    const rejected = await reviewRevision(
      { pool: seeded.pool },
      seeded.reviewer,
      seeded.projectId,
      seeded.document.id,
      1,
      { action: "reject", reason: "缺少回滚方案", expectedVersion: 1, commandKey: "k-reject" },
    );

    expect(rejected.status).toBe("draft");
    expect(rejected.approvedRev).toBeNull();
    const decision = rejected.decisions.at(-1);
    expect(decision?.decision).toBe("reject");
    expect(decision?.reason).toBe("缺少回滚方案");
    expect(decision?.reviewer).toBe(seeded.reviewer.id);
    await seeded.pool.end();
  });

  it("refuses a rejection with no reason", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });
    await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reviewer, seeded.projectId, seeded.document.id, 1, {
        action: "reject",
        expectedVersion: 1,
        commandKey: "k-reject",
      }),
      "VALIDATION_FAILED",
    );
    await seeded.pool.end();
  });

  it("refuses a decision about a revision that moved on", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });
    await saveRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, {
      expectedVersion: 1,
      body: "# 需求\n\n改过的正文。\n",
      commandKey: "k-rev2",
    });

    const stale = await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reviewer, seeded.projectId, seeded.document.id, 1, {
        action: "approve",
        expectedVersion: 1,
        commandKey: "k-approve",
      }),
      "STALE_VERSION",
    );
    expect((stale.details as { currentRev: number }).currentRev).toBe(2);
    await seeded.pool.end();
  });

  it("refuses to sign bytes other than the ones the reviewer named", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });

    const error = await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reviewer, seeded.projectId, seeded.document.id, 1, {
        action: "approve",
        expectedVersion: 1,
        expectedSha: "b".repeat(64),
        commandKey: "k-wrong-sha",
      }),
      "STALE_VERSION",
    );
    expect((error.details as { actualSha: string }).actualSha).toBe(
      hashDocument("# 需求\n\n第一版正文。\n", {}),
    );
    await seeded.pool.end();
  });
});

describe("RP-D04 who may decide", () => {
  it("refuses a reader, who may look at the document but not sign it", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });
    await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reader, seeded.projectId, seeded.document.id, 1, {
        action: "approve",
        expectedVersion: 1,
        commandKey: "k-reader",
      }),
      "FORBIDDEN",
    );
    await seeded.pool.end();
  });

  it("refuses the author signing their own text", async () => {
    const seeded = await seed();
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: "k-submit",
    });
    await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, {
        action: "approve",
        expectedVersion: 1,
        commandKey: "k-self",
      }),
      "FORBIDDEN",
    );
    await seeded.pool.end();
  });

  it("refuses a viewer submitting, because submitting is writing", async () => {
    const seeded = await seed();
    await expectApiError(
      reviewRevision({ pool: seeded.pool }, seeded.reader, seeded.projectId, seeded.document.id, 1, {
        action: "submit",
        expectedVersion: 1,
        commandKey: "k-viewer-submit",
      }),
      "FORBIDDEN",
    );
    await seeded.pool.end();
  });
});

describe("RP-D04 approved text is fixed", () => {
  it("refuses to rewrite an approved body, at the storage layer too", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");

    await expect(
      seeded.pool.query("UPDATE document_revisions SET body = '被改过的正文' WHERE document_id = $1::uuid", [
        seeded.document.id,
      ]),
    ).rejects.toThrow(/append-only/);
    await seeded.pool.end();
  });

  it("keeps the approved revision readable after a newer candidate exists", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");

    const candidate = await saveRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, {
      expectedVersion: 1,
      body: "# 需求\n\n第二版正文。\n",
      commandKey: "k-rev2",
    });
    expect(candidate.rev).toBe(2);

    // Writing on top of an approval is allowed, but it does not inherit it: the
    // document drops back to draft while `approved_rev` stays on the signed text.
    const state = await getReviewState({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id);
    expect(state.status).toBe("draft");
    expect(state.approvedRev).toBe(1);
    expect(state.approvedSha).toBe(hashDocument("# 需求\n\n第一版正文。\n", {}));

    const client = await seeded.pool.connect();
    try {
      const approved: RevisionDetail = await requireApprovedRevision(
        client,
        seeded.projectId,
        seeded.document.id,
      );
      expect(approved.rev).toBe(1);
      expect(approved.body).toContain("第一版正文");
    } finally {
      client.release();
    }
    await seeded.pool.end();
  });

  it("keeps an older approval listable after a newer one is signed", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");
    await saveRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, {
      expectedVersion: 1,
      body: "# 需求\n\n第二版正文。\n",
      commandKey: "k-rev2",
    });
    await approve(seeded, 2, "two");

    const approvals = await listApprovedRevisions(
      { pool: seeded.pool },
      seeded.reader,
      seeded.projectId,
      seeded.document.id,
    );
    expect(approvals.map((entry) => entry.rev)).toEqual([2, 1]);

    const client = await seeded.pool.connect();
    try {
      const older = await requireApprovedRevision(client, seeded.projectId, seeded.document.id, { rev: 1 });
      expect(older.body).toContain("第一版正文");
      expect(older.sha256).toBe(hashDocument("# 需求\n\n第一版正文。\n", {}));
    } finally {
      client.release();
    }
    await seeded.pool.end();
  });

  it("refuses to hand out an unapproved document as approved input", async () => {
    const seeded = await seed();
    const client = await seeded.pool.connect();
    try {
      await expect(
        requireApprovedRevision(client, seeded.projectId, seeded.document.id),
      ).rejects.toMatchObject({ code: "DEPENDENCY_NOT_READY" });
    } finally {
      client.release();
    }
    await seeded.pool.end();
  });
});

describe("RP-D04 idempotency, events and migration shape", () => {
  it("replays a command key without a second decision row", async () => {
    const seeded = await seed();
    const input = { action: "submit" as const, expectedVersion: 1, commandKey: "k-submit" };
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, input);
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 1, input);

    const state = await getReviewState({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id);
    expect(state.decisions).toHaveLength(1);
    await seeded.pool.end();
  });

  it("emits one project event per decision", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");

    const page = await readEvents(seeded.pool, seeded.projectId, {});
    const types = page.events.map((event) => event.type);
    expect(types).toContain("document.submit");
    expect(types).toContain("document.approve");
    const approveEvent = page.events.find((event) => event.type === "document.approve");
    expect(approveEvent?.summary).toMatchObject({ decision: "approve", status: "approved" });
    await seeded.pool.end();
  });

  it("keeps a rejected revision's decision out of the approved pointer", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");
    await saveRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, {
      expectedVersion: 1,
      body: "# 需求\n\n第三版正文。\n",
      commandKey: "k-rev3",
    });
    await reviewRevision({ pool: seeded.pool }, seeded.author, seeded.projectId, seeded.document.id, 2, {
      action: "submit",
      expectedVersion: 2,
      commandKey: "k-submit-2",
    });
    const rejected = await reviewRevision(
      { pool: seeded.pool },
      seeded.reviewer,
      seeded.projectId,
      seeded.document.id,
      2,
      { action: "reject", reason: "范围不清", expectedVersion: 2, commandKey: "k-reject-2" },
    );

    expect(rejected.status).toBe("draft");
    // The earlier approval survives a later rejection: readers keep the text
    // that was actually agreed.
    expect(rejected.approvedRev).toBe(1);
    await seeded.pool.end();
  });

  it("creates the review table, its trigger and the single-approval index", async () => {
    const { pool, schema } = await freshSchema();
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'document_reviews'`,
      [schema],
    );
    expect(rows).toHaveLength(1);

    const trigger = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
        WHERE tgrelid = 'document_reviews'::regclass AND tgname = 'document_reviews_no_update'`,
    );
    expect(trigger.rows).toHaveLength(1);

    const index = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'document_reviews'
          AND indexdef LIKE '%one_approval%'`,
      [schema],
    );
    expect(index.rows).toHaveLength(1);
    expect(index.rows[0]?.indexdef).toContain("WHERE (decision = 'approve'::text)");
    await pool.end();
  });
});
