/**
 * Enqueueing a dispatch: turning "this order, on this machine, now" into a row.
 *
 * ## What a run is
 *
 * One `runs` row is one *intent to execute a frozen text*. Everything the runner
 * will need — the order body, the approved documents, the commit, the instance
 * configuration — is copied into `spec` at enqueue time rather than joined at
 * claim time. The reason is narrow and practical: an order gets re-published and
 * an instance gets reconfigured, and neither may retroactively change what
 * yesterday's run was asked to do.
 *
 * ## Why the duplicate guard is an index and not a check
 *
 * The acceptance criterion is "two operators dispatching the same order at the
 * same time produce exactly one active run". A `SELECT ... WHERE state IN (...)`
 * followed by an `INSERT` cannot deliver that: between the two statements another
 * transaction may insert, and the check that passed is not the state that gets
 * written. `runs_one_active_per_order` makes the database enforce it, and this
 * module translates the resulting unique violation into `ACTIVE_RUN_EXISTS` so
 * callers see one stable answer instead of a 500.
 *
 * ## Why every refusal has its own code
 *
 * A dispatch that fails says *what* is missing, because the operator's next
 * action differs completely between "choose an instance", "record a baseline"
 * and "wait until the freeze is lifted". The four refusal families below are
 * therefore separate:
 *
 *   * `ACTIVE_RUN_EXISTS`  — nothing to do; a run is already in flight (409)
 *   * `PACKAGE_FROZEN`     — an owner must publish a new revision (409)
 *   * `DEPENDENCY_NOT_READY` — the plan says not yet (409)
 *   * malformed input      — the request is wrong (422)
 *
 * ## Lock order
 *
 * `capacity row → project → work order → run`. This module takes the project
 * lock first, then the work order lock, and only then calls `appendProjectEvent`
 * (which re-takes the project lock — a no-op inside the same transaction). The
 * order is not decorative: taking the work order lock first and reaching for the
 * project lock afterwards deadlocks against a concurrent `appendProjectEvent`.
 */

import type { Pool, PoolClient } from "pg";

import { dependencyStatus, type DependencyActual, type DependencyDecl } from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import type { PackageKind } from "../packages/draft.ts";

/** Dispatching is deciding who runs the work, not editing it. */
export const DISPATCH_PERMISSION: ProjectPermission = "workOrder.dispatch";

/** The one conflict code for "a run is already in flight for this order". */
export const ACTIVE_RUN_EXISTS = "ACTIVE_RUN_EXISTS";

/** States that occupy the order: while any of these holds, no second run. */
export const ACTIVE_RUN_STATES = ["queued", "claimed", "running", "stopping"] as const;

/** The state a run is created in. It becomes `claimed` in RP-Q02. */
export const INITIAL_RUN_STATE = "queued";

/** The event type written on every successful enqueue. */
export const RUN_ENQUEUED_EVENT = "run.enqueued";

/** Only a published, dispatchable order may be dispatched. */
export const DISPATCHABLE_ORDER_STATES = ["ready"] as const;

/** Closed orders keep their history; they never gain a run. */
export const CLOSED_ORDER_STATES = ["done", "canceled"] as const;

export const DEFAULT_RUN_PAGE_SIZE = 20;
export const MAX_RUN_PAGE_SIZE = 100;
export const MAX_DISPATCH_NOTE_LENGTH = 500;

/** Bumped when the `spec` shape changes in a way a runner must notice. */
export const RUN_SPEC_SCHEMA_VERSION = 1;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE = new Set<string>(ACTIVE_RUN_STATES);
const CLOSED = new Set<string>(CLOSED_ORDER_STATES);

/**
 * The frozen instruction handed to the runner.
 *
 * Deliberately **not** included: prompts, model transcripts, environment
 * variable values, credential material. `envRefs` and `credentialRef` are names;
 * the runner resolves them from its own store. See the CHECK constraint on
 * `runs.spec`, which refuses a spec that smuggles material in.
 */
export interface RunSpec {
  schemaVersion: number;
  projectId: string;
  workOrderId: string;
  workOrderKey: string;
  number: number;
  type: string;
  title: string;
  goal: string;
  scope: string;
  deliverables: readonly string[];
  criteria: readonly string[];
  inputs: Readonly<Record<string, string | number | boolean | null>>;
  featureId: string;
  /** The generation of the order text this run was dispatched against. */
  generation: number;
  orderVersion: number;
  package: {
    packageId: string;
    kind: PackageKind;
    revision: number;
    sha256: string;
    /** Revision numbers of this package that were frozen when enqueued. */
    frozenRevisions: readonly number[];
  };
  documents: readonly RunSpecDocument[];
  repository: { id: string; name: string; ref: string; sha: string };
  harness: {
    instanceId: string;
    name: string;
    kind: string;
    configVersion: number;
    model: string;
    reasoningEffort: string | null;
    imageDigest: string;
    executable: string;
    args: readonly string[];
    envRefs: readonly string[];
    credentialRef: string | null;
    concurrency: number;
  };
}

export interface RunSpecDocument {
  documentId: string;
  kind: string;
  revision: number;
  sha256: string;
}

/** A run as the control plane reads it back. */
export interface RunRecord {
  id: string;
  projectId: string;
  workOrderId: string;
  packageId: string;
  publicationRevision: number;
  publicationSha256: string;
  generation: number;
  orderVersion: number;
  state: string;
  baseline: { repositoryId: string; ref: string; sha: string };
  instanceId: string;
  instanceConfigVersion: number;
  specHash: string;
  spec: RunSpec;
  queueSeq: string;
  enqueuedBy: string;
  enqueuedAt: string;
}

export interface DispatchInput {
  /** The order version the caller believes it is dispatching. */
  expectedVersion: number;
  /** The generation the caller believes the order text is at. */
  generation: number;
  /** Free-form note for the audit trail; never a payload. */
  note?: string;
  commandKey: string;
}

export interface DispatchResult {
  runId: string;
  workOrderId: string;
  state: string;
  queueSeq: string;
  specHash: string;
  enqueuedAt: string;
  /** The order version after the dispatch (queued), so callers can chain. */
  workOrderVersion: number;
  /** True when an idempotent replay produced this outcome instead of a new run. */
  reused: boolean;
}

export interface DispatchDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

export interface ListRunsQuery {
  workOrderId?: string;
  state?: string;
  limit?: number;
  /** Keyset cursor: the `queue_seq` of the last row already seen. */
  cursor?: string;
}

export interface RunPage {
  runs: readonly RunRecord[];
  nextCursor: string | null;
  hasMore: boolean;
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
  feature_id: string;
  state: string;
  mode: string;
  generation: number;
  version: number;
  published_revision: number | null;
}

interface PublicationRow {
  package_id: string;
  revision: number;
  sha256: string;
  kind: string;
  documents: RunSpecDocument[];
}

interface DependencyRow {
  depends_on_id: string;
  required_artifacts: string[];
  state: string | null;
}

interface BaselineRow {
  repository_id: string;
  repository_name: string;
  ref: string;
  sha: string;
}

interface HarnessRow {
  instance_id: string;
  instance_name: string;
  instance_kind: string;
  config_version: number;
  model: string;
  reasoning_effort: string | null;
  enabled: boolean;
  status: string | null;
  reason_code: string | null;
  config: Record<string, unknown>;
}

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  package_id: string;
  publication_revision: number;
  publication_sha256: string;
  generation: number;
  order_version: number;
  state: string;
  baseline_repository_id: string;
  baseline_ref: string;
  baseline_sha: string;
  instance_id: string;
  instance_config_version: number;
  spec: RunSpec;
  spec_hash: string;
  queue_seq: string;
  enqueued_by: string;
  enqueued_at: Date;
}

export const RUN_COLUMNS = `id, project_id, work_order_id, package_id, publication_revision,
       publication_sha256, generation, order_version, state, baseline_repository_id,
       baseline_ref, baseline_sha, instance_id, instance_config_version, spec, spec_hash,
       queue_seq, enqueued_by, enqueued_at`;

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertPositive(raw: unknown, field: string): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation(`${field} 必须是正整数`, { field });
  }
  return raw as number;
}

function assertNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("note 必须是字符串", { field: "note" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_DISPATCH_NOTE_LENGTH) {
    throw apiError.validation(`note 最多 ${MAX_DISPATCH_NOTE_LENGTH} 个字符`, { field: "note" });
  }
  return trimmed;
}

function assertCommandKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  if (raw.length > 200) {
    throw apiError.validation("commandKey 最多 200 个字符", { field: "commandKey" });
  }
  return raw;
}

/** The hash of a spec. Covers the whole object; nothing about it is optional. */
export function runSpecHash(spec: RunSpec): string {
  return hashRequest(canonicalJson(spec));
}

/**
 * Recomputes a stored spec's hash and refuses to hand back one that changed.
 *
 * A run's spec is what the runner was told to do. If it no longer hashes the
 * same, someone edited the record, and continuing would mean executing a
 * different instruction than the one that was authorized.
 */
export function verifyRunSpec(input: { spec: RunSpec; specHash: string }): RunSpec {
  const actual = runSpecHash(input.spec);
  if (actual !== input.specHash) {
    throw apiError.internal(
      "这次运行的派工规格与记录的哈希不一致，已拒绝返回；记录被改动过，不能作为执行依据",
    );
  }
  return input.spec;
}

function toSpecDocument(raw: unknown): RunSpecDocument | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const documentId = record.documentId;
  const kind = record.kind;
  const revision = record.revision;
  const sha256 = record.sha256;
  if (typeof documentId !== "string" || typeof kind !== "string") return null;
  if (!Number.isInteger(revision) || (revision as number) < 1) return null;
  if (typeof sha256 !== "string") return null;
  return { documentId, kind, revision: revision as number, sha256 };
}

function toRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    packageId: row.package_id,
    publicationRevision: row.publication_revision,
    publicationSha256: row.publication_sha256,
    generation: row.generation,
    orderVersion: row.order_version,
    state: row.state,
    baseline: {
      repositoryId: row.baseline_repository_id,
      ref: row.baseline_ref,
      sha: row.baseline_sha,
    },
    instanceId: row.instance_id,
    instanceConfigVersion: row.instance_config_version,
    specHash: row.spec_hash,
    spec: verifyRunSpec({ spec: row.spec, specHash: row.spec_hash }),
    queueSeq: row.queue_seq,
    enqueuedBy: row.enqueued_by,
    enqueuedAt: row.enqueued_at.toISOString(),
  };
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

/**
 * The active run for an order, if any.
 *
 * Called by RP-Q02 before leasing and by RP-Q05 before stopping: both must share
 * one definition of "active", or a stop could miss the run a claim just made.
 */
export async function activeRunForOrder(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  workOrderId: string,
): Promise<{ id: string; state: string; queueSeq: string } | null> {
  const result = await reader.query<{ id: string; state: string; queue_seq: string }>(
    `SELECT id, state, queue_seq FROM runs
      WHERE project_id = $1 AND work_order_id = $2
        AND state = ANY($3::text[])
      ORDER BY queue_seq DESC LIMIT 1`,
    [projectId, workOrderId, [...ACTIVE_RUN_STATES]],
  );
  const row = result.rows[0];
  return row === undefined ? null : { id: row.id, state: row.state, queueSeq: row.queue_seq };
}

async function readOrder(client: PoolClient, projectId: string, workOrderId: string): Promise<OrderRow> {
  const result = await client.query<OrderRow>(
    `SELECT id, number, work_order_key, type, title, goal, scope, deliverables, criteria,
            inputs, feature_id, state, mode, generation, version, published_revision
       FROM work_orders
      WHERE project_id = $1 AND id = $2
      FOR UPDATE`,
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("工单不存在或无权访问");
  return row;
}

async function readPublication(
  client: PoolClient,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<PublicationRow | null> {
  const result = await client.query<PublicationRow>(
    `SELECT package_id, revision, sha256, kind, documents
       FROM package_publications
      WHERE project_id = $1 AND package_id = $2 AND revision = $3`,
    [projectId, packageId, revision],
  );
  return result.rows[0] ?? null;
}

async function readFrozenRevisions(
  client: PoolClient,
  projectId: string,
  packageId: string,
): Promise<number[]> {
  const result = await client.query<{ revision: number }>(
    "SELECT revision FROM package_freezes WHERE project_id = $1 AND package_id = $2 ORDER BY revision",
    [projectId, packageId],
  );
  return result.rows.map((row) => row.revision);
}

async function readDependencies(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<DependencyDecl[]> {
  const result = await client.query<DependencyRow>(
    `SELECT d.depends_on_id, d.required_artifacts, w.state
       FROM work_order_dependencies d
       LEFT JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.depends_on_id
      WHERE d.project_id = $1 AND d.work_order_id = $2`,
    [projectId, workOrderId],
  );
  return result.rows.map((row) => ({
    workOrderId: row.depends_on_id,
    requiredArtifacts: row.required_artifacts,
  }));
}

async function readDependencyActuals(
  client: PoolClient,
  projectId: string,
  decls: readonly DependencyDecl[],
): Promise<DependencyActual[]> {
  if (decls.length === 0) return [];
  const result = await client.query<{ id: string; state: string }>(
    "SELECT id, state FROM work_orders WHERE project_id = $1 AND id = ANY($2::uuid[])",
    [projectId, decls.map((decl) => decl.workOrderId)],
  );
  return result.rows.map((row) => ({ workOrderId: row.id, state: row.state }));
}

/**
 * The baseline this project believes in for the run.
 *
 * A project may hold several repositories, so there is no single "the"
 * baseline. The dispatcher picks the one repository with an observed head and
 * freezes its exact SHA. With several, the deterministic pick is the first by
 * repository name — a guess, but a *stable* one, and the frozen row records
 * which one was used so the choice is auditable.
 */
async function readBaseline(client: PoolClient, projectId: string): Promise<BaselineRow[]> {
  const result = await client.query<BaselineRow>(
    `SELECT h.repository_id, r.name AS repository_name, h.ref, b.sha
       FROM repository_baseline_heads h
       JOIN repositories r ON r.id = h.repository_id
       JOIN repository_baselines b ON b.id = h.baseline_id
      WHERE r.project_id = $1
      ORDER BY r.name ASC, h.ref ASC`,
    [projectId],
  );
  return result.rows;
}

async function readNotBefore(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<Date | null> {
  const result = await client.query<{ not_before: Date | null }>(
    "SELECT not_before FROM schedule_inputs WHERE project_id = $1 AND work_order_id = $2",
    [projectId, workOrderId],
  );
  return result.rows[0]?.not_before ?? null;
}

async function readHarness(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<HarnessRow | null> {
  const result = await client.query<HarnessRow>(
    `SELECT s.instance_id, i.name AS instance_name, i.kind AS instance_kind,
            s.config_version, s.model, s.reasoning_effort, i.enabled,
            h.status, h.reason_code,
            COALESCE(v.config, '{}'::jsonb) AS config
       FROM work_order_harness_selections s
       JOIN harness_instances i ON i.id = s.instance_id
       LEFT JOIN harness_instance_health h ON h.instance_id = s.instance_id
       LEFT JOIN harness_instance_versions v
              ON v.instance_id = s.instance_id AND v.version = s.config_version
      WHERE s.project_id = $1 AND s.work_order_id = $2`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : [];
}

function numberOr(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

/**
 * Builds the frozen spec.
 *
 * Everything here is copied, never referenced: after this point the order may be
 * re-published and the instance reconfigured, and this object must still describe
 * what was authorized.
 */
function buildSpec(input: {
  projectId: string;
  order: OrderRow;
  publication: PublicationRow;
  frozenRevisions: readonly number[];
  documents: readonly RunSpecDocument[];
  baseline: BaselineRow;
  harness: HarnessRow;
}): RunSpec {
  const config = input.harness.config;
  return {
    schemaVersion: RUN_SPEC_SCHEMA_VERSION,
    projectId: input.projectId,
    workOrderId: input.order.id,
    workOrderKey: input.order.work_order_key,
    number: input.order.number,
    type: input.order.type,
    title: input.order.title,
    goal: input.order.goal,
    scope: input.order.scope,
    deliverables: stringList(input.order.deliverables),
    criteria: stringList(input.order.criteria),
    inputs: input.order.inputs ?? {},
    featureId: input.order.feature_id,
    generation: input.order.generation,
    orderVersion: input.order.version,
    package: {
      packageId: input.publication.package_id,
      kind: input.publication.kind as PackageKind,
      revision: input.publication.revision,
      sha256: input.publication.sha256,
      frozenRevisions: [...input.frozenRevisions],
    },
    documents: input.documents,
    repository: {
      id: input.baseline.repository_id,
      name: input.baseline.repository_name,
      ref: input.baseline.ref,
      sha: input.baseline.sha,
    },
    harness: {
      instanceId: input.harness.instance_id,
      name: input.harness.instance_name,
      kind: input.harness.instance_kind,
      configVersion: input.harness.config_version,
      model: input.harness.model,
      reasoningEffort: input.harness.reasoning_effort,
      imageDigest: typeof config.imageDigest === "string" ? config.imageDigest : "",
      executable: typeof config.executable === "string" ? config.executable : "",
      args: stringList(config.args),
      envRefs: stringList(config.envRefs),
      credentialRef: typeof config.credentialRef === "string" ? config.credentialRef : null,
      concurrency: numberOr(config.concurrency, 1),
    },
  };
}

/**
 * Dispatches one work order: freezes a spec and appends a queued run.
 *
 * Refusals, and why each is a different status:
 * - manual mode → 422: a human-executed order has no machine to hand to.
 * - closed order → 409: the order is over; a rerun is a new order.
 * - active run → 409 `ACTIVE_RUN_EXISTS`: nothing is wrong with the request,
 *   something is already happening.
 * - stale version/generation → 409 `STALE_VERSION`: the caller acted on text
 *   that has since changed.
 * - frozen package → 409 `PACKAGE_FROZEN`: an owner must publish a new revision.
 * - unmet prerequisite / no baseline / no instance / not before → 409
 *   `DEPENDENCY_NOT_READY`: the plan itself says "not yet".
 */
export async function dispatchWorkOrder(
  deps: DispatchDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: DispatchInput,
): Promise<DispatchResult> {
  await requireProjectRole(deps, principal, projectId, DISPATCH_PERMISSION);

  const orderId = assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertPositive(input.expectedVersion, "expectedVersion");
  const generation = assertPositive(input.generation, "generation");
  const note = assertNote(input.note);
  const commandKey = assertCommandKey(input.commandKey);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const newId = deps.newId ?? (() => crypto.randomUUID());

  const requestHash = hashRequest(
    canonicalJson({ projectId, workOrderId: orderId, expectedVersion, generation, note }),
  );

  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "workOrder.dispatch",
        resourceId: orderId,
      },
      commandKey,
      requestHash,
      async (): Promise<DispatchResult> => {
        await lockProject(client, projectId);
        const order = await readOrder(client, projectId, orderId);

        if (order.mode !== "agent") {
          throw apiError.validation("人工作业不进入派工队列；请由本人从人工入口开始", {
            field: "mode",
            mode: order.mode,
          });
        }
        if (CLOSED.has(order.state)) {
          throw new ApiError("CONFLICT", `工单已结束（${order.state}），重跑需要新建工单`, {
            workOrderId: orderId,
            state: order.state,
          });
        }
        if (ACTIVE.has(order.state)) {
          const active = await activeRunForOrder(client, projectId, orderId);
          if (active !== null) {
            throw new ApiError("CONFLICT", `工单已有进行中的运行（${active.state}），不能重复派工`, {
              code: ACTIVE_RUN_EXISTS,
              runId: active.id,
              state: active.state,
              workOrderId: orderId,
            });
          }
          throw new ApiError("CONFLICT", `工单当前处于 ${order.state}，不能派工`, {
            workOrderId: orderId,
            state: order.state,
          });
        }
        if (order.version !== expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
            { currentVersion: order.version, workOrderId: orderId },
          );
        }
        if (order.generation !== generation) {
          throw new ApiError(
            "STALE_VERSION",
            `工单正文已重新发布（当前代次 ${order.generation}），请刷新后按最新文本派工`,
            { currentGeneration: order.generation, expectedGeneration: generation, workOrderId: orderId },
          );
        }
        if (!(DISPATCHABLE_ORDER_STATES as readonly string[]).includes(order.state)) {
          throw new ApiError("CONFLICT", `工单处于 ${order.state}，只有已发布并等待执行的工单可以派工`, {
            workOrderId: orderId,
            state: order.state,
          });
        }
        if (order.published_revision === null) {
          throw apiError.dependencyNotReady("工单尚未发布，没有可执行的文本");
        }

        // The publication the order points at must still exist and be the one
        // frozen into the order. Anything else means the two drifted apart.
        const publication = await findPublicationForOrder(client, projectId, order);
        if (publication === null) {
          throw apiError.dependencyNotReady("工单指向的发布记录已不存在，无法确定执行文本");
        }

        const frozenRevisions = await readFrozenRevisions(client, projectId, publication.package_id);
        if (frozenRevisions.includes(publication.revision)) {
          throw new ApiError("CONFLICT", "任务包该修订已被冻结，不能再派发新运行；请发布新修订", {
            code: "PACKAGE_FROZEN",
            packageId: publication.package_id,
            revision: publication.revision,
            workOrderId: orderId,
          });
        }

        const decls = await readDependencies(client, projectId, orderId);
        if (decls.length > 0) {
          const actual = await readDependencyActuals(client, projectId, decls);
          const status = dependencyStatus(decls, actual);
          if (status.status !== "ready") {
            throw new ApiError("DEPENDENCY_NOT_READY", "前置工单尚未满足，不能派工", {
              workOrderId: orderId,
              status: status.status,
              reasons: status.reasons,
            });
          }
        }

        const notBefore = await readNotBefore(client, projectId, orderId);
        if (notBefore !== null && notBefore.getTime() > now.getTime()) {
          throw new ApiError("DEPENDENCY_NOT_READY", "工单尚未到可开始时间，不能提前派工", {
            workOrderId: orderId,
            notBefore: notBefore.toISOString(),
          });
        }

        const baselines = await readBaseline(client, projectId);
        const baseline = baselines[0];
        if (baseline === undefined) {
          throw new ApiError("DEPENDENCY_NOT_READY", "项目还没有登记任何仓库基线，无法确定执行起点", {
            workOrderId: orderId,
          });
        }

        const harness = await readHarness(client, projectId, orderId);
        if (harness === null) {
          throw new ApiError("DEPENDENCY_NOT_READY", "工单尚未选择执行实例，无法派工", {
            workOrderId: orderId,
          });
        }
        if (!harness.enabled) {
          throw new ApiError("CONFLICT", "选定的执行实例已停用，请改选其他实例", {
            workOrderId: orderId,
            instanceId: harness.instance_id,
          });
        }
        if (harness.status !== "ready") {
          throw new ApiError(
            "CONFLICT",
            `选定的执行实例当前不可派发（${harness.reason_code ?? harness.status ?? "未探测"}）`,
            {
              workOrderId: orderId,
              instanceId: harness.instance_id,
              status: harness.status,
              reasonCode: harness.reason_code,
            },
          );
        }

        const documents = (Array.isArray(publication.documents) ? publication.documents : [])
          .map(toSpecDocument)
          .filter((doc): doc is RunSpecDocument => doc !== null);

        const spec = buildSpec({
          projectId,
          order,
          publication,
          frozenRevisions,
          documents,
          baseline,
          harness,
        });
        if (spec.harness.imageDigest === "") {
          throw new ApiError("DEPENDENCY_NOT_READY", "执行实例缺少镜像摘要，runner 无法启动作业", {
            workOrderId: orderId,
            instanceId: harness.instance_id,
            configVersion: harness.config_version,
          });
        }
        const specHash = runSpecHash(spec);
        const runId = newId();

        let queueSeq: string;
        let enqueuedAt: Date = now;
        try {
          const inserted = await client.query<{ queue_seq: string; enqueued_at: Date }>(
            `INSERT INTO runs
                    (id, project_id, work_order_id, package_id, publication_revision,
                     publication_sha256, generation, order_version, state,
                     baseline_repository_id, baseline_ref, baseline_sha,
                     instance_id, instance_config_version, spec, spec_hash, enqueued_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17)
             RETURNING queue_seq, enqueued_at`,
            [
              runId,
              projectId,
              orderId,
              publication.package_id,
              publication.revision,
              publication.sha256,
              order.generation,
              order.version,
              INITIAL_RUN_STATE,
              baseline.repository_id,
              baseline.ref,
              baseline.sha,
              harness.instance_id,
              harness.config_version,
              JSON.stringify(spec),
              specHash,
              principal.id,
            ],
          );
          queueSeq = inserted.rows[0]?.queue_seq ?? "";
          enqueuedAt = inserted.rows[0]?.enqueued_at ?? now;
        } catch (error) {
          // The partial unique index is the actual guard; this only translates
          // its refusal into the one code the contract promises.
          if (isUniqueViolation(error)) {
            const active = await activeRunForOrder(client, projectId, orderId);
            throw new ApiError("CONFLICT", "工单已有进行中的运行，不能重复派工", {
              code: ACTIVE_RUN_EXISTS,
              runId: active?.id ?? null,
              state: active?.state ?? null,
              workOrderId: orderId,
            });
          }
          throw error;
        }

        const moved = await client.query<{ version: number }>(
          `UPDATE work_orders
              SET state = 'queued', version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2 AND version = $3
            RETURNING version`,
          [projectId, orderId, order.version],
        );
        const nextVersion = moved.rows[0]?.version ?? order.version + 1;

        await appendProjectEvent(client, {
          projectId,
          type: RUN_ENQUEUED_EVENT,
          resourceId: runId,
          version: nextVersion,
          summary: {
            runId,
            workOrderId: orderId,
            workOrderKey: order.work_order_key,
            packageId: publication.package_id,
            publicationRevision: publication.revision,
            generation: order.generation,
            specHash,
            instanceId: harness.instance_id,
            instanceConfigVersion: harness.config_version,
            baselineSha: baseline.sha,
            note,
          },
        });

        return {
          runId,
          workOrderId: orderId,
          state: INITIAL_RUN_STATE,
          queueSeq,
          specHash,
          enqueuedAt: enqueuedAt.toISOString(),
          workOrderVersion: nextVersion,
          reused: false,
        };
      },
    );

    return { ...outcome.value, reused: outcome.replayed || outcome.value.reused };
  });
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; constraint?: unknown };
  return record.code === "23505";
}

/**
 * The publication row an order points at.
 *
 * Read through `task_package_items` rather than trusting `published_revision`
 * alone: the number is the order's belief, the item row is the join, and only
 * both together say "this order is in that published package at that revision".
 */
async function findPublicationForOrder(
  client: PoolClient,
  projectId: string,
  order: OrderRow,
): Promise<PublicationRow | null> {
  const result = await client.query<PublicationRow>(
    `SELECT p.package_id, p.revision, p.sha256, p.kind, p.documents
       FROM package_publications p
       JOIN task_package_items i
         ON i.project_id = p.project_id AND i.package_id = p.package_id AND i.work_order_id = $2
      WHERE p.project_id = $1 AND p.revision = $3
      ORDER BY p.revision DESC LIMIT 1`,
    [projectId, order.id, order.published_revision],
  );
  return result.rows[0] ?? null;
}

/** One run, verified. */
export async function readRun(
  deps: DispatchDeps,
  principal: Principal,
  projectId: string,
  runId: string,
): Promise<RunRecord> {
  await requireProjectRole(deps, principal, projectId, "workOrder.read");
  const id = assertUuid(runId, "runId");
  const result = await deps.pool.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs WHERE project_id = $1 AND id = $2`,
    [projectId, id],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("运行记录不存在或不可见");
  return toRun(row);
}

/** The queue, newest first. Keyset on `queue_seq`, which never repeats. */
export async function listRuns(
  deps: DispatchDeps,
  principal: Principal,
  projectId: string,
  query: ListRunsQuery = {},
): Promise<RunPage> {
  await requireProjectRole(deps, principal, projectId, "workOrder.read");

  const limit = query.limit ?? DEFAULT_RUN_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUN_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_RUN_PAGE_SIZE} 之间的整数`, { field: "limit" });
  }
  const conditions = ["project_id = $1"];
  const values: unknown[] = [projectId];
  if (query.workOrderId !== undefined) {
    values.push(assertUuid(query.workOrderId, "workOrderId"));
    conditions.push(`work_order_id = $${values.length}`);
  }
  if (query.state !== undefined) {
    if (!(ACTIVE_RUN_STATES as readonly string[]).includes(query.state) && query.state !== "finished" &&
        query.state !== "lost" && query.state !== "canceled") {
      throw apiError.validation(`未知的运行状态：${query.state}`, { field: "state" });
    }
    values.push(query.state);
    conditions.push(`state = $${values.length}`);
  }
  if (query.cursor !== undefined) {
    const cursor = Number(query.cursor);
    if (!Number.isInteger(cursor) || cursor < 1) {
      throw apiError.validation("cursor 必须是正整数队列序号", { field: "cursor" });
    }
    values.push(cursor);
    conditions.push(`queue_seq < $${values.length}`);
  }
  values.push(limit + 1);
  const result = await deps.pool.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM runs
      WHERE ${conditions.join(" AND ")}
      ORDER BY queue_seq DESC
      LIMIT $${values.length}`,
    values,
  );
  const rows = result.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    runs: rows.map(toRun),
    nextCursor: last === undefined ? null : last.queue_seq,
    hasMore: result.rows.length > limit,
  };
}
