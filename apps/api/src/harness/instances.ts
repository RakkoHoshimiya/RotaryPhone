import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import {
  CAPABILITY_FLAGS,
  HARNESS_KINDS,
  capabilities,
  type CapabilityFlag,
  type CapabilitySet,
  type HarnessKind,
} from "@rotaryphone/contracts";

import { ApiError, apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";

/**
 * The harness instance catalog: which execution instances exist, what each one
 * is pinned to, and whether it can currently be dispatched to.
 *
 * Four decisions shape this module, and each one is a consequence of the same
 * question — "what does a row here have to guarantee?".
 *
 * 1. **Instances are machine-level, not project-level.** A row binds one
 *    executable, one image digest and one *shared* concurrency budget. If the
 *    catalog were scoped per project, N projects could each promise the same
 *    CPU and the budget would mean nothing. So there is no `project_id` here and
 *    no project foreign key: the project chooses from this catalog (that
 *    relation is frozen on the work order by RP-W06), it does not own entries.
 *
 * 2. **Because it is machine-level, the permission is machine-level too.** The
 *    project guard answers "may this person act inside project P"; there is no P
 *    here. Writing the catalog is therefore gated on a *platform administrator*
 *    — a configured list of human subject ids — and the write paths never
 *    consult project roles. Reading is wider, because a project owner has to be
 *    able to see which instances they may pick.
 *
 * 3. **Configuration versions are append-only and two counters exist.** Any edit
 *    bumps `revision` (so `PATCH` with `expectedRevision` catches a lost
 *    update); only a *configuration* edit bumps `config_version` and freezes a
 *    new snapshot. Separating them is what lets an operator disable and
 *    re-enable an instance without invalidating every work order that already
 *    froze its config.
 *
 * 4. **New dispatch always takes the current version; old versions stay
 *    readable.** "Selecting an old config version" is refused with 409, because
 *    a caller that pins a stale version is silently choosing different
 *    parameters than the ones on screen. Reading a frozen version back — for a
 *    work order or a run record that already pinned it — is a different, allowed
 *    operation with its own function, and it never re-freezes anything.
 *
 * Nothing in this module runs a probe. `POST /{id}/probe` records intent in
 * `harness_probe_requests`; RP-H11 is what executes it and writes health back.
 * The catalog process has no access to the machines, which is the point.
 */

export interface HarnessInstance {
  id: string;
  name: string;
  kind: HarnessKind;
  enabled: boolean;
  /** Bumped by every edit. PATCH compares `expectedRevision` against this. */
  revision: number;
  /** Bumped only when the frozen configuration changes. Work orders pin this. */
  configVersion: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * The frozen configuration. Every field is a *reference* or a number, never
 * material: `envRefs` holds variable names, `credentialRef` holds a store entry
 * name, and neither can hold a value even if the caller tries.
 */
export interface HarnessInstanceConfig {
  /** Absolute path to the native executable (or the command on PATH). */
  executable: string;
  /** argv template placed after the executable. Never a shell string. */
  args: readonly string[];
  /** Pinned container image, when the instance runs containerized. */
  imageDigest: string | null;
  /** Environment variable *names* the runner resolves at start. */
  envRefs: readonly string[];
  /** Credential store entry name; never the credential. */
  credentialRef: string | null;
  /** Shared slot budget across every project dispatching to this instance. */
  concurrency: number;
  /** Default model; a work order may freeze a different one from the catalog. */
  model: string | null;
  /** Default reasoning effort; free-form because the two harnesses differ. */
  reasoningEffort: string | null;
}

export const HEALTH_STATUSES = ["unknown", "ready", "degraded", "unavailable"] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

/**
 * Machine-readable reasons an instance is not dispatchable. The scheduler
 * branches on these values, so they are closed: an operator's sentence in a
 * log line cannot tell a coordinator what to do next.
 */
export const HEALTH_REASON_CODES = [
  "INSTALL_MISSING",
  "VERSION_MISMATCH",
  "PROTOCOL_INCOMPATIBLE",
  "AUTH_MISSING",
  "MODEL_UNLISTED",
  "WORKSPACE_FAILED",
  "CAPABILITY_MISSING",
  "CONCURRENCY_EXHAUSTED",
  "PROBE_STALE",
] as const;
export type HealthReasonCode = (typeof HEALTH_REASON_CODES)[number];

export interface HarnessInstanceHealth {
  status: HealthStatus;
  /** Non-null whenever the status is `degraded` or `unavailable`. */
  reasonCode: HealthReasonCode | null;
  detail: Readonly<Record<string, unknown>>;
  probedAt: string | null;
  updatedAt: string;
}

/** The read projection. This is what a client ever sees of an instance. */
export interface HarnessInstanceView extends HarnessInstance {
  config: HarnessInstanceConfig;
  capabilities: CapabilitySet;
  health: HarnessInstanceHealth;
}

export interface RegisterInstanceInput {
  name: string;
  kind: HarnessKind;
  enabled?: boolean;
  config: HarnessInstanceConfig;
  capabilities?: Partial<CapabilitySet>;
}

export interface UpdateInstanceInput {
  expectedRevision: number;
  name?: string;
  enabled?: boolean;
  config?: HarnessInstanceConfig;
  capabilities?: Partial<CapabilitySet>;
}

export interface ProbeIntent {
  probeId: string;
  instanceId: string;
  configVersion: number;
  status: "requested";
  requestedAt: string;
}

/**
 * A resolved selection, as RP-W06 freezes it onto a work order.
 *
 * It carries the version *and* the config itself: the caller should never have
 * to re-read the catalog to know what it just selected, because between the two
 * reads the config could advance.
 */
export interface InstanceSelection {
  instanceId: string;
  name: string;
  kind: HarnessKind;
  configVersion: number;
  config: HarnessInstanceConfig;
  capabilities: CapabilitySet;
}

export interface SelectOptions {
  /** Version the caller believes it is selecting. A stale one is refused. */
  configVersion?: number;
  /** Capabilities the dispatch cannot proceed without. */
  require?: readonly CapabilityFlag[];
}

export interface HarnessCatalogDeps {
  pool: Pool;
  /**
   * Human subject ids allowed to write the catalog. Deliberately explicit and
   * deliberately file-backed rather than derived from project roles: "who may
   * point the whole deployment at an executable" is not a project question.
   */
  admins?: readonly string[];
  newId?: () => string;
  now?: () => Date;
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const IMAGE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;
const CREDENTIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 200;
const MAX_ENV_REFS = 32;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 64;

/**
 * Credential-shaped prefixes. The catalog is readable by project owners, so a
 * token pasted into `args` or `model` would be handed to every one of them; the
 * scan is cheap and runs over every string a caller supplies.
 */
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
  "-----BEGIN",
];

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/**
 * An inline assignment to a secret-shaped key: `--token=abc`, `api_key: x`.
 *
 * Deliberately narrower than "any `=` anywhere". Arguments like `--max-turns=8`
 * are ordinary, and refusing them would push operators into a single unsplit
 * settings blob, which is worse. The pattern names the keys that matter.
 */
const INLINE_SECRET_ASSIGNMENT =
  /(api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|credential)\s*[:=]\s*\S/i;

function assertNoSecretMaterial(value: string, field: string): string {
  const looksLikeSecret =
    SECRET_PREFIXES.some((prefix) => value.startsWith(prefix)) ||
    CONTROL_CHARS.test(value) ||
    value.includes("-----BEGIN") ||
    INLINE_SECRET_ASSIGNMENT.test(value);
  if (looksLikeSecret) {
    throw apiError.validation(
      `实例配置不能包含凭据或控制字符（字段 ${field}）；请改用 envRefs 或 credentialRef 引用`,
      { field },
    );
  }
  return value;
}

export function assertInstanceName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("实例名称必须是字符串", { field: "name" });
  }
  const name = raw.trim();
  // Not normalized to lower case: the name is the handle operators type into
  // dispatch and incident notes, so a silent rewrite would make lookups by the
  // displayed name fail — the same reason RP-F11 refuses it for repositories.
  if (name !== name.toLowerCase()) {
    throw apiError.validation("实例名称必须是小写字母；名称在派工记录中按原样使用", {
      field: "name",
    });
  }
  if (!NAME_PATTERN.test(name)) {
    throw apiError.validation(
      "实例名称只能包含小写字母、数字、点、下划线和连字符，且不能以符号开头或超过 63 个字符",
      { field: "name" },
    );
  }
  return name;
}

export function assertKind(raw: unknown): HarnessKind {
  if (typeof raw !== "string" || !(HARNESS_KINDS as readonly string[]).includes(raw)) {
    throw apiError.validation(
      `实例类型必须是已登记的原生接口之一：${HARNESS_KINDS.join(" / ")}`,
      { field: "kind" },
    );
  }
  return raw as HarnessKind;
}

function assertString(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string") {
    throw apiError.validation(`实例配置的 ${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") {
    throw apiError.validation(`实例配置的 ${field} 不能为空`, { field });
  }
  if (value.length > max) {
    throw apiError.validation(`实例配置的 ${field} 不得超过 ${max} 个字符`, { field });
  }
  return assertNoSecretMaterial(value, field);
}

/**
 * Validates the frozen configuration.
 *
 * The shape is strict on purpose. `executable` and `args` end up in a process
 * spawn, `imageDigest` decides which bytes run, and `concurrency` is the only
 * thing standing between N projects and one machine's CPU. A field that can be
 * anything is a field that will be something wrong at 3am.
 */
export function assertInstanceConfig(raw: unknown): HarnessInstanceConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw apiError.validation("实例配置必须是对象", { field: "config" });
  }
  const input = raw as Record<string, unknown>;

  const executable = assertString(input.executable, "executable", 400);
  // A path that is really a command line would be split by whichever shell the
  // runner happens to use; argv belongs in `args`, one element each.
  if (/[\s]/.test(executable) && !executable.startsWith("/")) {
    throw apiError.validation(
      "实例配置的 executable 只能是可执行文件路径或命令名，参数请放进 args",
      { field: "executable" },
    );
  }

  const rawArgs = input.args ?? [];
  if (!Array.isArray(rawArgs)) {
    throw apiError.validation("实例配置的 args 必须是字符串数组", { field: "args" });
  }
  if (rawArgs.length > MAX_ARGS) {
    throw apiError.validation(`实例配置的 args 最多 ${MAX_ARGS} 项`, { field: "args" });
  }
  const args = rawArgs.map((value, index) => assertString(value, `args[${index}]`, MAX_ARG_LENGTH));

  const imageDigest = input.imageDigest ?? null;
  if (imageDigest !== null) {
    if (typeof imageDigest !== "string" || !IMAGE_DIGEST_PATTERN.test(imageDigest)) {
      // A tag is mutable; only a digest names the bytes that will run. RP-O08
      // measured the digests this deployment actually pulls.
      throw apiError.validation(
        "实例配置的 imageDigest 必须是 sha256 摘要（sha256:<64 位十六进制>）；标签会漂移",
        { field: "imageDigest" },
      );
    }
  }

  const rawEnvRefs = input.envRefs ?? [];
  if (!Array.isArray(rawEnvRefs)) {
    throw apiError.validation("实例配置的 envRefs 必须是字符串数组", { field: "envRefs" });
  }
  if (rawEnvRefs.length > MAX_ENV_REFS) {
    throw apiError.validation(`实例配置的 envRefs 最多 ${MAX_ENV_REFS} 项`, { field: "envRefs" });
  }
  const envRefs = rawEnvRefs.map((value) => {
    if (typeof value !== "string" || !ENV_NAME_PATTERN.test(value)) {
      throw apiError.validation(
        `实例配置的 envRefs 只能包含环境变量名（大写字母、数字、下划线）：${String(value)}`,
        { field: "envRefs" },
      );
    }
    return value;
  });
  const duplicateEnv = envRefs.find((value, index) => envRefs.indexOf(value) !== index);
  if (duplicateEnv !== undefined) {
    throw apiError.validation(`实例配置的 envRefs 有重复项：${duplicateEnv}`, { field: "envRefs" });
  }

  const credentialRef = input.credentialRef ?? null;
  if (credentialRef !== null) {
    if (
      typeof credentialRef !== "string" ||
      !CREDENTIAL_PATTERN.test(credentialRef) ||
      SECRET_PREFIXES.some((prefix) => credentialRef.startsWith(prefix)) ||
      credentialRef.includes(":") ||
      credentialRef.includes("=")
    ) {
      throw apiError.validation(
        "实例配置的 credentialRef 只能是凭据存储中的条目名（不超过 40 个字符）；不要把密钥本身写进请求",
        { field: "credentialRef" },
      );
    }
  }

  const concurrency = input.concurrency;
  if (
    typeof concurrency !== "number" ||
    !Number.isInteger(concurrency) ||
    concurrency < MIN_CONCURRENCY ||
    concurrency > MAX_CONCURRENCY
  ) {
    // Zero would mean "registered but never dispatchable", which is a confusing
    // way to spell `enabled: false`.
    throw apiError.validation(
      `实例配置的 concurrency 必须是 ${MIN_CONCURRENCY}–${MAX_CONCURRENCY} 之间的整数`,
      { field: "concurrency" },
    );
  }

  const model = input.model ?? null;
  if (model !== null) {
    if (typeof model !== "string" || !MODEL_PATTERN.test(model)) {
      throw apiError.validation("实例配置的 model 格式不正确", { field: "model" });
    }
    assertNoSecretMaterial(model, "model");
  }

  const reasoningEffort = input.reasoningEffort ?? null;
  if (reasoningEffort !== null) {
    if (typeof reasoningEffort !== "string" || !EFFORT_PATTERN.test(reasoningEffort)) {
      throw apiError.validation("实例配置的 reasoningEffort 格式不正确", {
        field: "reasoningEffort",
      });
    }
  }

  return {
    executable,
    args,
    imageDigest: imageDigest as string | null,
    envRefs,
    credentialRef: credentialRef as string | null,
    concurrency,
    model,
    reasoningEffort,
  };
}

/**
 * Capabilities are declared, never assumed. An unknown key is a typo that would
 * otherwise silently permit nothing, so it is refused rather than dropped.
 */
export function assertCapabilities(raw: unknown): CapabilitySet {
  if (raw === undefined || raw === null) return capabilities();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("capabilities 必须是对象", { field: "capabilities" });
  }
  const input = raw as Record<string, unknown>;
  const known = new Set<string>(CAPABILITY_FLAGS);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      throw apiError.validation(`未知的能力标记：${key}`, { field: "capabilities" });
    }
    if (typeof input[key] !== "boolean") {
      throw apiError.validation(`能力标记 ${key} 必须是布尔值`, { field: "capabilities" });
    }
  }
  return capabilities(input as Partial<CapabilitySet>);
}

function isAdmin(deps: HarnessCatalogDeps, principal: Principal): boolean {
  if (principal.kind !== "human") return false;
  return (deps.admins ?? []).includes(principal.id);
}

/**
 * Write access to the catalog. A service identity is refused even if its id
 * appears in the admin list: a runner that can register a runner is an
 * escalation, and the list is meant for people.
 */
function requireAdmin(deps: HarnessCatalogDeps, principal: Principal): void {
  if (isAdmin(deps, principal)) return;
  const admins = deps.admins ?? [];
  if (admins.length === 0) {
    // Fail closed, but say why: an empty admin list disables instance
    // management entirely, and that must be visible rather than look like a
    // permissions bug on the caller's side.
    throw apiError.forbidden(
      "尚未配置平台管理员（platformAdmins），无法管理执行实例；请联系部署方",
    );
  }
  throw apiError.forbidden("只有平台管理员可以管理执行实例");
}

/**
 * Read access. A project owner or administrator must be able to see the catalog —
 * they choose an instance when they dispatch — but nobody else needs the machine
 * inventory, so membership is checked rather than assumed.
 */
async function requireCatalogReader(
  deps: HarnessCatalogDeps,
  principal: Principal,
): Promise<void> {
  if (isAdmin(deps, principal)) return;
  if (principal.kind !== "human") {
    // Services read a single pinned config through the dispatch path, not the
    // catalog listing; a listing would let any runner enumerate every machine.
    throw apiError.forbidden("服务身份不能列举执行实例目录");
  }
  const { rows } = await deps.pool.query<{ ok: number }>(
    `SELECT 1 AS ok
       FROM project_members
      WHERE member_id = $1 AND role IN ('owner', 'admin')
      LIMIT 1`,
    [principal.id],
  );
  if (rows.length === 0) {
    throw apiError.forbidden("只有项目负责人或管理员可以查看执行实例");
  }
}

interface InstanceRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  revision: number;
  config_version: number;
  created_at: Date;
  updated_at: Date;
  config: unknown;
  capabilities: unknown;
  health_status: string | null;
  health_reason_code: string | null;
  health_detail: unknown;
  health_probed_at: Date | null;
  health_updated_at: Date | null;
}

function toInstance(row: InstanceRow): HarnessInstance {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as HarnessKind,
    enabled: row.enabled,
    revision: row.revision,
    configVersion: row.config_version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toHealth(row: InstanceRow): HarnessInstanceHealth {
  const status = (row.health_status ?? "unknown") as HealthStatus;
  return {
    status,
    reasonCode: (row.health_reason_code ?? null) as HealthReasonCode | null,
    detail:
      typeof row.health_detail === "object" && row.health_detail !== null
        ? (row.health_detail as Record<string, unknown>)
        : {},
    probedAt: row.health_probed_at?.toISOString() ?? null,
    updatedAt: (row.health_updated_at ?? row.updated_at).toISOString(),
  };
}

function toView(row: InstanceRow): HarnessInstanceView {
  return {
    ...toInstance(row),
    config: assertInstanceConfig(row.config),
    capabilities: assertCapabilities(row.capabilities),
    health: toHealth(row),
  };
}

/**
 * The projection joined with the *current* frozen version and health.
 *
 * `DISTINCT ON` picks the highest version per instance in one round trip rather
 * than N+1 = one query per row.
 */
const SELECT_INSTANCES = `
  SELECT i.id, i.name, i.kind, i.enabled, i.revision, i.config_version,
         i.created_at, i.updated_at,
         v.config, v.capabilities,
         h.status AS health_status,
         h.reason_code AS health_reason_code,
         h.detail AS health_detail,
         h.probed_at AS health_probed_at,
         h.updated_at AS health_updated_at
    FROM harness_instances i
    JOIN LATERAL (
           SELECT config, capabilities
             FROM harness_instance_versions
            WHERE instance_id = i.id AND version = i.config_version
         ) v ON true
    LEFT JOIN harness_instance_health h ON h.instance_id = i.id
`;

/** Lists the catalog for a project owner or a platform administrator. */
export async function listInstances(
  deps: HarnessCatalogDeps,
  principal: Principal,
): Promise<readonly HarnessInstanceView[]> {
  await requireCatalogReader(deps, principal);
  const { rows } = await deps.pool.query<InstanceRow>(
    `${SELECT_INSTANCES} ORDER BY i.name ASC`,
  );
  return rows.map(toView);
}

export async function getInstance(
  deps: HarnessCatalogDeps,
  principal: Principal,
  instanceId: string,
): Promise<HarnessInstanceView> {
  await requireCatalogReader(deps, principal);
  const { rows } = await deps.pool.query<InstanceRow>(
    `${SELECT_INSTANCES} WHERE i.id = $1::uuid`,
    [instanceId],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("执行实例不存在");
  return toView(row);
}

/**
 * Freezes version 1 and records the initial health row.
 *
 * The instance starts `unknown` with `PROBE_STALE`: nothing has run against it,
 * so it may not be dispatched to, and saying "ready" because the row was just
 * written is exactly the guess the probe exists to replace.
 */
export async function registerInstance(
  deps: HarnessCatalogDeps,
  principal: Principal,
  input: RegisterInstanceInput,
): Promise<HarnessInstanceView> {
  requireAdmin(deps, principal);

  const name = assertInstanceName(input.name);
  const kind = assertKind(input.kind);
  const config = assertInstanceConfig(input.config);
  const declared = assertCapabilities(input.capabilities);
  const enabled = input.enabled ?? true;

  const id = deps.newId?.() ?? randomUUID();

  try {
    await withTransaction(deps.pool, async (client: PoolClient) => {
      await client.query(
        `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, name, kind, enabled, principal.id],
      );
      await client.query(
        `INSERT INTO harness_instance_versions
           (instance_id, version, config, capabilities, frozen_by)
         VALUES ($1, 1, $2::jsonb, $3::jsonb, $4)`,
        [id, JSON.stringify(config), JSON.stringify(declared), principal.id],
      );
      await client.query(
        `INSERT INTO harness_instance_health (instance_id, status, reason_code, detail)
         VALUES ($1, 'unknown', 'PROBE_STALE', '{}'::jsonb)`,
        [id],
      );
    });
  } catch (error) {
    const violation = error as { code?: string; constraint?: string };
    if (violation.code === "23505" && violation.constraint === "harness_instances_name_key") {
      throw apiError.conflict(`已有同名执行实例：${name}`);
    }
    throw error;
  }

  return getInstance(deps, principal, id);
}

/**
 * Edits an instance.
 *
 * Two behaviours worth naming:
 * - `enabled` is metadata, not configuration: flipping it bumps `revision` only,
 *   so work orders that already froze a config version keep working.
 * - A config or capability change freezes a **new** version and bumps
 *   `config_version`. It does not rewrite history, because a run record has to
 *   stay explainable after the operator edits the instance again.
 */
export async function updateInstance(
  deps: HarnessCatalogDeps,
  principal: Principal,
  instanceId: string,
  input: UpdateInstanceInput,
): Promise<HarnessInstanceView> {
  requireAdmin(deps, principal);

  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw apiError.validation("expectedRevision 必须是正整数", { field: "expectedRevision" });
  }

  const name = input.name === undefined ? undefined : assertInstanceName(input.name);
  const config = input.config === undefined ? undefined : assertInstanceConfig(input.config);
  const declared =
    input.capabilities === undefined ? undefined : assertCapabilities(input.capabilities);
  const freezesConfig = config !== undefined || declared !== undefined;

  await withTransaction(deps.pool, async (client: PoolClient) => {
    const locked = await client.query<{
      revision: number;
      config_version: number;
    }>(
      `SELECT revision, config_version FROM harness_instances WHERE id = $1::uuid FOR UPDATE`,
      [instanceId],
    );
    const current = locked.rows[0];
    if (current === undefined) throw apiError.notFound("执行实例不存在");
    if (current.revision !== input.expectedRevision) {
      throw apiError.staleVersion(
        `执行实例已被修改（当前版本 ${current.revision}），请刷新后重试`,
      );
    }

    const nextConfigVersion = freezesConfig ? current.config_version + 1 : current.config_version;

    await client.query(
      `UPDATE harness_instances
          SET name = COALESCE($2, name),
              enabled = COALESCE($3, enabled),
              revision = revision + 1,
              config_version = $4,
              updated_at = $5
        WHERE id = $1::uuid`,
      [
        instanceId,
        name ?? null,
        input.enabled ?? null,
        nextConfigVersion,
        (deps.now?.() ?? new Date()).toISOString(),
      ],
    );

    if (freezesConfig) {
      // Reuse the previous snapshot for whichever half was not supplied, so a
      // partial patch still freezes one complete, self-consistent version.
      const previous = await client.query<{ config: unknown; capabilities: unknown }>(
        `SELECT config, capabilities FROM harness_instance_versions
          WHERE instance_id = $1::uuid AND version = $2`,
        [instanceId, current.config_version],
      );
      const base = previous.rows[0];
      if (base === undefined) throw apiError.internal("实例配置版本缺失，无法冻结新版本");
      const frozenConfig = config ?? assertInstanceConfig(base.config);
      const frozenCapabilities = declared ?? assertCapabilities(base.capabilities);

      await client.query(
        `INSERT INTO harness_instance_versions
           (instance_id, version, config, capabilities, frozen_by)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)`,
        [
          instanceId,
          nextConfigVersion,
          JSON.stringify(frozenConfig),
          JSON.stringify(frozenCapabilities),
          principal.id,
        ],
      );
      // A config change invalidates the last probe: what was measured was the
      // old executable, model or budget. Leaving `ready` in place would let the
      // scheduler dispatch to a machine nobody has verified.
      await client.query(
        `UPDATE harness_instance_health
            SET status = 'unknown', reason_code = 'PROBE_STALE', updated_at = $2
          WHERE instance_id = $1::uuid`,
        [instanceId, (deps.now?.() ?? new Date()).toISOString()],
      );
    }
  });

  return getInstance(deps, principal, instanceId);
}

/**
 * Records a probe request. **Does not probe.**
 *
 * The control plane has no access to the execution machines — that separation is
 * the reason the catalog lives here and the runner lives there. This function
 * therefore writes an intent row carrying the config version to be measured, so
 * a result that arrives later can be attributed to exactly one snapshot.
 */
export async function requestProbe(
  deps: HarnessCatalogDeps,
  principal: Principal,
  instanceId: string,
): Promise<ProbeIntent> {
  requireAdmin(deps, principal);

  const probeId = deps.newId?.() ?? randomUUID();
  const now = deps.now?.() ?? new Date();

  return withTransaction(deps.pool, async (client) => {
    const found = await client.query<{ config_version: number }>(
      `SELECT config_version FROM harness_instances WHERE id = $1::uuid FOR UPDATE`,
      [instanceId],
    );
    const instance = found.rows[0];
    if (instance === undefined) throw apiError.notFound("执行实例不存在");

    const { rows } = await client.query<{ requested_at: Date }>(
      `INSERT INTO harness_probe_requests (id, instance_id, config_version, requested_by, requested_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING requested_at`,
      [probeId, instanceId, instance.config_version, principal.id, now.toISOString()],
    );
    const requestedAt = rows[0]?.requested_at ?? now;

    return {
      probeId,
      instanceId,
      configVersion: instance.config_version,
      status: "requested" as const,
      requestedAt: requestedAt.toISOString(),
    };
  });
}

/**
 * Resolves an instance for a **new** dispatch (RP-W06).
 *
 * Three refusals, each for a different failure:
 * - `configVersion` given but not current → 409. The caller is holding a stale
 *   view; freezing it would pin parameters nobody reviewed.
 * - Disabled, or health `unavailable` → 409 with the reason code. An instance
 *   nobody has probed is `unknown`, which is also refused: dispatch waits for a
 *   probe, it does not assume one.
 * - A required capability is false → 409 listing the missing flags, because the
 *   plan's rule is that a missing mandatory capability keeps the instance
 *   undispatchable rather than letting the run fail halfway.
 */
export async function selectInstance(
  deps: HarnessCatalogDeps,
  instanceId: string | null,
  options: SelectOptions = {},
): Promise<InstanceSelection> {
  if (instanceId === null || instanceId === "") {
    throw apiError.validation("未指定执行实例", { field: "instanceId" });
  }

  const { rows } = await deps.pool.query<InstanceRow>(
    `${SELECT_INSTANCES} WHERE i.id = $1::uuid`,
    [instanceId],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("执行实例不存在");

  if (options.configVersion !== undefined && options.configVersion !== row.config_version) {
    throw apiError.staleVersion(
      `该实例的配置已更新到版本 ${row.config_version}；无法按旧版本 ${options.configVersion} 派工`,
    );
  }

  const health = toHealth(row);
  if (!row.enabled) {
    throw new ApiError("CONFLICT", "执行实例已停用", {
      instanceId,
      status: health.status,
      reasonCode: health.reasonCode,
    });
  }
  if (health.status !== "ready") {
    throw new ApiError(
      "CONFLICT",
      `执行实例当前不可派发（${health.reasonCode ?? health.status}）`,
      { instanceId, status: health.status, reasonCode: health.reasonCode },
    );
  }

  const declared = assertCapabilities(row.capabilities);
  const missing = (options.require ?? []).filter((flag) => declared[flag] !== true);
  if (missing.length > 0) {
    throw new ApiError("CONFLICT", `执行实例缺少必需能力：${missing.join("、")}`, {
      instanceId,
      missingCapabilities: missing,
    });
  }

  return {
    instanceId: row.id,
    name: row.name,
    kind: row.kind as HarnessKind,
    configVersion: row.config_version,
    config: assertInstanceConfig(row.config),
    capabilities: declared,
  };
}

/**
 * Reads a frozen version back — for a work order or run record that already
 * pinned it.
 *
 * This is deliberately *not* selectable: it returns an old version without
 * checking that it is current, and nothing here may be handed to a new dispatch.
 * Keeping the read separate is what makes "old versions stay readable, but you
 * cannot start new work on one" true in code rather than in a comment.
 */
export async function readFrozenConfig(
  deps: HarnessCatalogDeps,
  instanceId: string,
  configVersion: number,
): Promise<{ instanceId: string; configVersion: number; config: HarnessInstanceConfig; capabilities: CapabilitySet }> {
  if (!Number.isInteger(configVersion) || configVersion < 1) {
    throw apiError.validation("configVersion 必须是正整数", { field: "configVersion" });
  }
  const { rows } = await deps.pool.query<{
    config: unknown;
    capabilities: unknown;
    instance_id: string;
    version: number;
  }>(
    `SELECT instance_id, version, config, capabilities
       FROM harness_instance_versions
      WHERE instance_id = $1::uuid AND version = $2`,
    [instanceId, configVersion],
  );
  const row = rows[0];
  if (row === undefined) {
    throw apiError.notFound(`执行实例不存在该配置版本：${configVersion}`);
  }
  return {
    instanceId: row.instance_id,
    configVersion: row.version,
    config: assertInstanceConfig(row.config),
    capabilities: assertCapabilities(row.capabilities),
  };
}

/** The health row a probe result is written to. RP-H11 calls this. */
export async function recordHealth(
  deps: HarnessCatalogDeps,
  instanceId: string,
  health: {
    status: HealthStatus;
    reasonCode?: HealthReasonCode | null;
    detail?: Readonly<Record<string, unknown>>;
    probedAt?: Date | null;
  },
): Promise<HarnessInstanceHealth> {
  if (!(HEALTH_STATUSES as readonly string[]).includes(health.status)) {
    throw apiError.validation(
      `健康状态必须是 ${HEALTH_STATUSES.join(" / ")} 之一`,
      { field: "status" },
    );
  }
  const reasonCode = health.reasonCode ?? null;
  if ((health.status === "degraded" || health.status === "unavailable") && reasonCode === null) {
    // Mirrors the CHECK constraint with a message an operator can act on: an
    // "unavailable" without a reason is a report that says nothing.
    throw apiError.validation("降级或不可用的健康状态必须给出机器可读的理由码", {
      field: "reasonCode",
      allowed: HEALTH_REASON_CODES,
    });
  }
  if (reasonCode !== null && !(HEALTH_REASON_CODES as readonly string[]).includes(reasonCode)) {
    throw apiError.validation(`未知的健康理由码：${reasonCode}`, {
      field: "reasonCode",
      allowed: HEALTH_REASON_CODES,
    });
  }

  const now = deps.now?.() ?? new Date();
  const { rows } = await deps.pool.query<{
    status: string;
    reason_code: string | null;
    detail: unknown;
    probed_at: Date | null;
    updated_at: Date;
  }>(
    `UPDATE harness_instance_health
        SET status = $2,
            reason_code = $3,
            detail = $4::jsonb,
            probed_at = COALESCE($5, probed_at),
            updated_at = $6
      WHERE instance_id = $1::uuid
      RETURNING status, reason_code, detail, probed_at, updated_at`,
    [
      instanceId,
      health.status,
      reasonCode,
      JSON.stringify(health.detail ?? {}),
      health.probedAt === undefined || health.probedAt === null
        ? null
        : health.probedAt.toISOString(),
      now.toISOString(),
    ],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("执行实例不存在");
  return {
    status: row.status as HealthStatus,
    reasonCode: (row.reason_code ?? null) as HealthReasonCode | null,
    detail:
      typeof row.detail === "object" && row.detail !== null
        ? (row.detail as Record<string, unknown>)
        : {},
    probedAt: row.probed_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Pending probe intents for one instance; RP-H11 drains these. */
export async function listProbeIntents(
  deps: HarnessCatalogDeps,
  principal: Principal,
  instanceId: string,
): Promise<readonly ProbeIntent[]> {
  await requireCatalogReader(deps, principal);
  const { rows } = await deps.pool.query<{
    id: string;
    instance_id: string;
    config_version: number;
    status: string;
    requested_at: Date;
  }>(
    `SELECT id, instance_id, config_version, status, requested_at
       FROM harness_probe_requests
      WHERE instance_id = $1::uuid AND status = 'requested'
      ORDER BY requested_at ASC`,
    [instanceId],
  );
  return rows.map((row) => ({
    probeId: row.id,
    instanceId: row.instance_id,
    configVersion: row.config_version,
    status: row.status as ProbeIntent["status"],
    requestedAt: row.requested_at.toISOString(),
  }));
}
