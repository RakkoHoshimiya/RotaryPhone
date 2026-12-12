/**
 * Replacing a work order's prerequisites, and answering readiness questions.
 *
 * Two operations, both project-scoped:
 *
 *   * `replaceDependencies` rewrites the edges of one order wholesale;
 *   * `dependencyReadiness` projects an order's declared prerequisites plus what
 *     their predecessors actually did into the domain's three verdicts.
 *
 * ## Why the rewrite is wholesale
 *
 * Patching edges one at a time means "remove A, add B" can be observed halfway,
 * and two editors doing it concurrently can each be individually valid yet
 * jointly produce a cycle. `replaceDependencies` therefore takes the *whole*
 * set: inside the project row lock it collects every edge that would exist
 * afterwards — untouched edges plus the new ones — and validates that graph
 * before writing anything. A delete-then-insert inside one transaction is also
 * what makes the concurrency case provable: the second writer waits on the
 * project row and then sees the first writer's edges.
 *
 * ## Why the cycle check is not just on the new edges
 *
 * A cycle can be created by a single edge that is *not* itself circular: adding
 * `C → A` closes `A → B → C`. So the check always runs over the union of
 * existing and proposed edges, with the order's own edges replaced.
 *
 * ## Why `done` is not enough
 *
 * The plan says a predecessor must be done *and* its frozen artefacts verified.
 * `dependencyStatus` (domain) reports `missing` before `unverified` because a
 * question about artefacts of an unfinished order has no answer yet.
 */

import type { PoolClient } from "pg";

import {
  dependencyStatus,
  findCycle,
  type DependencyActual,
  type DependencyDecl,
  type DependencyStatus,
} from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";

/** Reading the graph is reading the plan. */
export const DEPENDENCY_READ_PERMISSION: ProjectPermission = "workOrder.read";
/** Rewiring prerequisites is editing the plan. */
export const DEPENDENCY_WRITE_PERMISSION: ProjectPermission = "workOrder.write";

/** A dependency whose declared artefacts are named by these strings. */
export const MAX_DEPENDENCIES_PER_ORDER = 50;
export const MAX_REQUIRED_ARTIFACTS = 20;
export const MAX_ARTIFACT_NAME = 200;

export interface ProposedDependency {
  dependsOnId: string;
  requiredArtifacts?: readonly string[];
}

export interface ReplaceDependenciesInput {
  /** The complete new prerequisite set; an empty array clears it. */
  dependencies: readonly ProposedDependency[];
  commandKey: string;
}

export interface StoredDependency {
  workOrderId: string;
  dependsOnId: string;
  requiredArtifacts: string[];
  createdAt: string;
}

export interface DependencyView {
  workOrderId: string;
  dependencies: StoredDependency[];
  dependents: { workOrderId: string }[];
}

export interface DependencyDeps extends ProjectGuardDeps {
  now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 不是合法的工单标识：${String(raw).slice(0, 80)}`, { field });
  }
  return raw.toLowerCase();
}

/**
 * Artefact names are compared exactly and stored verbatim.
 *
 * They are matched against what a predecessor actually produced, so normalising
 * them (lowercasing, trimming inner spaces) would make two different artefacts
 * collide — and would make a typo silently satisfy a requirement.
 */
function assertArtifactName(raw: unknown, field: string): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  if (raw.length > MAX_ARTIFACT_NAME) {
    throw apiError.validation(`${field} 不能超过 ${MAX_ARTIFACT_NAME} 个字符`, { field });
  }
  if (/[*?{}[\]]/.test(raw)) {
    throw apiError.validation(`${field} 不能包含通配符或路径模式：${raw}`, { field });
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw apiError.validation(`${field} 不能包含控制字符`, { field });
  }
  return raw;
}

function normaliseProposed(
  raw: unknown,
): ProposedDependency[] {
  if (!Array.isArray(raw)) {
    throw apiError.validation("dependencies 必须是数组", { field: "dependencies" });
  }
  if (raw.length > MAX_DEPENDENCIES_PER_ORDER) {
    throw apiError.validation(`依赖数不能超过 ${MAX_DEPENDENCIES_PER_ORDER} 个`, { field: "dependencies" });
  }
  const seen = new Set<string>();
  const result: ProposedDependency[] = [];
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw apiError.validation(`dependencies[${index}] 必须是 {dependsOnId,requiredArtifacts?}`, {
        field: `dependencies[${index}]`,
      });
    }
    const candidate = entry as { dependsOnId?: unknown; requiredArtifacts?: unknown };
    const dependsOnId = assertUuid(candidate.dependsOnId, `dependencies[${index}].dependsOnId`);
    if (seen.has(dependsOnId)) {
      throw apiError.validation(`依赖重复列出：${dependsOnId}`, { field: `dependencies[${index}].dependsOnId` });
    }
    seen.add(dependsOnId);

    let requiredArtifacts: string[] = [];
    if (candidate.requiredArtifacts !== undefined && candidate.requiredArtifacts !== null) {
      if (!Array.isArray(candidate.requiredArtifacts)) {
        throw apiError.validation(`dependencies[${index}].requiredArtifacts 必须是字符串数组`, {
          field: `dependencies[${index}].requiredArtifacts`,
        });
      }
      if (candidate.requiredArtifacts.length > MAX_REQUIRED_ARTIFACTS) {
        throw apiError.validation(`dependencies[${index}].requiredArtifacts 不能超过 ${MAX_REQUIRED_ARTIFACTS} 项`, {
          field: `dependencies[${index}].requiredArtifacts`,
        });
      }
      requiredArtifacts = candidate.requiredArtifacts.map((value, artifactIndex) =>
        assertArtifactName(value, `dependencies[${index}].requiredArtifacts[${artifactIndex}]`),
      );
    }
    result.push({ dependsOnId, requiredArtifacts });
  }
  return result.sort((left, right) => left.dependsOnId.localeCompare(right.dependsOnId));
}

interface EdgeRow {
  work_order_id: string;
  depends_on_id: string;
  required_artifacts: string[];
  created_at: Date;
}

/**
 * Replace the whole prerequisite set of one order.
 *
 * The order row is locked first, then the project row: two rewrites that touch
 * different orders but could still close a cycle are serialised on the project
 * row, which is what makes "two concurrent updates cannot jointly create a
 * cycle" true rather than hopeful.
 */
export async function replaceDependencies(
  deps: DependencyDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: ReplaceDependenciesInput,
): Promise<DependencyView> {
  await requireProjectRole(deps, principal, projectId, DEPENDENCY_WRITE_PERMISSION);

  const orderId = assertUuid(workOrderId, "workOrderId");
  if (typeof input?.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  const proposed = normaliseProposed(input.dependencies);
  if (proposed.some((entry) => entry.dependsOnId === orderId)) {
    throw apiError.validation("工单不能依赖自身", { field: "dependencies" });
  }

  const now = (deps.now ?? (() => new Date()))();

  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({
        projectId,
        workOrderId: orderId,
        dependencies: proposed,
      }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "workOrder.replaceDependencies", resourceId: orderId },
      input.commandKey,
      fingerprint,
      async () => {
        // The order first: it is the row being edited, and locking it first keeps
        // the order in this module identical to RP-W03's "order then project".
        const target = await client.query<{ id: string }>(
          "SELECT id FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
          [projectId, orderId],
        );
        if (target.rowCount === 0) {
          throw apiError.notFound("工单不存在或无权访问");
        }

        const project = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
        if (project.rowCount === 0) {
          throw apiError.notFound("项目不存在或无权访问");
        }

        // Every referenced order must exist in this project. A cross-project id
        // is reported as missing rather than as a validation error: the caller
        // is not allowed to learn which projects the id belongs to.
        const referenced = proposed.map((entry) => entry.dependsOnId);
        if (referenced.length > 0) {
          const found = await client.query<{ id: string }>(
            "SELECT id FROM work_orders WHERE project_id = $1 AND id = ANY($2::uuid[])",
            [projectId, referenced],
          );
          const known = new Set(found.rows.map((row) => row.id));
          const unknown = referenced.filter((id) => !known.has(id));
          if (unknown.length > 0) {
            throw apiError.notFound(`依赖的工单不存在或不属于本项目：${unknown.join(", ")}`);
          }
        }

        // The graph *after* the rewrite: every other order's edges stay, this
        // order's edges become the proposal.
        const others = await client.query<EdgeRow>(
          `SELECT work_order_id, depends_on_id, required_artifacts, created_at
             FROM work_order_dependencies
            WHERE project_id = $1 AND work_order_id <> $2`,
          [projectId, orderId],
        );
        const graphAfter = [
          ...others.rows.map((row) => ({ orderId: row.work_order_id, dependsOnId: row.depends_on_id })),
          ...proposed.map((entry) => ({ orderId, dependsOnId: entry.dependsOnId })),
        ];

        const cycle = findCycle(graphAfter);
        if (cycle !== null) {
          // 422, not 409: the request itself describes an impossible graph, and
          // retrying the same payload will fail the same way.
          throw new ApiError("VALIDATION_FAILED", `依赖会形成环：${cycle.join(" → ")}`, {
            field: "dependencies",
            cycle,
          });
        }

        await client.query("DELETE FROM work_order_dependencies WHERE project_id = $1 AND work_order_id = $2", [
          projectId,
          orderId,
        ]);
        // 一条 `UNNEST` 代替逐条 INSERT。整段在项目行锁之内，一条边一次往返
        // 会把锁持有时间拉成线性的；边集本来就是个数组，分列展开一次写最直白。
        if (proposed.length > 0) {
          await client.query(
            `INSERT INTO work_order_dependencies
               (project_id, work_order_id, depends_on_id, required_artifacts, created_by, created_at)
             SELECT $1::uuid, $2::uuid, d.depends_on_id, d.required_artifacts, $4::text, $5::timestamptz
               FROM unnest($3::uuid[], $6::jsonb[]) AS d(depends_on_id, required_artifacts)`,
            [
              projectId,
              orderId,
              proposed.map((entry) => entry.dependsOnId),
              principal.id,
              now,
              proposed.map((entry) => JSON.stringify(entry.requiredArtifacts ?? [])),
            ],
          );
        }

        const touched = await client.query<{ version: number }>(
          "UPDATE work_orders SET version = version + 1, updated_at = $3 WHERE project_id = $1 AND id = $2 RETURNING version",
          [projectId, orderId, now],
        );

        await appendProjectEvent(client, {
          projectId,
          type: "work_order.dependencies_replaced",
          resourceId: orderId,
          version: touched.rows[0]?.version ?? 1,
          summary: { dependencies: proposed.length },
        });

        return readDependencyView(client, projectId, orderId);
      },
    );
    return outcome.value;
  });
}

async function readDependencyView(client: Pick<PoolClient, "query">, projectId: string, orderId: string): Promise<DependencyView> {
  const forward = await client.query<EdgeRow>(
    `SELECT work_order_id, depends_on_id, required_artifacts, created_at
       FROM work_order_dependencies
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY depends_on_id`,
    [projectId, orderId],
  );
  const reverse = await client.query<{ work_order_id: string }>(
    `SELECT work_order_id FROM work_order_dependencies
      WHERE project_id = $1 AND depends_on_id = $2
      ORDER BY work_order_id`,
    [projectId, orderId],
  );
  return {
    workOrderId: orderId,
    dependencies: forward.rows.map((row) => ({
      workOrderId: row.work_order_id,
      dependsOnId: row.depends_on_id,
      requiredArtifacts: row.required_artifacts,
      createdAt: row.created_at.toISOString(),
    })),
    dependents: reverse.rows.map((row) => ({ workOrderId: row.work_order_id })),
  };
}

/** Read the edges and dependents of one order. */
export async function readDependencies(
  deps: DependencyDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<DependencyView> {
  await requireProjectRole(deps, principal, projectId, DEPENDENCY_READ_PERMISSION);
  const orderId = assertUuid(workOrderId, "workOrderId");
  return readDependencyView(deps.pool, projectId, orderId);
}

/** A predecessor's observable outcome, as the readiness check needs it. */
export interface PredecessorSnapshot {
  workOrderId: string;
  state: string;
  artifacts: { name: string; sha256?: string; verified?: boolean }[];
}

/**
 * The readiness verdict for one order, read from the database.
 *
 * Artefacts come from `work_order_artifacts` when the deployment has it (RP-W13
 * adds it); until then the snapshot reports none, and an order that requires an
 * artefact from a predecessor stays `unverified` — which is the safe direction:
 * "we cannot see a verified artefact" must never read as "ready".
 */
export async function dependencyReadiness(
  deps: DependencyDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<DependencyStatus & { dependencies: StoredDependency[] }> {
  await requireProjectRole(deps, principal, projectId, DEPENDENCY_READ_PERMISSION);
  const orderId = assertUuid(workOrderId, "workOrderId");

  const edges = await deps.pool.query<EdgeRow>(
    `SELECT work_order_id, depends_on_id, required_artifacts, created_at
       FROM work_order_dependencies
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY depends_on_id`,
    [projectId, orderId],
  );
  const declarations: DependencyDecl[] = edges.rows.map((row) => ({
    workOrderId: row.depends_on_id,
    requiredArtifacts: row.required_artifacts,
  }));

  if (declarations.length === 0) {
    return { status: "ready", reasons: [], dependencies: [] };
  }

  const ids = declarations.map((declaration) => declaration.workOrderId);
  const rows = await deps.pool.query<{ id: string; state: string }>(
    "SELECT id, state FROM work_orders WHERE project_id = $1 AND id = ANY($2::uuid[])",
    [projectId, ids],
  );
  const stateById = new Map(rows.rows.map((row) => [row.id, row.state]));

  const actual: DependencyActual[] = [];
  for (const id of ids) {
    const state = stateById.get(id);
    if (state === undefined) continue;
    actual.push({ workOrderId: id, state, artifacts: await readArtifacts(deps.pool, projectId, id) });
  }

  const verdict = dependencyStatus(declarations, actual);
  return {
    ...verdict,
    dependencies: edges.rows.map((row) => ({
      workOrderId: row.work_order_id,
      dependsOnId: row.depends_on_id,
      requiredArtifacts: row.required_artifacts,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

/**
 * Artefacts of one work order, or none if the table does not exist yet.
 *
 * The probe is deliberate: RP-W13 owns the artefact table, and this module must
 * still work on a database that predates it. A deployment without the table
 * reports "no visible artefacts", which keeps a required artefact unverified
 * rather than silently satisfied.
 */
async function readArtifacts(
  pool: Pick<PoolClient, "query">,
  projectId: string,
  workOrderId: string,
): Promise<{ name: string; sha256?: string; verified?: boolean }[]> {
  const exists = await pool.query<{ present: boolean }>(
    "SELECT to_regclass('work_order_artifacts') IS NOT NULL AS present",
  );
  if (exists.rows[0]?.present !== true) return [];
  const rows = await pool.query<{ name: string; sha256: string | null; verified: boolean | null }>(
    `SELECT name, sha256, verified FROM work_order_artifacts
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY name`,
    [projectId, workOrderId],
  );
  return rows.rows.map((row) => ({
    name: row.name,
    ...(row.sha256 === null ? {} : { sha256: row.sha256 }),
    ...(row.verified === null ? {} : { verified: row.verified }),
  }));
}
