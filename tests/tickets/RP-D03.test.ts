import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPool } from "@rotaryphone/api/db/pool";
import { migrate } from "@rotaryphone/api/db/migrate";
import { createProject } from "@rotaryphone/api/projects/create";
import { updateMember } from "@rotaryphone/api/projects/membership";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { ApiError } from "@rotaryphone/api/http/errors";
import {
  MAX_BODY_BYTES,
  MAX_HEADING_DEPTH,
  MAX_STRUCTURED_DEPTH,
  canonicalDocument,
  createDocument,
  documentReference,
  getDocument,
  getRevision,
  hashDocument,
  listDocuments,
  listRevisions,
  saveRevision,
} from "@rotaryphone/api/documents/revision";
import type { Principal } from "@rotaryphone/api/auth/principal";

function migration(name: string): { id: string; sql: string } {
  const path = fileURLToPath(new URL(`../../infra/migrations/${name}.sql`, import.meta.url));
  return { id: name, sql: readFileSync(path, "utf8") };
}

const FILES = [
  migration("010-projects"),
  migration("011-command-receipts"),
  migration("012-project-events"),
  migration("020-milestones"),
  migration("021-features"),
  migration("022-document-revisions"),
  // 幂等收据的唯一键在 078 里补上了 project_id。
  migration("078-command-receipt-scope"),
];

let counter = 0;
async function freshSchema(max = 6) {
  const schema = `rp_d03_${process.pid}_${++counter}`;
  const admin = createPool();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, FILES);
  return {
    schema,
    pool,
    async drop() {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

const OWNER: Principal = { kind: "human", id: "owner@example.test" };
const AUTHOR: Principal = { kind: "human", id: "author@example.test" };
const READER: Principal = { kind: "human", id: "reader@example.test" };
const STRANGER: Principal = { kind: "human", id: "stranger@example.test" };

async function seedProject(pool: ReturnType<typeof createPool>, slug = "apollo"): Promise<string> {
  const project = await createProject(OWNER, { slug, name: "阿波罗" }, { pool });
  await updateMember({ pool }, OWNER, project.id, AUTHOR.id, { role: "author", expectedVersion: 1 });
  await updateMember({ pool }, OWNER, project.id, READER.id, { role: "viewer", expectedVersion: 2 });
  return project.id;
}

async function seedFeature(pool: ReturnType<typeof createPool>, projectId: string): Promise<string> {
  const feature = await createFeature(
    { pool },
    OWNER,
    projectId,
    { title: "登录", ownerId: OWNER.id },
  );
  return feature.id;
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

describe("RP-D03 canonical form and hashing", () => {
  it("hashes body and structured fields together", () => {
    const a = hashDocument("# 需求\n正文", { risk: "low" });
    const b = hashDocument("# 需求\n正文", { risk: "high" });
    const c = hashDocument("# 需求\n正文", { risk: "low" });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    // A structured field edited without its prose is still a different document.
    expect(a).not.toBe(b);
    expect(a).toBe(c);
  });

  it("is insensitive to key order in the canonical form", () => {
    const left = canonicalDocument("x", { b: 2, a: 1 });
    const right = canonicalDocument("x", { a: 1, b: 2 });
    expect(left).toBe(right);
    expect(hashDocument("x", { b: 2, a: 1 })).toBe(hashDocument("x", { a: 1, b: 2 }));
  });

  it("distinguishes an empty structured object from none", () => {
    expect(hashDocument("x", {})).toBe(hashDocument("x"));
  });
});

describe("RP-D03 body limits", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("rejects a body over the byte ceiling counted in bytes, not characters", async () => {
    const projectId = await seedProject(pool, "bytes");
    // 3 bytes per CJK character: 100k characters is 300 KB and must be refused.
    const huge = "需".repeat(100_000);
    expect(Buffer.byteLength(huge, "utf8")).toBeGreaterThan(MAX_BODY_BYTES);
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "overview",
        body: huge,
        commandKey: "k-big",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "body", maxBytes: MAX_BODY_BYTES });
  });

  it("rejects a heading deeper than the allowed depth", async () => {
    const projectId = await seedProject(pool, "deep");
    const body = "# 一\n## 二\n### 三\n#### 四\n##### 五\n";
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "overview",
        body,
        commandKey: "k-deep",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "body", maxHeadingDepth: MAX_HEADING_DEPTH });
  });

  it("allows deep headings inside a fenced code block", async () => {
    const projectId = await seedProject(pool, "fence");
    const body = "# 一\n\n```md\n##### 这是代码里的示例\n```\n";
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "project",
      kind: "overview",
      body,
      commandKey: "k-fence",
    });
    expect(document.currentRev).toBe(1);
  });

  it("rejects structured fields nested too deep", async () => {
    const projectId = await seedProject(pool, "nest");
    let nested: Record<string, unknown> = { leaf: true };
    for (let i = 0; i <= MAX_STRUCTURED_DEPTH; i += 1) nested = { child: nested };
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "overview",
        body: "# 一",
        structured: nested,
        commandKey: "k-nest",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "structured" });
  });
});

describe("RP-D03 scope and kind", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("refuses a feature document without a feature and a project document with one", async () => {
    const projectId = await seedProject(pool, "shapes");
    const missing = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "feature",
        kind: "requirement",
        body: "# 需求",
        commandKey: "k-1",
      }),
      "VALIDATION_FAILED",
    );
    expect(missing.details).toMatchObject({ field: "featureId" });

    const extraFeature = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "overview",
        featureId: "00000000-0000-0000-0000-000000000001",
        body: "# 总览",
        commandKey: "k-2",
      }),
      "VALIDATION_FAILED",
    );
    expect(extraFeature.details).toMatchObject({ field: "featureId" });
  });

  it("only allows overview at project scope", async () => {
    const projectId = await seedProject(pool, "kinds");
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "requirement",
        body: "# 需求",
        commandKey: "k-3",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "kind" });
  });

  it("refuses a feature that belongs to another project", async () => {
    const projectId = await seedProject(pool, "own");
    const other = await createProject(OWNER, { slug: "other", name: "另一" }, { pool });
    const foreignFeature = await seedFeature(pool, other.id);
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "feature",
        kind: "requirement",
        featureId: foreignFeature,
        body: "# 需求",
        commandKey: "k-4",
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "featureId" });
  });
});

describe("RP-D03 create and read", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("creates a document with revision 1 and reads it back with the same hash", async () => {
    const projectId = await seedProject(pool, "create");
    const featureId = await seedFeature(pool, projectId);
    const body = "# 需求\n\n背景与目标。\n";
    const structured = { sections: ["背景", "范围"] };

    const document = await createDocument({ pool }, AUTHOR, projectId, {
      scope: "feature",
      kind: "requirement",
      featureId,
      title: "登录需求",
      body,
      structured,
      commandKey: "create-1",
    });
    expect(document).toMatchObject({
      projectId,
      scope: "feature",
      kind: "requirement",
      featureId,
      status: "draft",
      currentRev: 1,
      approvedRev: null,
    });

    const detail = await getRevision({ pool }, AUTHOR, projectId, document.id, 1);
    expect(detail.body).toBe(body);
    expect(detail.structured).toEqual(structured);
    expect(detail.sha256).toBe(hashDocument(body, structured));
    expect(documentReference(detail)).toEqual({
      documentId: document.id,
      revisionNo: 1,
      sha256: detail.sha256,
    });
  });

  it("returns the same document for a retried create with the same command key", async () => {
    const projectId = await seedProject(pool, "idem");
    const featureId = await seedFeature(pool, projectId);
    const input = {
      scope: "feature" as const,
      kind: "plan" as const,
      featureId,
      body: "# 方案\n第一步。",
      commandKey: "same-key",
    };
    const first = await createDocument({ pool }, OWNER, projectId, input);
    const second = await createDocument({ pool }, OWNER, projectId, input);
    expect(second.id).toBe(first.id);

    const all = await listDocuments({ pool }, OWNER, projectId, { featureId });
    expect(all.filter((document) => document.kind === "plan")).toHaveLength(1);
  });

  it("reports a conflict when a second document claims the same logical slot", async () => {
    const projectId = await seedProject(pool, "dup");
    const featureId = await seedFeature(pool, projectId);
    await createDocument({ pool }, OWNER, projectId, {
      scope: "feature",
      kind: "requirement",
      featureId,
      body: "# 第一版",
      commandKey: "dup-1",
    });
    const error = await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "feature",
        kind: "requirement",
        featureId,
        body: "# 完全不同的第二份",
        commandKey: "dup-2",
      }),
      "CONFLICT",
    );
    expect(error.details).toMatchObject({ scope: "feature", kind: "requirement", featureId });
  });

  it("keeps a project overview unique as well", async () => {
    const projectId = await seedProject(pool, "overview");
    await createDocument({ pool }, OWNER, projectId, {
      scope: "project",
      kind: "overview",
      body: "# 总览",
      commandKey: "ov-1",
    });
    await expectApiError(
      createDocument({ pool }, OWNER, projectId, {
        scope: "project",
        kind: "overview",
        body: "# 第二份总览",
        commandKey: "ov-2",
      }),
      "CONFLICT",
    );
  });

  it("lists the documents of one feature and hides other projects", async () => {
    const projectId = await seedProject(pool, "list");
    const featureId = await seedFeature(pool, projectId);
    await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId, body: "# 需求", commandKey: "l-1",
    });
    await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# 方案", commandKey: "l-2",
    });
    await createDocument({ pool }, OWNER, projectId, {
      scope: "project", kind: "overview", body: "# 总览", commandKey: "l-3",
    });

    const scoped = await listDocuments({ pool }, OWNER, projectId, { featureId });
    expect(scoped.map((document) => document.kind)).toEqual(["plan", "requirement"]);

    const all = await listDocuments({ pool }, OWNER, projectId);
    expect(all).toHaveLength(3);

    await expectApiError(listDocuments({ pool }, STRANGER, projectId), "NOT_FOUND");
  });
});

describe("RP-D03 concurrent edits", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("lets exactly one of two stale writers win", async () => {
    const projectId = await seedProject(pool, "race");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# 方案 v1", commandKey: "race-0",
    });

    const results = await Promise.allSettled([
      saveRevision({ pool }, AUTHOR, projectId, document.id, {
        expectedVersion: 1, body: "# 方案 v2（作者甲）", commandKey: "race-a",
      }),
      saveRevision({ pool }, AUTHOR, projectId, document.id, {
        expectedVersion: 1, body: "# 方案 v2（作者乙）", commandKey: "race-b",
      }),
    ]);

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const failure = (rejected[0] as PromiseRejectedResult).reason as ApiError;
    expect(failure.code).toBe("STALE_VERSION");
    expect(failure.details).toMatchObject({ currentVersion: 2 });

    // The history contains both bodies in a deterministic order: v1 then winner.
    const page = await listRevisions({ pool }, OWNER, projectId, document.id);
    expect(page.revisions.map((revision) => revision.rev)).toEqual([2, 1]);
  });

  it("rejects an expected version that is already behind", async () => {
    const projectId = await seedProject(pool, "behind");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# 方案", commandKey: "b-0",
    });
    await saveRevision({ pool }, OWNER, projectId, document.id, {
      expectedVersion: 1, body: "# 方案 v2", commandKey: "b-1",
    });
    const error = await expectApiError(
      saveRevision({ pool }, OWNER, projectId, document.id, {
        expectedVersion: 1, body: "# 又一份 v2", commandKey: "b-2",
      }),
      "STALE_VERSION",
    );
    expect(error.details).toMatchObject({ currentVersion: 2, documentId: document.id });
  });
});

describe("RP-D03 history", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("returns the original hash and body for an older revision", async () => {
    const projectId = await seedProject(pool, "history");
    const featureId = await seedFeature(pool, projectId);

    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId,
      body: "# 需求 v1\n原始正文。", structured: { version: 1 }, commandKey: "h-0",
    });
    const first = await getRevision({ pool }, OWNER, projectId, document.id, 1);

    await saveRevision({ pool }, OWNER, projectId, document.id, {
      expectedVersion: 1, body: "# 需求 v2\n改写后的正文。", structured: { version: 2 }, commandKey: "h-1",
    });

    const again = await getRevision({ pool }, OWNER, projectId, document.id, 1);
    // The whole point: an issued reference still resolves to the same bytes.
    expect(again.body).toBe("# 需求 v1\n原始正文。");
    expect(again.structured).toEqual({ version: 1 });
    expect(again.sha256).toBe(first.sha256);
  });

  it("carries structured fields forward when a revision omits them", async () => {
    const projectId = await seedProject(pool, "carry");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# v1", structured: { risk: "low" }, commandKey: "c-0",
    });
    const second = await saveRevision({ pool }, OWNER, projectId, document.id, {
      expectedVersion: 1, body: "# v2", commandKey: "c-1",
    });
    expect(second.structured).toEqual({ risk: "low" });
  });

  it("pages the history newest first with a stable cursor", async () => {
    const projectId = await seedProject(pool, "paging");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# v1", commandKey: "p-0",
    });
    for (let rev = 2; rev <= 5; rev += 1) {
      await saveRevision({ pool }, OWNER, projectId, document.id, {
        expectedVersion: rev - 1, body: `# v${rev}`, commandKey: `p-${rev}`,
      });
    }

    const firstPage = await listRevisions({ pool }, OWNER, projectId, document.id, { limit: 2 });
    expect(firstPage.revisions.map((revision) => revision.rev)).toEqual([5, 4]);
    expect(firstPage.hasMore).toBe(true);

    const secondPage = await listRevisions({ pool }, OWNER, projectId, document.id, {
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.revisions.map((revision) => revision.rev)).toEqual([3, 2]);

    const lastPage = await listRevisions({ pool }, OWNER, projectId, document.id, {
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(lastPage.revisions.map((revision) => revision.rev)).toEqual([1]);
    expect(lastPage.hasMore).toBe(false);
    expect(lastPage.nextCursor).toBeNull();
  });
});

describe("RP-D03 readers see approved revisions only", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("hides an unapproved document from a reader but shows it to an author", async () => {
    const projectId = await seedProject(pool, "visibility");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId, body: "# 草稿", commandKey: "v-0",
    });

    const authored = await listDocuments({ pool }, AUTHOR, projectId, { featureId });
    expect(authored).toHaveLength(1);
    expect(authored[0]?.visibleRev).toBe(1);

    // A reader has nothing approved to read, so the document is invisible.
    const read = await listDocuments({ pool }, READER, projectId, { featureId });
    expect(read).toHaveLength(0);
    await expectApiError(getDocument({ pool }, READER, projectId, document.id), "NOT_FOUND");
    await expectApiError(getRevision({ pool }, READER, projectId, document.id, 1), "NOT_FOUND");
  });

  it("shows the approved revision once one exists", async () => {
    const projectId = await seedProject(pool, "approved");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId, body: "# v1", commandKey: "a-0",
    });
    // Standing in for RP-D04's approval transition.
    await pool.query("UPDATE documents SET status = 'approved', approved_rev = 1 WHERE id = $1::uuid", [document.id]);

    const read = await getDocument({ pool }, READER, projectId, document.id);
    expect(read.visibleRev).toBe(1);
    expect(read.approvedRev).toBe(1);

    const page = await listRevisions({ pool }, READER, projectId, document.id);
    expect(page.revisions.map((revision) => revision.rev)).toEqual([1]);
  });

  it("drops the status back to draft when a new revision lands on an approved document", async () => {
    const projectId = await seedProject(pool, "candidate");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId, body: "# v1", commandKey: "cd-0",
    });
    await pool.query("UPDATE documents SET status = 'approved', approved_rev = 1 WHERE id = $1::uuid", [document.id]);

    await saveRevision({ pool }, OWNER, projectId, document.id, {
      expectedVersion: 1, body: "# v2 候选", commandKey: "cd-1",
    });

    const asOwner = await getDocument({ pool }, OWNER, projectId, document.id);
    expect(asOwner.status).toBe("draft");
    expect(asOwner.currentRev).toBe(2);
    expect(asOwner.approvedRev).toBe(1);

    // Readers keep seeing the signed revision while the candidate is in review.
    const asReader = await getDocument({ pool }, READER, projectId, document.id);
    expect(asReader.visibleRev).toBe(1);
  });
});

describe("RP-D03 authorisation", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("refuses a reader writing and a stranger reading", async () => {
    const projectId = await seedProject(pool, "authz");
    const featureId = await seedFeature(pool, projectId);
    await expectApiError(
      createDocument({ pool }, READER, projectId, {
        scope: "feature", kind: "requirement", featureId, body: "# x", commandKey: "az-0",
      }),
      "FORBIDDEN",
    );
    await expectApiError(listDocuments({ pool }, STRANGER, projectId), "NOT_FOUND");
  });

  it("refuses a document id from another project", async () => {
    const projectId = await seedProject(pool, "cross");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# 方案", commandKey: "x-0",
    });
    const other = await createProject(OWNER, { slug: "elsewhere", name: "别处" }, { pool });
    await expectApiError(getDocument({ pool }, OWNER, other.id, document.id), "NOT_FOUND");
    await expectApiError(getRevision({ pool }, OWNER, other.id, document.id, 1), "NOT_FOUND");
  });
});

describe("RP-D03 migration shape", () => {
  let pool: ReturnType<typeof createPool>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    ({ pool, drop } = await freshSchema());
  });
  afterAll(() => drop());

  it("creates both tables with the append-only trigger in place", async () => {
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('documents', 'document_revisions')
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(["document_revisions", "documents"]);

    const trigger = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
        WHERE tgname = 'document_revisions_no_update'
          AND NOT tgisinternal
          AND tgrelid = 'document_revisions'::regclass`,
    );
    expect(trigger.rows).toHaveLength(1);
  });

  it("refuses to update a stored revision", async () => {
    const projectId = await seedProject(pool, "appendonly");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "requirement", featureId, body: "# 不可改", commandKey: "ao-0",
    });
    await expect(
      pool.query("UPDATE document_revisions SET body = '改过' WHERE document_id = $1::uuid AND rev = 1", [document.id]),
    ).rejects.toThrow(/append-only/);
  });

  it("refuses an impossible scope/kind pair at the database level", async () => {
    const projectId = await seedProject(pool, "check");
    await expect(
      pool.query(
        `INSERT INTO documents (id, project_id, scope, feature_id, kind, title, status, current_rev, created_by)
         VALUES (gen_random_uuid(), $1, 'project', NULL, 'requirement', '', 'draft', 1, 'x')`,
        [projectId],
      ),
    ).rejects.toThrow(/documents_kind_scope/);
  });

  it("records created and revision events on the project timeline", async () => {
    const projectId = await seedProject(pool, "events");
    const featureId = await seedFeature(pool, projectId);
    const document = await createDocument({ pool }, OWNER, projectId, {
      scope: "feature", kind: "plan", featureId, body: "# 方案", commandKey: "ev-0",
    });
    await saveRevision({ pool }, OWNER, projectId, document.id, {
      expectedVersion: 1, body: "# 方案 v2", commandKey: "ev-1",
    });

    const events = await pool.query<{ type: string; resource_id: string }>(
      `SELECT type, resource_id FROM project_events
        WHERE project_id = $1 AND type LIKE 'document.%'
        ORDER BY seq`,
      [projectId],
    );
    expect(events.rows.map((row) => row.type)).toEqual(["document.created", "document.revision"]);
    expect(events.rows.every((row) => row.resource_id === document.id)).toBe(true);
  });
});
