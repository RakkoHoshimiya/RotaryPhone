import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import {
  createDocument,
  getRevision,
  hashDocument,
  saveRevision,
  type RevisionDetail,
} from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import {
  asciiFilename,
  contentDisposition,
  encodeFilenameParam,
  exportFilename,
  exportHistory,
  exportRevision,
  sanitiseFilenameStem,
  verifyExport,
  MAX_FILENAME_LENGTH,
} from "@rotaryphone/api/documents/export";

/**
 * An export is a citation, so the assertions that matter are about bytes: the
 * file must hash to the revision's recorded sha256, two exports of the same
 * revision must be identical, and a name built from hostile input must still be
 * a single safe path component. Filename rules are pure functions and are tested
 * as such; the byte identity is only meaningful against a stored revision.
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
      `RP-D07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d07_${process.pid}_${schemaCounter++}`;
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
  projectId: string;
  documentId: string;
  /** The revision the tests export by default. */
  detail: RevisionDetail;
}

async function seed(pool?: Pool): Promise<Seeded> {
  const seeded = pool === undefined ? (await freshSchema()).pool : pool;
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool: seeded });
  await seeded.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool: seeded }, alice, project.id, {
    title: "导出",
    ownerId: alice.id,
  });
  const document = await createDocument({ pool: seeded }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "排程需求说明",
    body: "# 需求\n\n第一版正文。\n\n- 一项\n- 两项\n",
    commandKey: "k-doc",
  });
  // The detail has to come from the revision read: `createDocument` returns the
  // document, which deliberately carries no body and no digest.
  const detail = await getRevision({ pool: seeded }, bob, project.id, document.id, 1);
  return { pool: seeded, projectId: project.id, documentId: document.id, detail };
}

async function approve(seeded: Seeded, rev: number, key: string): Promise<void> {
  await reviewRevision({ pool: seeded.pool }, bob, seeded.projectId, seeded.documentId, rev, {
    action: "submit",
    expectedVersion: rev,
    commandKey: `submit-${key}`,
  });
  await reviewRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, rev, {
    action: "approve",
    expectedVersion: rev,
    commandKey: `approve-${key}`,
  });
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

const BODY = "# 需求\n\n第一版正文。\n\n- 一项\n- 两项\n";

describe("RP-D07 filename rules", () => {
  it("strips characters that break a path or a header", () => {
    expect(sanitiseFilenameStem("a/b\\c:d*e?f\"g<h>i|j")).toBe("abcdefghij");
    // Control characters and NUL never reach a filesystem.
    expect(sanitiseFilenameStem("bad\u0000name\u001fhere")).toBe("badnamehere");
  });

  it("folds full-width punctuation before stripping", () => {
    // NFKC turns `：` into `:`, which the strip then removes. Without the fold the
    // full-width colon would survive into the filename.
    expect(sanitiseFilenameStem("版本：第一版")).toBe("版本第一版");
    expect(sanitiseFilenameStem("说明（终稿）")).toBe("说明(终稿)");
  });

  it("never starts a name with a dot or a dash", () => {
    // A leading dot hides the file on Unix; a leading dash reads as a flag.
    expect(sanitiseFilenameStem("...hidden")).toBe("hidden");
    expect(sanitiseFilenameStem("---dashes")).toBe("dashes");
    expect(sanitiseFilenameStem("  spaces  ")).toBe("spaces");
  });

  it("falls back to a placeholder rather than an empty name", () => {
    expect(sanitiseFilenameStem("")).toBe("document");
    expect(sanitiseFilenameStem("///")).toBe("document");
    expect(sanitiseFilenameStem("###")).toBe("###");
  });

  it("caps a long stem but keeps the identity suffix", () => {
    const name = exportFilename("长".repeat(300), 7, "a".repeat(64));
    expect(name.length).toBeLessThanOrEqual(MAX_FILENAME_LENGTH);
    expect(name.endsWith("-r7-aaaaaaaa.md")).toBe(true);
  });

  it("derives the same name for the same revision, twice", () => {
    const sha = "0123456789abcdef".repeat(4);
    expect(exportFilename("排程需求说明", 3, sha)).toBe("排程需求说明-r3-01234567.md");
    expect(exportFilename("排程需求说明", 3, sha)).toBe(exportFilename("排程需求说明", 3, sha));
    // The revision number is part of the name, so two revisions cannot collide.
    expect(exportFilename("排程需求说明", 4, sha)).not.toBe(exportFilename("排程需求说明", 3, sha));
  });

  it("emits both an ASCII fallback and an RFC 5987 parameter", () => {
    const name = "排程需求说明-r1-01234567.md";
    // Non-ASCII runs collapse to a single `_`: the fallback only has to be legal,
    // the true name travels in `filename*`.
    expect(asciiFilename(name)).toBe("_-r1-01234567.md");
    expect(asciiFilename(name)).toMatch(/^[\x20-\x7e]*$/);
    expect(encodeFilenameParam(name)).toMatch(/^UTF-8''/);
    expect(decodeURIComponent(encodeFilenameParam(name).slice("UTF-8''".length))).toBe(name);

    const header = contentDisposition(name);
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).toContain("filename*=");
    // No bare CR/LF, and no unescaped quote that could split the header.
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.split('"').length).toBe(3);
  });
});

describe("RP-D07 exporting a revision", () => {
  it("returns the stored bytes, not a re-encoding of them", async () => {
    const seeded = await seed();

    const exported = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1);

    expect(exported.bytes.toString("utf8")).toBe(BODY);
    // A bare `sha256sum` of the file is *not* the recorded hash: the revision
    // hashes body and structured together. The export therefore carries the
    // structured half, and `verifyExport` reproduces the citation's digest.
    expect(createHash("sha256").update(exported.bytes).digest("hex")).not.toBe(exported.sha256);
    expect(exported.structured).toEqual({});
    expect(verifyExport(exported.bytes, exported.structured)).toBe(exported.sha256);
    expect(exported.verified).toBe(true);
    expect(exported.rev).toBe(1);
    expect(exported.contentType).toBe("text/markdown; charset=utf-8");

    await seeded.pool.end();
  });

  it("produces identical bytes when exported twice", async () => {
    const seeded = await seed();

    const first = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1);
    const second = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1);

    expect(second.bytes.equals(first.bytes)).toBe(true);
    expect(second.sha256).toBe(first.sha256);
    expect(second.filename).toBe(first.filename);

    await seeded.pool.end();
  });

  it("exports an older revision after a newer one supersedes it", async () => {
    const seeded = await seed();
    await approve(seeded, 1, "one");

    // A second revision moves the document on; revision 1 stays exported.
    await saveRevision({ pool: seeded.pool }, bob, seeded.projectId, seeded.documentId, {
      expectedVersion: 1,
      body: "# 需求\n\n第二版，已改动。\n",
      commandKey: "rev-2",
    });

    const old = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1);
    const fresh = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 2);

    expect(old.bytes.toString("utf8")).toBe(BODY);
    expect(fresh.bytes.toString("utf8")).toBe("# 需求\n\n第二版，已改动。\n");
    expect(old.sha256).not.toBe(fresh.sha256);
    expect(old.filename).not.toBe(fresh.filename);

    await seeded.pool.end();
  });

  it("refuses an export whose hash does not match the citation", async () => {
    const seeded = await seed();

    const wrong = await expectApiError(
      exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1, {
        expectedSha256: "f".repeat(64),
      }),
      "CONFLICT",
    );
    expect(wrong.details).toMatchObject({ rev: 1, expected: "f".repeat(64) });

    const malformed = await expectApiError(
      exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1, {
        expectedSha256: "ABC",
      }),
      "VALIDATION_FAILED",
    );
    expect(malformed.details).toMatchObject({ field: "expectedSha256" });

    // And the right hash passes.
    const exported = await exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1, {
      expectedSha256: seeded.detail.sha256,
    });
    expect(exported.sha256).toBe(seeded.detail.sha256);

    await seeded.pool.end();
  });

  it("hides an unsigned revision from a reader and shows it to an author", async () => {
    const seeded = await seed();

    // Revision 1 is a draft: an author can export it, a viewer cannot.
    const asAuthor = await exportRevision({ pool: seeded.pool }, bob, seeded.projectId, seeded.documentId, 1);
    expect(asAuthor.rev).toBe(1);

    await expectApiError(
      exportRevision({ pool: seeded.pool }, dave, seeded.projectId, seeded.documentId, 1),
      "NOT_FOUND",
    );

    // Once approved, the viewer may export the same revision.
    await approve(seeded, 1, "approve");
    const asViewer = await exportRevision({ pool: seeded.pool }, dave, seeded.projectId, seeded.documentId, 1);
    expect(asViewer.sha256).toBe(asAuthor.sha256);

    await seeded.pool.end();
  });

  it("hides the document from another project and rejects a bad revision number", async () => {
    const seeded = await seed();
    const other = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: seeded.pool });

    await expectApiError(
      exportRevision({ pool: seeded.pool }, erin, other.id, seeded.documentId, 1),
      "NOT_FOUND",
    );
    await expectApiError(
      exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 0),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 99),
      "NOT_FOUND",
    );

    await seeded.pool.end();
  });

  it("lists cited evidence beside the report instead of inside it", async () => {
    const seeded = await seed();
    const featureId = (
      await seeded.pool.query<{ feature_id: string }>("SELECT feature_id FROM documents WHERE id = $1::uuid", [
        seeded.documentId,
      ])
    ).rows[0]!.feature_id;

    const report = await createDocument({ pool: seeded.pool }, bob, seeded.projectId, {
      scope: "feature",
      kind: "acceptance_report",
      featureId,
      title: "验收报告",
      body: "# 验收\n\n全部通过。\n",
      structured: {
        evidence: [
          { name: "artefact.tar.gz", sha256: "a".repeat(64), kind: "build" },
          "run-20261130-01",
        ],
      },
      commandKey: "k-report",
    });

    const exported = await exportRevision({ pool: seeded.pool }, bob, seeded.projectId, report.id, 1);

    // The body is untouched — the evidence list did not get inlined.
    expect(exported.bytes.toString("utf8")).toBe("# 验收\n\n全部通过。\n");
    expect(exported.sha256).toBe(hashDocument("# 验收\n\n全部通过。\n", {
      evidence: [
        { name: "artefact.tar.gz", sha256: "a".repeat(64), kind: "build" },
        "run-20261130-01",
      ],
    }));
    // The structured half travels with the body, so the digest stays verifiable
    // from the downloaded file alone.
    expect(verifyExport(exported.bytes, exported.structured)).toBe(exported.sha256);
    expect(exported.evidence).toEqual([
      { name: "artefact.tar.gz", sha256: "a".repeat(64), kind: "build" },
      { name: "run-20261130-01", sha256: null, kind: null },
    ]);

    await seeded.pool.end();
  });
});

describe("RP-D07 history export", () => {
  it("writes every revision with its digest, in order", async () => {
    const seeded = await seed();
    await saveRevision({ pool: seeded.pool }, bob, seeded.projectId, seeded.documentId, {
      expectedVersion: 1,
      body: "# 需求\n\n第二版。\n",
      commandKey: "rev-2",
    });

    const history = await exportHistory({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId);
    const text = history.bytes.toString("utf8");

    expect(text.startsWith("# 排程需求说明\n")).toBe(true);
    expect(text).toContain("## r1");
    expect(text).toContain("## r2");
    expect(text.indexOf("## r1")).toBeLessThan(text.indexOf("## r2"));
    expect(text).toContain(seeded.detail.sha256);
    expect(history.revisions.map((entry) => entry.rev)).toEqual([1, 2]);
    expect(history.filename).toBe("排程需求说明-history.md");

    await seeded.pool.end();
  });

  it("marks a revision whose body no longer matches its digest", async () => {
    const seeded = await seed();
    // Simulate corruption directly: the append-only trigger blocks UPDATE, so
    // disable it for this one statement to prove the export notices.
    await seeded.pool.query("ALTER TABLE document_revisions DISABLE TRIGGER document_revisions_no_update");
    await seeded.pool.query("UPDATE document_revisions SET body = '被篡改' WHERE document_id = $1::uuid", [
      seeded.documentId,
    ]);

    const history = await exportHistory({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId);
    expect(history.bytes.toString("utf8")).toContain("正文与记录哈希不一致");
    expect(
      await expectApiError(
        exportRevision({ pool: seeded.pool }, alice, seeded.projectId, seeded.documentId, 1),
        "INTERNAL",
      ),
    ).toBeInstanceOf(ApiError);

    await seeded.pool.end();
  });

  it("hides the history of a document the caller cannot see", async () => {
    const seeded = await seed();
    const other = await createProject(erin, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: seeded.pool });

    await expectApiError(exportHistory({ pool: seeded.pool }, erin, other.id, seeded.documentId), "NOT_FOUND");
    // A viewer, on the other hand, may read the history of a project they are in.
    const history = await exportHistory({ pool: seeded.pool }, dave, seeded.projectId, seeded.documentId);
    expect(history.revisions.length).toBe(1);

    await seeded.pool.end();
  });

  it("hides post-approval drafts from a viewer but still exports the approved text", async () => {
    // 已批准文档之后又写了新草稿：viewer 只看得到 r1，写者看得到全部。
    const seeded = await seed();
    await approve(seeded, 1, "a");

    await saveRevision(
      { pool: seeded.pool },
      bob,
      seeded.projectId,
      seeded.documentId,
      { body: "# 需求\n\n第二版草稿。\n", expectedVersion: 1, commandKey: "k-draft2" },
    );

    const viewerView = await exportHistory({ pool: seeded.pool }, dave, seeded.projectId, seeded.documentId);
    expect(viewerView.revisions.map((r) => r.rev)).toEqual([1]);
    expect(viewerView.bytes.toString("utf8")).not.toContain("第二版草稿");

    const writerView = await exportHistory({ pool: seeded.pool }, bob, seeded.projectId, seeded.documentId);
    expect(writerView.revisions.map((r) => r.rev)).toEqual([1, 2]);

    await seeded.pool.end();
  });

  it("does not mark a structured revision as tampered with", async () => {
    // `document_revisions.sha256` 覆盖正文**与**结构化载荷。只对正文重算，
    // 会把每一版带 criteria / 实现卡的修订都标成「哈希不一致，勿引用」。
    const seeded = await seed();
    const history = await exportHistory({ pool: seeded.pool }, dave, seeded.projectId, seeded.documentId);
    expect(history.bytes.toString("utf8")).not.toContain("哈希不一致");
    await seeded.pool.end();
  });
});
