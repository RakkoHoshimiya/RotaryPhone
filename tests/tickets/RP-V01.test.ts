import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder } from "@rotaryphone/api/dispatch/enqueue";
import { CLAIM_EXECUTE_PERMISSION, claimRun } from "@rotaryphone/api/dispatch/claim";
import { confirmStart } from "@rotaryphone/api/dispatch/start-confirmation";
import { confirmStop } from "@rotaryphone/api/dispatch/stop-confirmation";
import {
  createLocalArtifactStore,
  ingestRunArtifact,
  type ArtifactKind,
} from "@rotaryphone/api/artifacts/ingest";
import { finalizeRun, type EvidenceItem, type FinalizeInput } from "@rotaryphone/api/reporting/finalize";
import {
  CANDIDATE_EVIDENCE_EVENT,
  CANDIDATE_EVIDENCE_SCHEMA,
  CANDIDATE_FAILURES,
  CANDIDATE_STATES,
  EVIDENCE_KINDS_NO_CODE,
  EVIDENCE_PERMISSION,
  EVIDENCE_READ_PERMISSION,
  MAX_EVIDENCE_NOTE_LENGTH,
  MAX_EVIDENCE_PAGE_SIZE,
  MAX_PATH_LIST,
  MAX_PATH_LENGTH,
  candidateFingerprint,
  describeEvidence,
  hasVerifiedCandidate,
  judgeEvidence,
  latestVerifiedCandidate,
  listCandidateEvidence,
  normaliseAllowedPaths,
  normalisePath,
  pathInScope,
  readCandidateEvidence,
  verifyCandidateEvidence,
  type CandidateEvidenceDeps,
  type CandidateEvidenceRecord,
  type CandidateRebuilder,
  type RebuildRequest,
  type RebuildResult,
} from "@rotaryphone/api/quality/candidate-evidence";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 校验结单候选的 Git 与制品证据。
 *
 * 三条单独验收各自对应一个数据库里看得见的差别：
 *
 *  1. **错 SHA、跨项目 bundle 及超范围路径不能为候选通过**——伪造的候选号
 *     在验证器那里重建不出来，别人的字节连当证据的资格都没有，越界路径整份
 *     拒收而不是剔掉；
 *  2. **明确无代码产物需有替代制品**——base 与 candidate 相同时没有理由拒绝，
 *     有理由但手上没有一份 report/test-output/log 也拒绝；
 *  3. **同一指纹只一条**——同样的输入问两次拿到同一条证据（回放），换 bundle
 *     或换路径清单得到不同指纹，旧的那条仍然可查。
 *
 * 另外把「API 不自己跑 Git」这条分层也钉住：没有装验证器时，需要重建的候选
 * 一律 `rebuild-unavailable`，绝不放行。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(join(MIGRATIONS_DIR, name), "utf8"),
    });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-V01 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;
const cleanup: Array<{ pool: Pool; root?: string }> = [];

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_v01_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

afterAll(async () => {
  for (const item of cleanup) {
    await item.pool.end();
    if (item.root !== undefined) await rm(item.root, { recursive: true, force: true });
  }
});

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };
const reviewer: Principal = { kind: "human", id: "reviewer@example.test" };

const SHA_HEAD = "c1".repeat(20);
const SHA_CANDIDATE = "c2".repeat(20);
const SHA_OTHER = "c3".repeat(20);
const ADMINS = [alice.id];
const T0 = new Date("2026-11-30T12:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

function instanceConfig(overrides: Partial<HarnessInstanceConfig> = {}): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 1,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    ...overrides,
  };
}

const READY_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  runId: string;
  workerId: string;
  fence: string;
  artifactRoot: string;
}

async function seed(label = "alpha"): Promise<Seeded> {
  const { pool } = await freshSchema();
  const artifactRoot = await mkdtemp(join(tmpdir(), "rp-v01-artifacts-"));
  const project = await createProject(
    alice,
    { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  cleanup.push({ pool, root: artifactRoot });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3), ($1,$5,'admin',$3)",
    [project.id, bob.id, alice.id, dave.id, reviewer.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  const design = await createWorkOrder({ pool }, alice, project.id, {
    type: "design",
    title: "设计单",
    goal: "给出设计",
    scope: "设计范围",
    deliverables: ["设计说明"],
    criteria: ["设计标准"],
    featureId: feature.id,
    commandKey: "wo-design",
  });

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

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "d".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-1",
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });
  await getPackage({ pool }, alice, project.id, pkg.id);

  const instance = await registerInstance({ pool, admins: ADMINS }, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig(),
    capabilities: READY_CAPABILITIES,
  });
  await recordHealth({ pool, admins: ADMINS }, instance.id, {
    status: "ready",
    probedAt: new Date("2026-11-30T10:00:00.000Z"),
  });

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  await registerBaseline({ pool ,
      services: [{ serviceId: coordinator.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, coordinator, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: new Date("2026-11-30T09:00:00.000Z"),
  });

  const beforePick = await readOrderRow(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: beforePick.version,
    commandKey: "pick-1",
  });

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  const proof = await leased({ pool, projectId: project.id });
  await confirmStart({ pool, now: () => at(1) }, runnerA, dispatched.runId, {
    workerId: proof.workerId,
    fence: proof.fence,
    nativeSessionId: "sess-0001",
    nativeTurnId: "turn-0001",
  });

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    runId: dispatched.runId,
    workerId: proof.workerId,
    fence: proof.fence,
    artifactRoot,
  };
}

interface OrderRowState {
  version: number;
  generation: number;
  state: string;
}

async function readOrderRow(pool: Pool, workOrderId: string): Promise<OrderRowState> {
  const rows = await pool.query<{ version: number; generation: number; state: string }>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return { version: row.version, generation: row.generation, state: row.state };
}

function grants(projectId: string, enabled = true): ServiceGrant[] {
  return [
    {
      serviceId: runnerA.id,
      projectId,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
      enabled,
    },
  ];
}

async function claim(seeded: { pool: Pool; projectId: string }) {
  return claimRun(
    { pool: seeded.pool, now: () => T0, services: grants(seeded.projectId) },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
}

async function leased(seeded: { pool: Pool; projectId: string }): Promise<{
  workerId: string;
  fence: string;
}> {
  const outcome = await claim(seeded);
  const row = outcome.claim;
  if (row === null) throw new Error(`claim missed: ${outcome.reason ?? "unknown"}`);
  return { workerId: row.workerId, fence: row.fence };
}

async function exited(seeded: Seeded, when: Date = at(20)): Promise<void> {
  await confirmStop({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    jobId: "job-0001",
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: seeded.workerId,
    fence: seeded.fence,
  });
}

function artifactDeps(seeded: Seeded, when: Date = at(15)): Parameters<typeof ingestRunArtifact>[0] {
  return {
    pool: seeded.pool,
    store: createLocalArtifactStore({ root: seeded.artifactRoot }),
    now: () => when,
  };
}

function bytes(text: string): AsyncIterable<Uint8Array> {
  const payload = new TextEncoder().encode(text);
  return {
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  };
}

async function sha256Hex(payload: Uint8Array): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(payload).digest("hex");
}

async function upload(
  seeded: Seeded,
  kind: ArtifactKind,
  text: string,
  filename = "payload.bin",
): Promise<EvidenceItem> {
  const payload = new TextEncoder().encode(text);
  const sha256 = await sha256Hex(payload);
  const outcome = await ingestRunArtifact(artifactDeps(seeded), runnerA, bytes(text), {
    runId: seeded.runId,
    sha256,
    byteSize: payload.byteLength,
    kind,
    filename,
    workerId: seeded.workerId,
    fence: seeded.fence,
  });
  return {
    artifactId: outcome.artifact.id,
    kind,
    sha256: outcome.artifact.sha256,
    byteSize: outcome.artifact.byteSize,
  };
}

function finalizeInput(overrides: Partial<FinalizeInput> = {}): FinalizeInput {
  return {
    workerId: "",
    fence: "",
    outcome: "completed",
    summary: "补齐了证据校验",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    evidence: [],
    claimedPaths: ["apps/api/src/quality/candidate-evidence.ts"],
    observedPaths: ["apps/api/src/quality/candidate-evidence.ts"],
    openIssues: [],
    missing: [],
    ...overrides,
  };
}

/**
 * 走完一次真实结单，返回它的 closureId。
 *
 * 顺序要卡住：制品必须在租约窗口内上传，退出证明必须在结单之前。
 */
async function closed(
  seeded: Seeded,
  overrides: Partial<FinalizeInput> = {},
  when: Date = at(80),
): Promise<string> {
  const bundle = await upload(seeded, "bundle", "bundle-bytes", "candidate.bundle");
  const report = await upload(seeded, "report", "report-bytes", "report.json");
  await exited(seeded);
  const outcome = await finalizeRun({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    ...finalizeInput({
      workerId: seeded.workerId,
      fence: seeded.fence,
      evidence: [bundle, report],
      ...overrides,
    }),
  });
  return outcome.report.id;
}

/** 没有代码改动的结单：base 与 candidate 相同，附一份报告。 */
async function closedWithoutCode(seeded: Seeded, report: boolean, when: Date = at(80)): Promise<string> {
  const bundle = await upload(seeded, "bundle", "bundle-bytes", "candidate.bundle");
  const reportItem = await upload(seeded, "report", "report-bytes", "report.json");
  await exited(seeded);
  const outcome = await finalizeRun({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    ...finalizeInput({
      workerId: seeded.workerId,
      fence: seeded.fence,
      baseSha: SHA_HEAD,
      candidateSha: SHA_HEAD,
      noCodeReason: "本单只产出设计文档",
      evidence: report ? [reportItem] : [bundle],
    }),
  });
  return outcome.report.id;
}

/** 一个永远说「重建成功」的验证器，用来隔离出「下游判断对不对」。 */
function goodRebuilder(overrides: Partial<RebuildResult> = {}): CandidateRebuilder & {
  requests: RebuildRequest[];
} {
  const requests: RebuildRequest[] = [];
  return {
    requests,
    async rebuild(request: RebuildRequest): Promise<RebuildResult> {
      requests.push(request);
      return {
        ok: true,
        detail: "重建成功",
        candidateSha: request.candidateSha,
        commitCount: 1,
        changeCount: 1,
        paths: ["apps/api/src/quality/candidate-evidence.ts"],
        ...overrides,
      };
    },
  };
}

function deps(
  pool: Pool,
  options: { when?: Date; rebuilder?: CandidateRebuilder } = {},
): CandidateEvidenceDeps {
  const when = options.when ?? at(120);
  return {
    pool,
    now: () => when,
    ...(options.rebuilder === undefined ? {} : { rebuilder: options.rebuilder }),
  };
}

async function verify(
  seeded: Seeded,
  closureId: string,
  options: {
    when?: Date;
    rebuilder?: CandidateRebuilder;
    who?: Principal;
    allowedPaths?: readonly string[];
    note?: string;
  } = {},
) {
  return verifyCandidateEvidence(
    deps(seeded.pool, { when: options.when, rebuilder: options.rebuilder }),
    options.who ?? reviewer,
    seeded.projectId,
    {
      closureId,
      ...(options.allowedPaths === undefined ? {} : { allowedPaths: options.allowedPaths }),
      ...(options.note === undefined ? {} : { note: options.note }),
    },
  );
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

function reasonOf(error: ApiError): unknown {
  return (error.details as { reason?: unknown } | null)?.reason;
}

async function evidenceRows(pool: Pool, workOrderId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM project_events WHERE type = $1 AND summary->>'workOrderId' = $2",
    [CANDIDATE_EVIDENCE_EVENT, workOrderId],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

// ---------------------------------------------------------------- 词汇表

describe("the vocabulary", () => {
  it("knows two states and no third", () => {
    expect([...CANDIDATE_STATES]).toEqual(["verified", "failed"]);
  });

  it("names every way evidence can be refused", () => {
    expect(new Set(CANDIDATE_FAILURES).size).toBe(CANDIDATE_FAILURES.length);
    expect(CANDIDATE_FAILURES).toContain("candidate-missing");
    expect(CANDIDATE_FAILURES).toContain("artifact-cross-project");
    expect(CANDIDATE_FAILURES).toContain("path-out-of-scope");
    expect(CANDIDATE_FAILURES).toContain("no-code-without-evidence");
    expect(CANDIDATE_FAILURES).toContain("rebuild-unavailable");
  });

  it("asks the same permission as signing an acceptance", () => {
    expect(EVIDENCE_PERMISSION).toBe("acceptance.sign");
    expect(EVIDENCE_READ_PERMISSION).toBe("workOrder.read");
  });

  it("keeps the evidence event on the dotted timeline namespace", () => {
    expect(CANDIDATE_EVIDENCE_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("counts report, test-output and log as supporting evidence for a no-code closure", () => {
    expect([...EVIDENCE_KINDS_NO_CODE]).toEqual(["report", "test-output", "log"]);
    expect((EVIDENCE_KINDS_NO_CODE as readonly string[]).includes("bundle")).toBe(false);
  });

  it("pins the schema version so old rows keep their meaning", () => {
    expect(CANDIDATE_EVIDENCE_SCHEMA).toBe(1);
    expect(MAX_EVIDENCE_NOTE_LENGTH).toBeLessThanOrEqual(500);
    expect(MAX_EVIDENCE_PAGE_SIZE).toBeLessThanOrEqual(100);
    expect(MAX_PATH_LIST).toBe(500);
    expect(MAX_PATH_LENGTH).toBe(400);
  });
});

// ---------------------------------------------------------------- 路径

describe("paths are checked before anything is rebuilt", () => {
  it("strips a leading ./ and a trailing slash", () => {
    expect(normalisePath("./apps/api/x.ts")).toBe("apps/api/x.ts");
    expect(normalisePath("apps/api/")).toBe("apps/api");
    expect(normalisePath("apps\\api\\x.ts")).toBe("apps/api/x.ts");
  });

  it("refuses a path that climbs out", () => {
    expect(() => normalisePath("../etc/passwd")).toThrow(ApiError);
    expect(() => normalisePath("apps/../../etc/passwd")).toThrow(ApiError);
  });

  it("refuses an absolute path or a home path", () => {
    expect(() => normalisePath("/etc/passwd")).toThrow(ApiError);
    expect(() => normalisePath("~/secrets")).toThrow(ApiError);
    expect(() => normalisePath("C:/Windows")).toThrow(ApiError);
  });

  it("refuses an empty path and one with an empty segment", () => {
    expect(() => normalisePath("")).toThrow(ApiError);
    expect(() => normalisePath("apps//api")).toThrow(ApiError);
  });

  it("matches a prefix only on a path boundary", () => {
    expect(pathInScope("apps/api/x.ts", ["apps/api"])).toBe(true);
    expect(pathInScope("apps/apix/x.ts", ["apps/api"])).toBe(false);
    expect(pathInScope("apps/api/x.ts", [])).toBe(true);
    expect(pathInScope("anything", [""])).toBe(true);
  });

  it("normalises the allowed list and drops duplicates", () => {
    expect(normaliseAllowedPaths(["apps/api/", "./apps/api", "infra"])).toEqual([
      "apps/api",
      "infra",
    ]);
    expect(normaliseAllowedPaths(undefined)).toEqual([]);
    expect(() => normaliseAllowedPaths("apps/api" as never)).toThrow(ApiError);
  });
});

// ---------------------------------------------------------------- 判断

describe("the judgement separates 'it makes sense' from 'it checks out'", () => {
  const base = {
    closureState: "review",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    noCodeReason: null as string | null,
    evidenceKinds: ["bundle", "report"],
    hasRebuilder: true,
    rebuild: { ok: true, detail: "ok", candidateSha: SHA_CANDIDATE } as RebuildResult | null,
  };

  it("passes when the rebuild matches", () => {
    expect(judgeEvidence(base)).toEqual({ state: "verified", refusal: null, detail: null });
  });

  it("refuses a closure that is not in review", () => {
    const verdict = judgeEvidence({ ...base, closureState: "diagnostic" });
    expect(verdict.state).toBe("failed");
    expect(verdict.refusal).toBe("closure-not-reviewable");
  });

  it("refuses a claimed candidate with no sha", () => {
    const verdict = judgeEvidence({ ...base, candidateSha: null });
    expect(verdict.refusal).toBe("candidate-missing");
  });

  it("refuses to guess when no rebuilder is installed", () => {
    const verdict = judgeEvidence({ ...base, hasRebuilder: false });
    expect(verdict.refusal).toBe("rebuild-unavailable");
  });

  it("refuses when the rebuild produced a different commit", () => {
    const verdict = judgeEvidence({
      ...base,
      rebuild: { ok: true, detail: "ok", candidateSha: SHA_OTHER },
    });
    expect(verdict.refusal).toBe("rebuild-mismatch");
  });

  it("refuses a no-code closure with no reason", () => {
    const verdict = judgeEvidence({ ...base, candidateSha: SHA_HEAD, noCodeReason: null });
    expect(verdict.refusal).toBe("no-code-without-evidence");
  });

  it("refuses a no-code closure whose only evidence is a bundle", () => {
    const verdict = judgeEvidence({
      ...base,
      candidateSha: SHA_HEAD,
      noCodeReason: "只产出设计",
      evidenceKinds: ["bundle"],
    });
    expect(verdict.refusal).toBe("no-code-without-evidence");
  });

  it("accepts a no-code closure with a report and a reason", () => {
    const verdict = judgeEvidence({
      ...base,
      candidateSha: SHA_HEAD,
      noCodeReason: "只产出设计",
      evidenceKinds: ["report"],
    });
    expect(verdict.state).toBe("verified");
  });
});

// ---------------------------------------------------------------- 指纹

describe("the fingerprint covers what was seen, not who asked", () => {
  const base = {
    projectId: "p",
    workOrderId: "w",
    closureId: "c",
    runId: "r",
    attempt: 1,
    state: "verified" as const,
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    packageRevision: 1,
    bundleArtifactId: "b",
    bundleSha256: "a".repeat(64),
    paths: ["apps/api/a.ts"],
    evidenceSha256: "e".repeat(64),
    refusal: null,
  };

  it("is stable for the same sighting", () => {
    expect(candidateFingerprint(base)).toBe(candidateFingerprint({ ...base }));
  });

  it("ignores the order of the paths", () => {
    const a = candidateFingerprint({ ...base, paths: ["apps/api/a.ts", "apps/api/b.ts"] });
    const b = candidateFingerprint({ ...base, paths: ["apps/api/b.ts", "apps/api/a.ts"] });
    expect(a).toBe(b);
  });

  it("changes when the bundle changes", () => {
    expect(candidateFingerprint({ ...base, bundleSha256: "f".repeat(64) })).not.toBe(
      candidateFingerprint(base),
    );
  });

  it("changes when the path list changes", () => {
    expect(candidateFingerprint({ ...base, paths: ["apps/api/a.ts", "infra/x.sql"] })).not.toBe(
      candidateFingerprint(base),
    );
  });

  it("separates a pass from a refusal on the same input", () => {
    expect(candidateFingerprint({ ...base, state: "failed", refusal: "rebuild-mismatch" })).not.toBe(
      candidateFingerprint(base),
    );
  });
});

// ---------------------------------------------------------------- 校验主流程

describe("verifying a candidate", () => {
  it("registers one immutable record for a good candidate", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const rebuilder = goodRebuilder();
    const outcome = await verify(seeded, closureId, { rebuilder });

    expect(outcome.status).toBe(201);
    expect(outcome.replayed).toBe(false);
    expect(outcome.evidence.state).toBe("verified");
    expect(outcome.evidence.refusal).toBeNull();
    expect(outcome.evidence.candidateSha).toBe(SHA_CANDIDATE);
    expect(outcome.evidence.baseSha).toBe(SHA_HEAD);
    expect(outcome.evidence.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.evidence.verifierId).toBe(`human:${reviewer.id}`);
    expect(rebuilder.requests).toHaveLength(1);
    expect(rebuilder.requests[0]?.candidateSha).toBe(SHA_CANDIDATE);
    expect(await evidenceRows(seeded.pool, seeded.design.id)).toBe(1);
  });

  it("replays the same fingerprint instead of writing a second row", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const first = await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    const second = await verify(seeded, closureId, { rebuilder: goodRebuilder() });

    expect(second.status).toBe(200);
    expect(second.replayed).toBe(true);
    expect(second.evidence.fingerprint).toBe(first.evidence.fingerprint);
    expect(await evidenceRows(seeded.pool, seeded.design.id)).toBe(1);
  });

  it("records a refusal with its reason instead of throwing it away", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const outcome = await verify(seeded, closureId, {
      rebuilder: goodRebuilder({ ok: false, detail: "bundle 打不开" }),
    });

    expect(outcome.evidence.state).toBe("failed");
    expect(outcome.evidence.refusal).toBe("rebuild-refused");
    expect(outcome.evidence.detail).toContain("bundle 打不开");
    expect(describeEvidence(outcome.evidence)).toContain("未通过");
  });

  it("keeps the old record when a second attempt sees different bytes", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const first = await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    const second = await verify(seeded, closureId, {
      rebuilder: goodRebuilder({ ok: true, detail: "ok", candidateSha: SHA_OTHER }),
    });

    expect(second.evidence.state).toBe("failed");
    expect(second.evidence.fingerprint).not.toBe(first.evidence.fingerprint);
    expect(await evidenceRows(seeded.pool, seeded.design.id)).toBe(2);

    const latest = await readCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, closureId);
    expect(latest?.refusal).toBe("rebuild-mismatch");
  });
});

// ---------------------------------------------------------------- 拒绝

describe("what cannot become evidence", () => {
  it("refuses a service identity", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const error = await expectApiError(
      verify(seeded, closureId, { who: { kind: "runner", id: "robot@example.test" }, rebuilder: goodRebuilder() }),
      "FORBIDDEN",
    );
    expect(reasonOf(error)).toBe("not-a-person");
  });

  it("refuses someone without the acceptance permission", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    await expectApiError(
      verify(seeded, closureId, { who: bob, rebuilder: goodRebuilder() }),
      "FORBIDDEN",
    );
  });

  it("refuses a reader of another project", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const other = await createProject(
      dave,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    await expectApiError(
      verifyCandidateEvidence(
        deps(seeded.pool, { rebuilder: goodRebuilder() }),
        dave,
        other.id,
        { closureId },
      ),
      "NOT_FOUND",
    );
  });

  it("refuses a closure from a different project by pretending it does not exist", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const other = await createProject(
      alice,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    await expectApiError(
      verifyCandidateEvidence(
        deps(seeded.pool, { rebuilder: goodRebuilder() }),
        alice,
        other.id,
        { closureId },
      ),
      "NOT_FOUND",
    );
  });

  it("refuses a candidate sha that has no bundle", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    // R05 在结单时就拦了「有候选却没 bundle」，所以这里直接把那一列抹掉，
    // 模拟一份更早的结单或别的写入路径留下的记录。
    await seeded.pool.query("UPDATE closure_reports SET bundle_artifact_id = NULL WHERE id = $1", [
      closureId,
    ]);
    const error = await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder() }),
      "CONFLICT",
    );
    expect(reasonOf(error)).toBe("bundle-missing");
  });

  it("refuses an artifact belonging to another project", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    // 另一个项目里有一份真实存在的制品；把结单的 bundle 指针挪过去，
    // 模拟「串了别人的字节」。制品行本身搬不动（复合外键钉着工单与运行）。
    const beta = await createProject(
      alice,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    const betaFeature = await createFeature({ pool: seeded.pool }, alice, beta.id, {
      title: "功能 B",
      ownerId: alice.id,
      summary: "",
    });
    const betaOrder = await createWorkOrder({ pool: seeded.pool }, alice, beta.id, {
      type: "design",
      title: "别人的单",
      goal: "无关",
      scope: "无关",
      deliverables: ["说明"],
      criteria: ["标准"],
      featureId: betaFeature.id,
      commandKey: "wo-beta",
    });
    const foreignArtifactId = "00000000-0000-4000-8000-00000000beef";
    await seeded.pool.query(
      `INSERT INTO artifacts
         (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
          filename, byte_size, sha256, storage_key, state, ready_at)
       VALUES ($1,$2,NULL,$3,$4,$4,'human','bundle','candidate.bundle',11,$5,$6,'ready',now())`,
      [foreignArtifactId, beta.id, betaOrder.id, alice.id, "b".repeat(64), "beta/bundle"],
    );
    await seeded.pool.query("UPDATE closure_reports SET bundle_artifact_id = $2 WHERE id = $1", [
      closureId,
      foreignArtifactId,
    ]);
    const error = await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder() }),
      "FORBIDDEN",
    );
    expect(reasonOf(error)).toBe("artifact-cross-project");
  });

  it("refuses an artifact that is not ready", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const bundleId = await seeded.pool.query<{ bundle_artifact_id: string }>(
      "SELECT bundle_artifact_id FROM closure_reports WHERE id = $1",
      [closureId],
    );
    // failed 必须带失败原因，所以这里用 pending：还在收的字节同样不能被引用。
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'pending', ready_at = NULL WHERE id = $1",
      [bundleId.rows[0]?.bundle_artifact_id],
    );
    const error = await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder() }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-not-usable");
    expect((error.details as { state?: string }).state).toBe("pending");
  });

  it("refuses a declared hash that disagrees with the stored one", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    // 改结单里记下的那份摘要，制造「声明与库里的字节不一致」。
    const rows = await seeded.pool.query<{ evidence: unknown }>(
      "SELECT evidence FROM closure_reports WHERE id = $1",
      [closureId],
    );
    const evidence = rows.rows[0]?.evidence as Array<Record<string, unknown>>;
    const tampered = evidence.map((item, index) =>
      index === 0 ? { ...item, sha256: "0".repeat(64) } : item,
    );
    await seeded.pool.query("UPDATE closure_reports SET evidence = $2::jsonb WHERE id = $1", [
      closureId,
      JSON.stringify(tampered),
    ]);
    const error = await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder() }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-hash-mismatch");
  });

  it("refuses a claim that reaches outside the allowed paths", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    // R05 在结单时就会归一路径，所以直接改那一列，模拟更早写入的记录。
    await seeded.pool.query(
      "UPDATE closure_reports SET observed_paths = $2::jsonb WHERE id = $1",
      [closureId, JSON.stringify(["../../etc/passwd"])],
    );
    const error = await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder(), allowedPaths: ["apps/api"] }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("path-out-of-scope");
  });

  it("refuses a rebuild that touched something out of scope", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const error = await expectApiError(
      verify(seeded, closureId, {
        allowedPaths: ["apps/api"],
        rebuilder: goodRebuilder({ paths: ["infra/migrations/999-evil.sql"] }),
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("path-out-of-scope");
    expect((error.details as { paths?: string[] }).paths).toEqual([
      "infra/migrations/999-evil.sql",
    ]);
  });

  it("refuses to pretend it can rebuild when no verifier is installed", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const outcome = await verify(seeded, closureId);
    expect(outcome.evidence.state).toBe("failed");
    expect(outcome.evidence.refusal).toBe("rebuild-unavailable");
  });
});

// ---------------------------------------------------------------- 无代码改动

describe("a closure with no code change", () => {
  it("passes when it gives a reason and ships a report", async () => {
    const seeded = await seed();
    const closureId = await closedWithoutCode(seeded, true);
    const outcome = await verify(seeded, closureId);

    expect(outcome.evidence.state).toBe("verified");
    expect(outcome.evidence.candidateSha).toBe(SHA_HEAD);
    expect(outcome.evidence.rebuildCommitCount).toBeNull();
  });

  it("records a failure when the only evidence is a bundle", async () => {
    const seeded = await seed();
    const closureId = await closedWithoutCode(seeded, false);
    const outcome = await verify(seeded, closureId);

    expect(outcome.evidence.state).toBe("failed");
    expect(outcome.evidence.refusal).toBe("no-code-without-evidence");
  });

  it("does not need a rebuilder at all", async () => {
    const seeded = await seed();
    const closureId = await closedWithoutCode(seeded, true);
    const rebuilder = goodRebuilder();
    await verify(seeded, closureId, { rebuilder });
    expect(rebuilder.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- 读路径

describe("reading the evidence back", () => {
  it("lists a work order's evidence newest first", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    await verify(seeded, closureId, { rebuilder: goodRebuilder({ ok: true, candidateSha: SHA_OTHER }) });

    const page = await listCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, seeded.design.id);
    expect(page.workOrderId).toBe(seeded.design.id);
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]?.refusal).toBe("rebuild-mismatch");
    expect(page.entries[1]?.state).toBe("verified");
  });

  it("answers whether a work order has a verified candidate", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    expect(await hasVerifiedCandidate(seeded.pool, seeded.design.id)).toBe(false);
    await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    expect(await hasVerifiedCandidate(seeded.pool, seeded.design.id)).toBe(true);
  });

  it("returns null before anything has been verified", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    expect(await readCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, closureId)).toBeNull();
    expect(await latestVerifiedCandidate(seeded.pool, seeded.projectId, seeded.design.id)).toBeNull();
  });

  it("refuses a reader from another project", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const other = await createProject(
      alice,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    await expectApiError(
      listCandidateEvidence(deps(seeded.pool), dave, other.id, seeded.design.id),
      "NOT_FOUND",
    );
  });

  it("clamps the page size instead of trusting the caller", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    const page = await listCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, seeded.design.id, {
      limit: MAX_EVIDENCE_PAGE_SIZE + 100,
    });
    expect(page.entries.length).toBeLessThanOrEqual(MAX_EVIDENCE_PAGE_SIZE);
    await expectApiError(
      listCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, seeded.design.id, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });

  it("keeps the note out of the fingerprint", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    const first = await verify(seeded, closureId, { rebuilder: goodRebuilder(), note: "第一次" });
    const second = await verify(seeded, closureId, { rebuilder: goodRebuilder(), note: "换个说法" });
    expect(second.evidence.fingerprint).toBe(first.evidence.fingerprint);
    expect(second.replayed).toBe(true);
  });
});

// ---------------------------------------------------------------- 输入校验

describe("input that cannot be trusted", () => {
  it("refuses a non-uuid closure id", async () => {
    const seeded = await seed();
    await expectApiError(
      verifyCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, {
        closureId: "not-a-uuid",
      }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses a note that is too long", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    await expectApiError(
      verify(seeded, closureId, { rebuilder: goodRebuilder(), note: "x".repeat(MAX_EVIDENCE_NOTE_LENGTH + 1) }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses an unknown closure with a 404", async () => {
    const seeded = await seed();
    await expectApiError(
      verifyCandidateEvidence(deps(seeded.pool), reviewer, seeded.projectId, {
        closureId: "00000000-0000-4000-8000-000000000000",
      }),
      "NOT_FOUND",
    );
  });
});

// ---------------------------------------------------------------- 数据库

describe("the database refuses what the module forgot", () => {
  it("has no update path for a registered evidence row", async () => {
    // 证据是时间线事件：project_events 只有 INSERT。
    // 限定 current_schema()：information_schema 是全库视图，留着几千个历史 schema 时
    // 光扫一遍就要几秒，会把这条本该 20ms 的断言拖过超时。
    const columns = await (await seed()).pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'project_events'`,
    );
    const names = columns.rows.map((row) => row.column_name);
    expect(names).toContain("seq");
    expect(names).not.toContain("updated_at");
  });

  it("keeps the closure a reviewed one before evidence may be registered", async () => {
    const seeded = await seed();
    const closureId = await closed(seeded);
    await seeded.pool.query("UPDATE closure_reports SET state = 'diagnostic' WHERE id = $1", [closureId]);
    const outcome = await verify(seeded, closureId, { rebuilder: goodRebuilder() });
    expect(outcome.evidence.state).toBe("failed");
    expect(outcome.evidence.refusal).toBe("closure-not-reviewable");
  });
});
