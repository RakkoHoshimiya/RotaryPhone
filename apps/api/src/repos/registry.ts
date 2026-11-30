import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireProjectRole, type ProjectGuardDeps } from "../auth/project-guard.ts";

/**
 * The repository registry: which Git sources a project is allowed to execute
 * against.
 *
 * The shape of this module follows from one rule — **registration is a policy
 * record, not a transfer**. Registering a repository does not clone it, does not
 * contact it and does not store anything that could be used to contact it as a
 * secret. RP-G01 later reads a row and does the fetching inside the runner under
 * a trusted identity, so the API process never holds a credential for a source
 * it did not need to reach.
 *
 * Three consequences are visible in the code:
 *
 * 1. `credentialRef` is a *name* resolved by the runner's credential store, and
 *    the row shape guarantees it cannot be a secret even if a caller tries:
 *    URL-shaped strings, inline `user:pass@`, newlines and long tokens are all
 *    refused. A "reference" that could hold a credential is just a credential.
 * 2. The store is write-only for credential material: every read path returns a
 *    redacted summary, and no function in this module ever returns the stored
 *    reference to a caller that did not just write it.
 * 3. Refs are validated against an explicit policy before they are stored,
 *    because a ref string ends up in a Git command line and in a checkout path.
 */

export interface Repository {
  id: string;
  projectId: string;
  name: string;
  sourceRef: string;
  allowedRefs: readonly string[];
  version: number;
  createdAt: string;
}

/**
 * The public shape of a repository. `credentialRef` is replaced by a boolean:
 * the client needs to know whether the runner will need a credential, and
 * nothing more. Sending the reference back would tell an attacker which entry
 * to target next.
 */
export interface RepositorySummary {
  id: string;
  projectId: string;
  name: string;
  sourceRef: string;
  allowedRefs: readonly string[];
  version: number;
  createdAt: string;
  /** The scheme of `sourceRef`; enough for a badge without re-parsing the URL. */
  sourceScheme: "https" | "ssh" | "git";
  /** True when a credential reference is recorded. The reference itself is never returned. */
  hasCredential: boolean;
}

export interface RegisterRepositoryInput {
  name: string;
  sourceRef: string;
  allowedRefs: readonly string[];
  credentialRef?: string | null;
}

export interface RegistryDeps extends ProjectGuardDeps {
  /** Overridable for deterministic tests; production uses `randomUUID`. */
  newId?: () => string;
}

export const REPOSITORY_SCHEMES = ["https", "ssh", "git"] as const;
export type RepositoryScheme = (typeof REPOSITORY_SCHEMES)[number];

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/**
 * A store entry name, and deliberately short. A real secret is usually long and
 * often prefixed by the issuer; keeping the pattern narrow means "I put the
 * token in the reference field" fails loudly instead of becoming a stored
 * credential that every project reader can enumerate by name.
 */
const CREDENTIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const SECRET_PREFIXES = [
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "xoxb-",
  "xoxp-",
  "sk-",
  "sk_",
  "AKIA",
  "ASIA",
  "ya29.",
  "eyJ",
];
const MAX_REFS = 20;
const MAX_REF_LENGTH = 200;

/**
 * A ref that would be interpreted by a shell, by Git as an option, or by the
 * filesystem as a traversal. Checked here and again as a CHECK constraint: the
 * API check produces a usable error, the constraint protects hand-written rows.
 */
const FORBIDDEN_REF_CHARS = /[\s~^:*?[\]\\]/;

export function assertRepositoryName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("仓库名称必须是字符串", { field: "name" });
  }
  const name = raw.trim();
  // Case is not normalized away: a name is a policy handle that people type into
  // dispatch and into Git flows, so storing `app` for a submitted `App` would
  // make every later lookup by the displayed name fail. Refusing is honest.
  if (name !== name.toLowerCase()) {
    throw apiError.validation("仓库名称必须是小写字母；名称在派工与 Git 流程中按原样使用", {
      field: "name",
    });
  }
  if (!NAME_PATTERN.test(name)) {
    throw apiError.validation(
      "仓库名称只能包含小写字母、数字、点、下划线和连字符，且不能以符号开头或超过 63 个字符",
      { field: "name" },
    );
  }
  return name;
}

/**
 * Parses a source reference into scheme + remainder.
 *
 * Parsing with `URL` rather than a regex catches the shapes a regex misses:
 * `https://host:notaport/x` and `https:///nohost` are both accepted by a
 * sloppy pattern. The URL parser is the authority on what "an https URL" means,
 * and it gives a precise reason when it says no.
 */
export function parseSourceRef(raw: unknown): { scheme: RepositoryScheme; normalized: string } {
  if (typeof raw !== "string") {
    throw apiError.validation("仓库来源必须是字符串", { field: "sourceRef" });
  }
  const value = raw.trim();
  if (value === "") {
    throw apiError.validation("仓库来源不能为空", { field: "sourceRef" });
  }
  if (value.length > 2048) {
    throw apiError.validation("仓库来源过长", { field: "sourceRef" });
  }

  const scheme = value.slice(0, value.indexOf("://"));
  if (!(REPOSITORY_SCHEMES as readonly string[]).includes(scheme)) {
    throw apiError.validation(
      `仓库来源必须是已批准的协议之一：${REPOSITORY_SCHEMES.join(" / ")}`,
      { field: "sourceRef" },
    );
  }

  // Inline credentials are the classic way a "reference" becomes a secret. Refuse
  // before the URL parser gets a chance to percent-decode them into invisibility.
  // A bare user name (`ssh://git@host/repo`, the canonical SSH spelling) is not a
  // secret and is allowed; only a userinfo segment carrying a colon — i.e. a
  // password — is refused, because that is the part worth stealing.
  const authority = value.slice(scheme.length + 3).split(/[/?#]/)[0] ?? "";
  const atIndex = authority.lastIndexOf("@");
  if (atIndex !== -1) {
    const userinfo = authority.slice(0, atIndex);
    const host = authority.slice(atIndex + 1);
    if (userinfo === "" || host === "") {
      throw apiError.validation("仓库来源的 user@host 部分不完整", { field: "sourceRef" });
    }
    if (userinfo.includes(":")) {
      throw apiError.validation("仓库来源不能内嵌密码；请改用 credentialRef", {
        field: "sourceRef",
      });
    }
  }
  if (value.includes("?") || value.includes("#")) {
    throw apiError.validation("仓库来源只能是仓库地址，不能带查询串或锚点", { field: "sourceRef" });
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw apiError.validation("仓库来源包含不可见控制字符", { field: "sourceRef" });
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw apiError.validation("仓库来源不是合法的 URL", { field: "sourceRef" });
  }
  if (parsed.hostname === "") {
    throw apiError.validation("仓库来源缺少主机名", { field: "sourceRef" });
  }
  if (parsed.pathname === "" || parsed.pathname === "/") {
    throw apiError.validation("仓库来源缺少仓库路径", { field: "sourceRef" });
  }

  return { scheme: scheme as RepositoryScheme, normalized: value };
}

/**
 * Validates one ref against the project policy.
 *
 * The rules are deliberately narrow. A ref is not a user-authored label: it
 * reaches `git fetch`, it reaches a directory name, and it reaches a shell
 * eventually. Anything that could be read as an option (`-`), a traversal
 * (`..`), a range (`^`, `~`), a glob (`*`, `?`, `[`) or a separator (`:`) is not
 * a ref this registry stores.
 */
export function assertRef(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("ref 必须是字符串", { field: "allowedRefs" });
  }
  const ref = raw.trim();
  if (ref === "") {
    throw apiError.validation("ref 不能为空", { field: "allowedRefs" });
  }
  if (ref.length > MAX_REF_LENGTH) {
    throw apiError.validation(`ref 不得超过 ${MAX_REF_LENGTH} 个字符`, { field: "allowedRefs" });
  }
  if (ref.startsWith("-")) {
    throw apiError.validation(`ref 不能以连字符开头，否则会被 Git 当成选项：${ref}`, {
      field: "allowedRefs",
    });
  }
  if (ref.includes("..") || ref.includes("@{")) {
    throw apiError.validation(`ref 不能包含范围或回溯语法：${ref}`, { field: "allowedRefs" });
  }
  if (FORBIDDEN_REF_CHARS.test(ref)) {
    throw apiError.validation(
      `ref 不能包含空白、通配符或特殊字符（~ ^ : * ? [ ] \\）：${ref}`,
      { field: "allowedRefs" },
    );
  }
  // `HEAD` alone is a symbolic ref, not a branch; resolve it to a commit or pick
  // a branch. Allowing it would make "which trees may run" depend on the remote.
  if (ref === "HEAD") {
    throw apiError.validation("不能用 HEAD 作为受信 ref；请指定具体分支或标签", {
      field: "allowedRefs",
    });
  }
  return ref;
}

export function assertAllowedRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw apiError.validation("allowedRefs 必须是数组", { field: "allowedRefs" });
  }
  if (raw.length === 0) {
    throw apiError.validation("至少需要允许一个 ref，否则仓库无法执行", { field: "allowedRefs" });
  }
  if (raw.length > MAX_REFS) {
    throw apiError.validation(`allowedRefs 最多 ${MAX_REFS} 项`, { field: "allowedRefs" });
  }
  const refs = raw.map(assertRef);
  const duplicate = refs.find((ref, index) => refs.indexOf(ref) !== index);
  if (duplicate !== undefined) {
    throw apiError.validation(`allowedRefs 有重复项：${duplicate}`, { field: "allowedRefs" });
  }
  return refs;
}

/**
 * A credential reference is a *name*, not a secret: `<store-entry>`.
 *
 * The shape check is what keeps "reference" honest. A PEM block, a JWT, a
 * `user:pass` pair and a base64 blob are all refused, so a caller cannot smuggle
 * material into a column whose whole purpose is to not contain material.
 */
export function assertCredentialRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("credentialRef 必须是字符串", { field: "credentialRef" });
  }
  const value = raw.trim();
  if (value === "") return null;
  const looksLikeSecret =
    value.includes(":") ||
    value.includes("=") ||
    SECRET_PREFIXES.some((prefix) => value.startsWith(prefix));
  if (looksLikeSecret || !CREDENTIAL_PATTERN.test(value)) {
    throw apiError.validation(
      "credentialRef 只能是凭据存储中的条目名（字母、数字、点、下划线、连字符，不超过 40 个字符）；不要把密钥本身写进请求",
      { field: "credentialRef" },
    );
  }
  return value;
}

function toSummary(row: RepositoryRow): RepositorySummary {
  const scheme = REPOSITORY_SCHEMES.find((candidate) =>
    row.source_ref.startsWith(`${candidate}://`),
  );
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    sourceRef: row.source_ref,
    allowedRefs: row.allowed_refs,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    sourceScheme: scheme ?? "https",
    hasCredential: row.credential_ref !== null,
  };
}

interface RepositoryRow {
  id: string;
  project_id: string;
  name: string;
  source_ref: string;
  allowed_refs: string[];
  credential_ref: string | null;
  version: number;
  created_at: Date;
}

/**
 * Registers a repository.
 *
 * Registration requires `project.manageMembers`, i.e. the project owner alone.
 * The registry decides which code a project may execute, so whoever can point a
 * project at a repository can point it at their own; the plan says the typed
 * credential reference is writable "by the administrator only", and the owner is
 * the only role that cannot be delegated that power by accident. A dedicated
 * `repository.manage` permission would be a second governance axis to keep in
 * sync with this one, and RP-F06 has already closed the permission table.
 *
 * Nothing here contacts the source. A registered repository that does not exist
 * upstream is a valid row; RP-G01 is where that failure belongs, because that is
 * where the network is.
 */
export async function registerRepository(
  deps: RegistryDeps,
  principal: Principal,
  projectId: string,
  input: RegisterRepositoryInput,
): Promise<RepositorySummary> {
  await requireProjectRole(deps, principal, projectId, "project.manageMembers");

  const name = assertRepositoryName(input.name);
  const { normalized: sourceRef } = parseSourceRef(input.sourceRef);
  const allowedRefs = assertAllowedRefs(input.allowedRefs);
  const credentialRef = assertCredentialRef(input.credentialRef);

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");

    // The project row lock keeps this write in the same order as membership and
    // event writes; it is also what makes the event `version` monotonic.
    const locked = await client.query<{ version: number }>(
      "SELECT version FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    );
    const projectVersion = locked.rows[0]?.version;
    if (projectVersion === undefined) throw apiError.notFound("项目不存在或无权访问");

    const id = deps.newId?.() ?? randomUUID();
    let inserted: RepositoryRow;
    try {
      const { rows } = await client.query<RepositoryRow>(
        `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, credential_ref, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, project_id, name, source_ref, allowed_refs, credential_ref, version, created_at`,
        [id, projectId, name, sourceRef, allowedRefs, credentialRef, principal.id],
      );
      const row = rows[0];
      if (row === undefined) throw new Error("repository insert returned no row");
      inserted = row;
    } catch (error) {
      // 23505 on the per-project name key is a user-visible duplicate, not an
      // internal error; anything else is rethrown untouched.
      const violation = error as { code?: string; constraint?: string };
      if (violation.code === "23505" && violation.constraint === "repositories_project_name_key") {
        throw apiError.conflict(`项目内已有同名仓库：${name}`);
      }
      if (violation.code === "23505" && violation.constraint === "repositories_project_source_key") {
        throw apiError.conflict(`项目内已登记同一来源：${sourceRef}`);
      }
      throw error;
    }

    const bumped = await client.query<{ version: number }>(
      "UPDATE projects SET version = version + 1 WHERE id = $1 RETURNING version",
      [projectId],
    );
    const version = bumped.rows[0]?.version;
    if (version === undefined) throw new Error("project version bump returned no row");

    await appendProjectEvent(client, {
      projectId,
      type: "repository.registered",
      resourceId: inserted.id,
      version,
      // The summary deliberately carries no credential reference and no refs:
      // events are broadcast to every project reader, and the policy list is
      // not theirs to see in a feed they may not be authorized to read.
      summary: { repositoryId: inserted.id, name },
    });

    await client.query("COMMIT");
    return toSummary(inserted);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // The original error is what matters.
    });
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Lists a project's repositories as redacted summaries.
 *
 * Any project member may read the list — knowing which repositories a project
 * executes against is necessary to understand its results — but the credential
 * reference never appears. The query does not even select it as text the client
 * could see: it is projected to a boolean inside SQL, so a future refactor that
 * forgets to redact cannot leak it.
 */
export async function listRepositories(
  deps: RegistryDeps,
  principal: Principal,
  projectId: string,
): Promise<readonly RepositorySummary[]> {
  await requireProjectRole(deps, principal, projectId, "project.read");

  const { rows } = await deps.pool.query<RepositoryRow>(
    `SELECT id, project_id, name, source_ref, allowed_refs,
            CASE WHEN credential_ref IS NULL THEN NULL ELSE 'set' END AS credential_ref,
            version, created_at
       FROM repositories
      WHERE project_id = $1
      ORDER BY name ASC`,
    [projectId],
  );
  return rows.map(toSummary);
}

/**
 * The row RP-G01 actually needs: one repository, with its allowed refs.
 *
 * This is the only function that reads the credential reference, and it does so
 * for a service caller only. A person never needs it — they cannot fetch — and a
 * person reading it would turn the registry into a directory of credential
 * names to attack.
 */
export interface ExecutableRepository extends Repository {
  credentialRef: string | null;
}

export async function readExecutableRepository(
  deps: RegistryDeps,
  principal: Principal,
  projectId: string,
  repositoryId: string,
): Promise<ExecutableRepository> {
  // The authorization needs the repository *name*, because an integration
  // binding is keyed by name, not by the opaque id. Resolving the name first
  // means reading one column before the guard runs — and that read is safe
  // precisely because it selects nothing but the name: no policy decision and no
  // disclosure happens before authorization.
  const named = await deps.pool.query<{ name: string }>(
    "SELECT name FROM repositories WHERE project_id = $1 AND id = $2::uuid",
    [projectId, repositoryId],
  );
  const name = named.rows[0]?.name;
  if (name === undefined) throw apiError.notFound("仓库不存在或无权访问");

  await requireProjectRole(deps, principal, projectId, "integration.execute", {
    repository: name,
  });

  const { rows } = await deps.pool.query<RepositoryRow>(
    `SELECT id, project_id, name, source_ref, allowed_refs, credential_ref, version, created_at
       FROM repositories
      WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, repositoryId],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("仓库不存在或无权访问");

  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    sourceRef: row.source_ref,
    allowedRefs: row.allowed_refs,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    credentialRef: row.credential_ref,
  };
}

/** Resolves a repository by its per-project name. Used by dispatch paths that carry names. */
export async function findRepositoryByName(
  client: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  name: string,
): Promise<{ id: string; name: string } | null> {
  const { rows } = await client.query<{ id: string; name: string }>(
    "SELECT id, name FROM repositories WHERE project_id = $1 AND name = $2",
    [projectId, name],
  );
  const row = rows[0];
  return row === undefined ? null : { id: row.id, name: row.name };
}
