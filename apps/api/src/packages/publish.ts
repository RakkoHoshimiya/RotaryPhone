/**
 * Publishing a task package.
 *
 * A draft package is a *selection*: ids and an ordinal. Publication is the first
 * moment a snapshot has a reason to exist — from here on a work order is
 * dispatched against a fixed text, so the text has to be recorded exactly and
 * never edited.
 *
 * Two things drive the shape of this module:
 *
 * 1. The hash has to cover everything a runner could be told to do. If the
 *    snapshot omits the goal, or the allowed paths, or the evidence a work order
 *    must produce, then two publications can share a hash while asking for
 *    different work. The reader would have no way to notice.
 *
 * 2. Publication starts nothing. It records what was agreed and moves the work
 *    orders to `ready`. Whether an instance is available, whether a dependency
 *    has finished — those are dispatch questions (RP-Q01) and answering them
 *    here would turn "we published a plan" into "we started work".
 */

import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import type { WorkOrderState } from "@rotaryphone/domain";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { PACKAGE_KINDS, PACKAGE_READ_PERMISSION, PACKAGE_WRITE_PERMISSION } from "./draft.ts";
import type { PackageKind } from "./draft.ts";

/**
 * The publication rules themselves are versioned.
 *
 * A snapshot records the policy version it was taken under, so tightening a
 * rule later does not retroactively invalidate work already dispatched — and so
 * "why did this pass in March and fail in April" has an answer.
 */
export const PUBLICATION_POLICY_VERSION = 1;

export const PUBLICATION_STATES = ["draft", "published", "superseded"] as const;

export interface PublicationDocument {
  documentId: string;
  kind: string;
  revision: number;
  sha256: string;
}

export interface PublicationOrder {
  workOrderId: string;
  number: number;
  key: string;
  type: string;
  title: string;
  goal: string;
  scope: string;
  deliverables: readonly string[];
  criteria: readonly string[];
  inputs: Readonly<Record<string, string | number | boolean | null>>;
  mode: string;
  generation: number;
}

export interface PublicationDependency {
  workOrderId: string;
  dependsOnId: string;
  requiredArtifacts: readonly string[];
}

export interface PublicationVerification {
  profileRev: number;
  imageDigest: string;
  suiteRef: string;
  suiteDigest: string;
  trustedEntry: string;
  requiredAssertions: readonly string[];
  auxiliaryCommands: readonly string[];
}

export interface PublicationPilot {
  caseMaintainer: string;
  ruleChangeApprover: string;
}

export interface PublicationSnapshot {
  packageId: string;
  projectId: string;
  featureId: string;
  kind: PackageKind;
  revision: number;
  policyVersion: number;
  documents: readonly PublicationDocument[];
  verification: PublicationVerification | null;
  pilot: PublicationPilot | null;
  orders: readonly PublicationOrder[];
  dependencies: readonly PublicationDependency[];
}

export interface PackagePublication {
  id: string;
  projectId: string;
  packageId: string;
  featureId: string;
  kind: PackageKind;
  revision: number;
  sha256: string;
  snapshot: PublicationSnapshot;
  policyVersion: number;
  documents: readonly PublicationDocument[];
  verification: PublicationVerification | null;
  pilot: PublicationPilot | null;
  readyIds: readonly string[];
  publishedBy: string;
  publishedAt: string;
}

export interface PublishPackageInput {
  /** Optional for pilot releases: who maintains the cases, who approved the rule change. */
  pilot?: PublicationPilot;
  commandKey: string;
}

export interface PublishPackageResult {
  packageId: string;
  revision: number;
  sha256: string;
  readyIds: string[];
  /** True when this request returned an existing revision instead of writing one. */
  reused: boolean;
}

export interface SetVerificationProfileInput {
  profileRev: number;
  imageDigest: string;
  suiteRef: string;
  suiteDigest: string;
  trustedEntry: string;
  requiredAssertions?: readonly string[];
  auxiliaryCommands?: readonly string[];
}

export interface VerificationProfile extends PublicationVerification {
  projectId: string;
  updatedBy: string;
  updatedAt: string;
}

export interface PublishDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

/** Which document kinds a package of this kind cannot be published without. */
const REQUIRED_DOCUMENTS: Readonly<Record<PackageKind, readonly string[]>> = {
  planning: ["requirement"],
  delivery: ["requirement", "plan"],
  change: ["requirement", "plan"],
};

/** Package kinds that freeze a verification profile (they contain verification work). */
const KINDS_WITH_VERIFICATION: readonly PackageKind[] = ["delivery", "change"];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ASSERTION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_AUXILIARY_COMMANDS = 20;
const MAX_AUXILIARY_LENGTH = 500;

const PUBLICATION_COLUMNS = `
  id, project_id, package_id, feature_id, kind, revision, sha256, snapshot,
  policy_version, documents, verification, pilot, ready_ids, published_by, published_at
`;

interface PublicationRow {
  id: string;
  project_id: string;
  package_id: string;
  feature_id: string;
  kind: string;
  revision: number;
  sha256: string;
  snapshot: PublicationSnapshot;
  policy_version: number;
  documents: PublicationDocument[];
  verification: PublicationVerification | null;
  pilot: PublicationPilot | null;
  ready_ids: string[];
  published_by: string;
  published_at: Date;
}

interface PackageRow {
  id: string;
  feature_id: string;
  kind: string;
  state: string;
  revision: number;
  version: number;
}

interface OrderRow {
  id: string;
  number: number;
  work_order_key: string;
  type: string;
  title: string;
  goal: string;
  scope: string;
  deliverables: string[];
  criteria: string[];
  inputs: Record<string, string | number | boolean | null>;
  mode: string;
  state: string;
  generation: number;
  published_revision: number | null;
}

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法标识：${String(raw).slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

function assertRevisionNo(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("revision 必须是正整数", { field: "revision" });
  }
  return raw;
}

function assertCommandKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  return raw;
}

function nonBlank(raw: unknown, field: string): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  return raw.trim();
}

/**
 * The part of a snapshot the hash covers.
 *
 * The revision number is deliberately excluded. It is an artifact of publication
 * order, not of content: hashing it would make every republication of an
 * unchanged package look like a new agreement, and "is this the same thing we
 * published last week" would have no answer. The stored snapshot keeps the
 * revision for readers; only the hash ignores it.
 */
export function publicationContent(
  snapshot: PublicationSnapshot,
): Omit<PublicationSnapshot, "revision"> {
  const { revision: _ignored, ...content } = snapshot;
  return content;
}

/**
 * The publication hash.
 *
 * Taken over the canonical JSON of the content, so key order cannot change the
 * answer and any field that moves the hash is a field a runner could act on.
 */
export function snapshotHash(snapshot: PublicationSnapshot): string {
  return hashRequest(canonicalJson(publicationContent(snapshot)));
}

/**
 * Read a stored revision back and confirm it still hashes to what was recorded.
 *
 * This is the cheap half of "historical hashes stay consistent": if someone
 * edits the jsonb out of band the mismatch surfaces on read instead of at the
 * point where a runner is told to reproduce a build.
 */
export function verifyStoredSnapshot(row: { snapshot: PublicationSnapshot; sha256: string }): void {
  const actual = snapshotHash(row.snapshot);
  if (actual !== row.sha256) {
    throw apiError.internal(
      "已发布任务包的快照与记录的哈希不一致，已拒绝返回；这份记录已被改动，不能作为派工依据",
    );
  }
}

function toPublication(row: PublicationRow): PackagePublication {
  return {
    id: row.id,
    projectId: row.project_id,
    packageId: row.package_id,
    featureId: row.feature_id,
    kind: row.kind as PackageKind,
    revision: row.revision,
    sha256: row.sha256,
    snapshot: row.snapshot,
    policyVersion: row.policy_version,
    documents: row.documents,
    verification: row.verification,
    pilot: row.pilot,
    readyIds: row.ready_ids,
    publishedBy: row.published_by,
    publishedAt: row.published_at.toISOString(),
  };
}

function toPublicationOrder(row: OrderRow): PublicationOrder {
  return {
    workOrderId: row.id,
    number: row.number,
    key: row.work_order_key,
    type: row.type,
    title: row.title,
    goal: row.goal,
    scope: row.scope,
    deliverables: [...row.deliverables],
    criteria: [...row.criteria],
    inputs: { ...row.inputs },
    mode: row.mode,
    generation: row.generation,
  };
}

async function readPackageForUpdate(
  client: PoolClient,
  projectId: string,
  packageId: string,
): Promise<PackageRow> {
  const rows = await client.query<PackageRow>(
    `SELECT id, feature_id, kind, state, revision, version
       FROM task_packages
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, packageId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw apiError.notFound("任务包不存在或无权访问");
  return row;
}

async function readOrders(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
): Promise<OrderRow[]> {
  const rows = await client.query<OrderRow>(
    // `FOR UPDATE OF w`：发布要把每张工单推到 `ready`，所以必须先锁住它们。
    // 不锁的话，读完 `draft` 之后到写回之间，并发的派工或人工开工可能已经把
    // 工单推进到 `queued`/`running`，这次发布就会把它覆写回 `ready` ——
    // 同一条工单于是可以被派第二次。按 id 排序加锁，避免与其它写路径反向。
    `SELECT w.id, w.number, w.work_order_key, w.type, w.title, w.goal, w.scope,
            w.deliverables, w.criteria, w.inputs, w.mode, w.state, w.generation,
            w.published_revision
       FROM task_package_items i
       JOIN work_orders w ON w.project_id = i.project_id AND w.id = i.work_order_id
      WHERE i.package_id = $1
      ORDER BY i.ordinal
        FOR UPDATE OF w`,
    [packageId],
  );
  if (rows.rows.length === 0) {
    throw new ApiError("VALIDATION_FAILED", "任务包里没有工单，无法发布", { field: "workOrderIds" });
  }
  return rows.rows;
}

/**
 * Approved documents the package rests on.
 *
 * Only approved revisions count. A draft requirement is a proposal; publishing a
 * package against it would freeze "what we think we might want" and call it the
 * agreement.
 */
async function readApprovedDocuments(
  client: Pick<PoolClient, "query">,
  projectId: string,
  featureId: string,
): Promise<PublicationDocument[]> {
  const rows = await client.query<{
    id: string;
    kind: string;
    approved_rev: number;
    sha256: string;
  }>(
    `SELECT d.id, d.kind, d.approved_rev, r.sha256
       FROM documents d
       JOIN document_revisions r
         ON r.document_id = d.id AND r.rev = d.approved_rev
      WHERE d.project_id = $1 AND d.feature_id = $2 AND d.approved_rev IS NOT NULL
      ORDER BY d.kind`,
    [projectId, featureId],
  );
  return rows.rows.map((row) => ({
    documentId: row.id,
    kind: row.kind,
    revision: row.approved_rev,
    sha256: row.sha256,
  }));
}

function assertRequiredDocuments(kind: PackageKind, documents: readonly PublicationDocument[]): void {
  const present = new Set(documents.map((document) => document.kind));
  const missing = REQUIRED_DOCUMENTS[kind].filter((required) => !present.has(required));
  if (missing.length === 0) return;
  throw new ApiError(
    "DEPENDENCY_NOT_READY",
    kind === "planning"
      ? "该功能没有已批准的需求文档，规划任务包不能发布；请先审批需求"
      : "交付任务包需要已批准的需求与实施方案；请先审批这两份文档",
    { field: "documents", missing, required: REQUIRED_DOCUMENTS[kind] },
  );
}

async function readDependencies(
  client: Pick<PoolClient, "query">,
  projectId: string,
  workOrderIds: readonly string[],
): Promise<PublicationDependency[]> {
  if (workOrderIds.length === 0) return [];
  const rows = await client.query<{
    work_order_id: string;
    depends_on_id: string;
    required_artifacts: string[];
  }>(
    `SELECT work_order_id, depends_on_id, required_artifacts
       FROM work_order_dependencies
      WHERE project_id = $1 AND work_order_id = ANY($2::uuid[])
      ORDER BY work_order_id, depends_on_id`,
    [projectId, [...workOrderIds]],
  );
  return rows.rows.map((row) => ({
    workOrderId: row.work_order_id,
    dependsOnId: row.depends_on_id,
    requiredArtifacts: [...row.required_artifacts],
  }));
}

/**
 * Which of these orders can start the moment the package is published.
 *
 * "Ready" here means only "nothing upstream is still unfinished". Whether an
 * instance can take it is a dispatch question, and answering it here would make
 * the publication result depend on the cluster's mood at publish time.
 */
async function readReadyIds(
  client: Pick<PoolClient, "query">,
  projectId: string,
  workOrderIds: readonly string[],
): Promise<string[]> {
  if (workOrderIds.length === 0) return [];
  const rows = await client.query<{ work_order_id: string }>(
    `SELECT DISTINCT d.work_order_id
       FROM work_order_dependencies d
       JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.depends_on_id
      WHERE d.project_id = $1
        AND d.work_order_id = ANY($2::uuid[])
        AND w.state IS DISTINCT FROM 'done'`,
    [projectId, [...workOrderIds]],
  );
  const blocked = new Set(rows.rows.map((row) => row.work_order_id));
  return workOrderIds.filter((id) => !blocked.has(id));
}

async function readVerificationProfile(
  client: Pick<PoolClient, "query">,
  projectId: string,
): Promise<PublicationVerification | null> {
  const rows = await client.query<{
    profile_rev: number;
    image_digest: string;
    suite_ref: string;
    suite_digest: string;
    trusted_entry: string;
    required_assertions: string[];
    auxiliary_commands: string[];
  }>(
    `SELECT profile_rev, image_digest, suite_ref, suite_digest, trusted_entry,
            required_assertions, auxiliary_commands
       FROM verification_profiles
      WHERE project_id = $1`,
    [projectId],
  );
  const row = rows.rows[0];
  if (row === undefined) return null;
  return {
    profileRev: row.profile_rev,
    imageDigest: row.image_digest,
    suiteRef: row.suite_ref,
    suiteDigest: row.suite_digest,
    trustedEntry: row.trusted_entry,
    requiredAssertions: [...row.required_assertions],
    auxiliaryCommands: [...row.auxiliary_commands],
  };
}

/**
 * Every required assertion must be named by at least one order's criteria.
 *
 * Matching is by the assertion id appearing in a criterion line. It is a text
 * check rather than a structural one because criteria are written by people, and
 * a stricter shape would reject the honest criterion "AC-07 holds" over its
 * punctuation. What it does catch is the case the rule exists for: a suite that
 * is green about something the package never asked to verify.
 */
function assertAssertionCoverage(
  verification: PublicationVerification,
  orders: readonly OrderRow[],
): void {
  const corpus = orders
    .flatMap((order) => [...order.criteria, ...order.deliverables])
    .join("\n");
  const uncovered = verification.requiredAssertions.filter(
    (assertion) => !corpus.includes(assertion),
  );
  if (uncovered.length === 0) return;
  throw new ApiError(
    "VALIDATION_FAILED",
    `验证配置要求覆盖验收条件 ${uncovered.join("、")}，但任务包里没有任何工单的验收标准提到它们；请补齐验收标准或调整验证配置`,
    { field: "verification", uncovered },
  );
}

function assertPilot(raw: unknown): PublicationPilot | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") {
    throw apiError.validation("pilot 必须是对象", { field: "pilot" });
  }
  const value = raw as Record<string, unknown>;
  const caseMaintainer = nonBlank(value.caseMaintainer, "pilot.caseMaintainer");
  const ruleChangeApprover = nonBlank(value.ruleChangeApprover, "pilot.ruleChangeApprover");
  if (caseMaintainer === ruleChangeApprover) {
    // The two roles exist so a rule change is reviewed by someone other than the
    // person who wrote the cases. Letting one person hold both silently removes
    // the check while leaving the record looking complete.
    throw new ApiError(
      "VALIDATION_FAILED",
      "试点发布要求独立用例维护人与测试规则变更批准人不是同一人",
      { field: "pilot.ruleChangeApprover", caseMaintainer, ruleChangeApprover },
    );
  }
  return { caseMaintainer, ruleChangeApprover };
}

function assertAssertions(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("requiredAssertions 必须是数组", { field: "requiredAssertions" });
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== "string" || !ASSERTION_PATTERN.test(entry.trim())) {
      throw apiError.validation(`requiredAssertions[${index}] 不是合法的验收条件标识`, {
        field: `requiredAssertions[${index}]`,
      });
    }
    const value = entry.trim();
    if (seen.has(value)) {
      throw apiError.validation(`验收条件重复：${value}`, { field: `requiredAssertions[${index}]` });
    }
    seen.add(value);
    result.push(value);
  }
  return result;
}

function assertAuxiliary(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("auxiliaryCommands 必须是数组", { field: "auxiliaryCommands" });
  }
  if (raw.length > MAX_AUXILIARY_COMMANDS) {
    throw apiError.validation(`辅助命令最多 ${MAX_AUXILIARY_COMMANDS} 条`, {
      field: "auxiliaryCommands",
    });
  }
  return raw.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "" || entry.length > MAX_AUXILIARY_LENGTH) {
      throw apiError.validation(`auxiliaryCommands[${index}] 必须是 1..${MAX_AUXILIARY_LENGTH} 字符的字符串`, {
        field: `auxiliaryCommands[${index}]`,
      });
    }
    return entry;
  });
}

/** Register the read-only verification profile a project's test packages freeze. */
export async function setVerificationProfile(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
  input: SetVerificationProfileInput,
): Promise<VerificationProfile> {
  // Who may register the trusted config is the project owner: the profile names
  // the image and entry point the cluster will actually run, so it is a
  // deployment decision, not an authoring one.
  await requireProjectRole(deps, principal, projectId, "project.manageMembers");

  if (!Number.isInteger(input?.profileRev) || input.profileRev < 1) {
    throw apiError.validation("profileRev 必须是正整数", { field: "profileRev" });
  }
  const imageDigest = nonBlank(input.imageDigest, "imageDigest");
  if (!/^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/.test(imageDigest)) {
    throw apiError.validation("imageDigest 必须是 repo@sha256:<64 位十六进制> 的不可变引用", {
      field: "imageDigest",
    });
  }
  const suiteRef = nonBlank(input.suiteRef, "suiteRef");
  const suiteDigest = nonBlank(input.suiteDigest, "suiteDigest").toLowerCase();
  if (!SHA256_PATTERN.test(suiteDigest)) {
    throw apiError.validation("suiteDigest 必须是 64 位十六进制", { field: "suiteDigest" });
  }
  const trustedEntry = nonBlank(input.trustedEntry, "trustedEntry");
  const requiredAssertions = assertAssertions(input.requiredAssertions);
  const auxiliaryCommands = assertAuxiliary(input.auxiliaryCommands);
  const now = (deps.now ?? (() => new Date()))();

  await deps.pool.query(
    `INSERT INTO verification_profiles
       (project_id, profile_rev, image_digest, suite_ref, suite_digest, trusted_entry,
        required_assertions, auxiliary_commands, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::text[], $9, $10)
     ON CONFLICT (project_id) DO UPDATE
        SET profile_rev = EXCLUDED.profile_rev,
            image_digest = EXCLUDED.image_digest,
            suite_ref = EXCLUDED.suite_ref,
            suite_digest = EXCLUDED.suite_digest,
            trusted_entry = EXCLUDED.trusted_entry,
            required_assertions = EXCLUDED.required_assertions,
            auxiliary_commands = EXCLUDED.auxiliary_commands,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at`,
    [
      projectId,
      input.profileRev,
      imageDigest,
      suiteRef,
      suiteDigest,
      trustedEntry,
      requiredAssertions,
      auxiliaryCommands,
      principal.id,
      now,
    ],
  );

  return {
    projectId,
    profileRev: input.profileRev,
    imageDigest,
    suiteRef,
    suiteDigest,
    trustedEntry,
    requiredAssertions,
    auxiliaryCommands,
    updatedBy: principal.id,
    updatedAt: now.toISOString(),
  };
}

/** Read the registered profile, or null when the project has none. */
export async function readVerificationProfileFor(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
): Promise<VerificationProfile | null> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const rows = await deps.pool.query<{
    profile_rev: number;
    image_digest: string;
    suite_ref: string;
    suite_digest: string;
    trusted_entry: string;
    required_assertions: string[];
    auxiliary_commands: string[];
    updated_by: string;
    updated_at: Date;
  }>(
    `SELECT profile_rev, image_digest, suite_ref, suite_digest, trusted_entry,
            required_assertions, auxiliary_commands, updated_by, updated_at
       FROM verification_profiles WHERE project_id = $1`,
    [projectId],
  );
  const row = rows.rows[0];
  if (row === undefined) return null;
  return {
    projectId,
    profileRev: row.profile_rev,
    imageDigest: row.image_digest,
    suiteRef: row.suite_ref,
    suiteDigest: row.suite_digest,
    trustedEntry: row.trusted_entry,
    requiredAssertions: [...row.required_assertions],
    auxiliaryCommands: [...row.auxiliary_commands],
    updatedBy: row.updated_by,
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Publish a package draft.
 *
 * The package row is locked first (matching the draft editor's lock order), so
 * two publishers cannot both decide they hold "the" draft. Each work order is
 * locked next, because its state and `published_revision` move here and a
 * concurrent start must not be able to slip in between the check and the write.
 */
export async function publishPackage(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  input: PublishPackageInput,
): Promise<PublishPackageResult> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_WRITE_PERMISSION);

  const id = assertUuid(packageId, "packageId");
  const commandKey = assertCommandKey(input?.commandKey);
  const pilot = assertPilot(input.pilot);
  const newId = deps.newId ?? (() => randomUUID());
  const now = (deps.now ?? (() => new Date()))();

  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({ projectId, packageId: id, policyVersion: PUBLICATION_POLICY_VERSION, pilot }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "package.publish", resourceId: id },
      commandKey,
      fingerprint,
      async () => {
        const pkg = await readPackageForUpdate(client, projectId, id);
        if (pkg.state === "superseded") {
          throw new ApiError("CONFLICT", "任务包已被新修订替代，不能再发布；请从当前草稿重建", {
            packageId: id,
          });
        }
        const kind = pkg.kind as PackageKind;
        if (!PACKAGE_KINDS.includes(kind)) {
          throw new ApiError("VALIDATION_FAILED", `任务包类型未知：${pkg.kind}`, { field: "kind" });
        }

        const orders = await readOrders(client, projectId, id);
        const documents = await readApprovedDocuments(client, projectId, pkg.feature_id);
        assertRequiredDocuments(kind, documents);

        const verification = KINDS_WITH_VERIFICATION.includes(kind)
          ? await readVerificationProfile(client, projectId)
          : null;
        if (KINDS_WITH_VERIFICATION.includes(kind)) {
          if (verification === null) {
            throw new ApiError(
              "DEPENDENCY_NOT_READY",
              "该任务包包含测试或验收工作，但项目还没有登记验证配置；缺少配置时发布等于声称有覆盖却没有",
              { field: "verification" },
            );
          }
          if (verification.requiredAssertions.length === 0) {
            throw new ApiError(
              "VALIDATION_FAILED",
              "验证配置没有列出必选断言；空清单会让「全部覆盖」在没有检查的情况下成立",
              { field: "verification" },
            );
          }
          assertAssertionCoverage(verification, orders);
        }
        if (kind === "change" && pilot === null) {
          throw new ApiError(
            "VALIDATION_FAILED",
            "变更任务包必须记录试点信息：独立用例维护人与测试规则变更批准人",
            { field: "pilot" },
          );
        }

        // Work orders may enter as drafts (first publication) or already be
        // ready under an earlier revision of this same package (a new
        // revision). Anything else is someone else's move — a running order
        // cannot be re-pointed at new text.
        for (const order of orders) {
          const state = order.state as WorkOrderState;
          if (state === "draft") continue;
          const republished = state === "ready" && order.published_revision !== null;
          if (republished) continue;
          throw new ApiError(
            "CONFLICT",
            `工单 ${order.work_order_key} 处于 ${state}，只有草稿工单（或本包上一修订已发布的工单）可以被打包发布`,
            { field: "workOrderIds", workOrderId: order.id, state },
          );
        }

        const dependencies = await readDependencies(
          client,
          projectId,
          orders.map((order) => order.id),
        );

        const revision = pkg.revision + 1;
        const snapshot: PublicationSnapshot = {
          packageId: id,
          projectId,
          featureId: pkg.feature_id,
          kind,
          revision,
          policyVersion: PUBLICATION_POLICY_VERSION,
          documents,
          verification,
          pilot,
          orders: orders.map(toPublicationOrder),
          dependencies,
        };
        const sha256 = snapshotHash(snapshot);

        const readyIds = await readReadyIds(
          client,
          projectId,
          orders.map((order) => order.id),
        );

        // Publishing again with the same content is not a new revision. The
        // content is the identity: a second identical snapshot would make
        // "which revision is this work order running under" ambiguous while
        // telling us nothing new.
        const existing = await client.query<PublicationRow>(
          `SELECT ${PUBLICATION_COLUMNS}
             FROM package_publications
            WHERE package_id = $1 AND sha256 = $2
            ORDER BY revision DESC LIMIT 1`,
          [id, sha256],
        );
        if (existing.rows[0] !== undefined) {
          return {
            packageId: id,
            revision: existing.rows[0].revision,
            sha256,
            readyIds: [...existing.rows[0].ready_ids],
            reused: true,
          } satisfies PublishPackageResult;
        }

        // A second publication with different content is the *next revision of
        // the same package*, not a new package. Creating a new row would split
        // one agreement into two identities and the older work orders would
        // point at a package that no longer has a successor.
        const publicationId = newId();
        await client.query(
          `INSERT INTO package_publications
             (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot,
              policy_version, documents, verification, pilot, ready_ids, published_by, published_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::uuid[], $14, $15)`,
          [
            publicationId,
            projectId,
            id,
            pkg.feature_id,
            kind,
            revision,
            sha256,
            JSON.stringify(snapshot),
            PUBLICATION_POLICY_VERSION,
            JSON.stringify(documents),
            verification === null ? null : JSON.stringify(verification),
            pilot === null ? null : JSON.stringify(pilot),
            readyIds,
            principal.id,
            now,
          ],
        );

        for (const order of orders) {
          // `publish` is only legal from draft; the gate above already refused
          // every other incoming state, so this update is the transition.
          const moved = await client.query(
            `UPDATE work_orders
                SET state = 'ready', published_revision = $3, version = version + 1, updated_at = $4
              WHERE project_id = $1 AND id = $2 AND state IN ('draft', 'ready')
              RETURNING id`,
            [projectId, order.id, revision, now],
          );
          if (moved.rowCount === 0) {
            // 锁在手里还是没更新到：工单在本次事务之前就已经离开 draft/ready。
            // 这不是「已经发布过」，是「有人先开工了」，必须整体回滚让调用方重来。
            throw new ApiError(
              "CONFLICT",
              `工单 ${order.work_order_key} 已经被推进到 ${order.state}，不能再发布；请刷新后重试`,
              { workOrderId: order.id, state: order.state, reason: "order-not-draft" },
            );
          }
        }

        await client.query(
          `UPDATE task_packages
              SET state = 'published', revision = $2, version = version + 1, updated_at = $3
            WHERE project_id = $1 AND id = $4`,
          [projectId, revision, now, id],
        );

        const touched = await client.query<{ version: number }>(
          "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
          [projectId],
        );
        await appendProjectEvent(client, {
          projectId,
          type: "package.published",
          resourceId: id,
          version: touched.rows[0]?.version ?? 1,
          summary: {
            revision,
            kind,
            sha256,
            items: orders.length,
            ready: readyIds.length,
            policyVersion: PUBLICATION_POLICY_VERSION,
          },
        });

        return {
          packageId: id,
          revision,
          sha256,
          readyIds,
          reused: false,
        } satisfies PublishPackageResult;
      },
    );
    return outcome.value;
  });
}

/**
 * Read one published revision, or the latest one.
 *
 * The stored hash is re-derived on every read, so a snapshot edited underneath
 * us fails loudly here instead of quietly being handed to a runner as evidence.
 */
export async function readPublication(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  revision?: number,
): Promise<PackagePublication> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const id = assertUuid(packageId, "packageId");
  const rows =
    revision === undefined
      ? await deps.pool.query<PublicationRow>(
          `SELECT ${PUBLICATION_COLUMNS} FROM package_publications
            WHERE project_id = $1 AND package_id = $2 ORDER BY revision DESC LIMIT 1`,
          [projectId, id],
        )
      : await deps.pool.query<PublicationRow>(
          `SELECT ${PUBLICATION_COLUMNS} FROM package_publications
            WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
          [projectId, id, assertRevisionNo(revision)],
        );
  const row = rows.rows[0];
  if (row === undefined) throw apiError.notFound("该任务包还没有发布记录");
  verifyStoredSnapshot({ snapshot: row.snapshot, sha256: row.sha256 });
  return toPublication(row);
}

/** Every published revision of a package, newest first. */
export async function listPublications(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
): Promise<PackagePublication[]> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const id = assertUuid(packageId, "packageId");
  const rows = await deps.pool.query<PublicationRow>(
    `SELECT ${PUBLICATION_COLUMNS} FROM package_publications
      WHERE project_id = $1 AND package_id = $2 ORDER BY revision DESC`,
    [projectId, id],
  );
  return rows.rows.map((row) => {
    verifyStoredSnapshot({ snapshot: row.snapshot, sha256: row.sha256 });
    return toPublication(row);
  });
}

/** The publication a work order was dispatched under, when it has one. */
export async function readPublicationForOrder(
  deps: PublishDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<PackagePublication | null> {
  await requireProjectRole(deps, principal, projectId, PACKAGE_READ_PERMISSION);
  const id = assertUuid(workOrderId, "workOrderId");
  const rows = await deps.pool.query<PublicationRow>(
    `SELECT ${PUBLICATION_COLUMNS} FROM package_publications p
      WHERE p.project_id = $1
        AND EXISTS (
          SELECT 1 FROM task_package_items i
           WHERE i.package_id = p.package_id AND i.work_order_id = $2
        )
      ORDER BY p.revision DESC LIMIT 1`,
    [projectId, id],
  );
  const row = rows.rows[0];
  if (row === undefined) return null;
  verifyStoredSnapshot({ snapshot: row.snapshot, sha256: row.sha256 });
  return toPublication(row);
}

/** Permission used by the publish endpoint, re-exported for the router. */
export const PUBLISH_PERMISSION: ProjectPermission = PACKAGE_WRITE_PERMISSION;
