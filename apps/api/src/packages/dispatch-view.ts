/**
 * The read view a coordinator (or a cooperating agent) uses to dispatch work.
 *
 * Everything else in `packages/` answers "what was agreed" or "may this be
 * published". This module answers the only question a dispatcher has: *can I
 * hand this work order to a runner right now, and if not, what exactly is
 * missing?*
 *
 * Four rules shape it:
 *
 * 1. One revision, read whole. A dispatch is against a fixed text, so the view
 *    is keyed by `(package, revision)` and every order carries the `sha256` of
 *    the snapshot it came from. A dispatcher that cannot name the hash cannot
 *    prove afterwards which text it ran.
 *
 * 2. Blockers are codes, not sentences. "No harness selected" makes a scheduler
 *    retry later; "this order is already running" makes it stop; "the package
 *    was frozen" makes it escalate to a person. Those three are the same
 *    sentence to a reader and three different decisions to a machine, so each
 *    blocker is a stable code with a human message beside it.
 *
 * 3. The view never carries material a runner needs but a reader must not see.
 *    No credential reference, no executable path, no environment variable
 *    names, no instance config. The dispatcher gets the *identity* of the
 *    instance (`instanceId`, `configVersion`, `model`) and the runner resolves
 *    the rest from the catalog it already has. A view that inlined the config
 *    would become a second, unversioned copy of it.
 *
 * 4. A freeze is visible only as "blocked", never as "frozen by X because Y".
 *    The freeze record is authorization history; it belongs to the audit
 *    endpoint (RP-W07), not to a dispatch poll. The reason is deliberately
 *    withheld here — a dispatcher that learned it would start branching on
 *    prose.
 */

import type { Pool, PoolClient } from "pg";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps, ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { apiError } from "../http/errors.ts";
import { PACKAGE_READ_PERMISSION } from "./draft.ts";
import type { PackageKind } from "./draft.ts";
import { verifyStoredSnapshot } from "./publish.ts";
import type {
  PublicationDocument,
  PublicationPilot,
  PublicationSnapshot,
  PublicationVerification,
} from "./publish.ts";

/** Reading the dispatch view is reading the plan: the package read permission. */
export const DISPATCH_VIEW_PERMISSION: ProjectPermission = PACKAGE_READ_PERMISSION;

export const DEFAULT_DISPATCH_PAGE_SIZE = 20;
export const MAX_DISPATCH_PAGE_SIZE = 100;

/** The only package state a dispatch view serves. Drafts are not dispatchable. */
export const DISPATCH_PACKAGE_STATES = ["published"] as const;

/** Order states from which a dispatch may start. Mirrors RP-W01's state machine. */
export const DISPATCHABLE_ORDER_STATES = ["ready"] as const;

/** Order states that mean "something is already in flight for this order". */
export const IN_FLIGHT_ORDER_STATES = ["queued", "running", "waiting_input", "canceling"] as const;

/** Order states that mean "this order will never be dispatched again". */
export const CLOSED_ORDER_STATES = ["done", "canceled"] as const;

/**
 * Machine-readable reasons a dispatch cannot proceed.
 *
 * Closed on purpose: the coordinator branches on these, and a new prose message
 * must not silently become a new case. Adding one is a deliberate change here.
 */
export const DISPATCH_BLOCKER_CODES = [
  "noHarness",
  "harnessDisabled",
  "harnessUnhealthy",
  "noBaseline",
  "dependencyUnmet",
  "notBefore",
  "frozen",
  "alreadyInFlight",
  "orderClosed",
  "orderNotReady",
  "staleText",
  "packageSuperseded",
] as const;

export type DispatchBlockerCode = (typeof DISPATCH_BLOCKER_CODES)[number];

/**
 * One reason a dispatch is refused.
 *
 * `detail` holds scalars only. A dispatcher that wanted to act on a nested
 * structure would be re-implementing this module's judgement, and the shape of
 * that judgement has to stay in one place.
 */
export interface DispatchBlocker {
  code: DispatchBlockerCode;
  message: string;
  detail?: Readonly<Record<string, string | number | boolean | null>>;
}

/** The instance identity a dispatch copies. Never the instance configuration. */
export interface DispatchHarness {
  instanceId: string;
  instanceName: string;
  kind: string;
  configVersion: number;
  model: string;
  reasoningEffort: string | null;
}

/** One prerequisite of an order, as the dispatcher sees it. */
export interface DispatchDependency {
  workOrderId: string;
  key: string | null;
  title: string | null;
  state: string | null;
  satisfied: boolean;
  requiredArtifacts: readonly string[];
}

/** A project baseline the dispatcher may pin a run to. */
export interface DispatchBaseline {
  repositoryId: string;
  repositoryName: string;
  ref: string;
  sha: string;
  observedAt: string;
}

/** One order inside a published revision, with everything needed to dispatch it. */
export interface DispatchOrderView {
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
  /** The generation the package froze. */
  generation: number;
  /** The version a `dispatch` command must echo back. */
  version: number;
  state: string;
  publishedRevision: number | null;
  notBefore: string | null;
  harness: DispatchHarness | null;
  dependencies: readonly DispatchDependency[];
  blockers: readonly DispatchBlocker[];
  dispatchable: boolean;
}

/** A whole published revision, ready to be handed to a coordinator. */
export interface DispatchPackageView {
  projectId: string;
  packageId: string;
  featureId: string;
  kind: PackageKind;
  revision: number;
  sha256: string;
  policyVersion: number;
  packageState: string;
  packageVersion: number;
  publishedBy: string;
  publishedAt: string;
  documents: readonly PublicationDocument[];
  verification: PublicationVerification | null;
  pilot: PublicationPilot | null;
  baselines: readonly DispatchBaseline[];
  orders: readonly DispatchOrderView[];
  /** Blockers that apply to the package as a whole. */
  blockers: readonly DispatchBlocker[];
  /** Orders a dispatcher may start right now. */
  dispatchableIds: readonly string[];
  blockedIds: readonly string[];
}

/**
 * The index row for `GET /packages?state=published`.
 *
 * Deliberately thinner than `DispatchPackageView`: counting *dispatchable*
 * orders needs the per-order diagnostics (harness health, dependency states,
 * freeze rows), and doing that for a page of packages would make the list
 * endpoint slower the more the project has done. So the summary reports what the
 * package itself can prove — order count, how many orders are `ready`, and
 * package-level blockers — and says so in the field names rather than implying a
 * verdict it did not compute.
 */
export interface DispatchPackageSummary {
  packageId: string;
  featureId: string;
  kind: PackageKind;
  revision: number;
  sha256: string;
  packageState: string;
  orderCount: number;
  readyCount: number;
  publishedAt: string;
  blockers: readonly DispatchBlocker[];
  /**
   * True only when the package has at least one `ready` order *and* no
   * package-level blocker. Per-order blockers are not consulted here — use the
   * revision endpoint for a verdict.
   */
  maybeDispatchable: boolean;
}

export interface DispatchPackagePage {
  packages: readonly DispatchPackageSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ListDispatchPackagesQuery {
  /** Only `published` is accepted; the dispatch view has nothing to say about drafts. */
  state?: string;
  limit?: number;
  cursor?: string | null;
}

export interface DispatchViewDeps extends ProjectGuardDeps {
  now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_PREFIX = "pv";

const DISPATCHABLE = new Set<string>(DISPATCHABLE_ORDER_STATES);
const IN_FLIGHT = new Set<string>(IN_FLIGHT_ORDER_STATES);
const CLOSED = new Set<string>(CLOSED_ORDER_STATES);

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

function assertPageSize(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_DISPATCH_PAGE_SIZE;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_DISPATCH_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_DISPATCH_PAGE_SIZE} 之间的整数`, {
      field: "limit",
    });
  }
  return raw;
}

function assertState(raw: unknown): "published" {
  if (raw === undefined || raw === null) return "published";
  if (raw !== "published") {
    throw apiError.validation("派工视图只提供已发布的任务包；草稿还没有可派工的正文", {
      field: "state",
      supported: [...DISPATCH_PACKAGE_STATES],
    });
  }
  return "published";
}

/** Cursor over `(published_at, id)`, newest first. */
function encodeCursor(publishedAt: string, id: string): string {
  return Buffer.from(`${CURSOR_PREFIX}:${publishedAt}:${id}`, "utf8").toString("base64url");
}

function decodeCursor(raw: unknown): { publishedAt: string; id: string } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("cursor 不是合法的翻页游标", { field: "cursor" });
  }
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    throw apiError.validation("cursor 不是合法的翻页游标", { field: "cursor" });
  }
  // The timestamp itself contains colons, so the cursor is split at its two
  // outermost separators rather than on every colon.
  const first = decoded.indexOf(":");
  const last = decoded.lastIndexOf(":");
  if (first <= 0 || last <= first) {
    throw apiError.validation("cursor 不是合法的翻页游标", { field: "cursor" });
  }
  const prefix = decoded.slice(0, first);
  const publishedAt = decoded.slice(first + 1, last);
  const id = decoded.slice(last + 1);
  if (prefix !== CURSOR_PREFIX || publishedAt === "" || id === "") {
    throw apiError.validation("cursor 不是合法的翻页游标", { field: "cursor" });
  }
  const parsed = new Date(publishedAt);
  if (Number.isNaN(parsed.getTime()) || !UUID_PATTERN.test(id)) {
    throw apiError.validation("cursor 不是合法的翻页游标", { field: "cursor" });
  }
  return { publishedAt: parsed.toISOString(), id: id.toLowerCase() };
}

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
  published_by: string;
  published_at: Date;
  package_state: string;
  package_version: number;
}

const PUBLICATION_COLUMNS = `
  p.id, p.project_id, p.package_id, p.feature_id, p.kind, p.revision, p.sha256,
  p.snapshot, p.policy_version, p.documents, p.verification, p.pilot,
  p.published_by, p.published_at,
  t.state AS package_state, t.version AS package_version
`;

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
  version: number;
  published_revision: number | null;
  instance_id: string | null;
  instance_name: string | null;
  instance_kind: string | null;
  config_version: number | null;
  model: string | null;
  reasoning_effort: string | null;
  instance_enabled: boolean | null;
  instance_status: string | null;
  instance_reason: string | null;
  not_before: Date | null;
}

interface DependencyRow {
  work_order_id: string;
  depends_on_id: string;
  required_artifacts: string[];
  work_order_key: string | null;
  title: string | null;
  state: string | null;
}

interface BaselineRow {
  repository_id: string;
  repository_name: string;
  ref: string;
  sha: string;
  observed_at: Date;
}

/**
 * Reads the harness selection joined with the instance's live health.
 *
 * A selection whose instance row vanished cannot happen (the foreign key holds),
 * but a selection whose *health row* is missing can, so every health column is
 * nullable and the mapping decides what "unknown" means rather than crashing.
 */
async function readOrders(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
): Promise<OrderRow[]> {
  const result = await client.query<OrderRow>(
    `SELECT w.id, w.number, w.work_order_key, w.type, w.title, w.goal, w.scope,
            w.deliverables, w.criteria, w.inputs, w.mode, w.state, w.generation,
            w.version, w.published_revision,
            s.instance_id, i.name AS instance_name, i.kind AS instance_kind,
            s.config_version, s.model, s.reasoning_effort,
            i.enabled AS instance_enabled,
            h.status AS instance_status, h.reason_code AS instance_reason,
            si.not_before
       FROM task_package_items ti
       JOIN work_orders w ON w.project_id = ti.project_id AND w.id = ti.work_order_id
       LEFT JOIN work_order_harness_selections s
              ON s.project_id = w.project_id AND s.work_order_id = w.id
       LEFT JOIN harness_instances i ON i.id = s.instance_id
       LEFT JOIN harness_instance_health h ON h.instance_id = s.instance_id
       LEFT JOIN schedule_inputs si
              ON si.project_id = w.project_id AND si.work_order_id = w.id
      WHERE ti.project_id = $1 AND ti.package_id = $2
      ORDER BY ti.ordinal, w.number`,
    [projectId, packageId],
  );
  return result.rows;
}

async function readDependencies(
  client: Pick<PoolClient, "query">,
  projectId: string,
  workOrderIds: readonly string[],
): Promise<Map<string, DependencyRow[]>> {
  const map = new Map<string, DependencyRow[]>();
  if (workOrderIds.length === 0) return map;
  const result = await client.query<DependencyRow>(
    `SELECT d.work_order_id, d.depends_on_id, d.required_artifacts,
            w.work_order_key, w.title, w.state
       FROM work_order_dependencies d
       LEFT JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.depends_on_id
      WHERE d.project_id = $1 AND d.work_order_id = ANY($2::uuid[])
      ORDER BY d.work_order_id, w.number NULLS LAST, d.depends_on_id`,
    [projectId, [...workOrderIds]],
  );
  for (const row of result.rows) {
    const bucket = map.get(row.work_order_id);
    if (bucket === undefined) map.set(row.work_order_id, [row]);
    else bucket.push(row);
  }
  return map;
}

/**
 * Every baseline the project currently believes in.
 *
 * Read at package level, not per order: a work order does not name a repository
 * (RP-W02 deliberately left that to the run), so inventing a per-order
 * repository here would be a guess presented as a fact. The dispatcher picks the
 * baseline that matches the order's work and passes its `sha` to the runner.
 */
async function readBaselines(
  client: Pick<PoolClient, "query">,
  projectId: string,
): Promise<DispatchBaseline[]> {
  const result = await client.query<BaselineRow>(
    `SELECT h.repository_id, r.name AS repository_name, h.ref, b.sha, h.observed_at
       FROM repository_baseline_heads h
       JOIN repositories r ON r.id = h.repository_id
       JOIN repository_baselines b ON b.id = h.baseline_id
      WHERE r.project_id = $1
      ORDER BY r.name ASC, h.ref ASC`,
    [projectId],
  );
  return result.rows.map((row) => ({
    repositoryId: row.repository_id,
    repositoryName: row.repository_name,
    ref: row.ref,
    sha: row.sha,
    observedAt: row.observed_at.toISOString(),
  }));
}

/**
 * Which revisions of this package are frozen.
 *
 * Only the revision numbers are read. The freeze row also holds the reason, the
 * human who wrote it and the states it observed — all of that belongs to the
 * authorization history, and a dispatch poll must not be a side channel to it.
 */
async function readFrozenRevisions(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
): Promise<Set<number>> {
  const result = await client.query<{ revision: number }>(
    "SELECT revision FROM package_freezes WHERE project_id = $1 AND package_id = $2",
    [projectId, packageId],
  );
  return new Set(result.rows.map((row) => row.revision));
}

function dependencyDiagnostics(
  rows: readonly DependencyRow[],
): { dependencies: DispatchDependency[]; unmet: DispatchDependency[] } {
  const dependencies: DispatchDependency[] = rows.map((row) => ({
    workOrderId: row.depends_on_id,
    key: row.work_order_key,
    title: row.title,
    state: row.state,
    // A dependency whose order was deleted has no state at all. Treating that as
    // "satisfied" would let a run start against work nobody can find; treating it
    // as "unmet" surfaces it as something to repair, which is the truth.
    satisfied: row.state === "done",
    requiredArtifacts: [...row.required_artifacts],
  }));
  return { dependencies, unmet: dependencies.filter((item) => !item.satisfied) };
}

function harnessOf(row: OrderRow): DispatchHarness | null {
  if (row.instance_id === null || row.instance_name === null) return null;
  return {
    instanceId: row.instance_id,
    instanceName: row.instance_name,
    kind: row.instance_kind ?? "unknown",
    configVersion: row.config_version ?? 0,
    model: row.model ?? "",
    reasoningEffort: row.reasoning_effort,
  };
}

/**
 * Builds one order's view.
 *
 * The order of the checks is the order a dispatcher should try them in: text
 * first (is this even the current text?), then the order's own state, then the
 * machine, then the world (dependencies, dates). A dispatcher that retries on the
 * right code gets out of the loop fastest when the cheap, permanent refusals come
 * before the ones that may clear up on their own.
 */
function buildOrderView(input: {
  row: OrderRow;
  dependencies: readonly DependencyRow[];
  frozen: ReadonlySet<number>;
  hasBaseline: boolean;
  now: Date;
  frozenGeneration: number | null;
}): DispatchOrderView {
  const { row, frozen, hasBaseline, now, frozenGeneration } = input;
  const blockers: DispatchBlocker[] = [];
  const { dependencies, unmet } = dependencyDiagnostics(input.dependencies);

  // 1. Was this order re-published after the package was frozen?
  //
  //    The snapshot's generation is the one the package agreed on; the live row
  //    may have moved past it (RP-W12 bumps the generation on republish). When the
  //    two disagree the frozen text is no longer what the order says, so the
  //    dispatcher must not pick either of them.
  if (frozenGeneration !== null && row.generation !== frozenGeneration) {
    blockers.push({
      code: "staleText",
      message: `工单已重新发布（当前代次 ${row.generation}），该任务包冻结的是旧代次；请发布新的任务包`,
      detail: {
        workOrderId: row.id,
        generation: row.generation,
        frozenGeneration,
      },
    });
  }

  // 2. Is the order itself in a state a dispatch may start from?
  if (CLOSED.has(row.state)) {
    blockers.push({
      code: "orderClosed",
      message: `工单已结束（${row.state}），不会再被派工`,
      detail: { workOrderId: row.id, state: row.state },
    });
  } else if (IN_FLIGHT.has(row.state)) {
    blockers.push({
      code: "alreadyInFlight",
      message: `工单已有正在进行的运行（${row.state}），不会重复派工`,
      detail: { workOrderId: row.id, state: row.state },
    });
  } else if (!DISPATCHABLE.has(row.state)) {
    blockers.push({
      code: "orderNotReady",
      message: `工单当前状态是 ${row.state}，只有 ready 的工单可以派工`,
      detail: { workOrderId: row.id, state: row.state },
    });
  }

  // 3. Is the text frozen for new work?
  if (row.published_revision !== null && frozen.has(row.published_revision)) {
    // No reason, no author: that is authorization history, not dispatch input.
    blockers.push({
      code: "frozen",
      message: `该任务包第 ${row.published_revision} 版已被冻结，不能发放新的运行；如需继续请新建修订或联系负责人`,
      detail: { workOrderId: row.id, revision: row.published_revision },
    });
  }

  // 4. Is there a machine to run it on?
  const harness = harnessOf(row);
  if (harness === null) {
    blockers.push({
      code: "noHarness",
      message: "工单尚未选择执行实例；请先在工单上指定一个可用实例",
      detail: { workOrderId: row.id },
    });
  } else if (row.instance_enabled === false) {
    blockers.push({
      code: "harnessDisabled",
      message: `执行实例 ${harness.instanceName} 已停用；请启用它或改派其他实例`,
      detail: { workOrderId: row.id, instanceId: harness.instanceId },
    });
  } else if ((row.instance_status ?? "unknown") !== "ready") {
    blockers.push({
      code: "harnessUnhealthy",
      message: `执行实例 ${harness.instanceName} 当前不可派发（${row.instance_reason ?? row.instance_status ?? "unknown"}）；请先探测或修复该实例`,
      detail: {
        workOrderId: row.id,
        instanceId: harness.instanceId,
        status: row.instance_status ?? "unknown",
        reasonCode: row.instance_reason,
      },
    });
  }

  // 5. Is the world ready? A run started without a baseline or with unfinished
  //    upstream work is unreproducible, which is the one thing a baseline exists
  //    to prevent.
  if (!hasBaseline) {
    blockers.push({
      code: "noBaseline",
      message: "项目还没有已确认的仓库基线；派工需要确定的提交，请先同步基线",
      detail: { workOrderId: row.id },
    });
  }

  if (unmet.length > 0) {
    blockers.push({
      code: "dependencyUnmet",
      message: `还有 ${unmet.length} 个前置工单没有完成：${unmet.map((item) => item.key ?? item.workOrderId).join("、")}`,
      detail: { workOrderId: row.id, unmet: unmet.length },
    });
  }

  if (row.not_before !== null && row.not_before.getTime() > now.getTime()) {
    blockers.push({
      code: "notBefore",
      message: `工单设置了最早开始时间 ${row.not_before.toISOString()}，现在还不能派工`,
      detail: { workOrderId: row.id, notBefore: row.not_before.toISOString() },
    });
  }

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
    version: row.version,
    state: row.state,
    publishedRevision: row.published_revision,
    notBefore: row.not_before?.toISOString() ?? null,
    harness,
    dependencies,
    blockers,
    dispatchable: blockers.length === 0,
  };
}

/**
 * The whole revision a dispatcher works from.
 *
 * `GET /packages/{id}/revisions/{n}`.
 */
export async function readDispatchRevision(
  deps: DispatchViewDeps,
  principal: Principal,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<DispatchPackageView> {
  await requireProjectRole(deps, principal, projectId, DISPATCH_VIEW_PERMISSION);
  const id = assertUuid(packageId, "packageId");
  const rev = assertRevisionNo(revision);
  const now = readNow(deps);

  const client = await connect(deps.pool);
  try {
    await begin(client);
    const publication = await readPublicationRow(client, projectId, id, rev);
    verifyStoredSnapshot({ snapshot: publication.snapshot, sha256: publication.sha256 });

    const orderRows = await readOrders(client, projectId, id);
    const dependencies = await readDependencies(
      client,
      projectId,
      orderRows.map((row) => row.id),
    );
    const baselines = await readBaselines(client, projectId);
    const frozen = await readFrozenRevisions(client, projectId, id);
    await commit(client);

    const packageBlockers = packageLevelBlockers(publication);
    const frozenGenerations = new Map(
      publication.snapshot.orders.map((order) => [order.workOrderId, order.generation] as const),
    );
    const orders = orderRows.map((row) =>
      buildOrderView({
        row,
        dependencies: dependencies.get(row.id) ?? [],
        frozen,
        hasBaseline: baselines.length > 0,
        now,
        frozenGeneration: frozenGenerations.get(row.id) ?? null,
      }),
    );

    return {
      projectId: publication.project_id,
      packageId: publication.package_id,
      featureId: publication.feature_id,
      kind: publication.kind as PackageKind,
      revision: publication.revision,
      sha256: publication.sha256,
      policyVersion: publication.policy_version,
      packageState: publication.package_state,
      packageVersion: publication.package_version,
      publishedBy: publication.published_by,
      publishedAt: publication.published_at.toISOString(),
      documents: [...publication.documents],
      verification: publication.verification,
      pilot: publication.pilot,
      baselines,
      orders,
      blockers: packageBlockers,
      dispatchableIds: orders.filter((order) => order.dispatchable).map((order) => order.workOrderId),
      blockedIds: orders.filter((order) => !order.dispatchable).map((order) => order.workOrderId),
    };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `GET /packages?state=published`.
 *
 * One row per package, at its newest published revision, newest publication
 * first. Keyset rather than offset: packages are published while a coordinator
 * is paging, and an offset page would silently skip one every time that happens.
 */
export async function listPublishedPackages(
  deps: DispatchViewDeps,
  principal: Principal,
  projectId: string,
  query: ListDispatchPackagesQuery = {},
): Promise<DispatchPackagePage> {
  await requireProjectRole(deps, principal, projectId, DISPATCH_VIEW_PERMISSION);
  assertState(query.state);
  const limit = assertPageSize(query.limit);
  const cursor = decodeCursor(query.cursor ?? null);

  const result = await deps.pool.query<PublicationRow>(
    `SELECT ${PUBLICATION_COLUMNS}
       FROM package_publications p
       JOIN task_packages t ON t.project_id = p.project_id AND t.id = p.package_id
      WHERE p.project_id = $1
        AND t.state = 'published'
        AND p.revision = (
              SELECT MAX(p2.revision) FROM package_publications p2
               WHERE p2.project_id = p.project_id AND p2.package_id = p.package_id
            )
        AND ($2::timestamptz IS NULL
             OR (p.published_at, p.id) < ($2::timestamptz, $3::uuid))
      ORDER BY p.published_at DESC, p.id DESC
      LIMIT $4`,
    [
      projectId,
      cursor?.publishedAt ?? null,
      cursor?.id ?? null,
      // One extra row tells "there is another page" without a count query.
      limit + 1,
    ],
  );

  const pageRows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  // 一条聚合查询代替每包一次 COUNT。
  //
  // 原来是 `for (const row of pageRows)` 里逐个 `SELECT COUNT(*)`：一页最多
  // 100 个包，就是 100 次往返，而它只是给每个包填两个数字。包的 id 本来就在
  // 手里，把所有 id 一起送进去分组一次就够了。
  const packageIds = pageRows.map((row) => row.package_id);
  const countedByPackage = new Map<string, { order_count: number; ready_count: number }>();
  if (packageIds.length > 0) {
    const counts = await deps.pool.query<{
      package_id: string;
      order_count: number;
      ready_count: number;
    }>(
      `SELECT ti.package_id,
              COUNT(*)::int AS order_count,
              COUNT(*) FILTER (WHERE w.state = 'ready')::int AS ready_count
         FROM task_package_items ti
         JOIN work_orders w ON w.project_id = ti.project_id AND w.id = ti.work_order_id
        WHERE ti.project_id = $1 AND ti.package_id = ANY($2::uuid[])
        GROUP BY ti.package_id`,
      [projectId, packageIds],
    );
    for (const row of counts.rows) {
      countedByPackage.set(row.package_id, {
        order_count: row.order_count,
        ready_count: row.ready_count,
      });
    }
  }

  const summaries: DispatchPackageSummary[] = [];
  for (const row of pageRows) {
    verifyStoredSnapshot({ snapshot: row.snapshot, sha256: row.sha256 });
    const counted = countedByPackage.get(row.package_id);
    const blockers = packageLevelBlockers(row);
    summaries.push({
      packageId: row.package_id,
      featureId: row.feature_id,
      kind: row.kind as PackageKind,
      revision: row.revision,
      sha256: row.sha256,
      packageState: row.package_state,
      orderCount: counted?.order_count ?? 0,
      readyCount: counted?.ready_count ?? 0,
      publishedAt: row.published_at.toISOString(),
      blockers,
      maybeDispatchable: (counted?.ready_count ?? 0) > 0 && blockers.length === 0,
    });
  }

  const last = pageRows[pageRows.length - 1];
  return {
    packages: summaries,
    nextCursor:
      hasMore && last !== undefined ? encodeCursor(last.published_at.toISOString(), last.id) : null,
    hasMore,
  };
}

/**
 * Blockers that are about the package, not about one order.
 *
 * Kept separate from the per-order list so a reader can tell "this whole
 * agreement is withdrawn" from "this one order is not startable yet" — the two
 * call for different responses.
 */
function packageLevelBlockers(row: PublicationRow): DispatchBlocker[] {
  const blockers: DispatchBlocker[] = [];
  if (row.package_state === "superseded") {
    blockers.push({
      code: "packageSuperseded",
      message: `任务包已被新修订替代（当前状态 ${row.package_state}），不能再按第 ${row.revision} 版派工`,
      detail: { packageId: row.package_id, revision: row.revision },
    });
  }
  return blockers;
}

async function readPublicationRow(
  client: Pick<PoolClient, "query">,
  projectId: string,
  packageId: string,
  revision: number,
): Promise<PublicationRow> {
  const result = await client.query<PublicationRow>(
    `SELECT ${PUBLICATION_COLUMNS}
       FROM package_publications p
       JOIN task_packages t ON t.project_id = p.project_id AND t.id = p.package_id
      WHERE p.project_id = $1 AND p.package_id = $2 AND p.revision = $3`,
    [projectId, packageId, revision],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw apiError.notFound(`任务包没有第 ${revision} 版发布记录；派工只能依据已发布的修订`);
  }
  return row;
}

function readNow(deps: DispatchViewDeps): Date {
  const now = deps.now?.() ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }
  return now;
}

/**
 * A read-only snapshot for the revision view.
 *
 * Six queries answer one question here. Without a snapshot, a publication that
 * lands between the order read and the dependency read would produce a view that
 * never existed — and the dispatcher would act on it.
 */
async function connect(pool: Pool): Promise<PoolClient> {
  return pool.connect();
}

async function begin(client: PoolClient): Promise<void> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
}

async function commit(client: PoolClient): Promise<void> {
  await client.query("COMMIT");
}

async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // A connection that already died cannot be rolled back; releasing it is all
    // that is left, and the pool discards it.
  }
}
