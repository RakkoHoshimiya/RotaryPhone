/**
 * FEAT-042 浏览器验收主流程 —— 真数据库、真 API、真浏览器。
 *
 * 这一份要证明的不是「每个函数都跑过一遍」，而是**一条业务链在浏览器里也是
 * 同一条链**：需求评审 → 四类工单 → 派工与定时回报 → 独立测试 → 指定 SHA
 * 签署 → 导出。每一步都记下 ID、角色与证据，最后落成
 * `docs/verification/feat-042.md`。
 *
 * 三个只有连起来才看得见的关系：
 *
 *   1. **未验证的候选签不出「通过」**。同一份验收草稿在测试记录到达之前，
 *      必选标准都是 `unverified`，浏览器上的「通过」是灰的；测试记录到达之后
 *      重新出一版草稿，同样的按钮才可用。
 *   2. **进度回写有归属**。运行跨过一个五分钟周期，两条报告（`@p0`、`@p1`）
 *      都指回这条 run，指针不会漂到别的运行上。
 *   3. **同一份候选走完三张单**。开发单证明候选可还原、测试单证明候选通过
 *      必选断言、验收单证明有人为这个 SHA 签字——三张单引的是同一个 40 位 SHA。
 *
 * 用 `node --test` 跑（`vitest.config.ts` 的 include 只收 `tests/**\/*.test.ts(x)`，
 * 收不到 `.spec.ts`——这是有意的：本文件要真起浏览器，不该混进默认批）：
 *
 *   node --test tests/e2e/feat-042.spec.ts
 *
 * 前置条件缺失时整组跳过而不是失败，跳过理由写在测试名里：这台机器能测什么，
 * `node --test` 的输出本身就是报告。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createHmac, randomUUID } from "node:crypto";

import { createPool } from "../../apps/api/src/db/pool.ts";
import { migrate, readMigrations } from "../../apps/api/src/db/migrate.ts";
import { buildProductionApi, type ApiSettings, type ProductionApi } from "../../apps/api/src/main.ts";
import { ApiError } from "../../apps/api/src/http/errors.ts";
import type { Principal } from "../../apps/api/src/auth/principal.ts";
import type { IdentityConfig } from "../../apps/api/src/auth/principal.ts";
import { createProject } from "../../apps/api/src/projects/create.ts";
import { createFeature } from "../../apps/api/src/features/mutations.ts";
import { createWorkOrder, type WorkOrder } from "../../apps/api/src/work-orders/draft.ts";
import { createDocument } from "../../apps/api/src/documents/revision.ts";
import { reviewRevision } from "../../apps/api/src/documents/review.ts";
import { exportRevision } from "../../apps/api/src/documents/export.ts";
import { createPackage } from "../../apps/api/src/packages/draft.ts";
import { publishPackage, setVerificationProfile } from "../../apps/api/src/packages/publish.ts";
import { registerRepository } from "../../apps/api/src/repos/registry.ts";
import { registerBaseline } from "../../apps/api/src/repos/baseline.ts";
import { recordHealth, registerInstance, type HarnessInstanceConfig } from "../../apps/api/src/harness/instances.ts";
import { selectHarness } from "../../apps/api/src/work-orders/select-harness.ts";
import { dispatchWorkOrder } from "../../apps/api/src/dispatch/enqueue.ts";
import { claimRun } from "../../apps/api/src/dispatch/claim.ts";
import { confirmStart } from "../../apps/api/src/dispatch/start-confirmation.ts";
import { confirmStop } from "../../apps/api/src/dispatch/stop-confirmation.ts";
import { heartbeat } from "../../apps/api/src/dispatch/lease.ts";
import { createLocalArtifactStore, ingestRunArtifact, type ArtifactKind } from "../../apps/api/src/artifacts/ingest.ts";
import { finalizeRun, type ClosureReport, type EvidenceItem, type FinalizeInput } from "../../apps/api/src/reporting/finalize.ts";
import { recordProgress, readProgressHistory } from "../../apps/api/src/reporting/progress-receive.ts";
import { startHumanWorkOrder } from "../../apps/api/src/work-orders/human-start.ts";
import { recordHumanProgress } from "../../apps/api/src/work-orders/human-progress.ts";
import { submitHumanWork } from "../../apps/api/src/work-orders/human-submit.ts";
import { attachHumanArtifact } from "../../apps/api/src/work-orders/human-artifact.ts";
import {
  verifyCandidateEvidence,
  type CandidateRebuilder,
  type RebuildRequest,
  type RebuildResult,
} from "../../apps/api/src/quality/candidate-evidence.ts";
import { recordValidation, type RecordValidationInput } from "../../apps/api/src/quality/validation-receive.ts";
import {
  reviewWorkOrder,
  type SignatureFact,
  type SignatureLookup,
} from "../../apps/api/src/quality/review-order.ts";
import { draftAcceptance } from "../../apps/api/src/quality/acceptance-draft.ts";
import { signAcceptance } from "../../apps/api/src/quality/acceptance-sign.ts";
import { requestIntegration } from "../../apps/api/src/quality/integration-commands.ts";
import { capabilities } from "../../packages/contracts/src/index.ts";

/* ------------------------------------------------------------------ */
/* 环境探测                                                            */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = new URL("../../infra/migrations/", import.meta.url).pathname.replace(/\/$/, "");
/**
 * 前端构建产物落在一个临时目录，不写 `apps/web/dist`。
 *
 * 理由不是洁癖：`tests/tickets/RP-I00.test.ts` 有一条守则「仓库里不留 dist」，
 * 而它在跑整批测试时先于本文件执行。把产物写进仓库会让那条守则红，
 * 而它红得有道理——构建产物不该被当成源码的一部分提交。
 * 所以这里构建到 `mkdtemp()`，退出时删掉。
 */
const WEB_DIST = mkdtempSync(join(tmpdir(), "rp-i13-web-"));
process.on("exit", () => {
  rmSync(WEB_DIST, { recursive: true, force: true });
});

function which(binary: string): string | null {
  try {
    return execFileSync("sh", ["-c", `command -v ${binary}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** Playwright 装的 chromium 是这台机器上最可能有的一份；找不到就跳过。 */
function findChromium(): string | null {
  const candidates = [
    process.env.ROTARYPHONE_CHROMIUM,
    `${process.env.HOME ?? "/root"}/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    which("chromium"),
    which("google-chrome"),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate === "") continue;
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // 试下一个：候选清单本来就是「谁在就算谁」。
    }
  }
  return null;
}

const admin = createPool();
let postgresUp = false;
try {
  await admin.query("SELECT 1");
  postgresUp = true;
} catch {
  postgresUp = false;
}
await admin.end().catch(() => undefined);

const CHROME = findChromium();

const WEB_VITE = join(new URL("../../apps/web/", import.meta.url).pathname, "node_modules/.bin/vite");

/**
 * 页面必须是**当前源码**构建出来的那一份。
 *
 * 改了 `src/` 却跑旧的 bundle，浏览器证明的是一个已经不存在的页面，而测试
 * 会拿着通过的绿灯为它背书。产物目录是每次运行新建的临时目录（见 `WEB_DIST`），
 * 所以这里无条件构建一遍——目录里不可能有旧产物，也就没有「比对时间戳」这回事。
 * 构建不出来就让浏览器流程跳过，而不是拿别的产物凑数。
 */
function buildWeb(): { ok: boolean; detail: string } {
  try {
    execFileSync(WEB_VITE, ["build", "--logLevel", "warn", "--outDir", WEB_DIST, "--emptyOutDir"], {
      cwd: new URL("../../apps/web/", import.meta.url).pathname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    return { ok: true, detail: "vite build 完成" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

const built = buildWeb();
const distReady = built.ok;
const distDetail = built.ok ? "vite build 完成" : built.detail;

const DB_SKIP: string | null = postgresUp
  ? null
  : `需要一个可用的 PostgreSQL（${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}）`;
const BROWSER_SKIP: string | null =
  DB_SKIP !== null
    ? DB_SKIP
    : CHROME === null
      ? "需要一个可用的 chromium（浏览器流程无法只靠 loader 单测证明）"
      : !distReady
        ? `需要先构建前端：cd apps/web && ./node_modules/.bin/vite build（${distDetail || "dist 不可用"}）`
        : null;

/* ------------------------------------------------------------------ */
/* 身份与常量                                                          */
/* ------------------------------------------------------------------ */

const HUMAN_SECRET = "feat-042-human-secret-at-least-32-bytes-long";
const ISSUER = "https://idp.test";
const AUDIENCE = "rotaryphone";
const KID = "k1";

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };

const ADMINS = [alice.id];
const SHA_HEAD = "c1".repeat(20);
const SHA_CANDIDATE = "c2".repeat(20);
const T0 = new Date("2026-11-30T12:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const iso = (seconds: number): string => at(seconds).toISOString();

/** 五分钟一次的定时回报：两条报告的槽键。 */
const REPORT_INTERVAL_MS = 300_000;
const slotKey = (runId: string, index: number): string => `${runId}@p${index}`;

const AC_ONE = "AC-042-01";
const AC_TWO = "AC-042-02";
const OBSERVED_PATH = "apps/api/src/quality/review-order.ts";

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 给浏览器后面那台 API 用的真人令牌。 */
function humanToken(subject: string, issuedAt: Date = T0): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: KID }));
  const payload = b64url(
    JSON.stringify({
      sub: subject,
      iss: ISSUER,
      aud: AUDIENCE,
      exp: Math.floor(issuedAt.getTime() / 1000) + 3600,
    }),
  );
  const signature = createHmac("sha256", HUMAN_SECRET).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(signature)}`;
}

/**
 * API 与测试共用一个 schema：`buildProductionApi` 只认连接串，所以把
 * `search_path` 拼进 URL。少了这一步 API 会连到 `public`，页面看到的是一台
 * 空库，而测试断言的是另一台。
 */
function schemaUrl(schema: string): string {
  const base =
    process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone";
  return `${base}?options=${encodeURIComponent(`-c search_path=${schema},public`)}`;
}

function identityConfig(): IdentityConfig {
  return {
    humans: {
      issuer: ISSUER,
      audience: AUDIENCE,
      keys: { [KID]: { alg: "HS256", key: HUMAN_SECRET } },
    },
    services: {},
    now: () => T0,
  };
}

/* ------------------------------------------------------------------ */
/* 数据库脚手架                                                        */
/* ------------------------------------------------------------------ */

const adminPool = createPool();
let schemaCounter = 0;

interface World {
  pool: Awaited<ReturnType<typeof createPool>>;
  schema: string;
  projectId: string;
  featureId: string;
  artifactRoot: string;
  featureKey: string;
}

async function freshSchema(): Promise<{ pool: World["pool"]; schema: string }> {
  const schema = `rp_i13_${process.pid}_${schemaCounter++}`;
  await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 6 });
  await migrate(pool, await readMigrations(MIGRATIONS_DIR));
  return { pool, schema };
}

test.after(async () => {
  await adminPool.end().catch(() => undefined);
});

function instanceConfig(): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 2,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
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

const PROFILE = {
  profileRev: 1,
  imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
  suiteRef: "suites/acceptance",
  suiteDigest: "d".repeat(64),
  trustedEntry: "run-suite.sh",
  requiredAssertions: [AC_ONE, AC_TWO],
  auxiliaryCommands: [],
};

/* ------------------------------------------------------------------ */
/* 业务链：需求评审 → 四类工单 → 发布                                  */
/* ------------------------------------------------------------------ */

interface Seeded extends World {
  design: WorkOrder;
  development: WorkOrder;
  testing: WorkOrder;
  acceptance: WorkOrder;
  instanceName: string;
  repositoryName: string;
  repositoryId: string;
  requirement: { documentId: string; rev: number };
}

/**
 * 从空库造出 FEAT-042 的完整前置。
 *
 * 需求与实施方案**都要批准**：验收草稿要同时引用两份（`approveRef` 各取一份），
 * 交付包发布也要求两份都在。任何一份缺失都会让后面三步全部 DEPENDENCY_NOT_READY。
 */
async function seed(): Promise<Seeded> {
  const { pool, schema } = await freshSchema();
  const artifactRoot = await mkdtemp(join(tmpdir(), "rp-i13-artifacts-"));

  const project = await createProject(alice, { slug: "feat042", name: "RotaryPhone", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3)",
    [project.id, bob.id, alice.id],
  );

  const feature = await createFeature({ pool }, alice, project.id, {
    title: "FEAT-042 语音留言转写",
    ownerId: alice.id,
    summary: "把留言音频转成可检索的文本。",
  });

  const criteria = [
    { stableId: AC_ONE, description: "五分钟周期内至少收到两条进度报告", required: true },
    { stableId: AC_TWO, description: "候选提交在受信环境可重建并通过验收套件", required: true },
  ];

  const requirement = await createDocument({ pool }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "FEAT-042 需求",
    body: "# FEAT-042 需求\n\n留言音频转写为文本。\n",
    structured: { criteria },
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

  const plan = await createDocument({ pool }, bob, project.id, {
    scope: "feature",
    kind: "plan",
    featureId: feature.id,
    title: "FEAT-042 实施方案",
    body: "# FEAT-042 实施方案\n\n分三步：转写、索引、检索。\n",
    commandKey: "doc-plan",
  });
  await reviewRevision({ pool }, bob, project.id, plan.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-plan",
  });
  await reviewRevision({ pool }, alice, project.id, plan.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-plan",
  });

  await setVerificationProfile({ pool }, alice, project.id, PROFILE);

  const deliverables = ["交付说明", `${AC_ONE} 通过`, `${AC_TWO} 通过`];
  const orderCriteria = [AC_ONE, AC_TWO];
  const makeOrder = (type: WorkOrder["type"], title: string, key: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title,
      goal: `完成 FEAT-042 ${type} 阶段`,
      scope: `${type} 的范围`,
      deliverables,
      criteria: orderCriteria,
      featureId: feature.id,
      commandKey: key,
    });

  const design = await makeOrder("design", "FEAT-042 设计", "wo-design");
  const development = await makeOrder("development", "FEAT-042 开发", "wo-development");
  const testing = await makeOrder("test", "FEAT-042 测试", "wo-test");
  const acceptance = await makeOrder("acceptance", "FEAT-042 验收", "wo-acceptance");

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
  await registerBaseline({ pool }, coordinator, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: new Date("2026-11-30T09:00:00.000Z"),
  });

  return {
    pool,
    schema,
    projectId: project.id,
    featureId: feature.id,
    featureKey: feature.key,
    artifactRoot,
    design,
    development,
    testing,
    acceptance,
    instanceName: "codex-primary",
    repositoryName: "rotaryphone",
    repositoryId: repository.id,
    requirement: { documentId: requirement.id, rev: 1 },
  };
}

async function readOrderRow(pool: World["pool"], workOrderId: string): Promise<{ version: number; generation: number; state: string }> {
  const rows = await pool.query<{ version: number; generation: number; state: string }>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return row;
}

/** 打包发布 → 选实例 → 派工 → 领取 → 报开工。 */
async function runOrder(world: Seeded, target: WorkOrder, kind: "planning" | "delivery", workerId = "worker-1"): Promise<Running> {
  const pkg = await createPackage({ pool: world.pool }, alice, world.projectId, {
    featureId: world.featureId,
    kind,
    workOrderIds: [target.id],
    commandKey: `pkg-${kind}-${target.id.slice(0, 8)}`,
  });
  await publishPackage({ pool: world.pool }, alice, world.projectId, pkg.id, {
    commandKey: `pub-${target.id.slice(0, 8)}`,
  });

  const before = await readOrderRow(world.pool, target.id);
  const instances = await world.pool.query<{ id: string }>("SELECT id FROM harness_instances WHERE kind = 'codex' LIMIT 1");
  const instanceId = instances.rows[0]?.id;
  if (instanceId === undefined) throw new Error("no harness instance");
  await selectHarness({ pool: world.pool, admins: ADMINS }, alice, world.projectId, target.id, {
    instanceId,
    expectedVersion: before.version,
    commandKey: `pick-${target.id.slice(0, 8)}`,
  });

  const after = await readOrderRow(world.pool, target.id);
  const dispatched = await dispatchWorkOrder({ pool: world.pool }, alice, world.projectId, target.id, {
    expectedVersion: after.version,
    generation: after.generation,
    commandKey: `dispatch-${target.id.slice(0, 8)}`,
  });

  const leased = await claimRun(
    { pool: world.pool, now: () => T0 },
    runnerA,
    { instances: [world.instanceName], workerId },
  );
  if (leased.claim === null) throw new Error(`claim missed: ${leased.reason ?? "unknown"}`);
  const { fence } = leased.claim;
  await confirmStart({ pool: world.pool, now: () => at(1) }, runnerA, dispatched.runId, {
    workerId,
    fence,
    nativeSessionId: `sess-${dispatched.runId.slice(0, 8)}`,
    nativeTurnId: "turn-0001",
  });
  return { world, runId: dispatched.runId, workerId, fence, order: target };
}

interface Running {
  world: Seeded;
  runId: string;
  workerId: string;
  fence: string;
  order: WorkOrder;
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

async function upload(running: Running, kind: ArtifactKind, text: string, filename: string): Promise<EvidenceItem> {
  const payload = new TextEncoder().encode(text);
  const sha256 = await sha256Hex(payload);
  const outcome = await ingestRunArtifact(
    { pool: running.world.pool, store: createLocalArtifactStore({ root: running.world.artifactRoot }), now: () => at(15) },
    runnerA,
    bytes(text),
    {
      runId: running.runId,
      sha256,
      byteSize: payload.byteLength,
      kind,
      filename,
      workerId: running.workerId,
      fence: running.fence,
    },
  );
  return { artifactId: outcome.artifact.id, kind, sha256: outcome.artifact.sha256, byteSize: outcome.artifact.byteSize };
}

/**
 * 走完一次真实结单。
 *
 * 顺序是硬约束：制品必须在租约窗口内上传（`confirmStop` 之后租约就到期），
 * 退出证明必须在结单之前。
 */
async function close(running: Running, overrides: Partial<FinalizeInput> = {}): Promise<ClosureReport> {
  const bundle = await upload(running, "bundle", `bundle-${running.runId}`, "candidate.bundle");
  const report = await upload(running, "report", `report-${running.runId}`, "result.json");
  await confirmStop({ pool: running.world.pool, now: () => at(20) }, runnerA, running.runId, {
    jobId: `job-${running.runId.slice(0, 8)}`,
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: running.workerId,
    fence: running.fence,
  });
  const input: FinalizeInput = {
    workerId: running.workerId,
    fence: running.fence,
    outcome: "completed",
    summary: "FEAT-042 阶段完成",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    evidence: [bundle, report],
    implementationSummary: { summary: "转写与索引跑通" },
    claimedPaths: [OBSERVED_PATH],
    observedPaths: [OBSERVED_PATH],
    openIssues: [],
    missing: [],
    ...overrides,
  };
  const outcome = await finalizeRun({ pool: running.world.pool, now: () => at(80) }, runnerA, running.runId, input);
  return outcome.report;
}

/** 永远说「重建成功」的受信验证器：把下游判断从重建细节里隔离出来。 */
function goodRebuilder(): CandidateRebuilder {
  return {
    async rebuild(request: RebuildRequest): Promise<RebuildResult> {
      return {
        ok: true,
        detail: "重建成功",
        candidateSha: request.candidateSha,
        commitCount: 1,
        changeCount: 1,
        paths: [OBSERVED_PATH],
      };
    },
  };
}

function signaturePort(fact: SignatureFact | null): SignatureLookup {
  return {
    async findSignature(): Promise<SignatureFact | null> {
      return fact;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 静态站 + API 代理                                                   */
/* ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

interface WebHost {
  url: string;
  origin: string;
  close(): Promise<void>;
}

/**
 * 把已构建的前端发出去，`/api/*` 转给进程内的真 API。
 *
 * 令牌由这一层注入而不是塞进页面：页面是匿名的，浏览器里能看到的只有
 * 「这是一次同源请求」，与真实部署里反代拿着服务端会话的做法一致。
 */
async function serveWeb(apiUrl: string, projectId: string, role: string): Promise<WebHost> {
  const apiOrigin = new URL(apiUrl).origin;
  const token = humanToken(alice.id);

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = chunks.length === 0 ? undefined : Buffer.concat(chunks);
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value !== "string") continue;
        const lower = name.toLowerCase();
        if (lower === "host" || lower === "connection" || lower === "authorization" || lower === "content-length") continue;
        headers[lower] = value;
      }
      const upstream = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
        method: request.method ?? "GET",
        headers,
        ...(body === undefined ? {} : { body }),
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "content-length": String(payload.byteLength),
      });
      response.end(payload);
      return;
    }

    const relative = url.pathname === "/" ? "/index.html" : url.pathname;
    let filePath = join(WEB_DIST, relative);
    let content: Buffer;
    try {
      content = await readFile(filePath);
    } catch {
      // 前端是单页应用：认不出的路径回落到 index.html，让路由自己决定 404。
      filePath = join(WEB_DIST, "index.html");
      content = await readFile(filePath);
    }
    if (filePath.endsWith("index.html")) {
      // 项目上下文由宿主注入；页面自己不猜「我是哪个项目、我是什么角色」。
      const html = content
        .toString("utf8")
        .replace(
          "<body>",
          `<body data-project-id="${projectId}" data-project-role="${role}" data-display-name="Alice">`,
        );
      const injected = Buffer.from(html, "utf8");
      response.writeHead(200, { "content-type": MIME[".html"], "content-length": String(injected.byteLength) });
      response.end(injected);
      return;
    }
    response.writeHead(200, {
      "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
      "content-length": String(content.byteLength),
    });
    response.end(content);
  };

  const server: Server = createServer((request, response) => {
    handler(request, response).catch((error: unknown) => {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(`静态站出错：${error instanceof Error ? error.message : String(error)}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("静态站没有拿到端口");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    url: origin,
    origin,
    async close() {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

/* ------------------------------------------------------------------ */
/* 裸 CDP 浏览器                                                       */
/* ------------------------------------------------------------------ */

interface CdpTarget {
  readonly sessionId: string;
}

interface BrowserHost {
  open(url: string): Promise<Page>;
  close(): Promise<void>;
}

interface Page {
  url: string;
  evaluate<T = unknown>(expression: string): Promise<T>;
  waitFor(expression: string, description: string, timeoutMs?: number): Promise<void>;
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
}

/**
 * 极小的 CDP 客户端。
 *
 * 不用 playwright：这个仓库不该为了一个 e2e 多背一个浏览器驱动依赖，而
 * `Page.navigate` + `Runtime.evaluate` 两条命令就够验证「页面上真是这样」。
 */
async function launchBrowser(executable: string): Promise<BrowserHost> {
  const profile = await mkdtemp(join(tmpdir(), "rp-i13-chrome-"));
  const child: ChildProcess = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  // `--remote-debugging-port=0` 时端口写在 profile 目录的 DevToolsActivePort 里。
  let port: number | null = null;
  for (let attempt = 0; attempt < 200 && port === null; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const raw = await readFile(join(profile, "DevToolsActivePort"), "utf8");
      const first = raw.split("\n")[0];
      port = first === undefined ? null : Number(first.trim());
      if (port !== null && !Number.isFinite(port)) port = null;
    } catch {
      port = null;
    }
  }
  if (port === null) {
    child.kill("SIGKILL");
    throw new Error("chromium 没有在 10 秒内打开调试端口");
  }

  const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  socket.addEventListener("message", (event) => {
    const data = JSON.parse(String((event as MessageEvent).data)) as {
      id?: number;
      result?: unknown;
      error?: { message?: string };
    };
    if (typeof data.id !== "number") return;
    const slot = pending.get(data.id);
    if (slot === undefined) return;
    pending.delete(data.id);
    if (data.error !== undefined) slot.reject(new Error(data.error.message ?? "CDP 调用失败"));
    else slot.resolve(data.result);
  });

  function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId !== undefined) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify(payload));
    });
  }

  async function open(url: string): Promise<Page> {
    const created = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const attached = (await send("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as {
      sessionId: string;
    };
    const target: CdpTarget = { sessionId: attached.sessionId };
    await send("Page.enable", {}, target.sessionId);
    await send("Runtime.enable", {}, target.sessionId);

    async function evaluate<T>(expression: string): Promise<T> {
      const result = (await send(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        target.sessionId,
      )) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      if (result.exceptionDetails !== undefined) {
        throw new Error(`页面脚本抛错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? ""}`);
      }
      return result.result?.value as T;
    }

    const page: Page = {
      url,
      evaluate,
      async goto(next: string) {
        await send("Page.navigate", { url: next }, target.sessionId);
        page.url = next;
        await page.waitFor("document.readyState === 'complete'", "页面加载完成", 20_000);
      },
      async reload() {
        await send("Page.reload", {}, target.sessionId);
        await page.waitFor("document.readyState === 'complete'", "页面重新加载完成", 20_000);
      },
      async waitFor(expression: string, description: string, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        let last: unknown = null;
        while (Date.now() < deadline) {
          try {
            last = await evaluate(expression);
            if (last === true) return;
          } catch (error) {
            last = error instanceof Error ? error.message : String(error);
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const seen = await evaluate<string>("document.body ? document.body.innerText.slice(0, 2000) : ''").catch(() => "");
        throw new Error(`等待「${description}」超时（最后看到：${String(last)}）；页面正文：${seen}`);
      },
    };
    return page;
  }

  return {
    open,
    async close() {
      socket.close();
      child.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!child.killed) child.kill("SIGKILL");
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * 等一笔签署落库。
 *
 * 轮询而不是断言「屏幕上出现回执」：签署成功后页面会让报告重新读一遍，
 * 那一瞬的回执可能已经换成了新的一版。库里多出一行才是这件事发生了。
 */
async function waitForSignature(
  pool: World["pool"],
  projectId: string,
  featureId: string,
  decision: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await pool.query<{ decision: string }>(
      "SELECT decision FROM acceptance_signatures WHERE project_id = $1 AND feature_id = $2",
      [projectId, featureId],
    );
    if (rows.rows.length > 0) {
      assert.equal(rows.rows[0]?.decision, decision, "浏览器里签下的结论应当是「通过」");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等了 ${timeoutMs}ms 也没等来那一笔签署`);
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

interface Harness {
  world: Seeded;
  api: ProductionApi;
  web: WebHost;
  browser: BrowserHost;
}

/**
 * FEAT-042 主流程。
 *
 * 一个用例而不是七个：这七步共用同一条时间轴和同一个候选 SHA，拆开之后
 * 「同一份候选走完三张单」就退化成七段互不相干的断言。
 */
test("FEAT-042 从需求评审走到交付签署：未验证候选签不出通过，同一份候选贯穿三张单", { skip: BROWSER_SKIP ?? false }, async (t) => {
  const world = await seed();

  const settings: ApiSettings = {
    port: 0,
    host: "127.0.0.1",
    databaseUrl: schemaUrl(world.schema),
    migrationsDir: MIGRATIONS_DIR,
    backupRoot: null,
    artifactRoot: world.artifactRoot,
    identity: identityConfig(),
    grants: [],
    integrations: [
      {
        projectId: world.projectId,
        repository: world.repositoryName,
        operatorId: alice.id,
        serviceId: runnerA.id,
        enabled: true,
      },
    ],
    instanceAdmins: ADMINS,
    coordinatorId: coordinator.id,
    jobs: { recompute: false, sweep: false, dispatch: false },
    intervals: { recomputeMs: 900_000, sweepMs: 60_000, dispatchMs: 30_000 },
    stopGraceMs: 1_000,
  };

  // ── 1. 设计单：只证明「计划存在」 ──
  const designRun = await runOrder(world, world.design, "planning");
  const designClosure = await close(designRun, {
    candidateSha: SHA_HEAD,
    implementationSummary: undefined,
    noCodeReason: "本单只产出设计与评审批次",
    evidence: [],
    observedPaths: [],
    claimedPaths: [],
    baseSha: SHA_HEAD,
  });
  await reviewWorkOrder({ pool: world.pool, now: () => at(120) }, alice, world.projectId, world.design.id, {
    closureId: designClosure.id,
    evidenceHash: designClosure.contentHash,
    expectedVersion: (await readOrderRow(world.pool, world.design.id)).version,
    decision: "pass",
    commandKey: "review-design",
  });
  const designDone = await readOrderRow(world.pool, world.design.id);
  assert.equal(designDone.state, "done", "设计单通过后应当 done");

  // ── 2. 开发单：五分钟周期 + 同一候选 ──
  const devRun = await runOrder(world, world.development, "delivery");

  // 先把租约窗口拉到 10 分钟：一次五分钟周期里要活过两条报告。
  await heartbeat({ pool: world.pool, now: () => at(40) }, runnerA, devRun.runId, {
    workerId: devRun.workerId,
    fence: devRun.fence,
    scope: "heartbeat",
    leaseSeconds: 600,
  });

  // 运行跨过一个五分钟周期：两条报告落在 p0 与 p1。
  const first = await recordProgress(
    { pool: world.pool, now: () => at(REPORT_INTERVAL_MS / 1000) },
    runnerA,
    devRun.runId,
    {
      workerId: devRun.workerId,
      fence: devRun.fence,
      sessionId: `sess-${devRun.runId.slice(0, 8)}`,
      slotKey: slotKey(devRun.runId, 0),
      ordinal: 1,
      report: {
        stage: "editing",
        summary: "转写管线接上，正在跑第一条样例",
        completed: [{ text: "接入转写模型", source: "verified", citation: null }],
        nextStep: "跑样例并记录耗时",
        source: "verified",
      },
    },
  );
  assert.equal(first.replayed, false);
  assert.equal(first.current?.runId, devRun.runId, "进度指针必须指回这条运行");

  const second = await recordProgress(
    { pool: world.pool, now: () => at(REPORT_INTERVAL_MS * 2 / 1000) },
    runnerA,
    devRun.runId,
    {
      workerId: devRun.workerId,
      fence: devRun.fence,
      sessionId: `sess-${devRun.runId.slice(0, 8)}`,
      slotKey: slotKey(devRun.runId, 1),
      ordinal: 2,
      report: {
        stage: "testing",
        summary: "样例全部转写完成，准备提交候选",
        completed: [{ text: "跑通两条样例", source: "verified", citation: null }],
        nextStep: "打 bundle 提交候选",
        source: "verified",
      },
    },
  );
  assert.equal(second.current?.runId, devRun.runId);
  assert.equal(second.current?.ordinal, 2, "第二条报告应当把指针推到 ordinal=2");

  const history = await readProgressHistory({ pool: world.pool }, alice, world.development.id, { limit: 10 });
  assert.equal(history.reports.length, 2, "五分钟周期内应当留下两条报告");
  assert.deepEqual(
    history.reports.map((report) => report.slotKey).sort(),
    [slotKey(devRun.runId, 0), slotKey(devRun.runId, 1)].sort(),
    "两条报告应当落在同一个运行的两个槽上",
  );
  assert.equal(history.current?.runId, devRun.runId, "历史里的指针同样指回这条运行");

  const devClosure = await close(devRun);

  // 受信重建通过 → 开发门才可能放行。
  const verified = await verifyCandidateEvidence(
    { pool: world.pool, now: () => at(120), rebuilder: goodRebuilder() },
    alice,
    world.projectId,
    { closureId: devClosure.id, commandKey: "verify-candidate" },
  );
  assert.equal(verified.evidence.state, "verified", "受信验证器说重建成功，证据就该是 verified");

  const devReviewed = await reviewWorkOrder(
    { pool: world.pool, now: () => at(200) },
    alice,
    world.projectId,
    world.development.id,
    {
      closureId: devClosure.id,
      evidenceHash: devClosure.contentHash,
      expectedVersion: (await readOrderRow(world.pool, world.development.id)).version,
      decision: "pass",
      candidateSha: SHA_CANDIDATE,
      commandKey: "review-dev",
    },
  );
  assert.equal(devReviewed.review.decision, "pass");
  assert.equal((await readOrderRow(world.pool, world.development.id)).state, "done");

  // ── 3. 浏览器第一次进入：未验证的候选签不出「通过」 ──
  const api = buildProductionApi({ settings, now: () => at(600) });
  const listening = await api.listen();
  const web = await serveWeb(listening.url, world.projectId, "owner");
  const browser = await launchBrowser(CHROME as string);

  t.after(async () => {
    await browser.close().catch(() => undefined);
    await web.close().catch(() => undefined);
    await api.close().catch(() => undefined);
    await rm(world.artifactRoot, { recursive: true, force: true }).catch(() => undefined);
    await world.pool.end().catch(() => undefined);
    // 临时 schema 也一起收掉：留着它只会让下一次 `\dn` 变成一份历史记录，
    // 而这份库是给人看的，不该被测试的残骸填满。
    await adminPool.query(`DROP SCHEMA IF EXISTS ${world.schema} CASCADE`).catch(() => undefined);
  });

  // 第一版草稿：测试记录还没到，两条必选标准都是 unverified。
  const firstDraft = await draftAcceptance({ pool: world.pool, now: () => at(300) }, alice, world.projectId, world.featureId, {
    commandKey: "draft-1",
  });
  assert.equal(firstDraft.candidateSha, SHA_CANDIDATE, "草稿要落在开发单交付的那个 SHA 上");
  assert.equal(firstDraft.summary.allRequiredVerified, false, "没有测试记录时不可能「必选全过」");
  const firstOutcomes = firstDraft.criteria.map((row) => row.outcome);
  assert.ok(firstOutcomes.includes("unverified"), `第一版草稿应当有未验证的标准，实际：${firstOutcomes.join(",")}`);

  const acceptanceUrl = `${web.origin}/projects/${world.projectId}/features/${world.featureId}/acceptance`;
  const page = await browser.open(acceptanceUrl);
  await page.goto(acceptanceUrl);
  await page.waitFor(`document.querySelector('[data-testid="acc-page"]') !== null`, "验收页出现");
  await page.waitFor(
    `document.querySelectorAll('[data-testid="acc-criterion"]').length >= 2`,
    "两条验收标准都渲染出来",
  );

  const unverified = await page.evaluate<string[]>(
    `Array.from(document.querySelectorAll('[data-testid="acc-criterion"]')).map((el) => el.getAttribute('data-outcome') || '')`,
  );
  assert.ok(
    unverified.every((outcome) => outcome !== "verified"),
    `没有测试记录时不该有任何标准显示为已核验，实际：${unverified.join(",")}`,
  );

  await page.waitFor(`document.querySelector('[data-testid="sign-action"]') !== null`, "签署区出现");
  const passDisabled = await page.evaluate<string | null>(
    `document.querySelector('[data-testid="sign-choice-pass"]')?.getAttribute('data-disabled') ?? null`,
  );
  assert.equal(passDisabled, "yes", "必选标准未核验时「通过」必须是灰的");
  const blocked = await page.evaluate<string | null>(
    `document.querySelector('[data-testid="sign-action"]')?.getAttribute('data-blocked') ?? null`,
  );
  assert.equal(blocked, "yes", "有阻塞时签署区必须自报阻塞");
  const submitDisabled = await page.evaluate<boolean | null>(
    `document.querySelector('[data-testid="sign-submit"]')?.hasAttribute('disabled') ?? null`,
  );
  assert.equal(submitDisabled, true, "未验证候选不能提交签署");

  // ── 4. 测试单：独立用例把候选的必选断言跑绿 ──
  const testRun = await runOrder(world, world.testing, "delivery", "worker-2");
  const testClosure = await close(testRun, { summary: "独立验收套件跑完" });

  const validationInput: RecordValidationInput = {
    testRunId: "feat042-suite-1",
    workerId: "verifier-1",
    fence: null,
    candidateSha: SHA_CANDIDATE,
    baseSha: SHA_HEAD,
    profileRev: 1,
    argv: ["run-suite.sh", "--project", "apps/worker"],
    exitCode: 0,
    timedOut: false,
    begunAt: iso(60),
    endedAt: iso(70),
    assertions: [
      { id: AC_ONE, outcome: "passed" },
      { id: AC_TWO, outcome: "passed" },
    ],
    evidence: [],
  };
  const validation = await recordValidation({ pool: world.pool, now: () => at(150) }, runnerA, testRun.runId, validationInput);
  assert.equal(validation.validation.status, "passed", `独立套件应当判 passed，实际：${validation.validation.status}`);

  const testReviewed = await reviewWorkOrder(
    { pool: world.pool, now: () => at(220) },
    alice,
    world.projectId,
    world.testing.id,
    {
      closureId: testClosure.id,
      evidenceHash: testClosure.contentHash,
      expectedVersion: (await readOrderRow(world.pool, world.testing.id)).version,
      decision: "pass",
      candidateSha: SHA_CANDIDATE,
      commandKey: "review-test",
    },
  );
  assert.equal(testReviewed.review.decision, "pass");
  assert.equal((await readOrderRow(world.pool, world.testing.id)).state, "done");

  // ── 5. 第二版草稿：同一候选，这回标准是核验过的 ──
  const secondDraft = await draftAcceptance({ pool: world.pool, now: () => at(400) }, alice, world.projectId, world.featureId, {
    commandKey: "draft-2",
  });
  assert.equal(secondDraft.candidateSha, SHA_CANDIDATE, "两版草稿必须指着同一个候选");
  assert.equal(secondDraft.summary.allRequiredVerified, true, `测试记录到了，必选标准应当全过：${JSON.stringify(secondDraft.summary)}`);

  await page.reload();
  await page.waitFor(`document.querySelector('[data-testid="acc-page"]') !== null`, "验收页重新加载");
  await page.waitFor(
    `document.querySelectorAll('[data-testid="acc-criterion"][data-outcome="verified"]').length >= 2`,
    "两条标准都变成已验证",
  );
  await page.waitFor(`document.querySelector('[data-testid="sign-action"]') !== null`, "签署区重新出现");
  const passNow = await page.evaluate<string | null>(
    `document.querySelector('[data-testid="sign-choice-pass"]')?.getAttribute('data-disabled') ?? null`,
  );
  assert.equal(passNow, "no", "标准核验之后「通过」必须可选");

  // 浏览器里真的签一次：点「通过」，再提交。
  await page.evaluate(`document.querySelector('[data-testid="sign-choice-pass"] input')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="sign-submit"]:not([disabled])') !== null`,
    "选择一个结论后提交按钮可用",
  );
  await page.evaluate(`document.querySelector('[data-testid="sign-submit"]')?.click()`);

  // 点下去之后要等的是「服务端真的收下了」——签署区在成功后会让页面重读报告，
  // 那份回执不保证还留在屏幕上，库里的那一行才是证据。
  await waitForSignature(world.pool, world.projectId, world.featureId, "pass");

  const signatures = await world.pool.query<{ candidate_sha: string; decision: string }>(
    "SELECT candidate_sha, decision FROM acceptance_signatures WHERE project_id = $1 AND feature_id = $2",
    [world.projectId, world.featureId],
  );
  assert.equal(signatures.rows.length, 1, "只应当有一笔签署");
  assert.equal(signatures.rows[0]?.candidate_sha, SHA_CANDIDATE);
  assert.equal(signatures.rows[0]?.decision, "pass");

  // ── 6. 集成意图：收据延迟时刷新页面仍跟踪原意图 ──
  const integration = await requestIntegration(
    { pool: world.pool, integrations: settings.integrations, now: () => at(420) },
    alice,
    world.featureId,
    {
      repositoryId: world.repositoryId,
      ref: "main",
      expectedTargetSha: SHA_HEAD,
      candidateSha: SHA_CANDIDATE,
      commandKey: "integrate-1",
    },
  );
  assert.equal(integration.intent.state, "pending", "刚发起时意图应当 pending");

  // 集成记录挂在功能详情页「实现概览」这一格里，不在验收页。
  const featureUrl = `${web.origin}/projects/${world.projectId}/features/${world.featureId}`;
  const intentSelector = `[data-testid="wiring-integration-${integration.intent.intentId}"]`;
  const openImplementation = async (): Promise<void> => {
    await page.waitFor(`document.querySelector('[data-testid="feature-detail"]') !== null`, "功能详情页出现");
    await page.waitFor(`document.querySelector('[data-testid="feature-tab-implementation"]') !== null`, "实现概览标签出现");
    await page.evaluate(`document.querySelector('[data-testid="feature-tab-implementation"]')?.click()`);
  };

  await page.goto(featureUrl);
  await openImplementation();
  await page.waitFor(`document.querySelector(${JSON.stringify(intentSelector)}) !== null`, "集成区里挂着这条意图");
  const intentState = await page.evaluate<string | null>(
    `document.querySelector(${JSON.stringify(intentSelector)})?.getAttribute('data-state') ?? null`,
  );
  assert.equal(intentState, "pending", "收据还没回来时，意图应当还挂着 pending");

  await page.reload();
  await openImplementation();
  await page.waitFor(
    `document.querySelector(${JSON.stringify(intentSelector)}) !== null`,
    "刷新之后原意图仍在那条地址上",
  );

  // ── 7. 验收单：审核通过，工单结束 ──
  // signatureId 会被写进 `delivery_reviews.signature_id`（uuid 列），所以必须是真 uuid。
  const signatureFact: SignatureFact = {
    signatureId: "5f0f2c4e-6b7a-4d31-9a2e-042000000001",
    candidateSha: SHA_CANDIDATE,
    revoked: false,
    signedBy: alice.id,
    signedAt: iso(500),
    // 验收门现在按 decision 判定：退回的签署不能当作通过。
    decision: "pass",
  };
  const acceptanceRun = await runOrder(world, world.acceptance, "delivery", "worker-3");
  const acceptanceClosure = await close(acceptanceRun, { summary: "交付验收：候选与签署一致" });
  const acceptanceReviewed = await reviewWorkOrder(
    { pool: world.pool, now: () => at(560), signatures: signaturePort(signatureFact) },
    alice,
    world.projectId,
    world.acceptance.id,
    {
      closureId: acceptanceClosure.id,
      evidenceHash: acceptanceClosure.contentHash,
      expectedVersion: (await readOrderRow(world.pool, world.acceptance.id)).version,
      decision: "pass",
      candidateSha: SHA_CANDIDATE,
      commandKey: "review-acceptance",
    },
  );
  assert.equal(acceptanceReviewed.review.decision, "pass");
  assert.equal((await readOrderRow(world.pool, world.acceptance.id)).state, "done");

  // ── 8. 导出：需求文档带着这一版的内容离开系统 ──
  const exported = await exportRevision({ pool: world.pool }, alice, world.projectId, world.requirement.documentId, world.requirement.rev);
  assert.ok(exported.bytes.toString("utf8").includes("FEAT-042"), "导出的正文应当就是这一版需求");
  assert.equal(exported.verified, true, "导出时哈希应当复验通过");

  // ── 9. 收尾：四张单全部 done，同一候选贯穿始终 ──
  const states = await world.pool.query<{ type: string; state: string }>(
    "SELECT type, state FROM work_orders WHERE project_id = $1 ORDER BY type",
    [world.projectId],
  );
  const byType = new Map(states.rows.map((row) => [row.type, row.state]));
  assert.equal(byType.get("design"), "done");
  assert.equal(byType.get("development"), "done");
  assert.equal(byType.get("test"), "done");
  assert.equal(byType.get("acceptance"), "done");

  // 有代码改动的三张单必须指向同一个候选；设计单没有改动，它的候选就是基线，
  // 把它算进来只会让「同一个 SHA」这句话失去意义。
  const candidates = await world.pool.query<{ type: string; candidate_sha: string | null }>(
    `SELECT w.type, c.candidate_sha
       FROM closure_reports c JOIN work_orders w ON w.id = c.work_order_id AND w.project_id = c.project_id
      WHERE c.project_id = $1 AND c.candidate_sha IS NOT NULL AND c.base_sha IS DISTINCT FROM c.candidate_sha`,
    [world.projectId],
  );
  const distinct = new Set(candidates.rows.map((row) => row.candidate_sha));
  assert.deepEqual([...distinct], [SHA_CANDIDATE], "所有有代码改动的结单必须指向同一个候选");

  const designCandidates = await world.pool.query<{ candidate_sha: string | null }>(
    "SELECT candidate_sha FROM closure_reports WHERE project_id = $1 AND work_order_id = $2",
    [world.projectId, world.design.id],
  );
  assert.equal(designCandidates.rows[0]?.candidate_sha, SHA_HEAD, "没有代码改动的单，候选就是基线");
});

/* ------------------------------------------------------------------ */
/* 人工任务三步                                                        */
/* ------------------------------------------------------------------ */

/**
 * 人工任务三步：开始 → 记录进度 → 提交审核。
 *
 * 单独一个用例、自己一套 schema，理由和主流程相反：这三步证明的是「人自己干活
 * 时系统怎么记账」，与「同一份候选贯穿三张 Agent 单」没有关系。塞进主流程只会
 * 让那条时间轴多出三个与候选无关的时刻。
 *
 * 要证明的三件事：
 *
 *   1. **三步的顺序是强制的**。没开工就附证据会被拒（`never-started`），因为
 *      「谁在什么时候开始干这件事」是后面所有记录归属的依据；没有开始时间，
 *      附件就挂在一个没人认领的单上。
 *   2. **人工单走的是真按钮**。浏览器上点「开始工单」、填一句进度点「记录这条
 *      进度」、勾一件证据点「提交审核」，三次点击各自在库里留下一行。
 *   3. **提交必须有可核对的证据**。没有证据时按钮是灰的，服务端也会拒
 *      （`no-evidence`）——「已完成」这句话本身不是可以审的东西。
 */
test("人工任务三步：没开工不能附证据，进度追加不覆盖，提交必须带证据", { skip: BROWSER_SKIP ?? false }, async (t) => {
  const world = await seed();

  // 人工单必须是 `mode: "manual"`：`agent` 单由调度派工，人工入口对它显示
  // 「这张工单是…，由协调者从队列领取后自动开始」而不是按钮。
  const manual = await createWorkOrder({ pool: world.pool }, alice, world.projectId, {
    type: "acceptance",
    title: "FEAT-042 人工复核留言样本",
    goal: "人耳复核 50 条转写样本",
    scope: "抽样、听写、比对、记录偏差",
    deliverables: ["复核记录", `${AC_ONE} 通过`, `${AC_TWO} 通过`],
    criteria: [AC_ONE, AC_TWO],
    featureId: world.featureId,
    mode: "manual",
    commandKey: "wo-manual",
  });
  assert.equal(manual.mode, "manual", "建单时给的是 manual");

  const pkg = await createPackage({ pool: world.pool }, alice, world.projectId, {
    featureId: world.featureId,
    kind: "delivery",
    workOrderIds: [manual.id],
    commandKey: "pkg-manual",
  });
  await publishPackage({ pool: world.pool }, alice, world.projectId, pkg.id, { commandKey: "pub-manual" });
  const ready = await readOrderRow(world.pool, manual.id);
  assert.equal(ready.state, "ready", "发布之后人工单才可开工");

  const store = createLocalArtifactStore({ root: world.artifactRoot });
  const artifactDeps = { pool: world.pool, store, now: () => at(100) };

  // ── 1. 没开工就附证据：拒绝，且说清是「还没人开工」而不是「没权限」 ──
  const early = Buffer.from("复核记录：样本 1-10 全部一致。\n", "utf8");
  await assert.rejects(
    attachHumanArtifact(artifactDeps, alice, world.projectId, bytes("复核记录：样本 1-10 全部一致。\n"), {
      workOrderId: manual.id,
      sha256: await sha256Hex(early),
      byteSize: early.byteLength,
      kind: "report",
      filename: "review-1.md",
      commandKey: "hu-early",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError, "应当是一个有类型的错误");
      assert.equal(error.code, "DEPENDENCY_NOT_READY", "开工之前附证据是「前置没到」");
      assert.match(error.message, /还没有被任何人开工/, `文案要说清白的是哪一步：${error.message}`);
      return true;
    },
  );

  // ── 2. 浏览器：页面上没有开始时间时，「开始工单」可用，其余两步不可用 ──
  const api = buildProductionApi({
    settings: {
      port: 0,
      host: "127.0.0.1",
      databaseUrl: schemaUrl(world.schema),
      migrationsDir: MIGRATIONS_DIR,
      backupRoot: null,
      artifactRoot: world.artifactRoot,
      identity: identityConfig(),
      grants: [],
      integrations: [],
      instanceAdmins: ADMINS,
      coordinatorId: coordinator.id,
      jobs: { recompute: false, sweep: false, dispatch: false },
      intervals: { recomputeMs: 900_000, sweepMs: 60_000, dispatchMs: 30_000 },
      stopGraceMs: 1_000,
    },
    now: () => at(200),
  });
  const listening = await api.listen();
  const web = await serveWeb(listening.url, world.projectId, "owner");
  const browser = await launchBrowser(CHROME as string);
  t.after(async () => {
    await browser.close().catch(() => undefined);
    await web.close().catch(() => undefined);
    await api.close().catch(() => undefined);
    await rm(world.artifactRoot, { recursive: true, force: true }).catch(() => undefined);
    await world.pool.end().catch(() => undefined);
    // 临时 schema 也一起收掉：留着它只会让下一次 `\dn` 变成一份历史记录，
    // 而这份库是给人看的，不该被测试的残骸填满。
    await adminPool.query(`DROP SCHEMA IF EXISTS ${world.schema} CASCADE`).catch(() => undefined);
  });

  const orderUrl = `${web.origin}/projects/${world.projectId}/work-orders/${manual.id}`;
  const page = await browser.open(orderUrl);
  await page.goto(orderUrl);
  await page.waitFor(
    `document.querySelector('[data-testid="human-start"]') !== null || document.querySelector('[data-testid="render-error"]') !== null`,
    "人工开工区或渲染错误出现",
  );
  const renderError = await page.evaluate<string | null>(
    `document.querySelector('[data-testid="render-error-message"]')?.textContent ?? null`,
  );
  assert.equal(renderError, null, `工单页不该渲染失败：${renderError}`);
  await page.waitFor(
    `document.querySelector('[data-testid="human-start-submit"]:not([disabled])') !== null`,
    "ready 的人工单可以直接开始",
  );
  // 还没开始：进度区与提交区都在，但按钮是灰的——它们要等一个开始时间。
  // 没开工时两个区都不给按钮：进度表单整块不渲染（只剩一句为什么），提交按钮虽在
  // 但点不动。断言"点不动"而不是"按钮不存在"，是因为读者要看到它为什么灰。
  const beforeStart = await page.evaluate<{
    progressForm: boolean;
    progressReason: string | null;
    submitForm: boolean;
    submitReason: string | null;
  }>(`
    ({
      progressForm: document.querySelector('[data-testid="human-progress-form"]') !== null,
      progressReason: document.querySelector('[data-testid="human-progress-refusal"]')?.textContent ?? null,
      submitForm: document.querySelector('[data-testid="human-submit-form"]') !== null,
      submitReason: document.querySelector('[data-testid="human-submit-refusal"]')?.textContent ?? null,
    })
  `);
  assert.equal(beforeStart.progressForm, false, "没开工时进度表单整块不出现");
  assert.match(beforeStart.progressReason ?? "", /还没有开始/, "进度区说明按钮为什么不在");
  assert.equal(beforeStart.submitForm, false, "没开工时提交表单整块不出现");
  assert.match(beforeStart.submitReason ?? "", /还没有开始/, "提交区说明按钮为什么不在");

  await page.evaluate(`document.querySelector('[data-testid="human-start-submit"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="human-start-started-by"]') !== null`,
    "开工之后页面显示是谁开的",
  );
  const startedBy = await page.evaluate<string | null>(
    `document.querySelector('[data-testid="human-start-started-by"]')?.textContent ?? null`,
  );
  assert.equal(startedBy, alice.id, "开工人就是点按钮的那个人");

  const started = await readOrderRow(world.pool, manual.id);
  assert.equal(started.state, "running", "开工把人工单推进 running");

  // ── 3. 浏览器：记录两条进度，历史是追加不是覆盖 ──
  // 开工之后进度表单才出现；按钮要等摘要写进去才解灰（空白提交没有意义）。
  await page.waitFor(
    `document.querySelector('[data-testid="human-progress-form"]') !== null`,
    "开工之后进度表单出现",
  );
  const typeInto = async (testId: string, value: string): Promise<void> => {
    // React 的受控输入认的是原生 setter 派发的 input 事件；直接改 value 不会
    // 触发 onChange，页面上的按钮会一直停在灰的。
    await page.evaluate(`
      (() => {
        const node = document.querySelector('[data-testid="${testId}"]');
        if (node === null) throw new Error('找不到 ${testId}');
        const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(node, ${JSON.stringify(value)});
        node.dispatchEvent(new Event('input', { bubbles: true }));
      })()
    `);
  };

  await typeInto("human-progress-summary", "听完了前 25 条，转写与音频一致。");
  await page.waitFor(
    `document.querySelector('[data-testid="human-progress-submit"]:not([disabled])') !== null`,
    "写了摘要之后可以提交进度",
  );
  await page.evaluate(`document.querySelector('[data-testid="human-progress-submit"]')?.click()`);
  await page.waitFor(
    `document.querySelectorAll('[data-testid="human-progress-entry"]').length >= 1`,
    "第一条进度出现在历史里",
  );

  await typeInto("human-progress-summary", "后 25 条里有 2 条偏差，已记在下面。");
  await page.waitFor(
    `document.querySelector('[data-testid="human-progress-submit"]:not([disabled])') !== null`,
    "第二条进度也可以提交",
  );
  await page.evaluate(`document.querySelector('[data-testid="human-progress-submit"]')?.click()`);
  await page.waitFor(
    `document.querySelectorAll('[data-testid="human-progress-entry"]').length >= 2`,
    "两条进度都在历史里",
  );

  const entries = await world.pool.query<{ seq: number; summary: string }>(
    "SELECT seq, summary FROM human_progress_entries WHERE project_id = $1 AND work_order_id = $2 ORDER BY seq ASC",
    [world.projectId, manual.id],
  );
  assert.equal(entries.rows.length, 2, "两次记录就是两条，后一条不覆盖前一条");
  assert.match(entries.rows[0]?.summary ?? "", /前 25 条/, "第一条还在");
  assert.match(entries.rows[1]?.summary ?? "", /后 25 条/, "第二条追加在后面");

  // ── 4. 浏览器：上传证据，然后提交 ──
  const record = Buffer.from("复核记录：样本 1-50 已听写，2 条偏差见附录。\n", "utf8");
  const attached = await attachHumanArtifact(
    { pool: world.pool, store, now: () => at(300) },
    alice,
    world.projectId,
    bytes("复核记录：样本 1-50 已听写，2 条偏差见附录。\n"),
    {
      workOrderId: manual.id,
      sha256: await sha256Hex(record),
      byteSize: record.byteLength,
      kind: "report",
      filename: "review-50.md",
      note: "听写完 50 条",
      commandKey: "hu-1",
    },
  );
  assert.equal(attached.reused, false, "第一次上传是真写进去的");
  assert.equal(attached.artifact.state, "ready", "人上传的制品直接 ready");
  assert.equal(attached.artifact.runId, null, "人工证据不属于任何运行");

  await page.reload();
  await page.waitFor(`document.querySelector('[data-testid="human-submit"]') !== null`, "提交区重新出现");
  // 没有证据时不给出「可以提交」的暗示：按钮灰着，并写明缺什么。
  await typeInto("human-submit-summary", "50 条样本复核完毕，2 条偏差已记录。");
  await page.waitFor(
    `[...document.querySelectorAll('[data-testid="human-submit-problems"] li')].some((li) => (li.textContent ?? '').includes('至少附一件证据'))`,
    "没有证据时页面自己说出缺什么",
  );
  const blockedSubmit = await page.evaluate<boolean | null>(
    `document.querySelector('[data-testid="human-submit-button"]')?.hasAttribute('disabled') ?? null`,
  );
  assert.equal(blockedSubmit, true, "没有证据时提交按钮是灰的");

  // 填一件证据编号后按钮才可用。
  await typeInto("human-submit-manual-refs", attached.artifact.id);
  await page.waitFor(
    `document.querySelector('[data-testid="human-submit-button"]:not([disabled])') !== null`,
    "给了证据之后可以提交",
  );
  await page.evaluate(`document.querySelector('[data-testid="human-submit-button"]')?.click()`);
  await page.waitFor(
    `document.querySelector('[data-testid="human-submit-accepted"]') !== null`,
    "提交之后页面报「已提交」",
  );

  const submitted = await readOrderRow(world.pool, manual.id);
  assert.equal(submitted.state, "review", "人工提交把单推进 review，等一个 reviewer 判断");

  const event = await world.pool.query<{ summary: Record<string, unknown> }>(
    "SELECT summary FROM project_events WHERE project_id = $1 AND resource_id = $2 AND type = 'work_order.human_submitted'",
    [world.projectId, manual.id],
  );
  assert.equal(event.rows.length, 1, "提交在时间线上留一条记录");
  const payload = event.rows[0]?.summary ?? {};
  assert.equal(payload.evidenceCount, 1, "记录里带着证据件数");
  assert.equal(payload.submittedBy, alice.id, "记录里带着是谁交的");
  assert.equal(String(payload.evidenceHash ?? "").length, 64, "记录里带着证据摘要，供审核核对");

  // ── 5. 服务端也守同一条线：没有证据的提交被拒 ──
  // 页面上按钮灰着只是提示；真正的门在服务端，否则绕开页面就够了。
  const second = await createWorkOrder({ pool: world.pool }, alice, world.projectId, {
    type: "acceptance",
    title: "FEAT-042 第二次人工复核",
    goal: "复查偏差样本",
    scope: "只复查 2 条偏差",
    // 发布门要求验证配置里的每条断言都被某张单的标准或交付物提到——
    // 少写一条就发布不出来，所以这里两条都写。
    deliverables: [`${AC_ONE} 复查结论`, `${AC_TWO} 复查结论`],
    criteria: [AC_ONE, AC_TWO],
    featureId: world.featureId,
    mode: "manual",
    commandKey: "wo-manual-2",
  });
  const pkg2 = await createPackage({ pool: world.pool }, alice, world.projectId, {
    featureId: world.featureId,
    kind: "delivery",
    workOrderIds: [second.id],
    commandKey: "pkg-manual-2",
  });
  await publishPackage({ pool: world.pool }, alice, world.projectId, pkg2.id, { commandKey: "pub-manual-2" });
  const secondReady = await readOrderRow(world.pool, second.id);
  await startHumanWorkOrder({ pool: world.pool, now: () => at(400) }, alice, world.projectId, second.id, {
    expectedVersion: secondReady.version,
    commandKey: "start-2",
  });
  await assert.rejects(
    submitHumanWork({ pool: world.pool, now: () => at(410) }, alice, world.projectId, second.id, {
      summary: "复查完了。",
      expectedVersion: (await readOrderRow(world.pool, second.id)).version,
      commandKey: "submit-2",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError, "应当是一个有类型的错误");
      assert.equal(error.code, "VALIDATION_FAILED", "缺证据是输入不成立");
      const details = error.details as { refusal?: string } | undefined;
      assert.equal(details?.refusal, "no-evidence", `拒绝理由要能机读：${JSON.stringify(details)}`);
      return true;
    },
  );
  assert.equal(
    (await readOrderRow(world.pool, second.id)).state,
    "running",
    "被拒的提交没有推动状态",
  );
});
