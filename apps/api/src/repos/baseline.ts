/**
 * Recording immutable Git baselines.
 *
 * A baseline answers one question: *which commit was this ref pointing at when
 * the trusted sync identity looked?* It is an observation, not an instruction —
 * the API never resolves refs, never contacts a remote and never replaces Git
 * (that is RP-G01). It accepts what a trusted observer reports and refuses
 * everything else.
 *
 * Four rules hold the module together.
 *
 * 1. **Only a trusted service identity may record.** A human who can edit the
 *    plan must not be able to declare "`main` is `abc123`": that claim decides
 *    which tree future runs execute, and the whole point of the trusted identity
 *    is that it is the only thing that actually looked. The check is on
 *    `principal.kind !== "coordinator"` — the same kind that performs workspace
 *    work — and it is checked before anything is read.
 *
 * 2. **History is append-only.** Re-observing the same commit is a no-op;
 *    observing a different commit writes a new row and never touches the old one.
 *    The migration refuses UPDATE at the database level, so "who changed this
 *    baseline" can never be a question with a surprising answer.
 *
 * 3. **`sha` is a complete object name and `ref` is an allowed ref.** An
 *    abbreviated SHA is ambiguous, a ref is a moving target, and a ref that the
 *    project never authorised must not be executable just because a sync worker
 *    mentioned it.
 *
 * 4. **The head only advances.** Two sync workers polling the same ref can report
 *    out of order (a slow poll from 09:10 finishing after a fast one from 09:20).
 *    The head is advanced only when the observation is newer than the one it
 *    holds, so a late report cannot move the "current baseline" backwards.
 */

import type { PoolClient } from "pg";

import { apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { RegistryDeps } from "./registry.ts";
import { appendProjectEvent } from "../events/project-log.ts";

/** Only this principal kind may record a baseline; see rule 1. */
export const BASELINE_OBSERVER_KIND = "coordinator" as const;

/** Full SHA-1 or SHA-256 object name, lower case. */
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MAX_REF_LENGTH = 200;

export interface RepositoryBaseline {
  id: string;
  projectId: string;
  repositoryId: string;
  ref: string;
  sha: string;
  observedAt: string;
  observer: string;
  recordedAt: string;
}

export interface RegisterBaselineInput {
  /** The ref as the observer saw it. Must be one of the repository's allowed refs. */
  ref: string;
  sha: string;
  /** When the observer saw it. Defaults to now. */
  observedAt?: string | Date;
}

export interface RegisterBaselineResult {
  baseline: RepositoryBaseline;
  /** True when this exact (repository, ref, sha) was already known. */
  duplicate: boolean;
  /** True when the head advanced to this baseline. */
  advanced: boolean;
  /** The head that is current after the call. */
  head: { ref: string; sha: string; observedAt: string } | null;
}

export interface BaselineDeps extends RegistryDeps {
  now?: () => Date;
}

/**
 * A SHA is a name for a tree, so it has to name exactly one.
 *
 * Abbreviations are refused rather than expanded: the only thing the API could
 * expand them against is a local clone, and it does not have one.
 */
export function assertSha(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("sha 必须是字符串", { field: "sha" });
  }
  const sha = raw.trim().toLowerCase();
  if (sha === "") throw apiError.validation("sha 不能为空", { field: "sha" });
  if (!SHA_PATTERN.test(sha) && !SHA256_PATTERN.test(sha)) {
    throw apiError.validation(
      "sha 必须是完整的 40 位（SHA-1）或 64 位（SHA-256）十六进制对象名；不接受缩写或 ref",
      { field: "sha" },
    );
  }
  return sha;
}

/**
 * The ref has to be one the repository actually authorises.
 *
 * Shape is checked here; membership is checked against the row in the
 * transaction. Both matter: shape alone would let a sync worker record
 * `release/2027` on a repository that only allows `main`, and membership alone
 * would accept a ref that no longer passes the registry's own rules.
 */
export function assertBaselineRef(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("ref 必须是字符串", { field: "ref" });
  }
  const ref = raw.trim();
  if (ref === "") throw apiError.validation("ref 不能为空", { field: "ref" });
  if (ref.length > MAX_REF_LENGTH) {
    throw apiError.validation(`ref 不得超过 ${MAX_REF_LENGTH} 个字符`, { field: "ref" });
  }
  if (ref.startsWith("-")) {
    throw apiError.validation(`ref 不能以连字符开头：${ref}`, { field: "ref" });
  }
  if (ref.includes("..") || ref.includes("@{")) {
    throw apiError.validation(`ref 不能包含范围或回溯语法：${ref}`, { field: "ref" });
  }
  if (/[\s~^:*?[\]\\]/.test(ref)) {
    throw apiError.validation(`ref 不能包含空白、通配符或特殊字符：${ref}`, { field: "ref" });
  }
  return ref;
}

export function assertObservedAt(raw: unknown, now: () => Date): Date {
  if (raw === undefined || raw === null) return now();
  const parsed = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation("observedAt 必须是有效的时间", { field: "observedAt" });
  }
  // A future observation is not an observation; it is a clock problem. Accepting
  // it would let a skewed worker pin the head forever, because the head only
  // advances on a newer `observed_at`.
  if (parsed.getTime() > now().getTime() + 60_000) {
    throw apiError.validation("observedAt 不能是未来时间", { field: "observedAt" });
  }
  return parsed;
}

function toBaseline(row: BaselineRow): RepositoryBaseline {
  return {
    id: row.id,
    projectId: row.project_id,
    repositoryId: row.repository_id,
    ref: row.ref,
    sha: row.sha,
    observedAt: row.observed_at.toISOString(),
    observer: row.observer,
    recordedAt: row.recorded_at.toISOString(),
  };
}

interface BaselineRow {
  id: string;
  project_id: string;
  repository_id: string;
  ref: string;
  sha: string;
  observed_at: Date;
  observer: string;
  recorded_at: Date;
}

const BASELINE_COLUMNS = `
  id, project_id, repository_id, ref, sha, observed_at, observer, recorded_at
`;

/** Same list, qualified for joins where both sides carry `id`. */
const QUALIFIED_BASELINE_COLUMNS = `
  b.id, b.project_id, b.repository_id, b.ref, b.sha, b.observed_at, b.observer, b.recorded_at
`;

async function requireObserver(principal: Principal): Promise<void> {
  if (principal.kind !== BASELINE_OBSERVER_KIND) {
    // The message names the rule rather than the role: the caller cannot fix
    // this by asking for another permission, they need the sync identity.
    throw apiError.forbidden("只有受信仓库同步身份可以登记基线；人工身份不能声明某个 ref 指向某个提交");
  }
}

/**
 * Record one observation.
 *
 * Idempotent by `(repository_id, ref, sha)`: a poller that reports the same
 * commit every five minutes writes one row and gets `duplicate: true`.
 */
export async function registerBaseline(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  repositoryId: string,
  input: RegisterBaselineInput,
): Promise<RegisterBaselineResult> {
  await requireObserver(principal);
  // Being *a* coordinator is not being *this project's* coordinator. Without the
  // project-scoped check, any service account could advance any project's
  // baseline heads — pinning a commit the project never approved.
  await requireProjectRole(deps, principal, projectId, "project.read");

  const ref = assertBaselineRef(input.ref);
  const sha = assertSha(input.sha);
  const now = deps.now ?? (() => new Date());
  const observedAt = assertObservedAt(input.observedAt, now);
  const id = (deps.newId ?? (() => crypto.randomUUID()))();

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");

    const repo = await client.query<{ allowed_refs: string[]; name: string }>(
      `SELECT allowed_refs, name FROM repositories
        WHERE project_id = $1 AND id = $2::uuid
        FOR UPDATE`,
      [projectId, repositoryId],
    );
    const repository = repo.rows[0];
    // A repository in another project is indistinguishable from one that does
    // not exist: 404 hides which, so an outsider cannot probe for ids.
    if (repository === undefined) throw apiError.notFound("仓库不存在或无权访问");

    if (!repository.allowed_refs.includes(ref)) {
      throw apiError.validation(
        `ref 不在该仓库的允许范围内：${ref}（允许：${repository.allowed_refs.join("、")}）`,
        { field: "ref", allowedRefs: repository.allowed_refs },
      );
    }

    const inserted = await client.query<BaselineRow>(
      `INSERT INTO repository_baselines
         (id, project_id, repository_id, ref, sha, observed_at, observer)
       VALUES ($1, $2, $3::uuid, $4, $5, $6, $7)
       ON CONFLICT (repository_id, ref, sha) DO NOTHING
       RETURNING ${BASELINE_COLUMNS}`,
      [id, projectId, repositoryId, ref, sha, observedAt, principal.id],
    );

    let baseline: RepositoryBaseline;
    let duplicate = false;
    const newRow = inserted.rows[0];
    if (newRow !== undefined) {
      baseline = toBaseline(newRow);
    } else {
      duplicate = true;
      const existing = await client.query<BaselineRow>(
        `SELECT ${BASELINE_COLUMNS} FROM repository_baselines
          WHERE repository_id = $1::uuid AND ref = $2 AND sha = $3`,
        [repositoryId, ref, sha],
      );
      const row = existing.rows[0];
      if (row === undefined) throw apiError.internal("基线登记冲突后未能读回");
      baseline = toBaseline(row);
    }

    const advanced = await advanceHead(client, repositoryId, ref, baseline, observedAt);
    const head = await readHead(client, repositoryId, ref);

    if (!duplicate) {
      // One event per *new* observation. A poller reporting the same commit every
      // five minutes would otherwise drown the project log in no-ops.
      await appendProjectEvent(client, {
        projectId,
        type: "repository.baseline",
        resourceId: repositoryId,
        // A baseline is not a versioned entity; the project log still needs a
        // positive version, and every observation is "version 1 of itself".
        version: 1,
        summary: {
          repositoryId,
          repository: repository.name,
          ref,
          sha,
          observedAt: baseline.observedAt,
        },
      });
    }

    await client.query("COMMIT");
    return { baseline, duplicate, advanced, head };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Move the head forward, but never backwards.
 *
 * The `WHERE observed_at <= $n` is the whole decision: a report from a slow
 * worker that started at 09:10 and finished after the 09:20 poll is older news,
 * and acting on it would make the project's "current baseline" flap.
 */
async function advanceHead(
  client: PoolClient,
  repositoryId: string,
  ref: string,
  baseline: RepositoryBaseline,
  observedAt: Date,
): Promise<boolean> {
  const updated = await client.query(
    `INSERT INTO repository_baseline_heads (repository_id, ref, baseline_id, observed_at)
     VALUES ($1::uuid, $2, $3::uuid, $4)
     ON CONFLICT (repository_id, ref) DO UPDATE
        SET baseline_id = EXCLUDED.baseline_id,
            observed_at = EXCLUDED.observed_at,
            updated_at = now()
      WHERE repository_baseline_heads.observed_at <= EXCLUDED.observed_at
     RETURNING baseline_id`,
    [repositoryId, ref, baseline.id, observedAt],
  );
  return updated.rowCount === 1;
}

async function readHead(
  client: PoolClient,
  repositoryId: string,
  ref: string,
): Promise<{ ref: string; sha: string; observedAt: string } | null> {
  const head = await client.query<{ ref: string; sha: string; observed_at: Date }>(
    `SELECT h.ref, b.sha, h.observed_at
       FROM repository_baseline_heads h
       JOIN repository_baselines b ON b.id = h.baseline_id
      WHERE h.repository_id = $1::uuid AND h.ref = $2`,
    [repositoryId, ref],
  );
  const row = head.rows[0];
  if (row === undefined) return null;
  return { ref: row.ref, sha: row.sha, observedAt: row.observed_at.toISOString() };
}

/** The current confirmed baseline for one ref, or null when nothing was observed yet. */
export async function currentBaseline(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  repositoryId: string,
  ref: string,
): Promise<RepositoryBaseline | null> {
  // Reading a baseline is reading the project plan: any member may.
  await requireProjectRole(deps, principal, projectId, "project.read");
  const { rows } = await deps.pool.query<BaselineRow>(
    // `AND b.project_id = $3` 与 `resolveBaselineForDispatch` 同一条约束：
    // 少了它，项目 A 的成员可以拿项目 B 的 repositoryId 读到 B 的基线提交。
    `SELECT ${QUALIFIED_BASELINE_COLUMNS}
       FROM repository_baseline_heads h
       JOIN repository_baselines b ON b.id = h.baseline_id
      WHERE h.repository_id = $1::uuid AND h.ref = $2 AND b.project_id = $3::uuid`,
    [repositoryId, ref, projectId],
  );
  const row = rows[0];
  return row === undefined ? null : toBaseline(row);
}

/** History for one ref, newest observation first. Append-only, so this is the truth. */
export async function baselineHistory(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  repositoryId: string,
  ref: string,
  options: { limit?: number } = {},
): Promise<RepositoryBaseline[]> {
  await requireProjectRole(deps, principal, projectId, "project.read");
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const { rows } = await deps.pool.query<BaselineRow>(
    `SELECT ${BASELINE_COLUMNS} FROM repository_baselines
      WHERE repository_id = $1::uuid AND ref = $2 AND project_id = $3::uuid
      ORDER BY observed_at DESC, recorded_at DESC
      LIMIT $4`,
    [repositoryId, ref, projectId, limit],
  );
  return rows.map(toBaseline);
}

/**
 * The exact commit a dispatch should use for `ref`.
 *
 * Returns null when nothing was observed, so the caller can decide whether that
 * is "not ready yet" (W06/W07) instead of this module inventing a default. There
 * is deliberately no fallback to "whatever the remote says now": that would make
 * a dispatch unrepeatable, which is the one thing a baseline exists to prevent.
 */
export async function resolveBaselineForDispatch(
  deps: BaselineDeps,
  projectId: string,
  repositoryId: string,
  ref: string,
): Promise<{ sha: string; observedAt: string } | null> {
  const { rows } = await deps.pool.query<{ sha: string; observed_at: Date }>(
    `SELECT b.sha, h.observed_at
       FROM repository_baseline_heads h
       JOIN repository_baselines b ON b.id = h.baseline_id
      WHERE h.repository_id = $1::uuid AND h.ref = $2 AND b.project_id = $3::uuid`,
    [repositoryId, ref, projectId],
  );
  const row = rows[0];
  return row === undefined ? null : { sha: row.sha, observedAt: row.observed_at.toISOString() };
}
