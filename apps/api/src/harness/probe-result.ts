/**
 * Taking delivery of a probe result from a runner.
 *
 * The control plane never probes anything itself: the machines are on the other
 * side of a network boundary, and the whole reason the catalog lives here while
 * the runners live there is that neither side should be able to do the other's
 * job. So this module does exactly one thing — it decides whether a reported
 * observation is about *right now*, and if it is, it becomes the instance's
 * health.
 *
 * Four rules, and each one exists because of a specific way this goes wrong:
 *
 * 1. **Only a probe worker may report.** `runner` is the identity that is
 *    allowed to touch execution machines at all. Accepting a report from a human
 *    would mean "this instance is ready" is a sentence anyone can type, and the
 *    scheduler would then dispatch real work onto a machine nobody measured.
 *    This is not a permission check against a project — the catalog is
 *    machine-level, and no project owns it.
 *
 * 2. **A stale result never overwrites a newer state.** A probe takes seconds; a
 *    config change takes one PATCH. A report that left the runner before an
 *    operator bumped `config_version` describes a machine layout that no longer
 *    exists, and adopting it would make the scheduler believe the new config was
 *    verified when what was verified was the old one. Rejections are recorded,
 *    not dropped: "someone sent us a stale result" is a fact an operator needs.
 *
 * 3. **A duplicate nonce is the same report, not a second one.** Runners retry
 *    over flaky links. The same nonce therefore returns the row that was already
 *    stored, so a retry cannot advance a health pointer twice or appear in the
 *    audit log as two separate observations.
 *
 * 4. **No evidence means `unknown`, never a guess.** If a runner says "ready" but
 *    cannot say which version it talked to or which protocol it negotiated, we do
 *    not get to promote the instance. A probe that cannot describe what it saw is
 *    a probe that did not happen, and the honest state for "we do not know" is
 *    `unknown`.
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { ApiError, apiError } from "../http/errors.ts";
import {
  HEALTH_REASON_CODES,
  HEALTH_STATUSES,
  type HarnessCatalogDeps,
  type HealthReasonCode,
  type HealthStatus,
} from "./instances.ts";

/** The identity allowed to hand in a probe result. */
export const PROBE_REPORTER_KIND = "runner" as const;

/**
 * Why a report was not adopted. Every value is a different thing an operator
 * has to do something about, so they cannot share one message.
 */
export const PROBE_REJECTIONS = [
  /** The report describes a config version the instance has moved past. */
  "stale-config",
  /** Same version, different config hash: the config changed behind the counter. */
  "config-hash-mismatch",
  /** The report names an instance we do not have. */
  "unknown-instance",
  /** The report is internally inconsistent and cannot be attributed. */
  "malformed",
] as const;
export type ProbeRejection = (typeof PROBE_REJECTIONS)[number];

export const PROBE_STATUSES = ["ready", "degraded", "unknown", "unavailable"] as const;
export type ProbeStatus = (typeof PROBE_STATUSES)[number];

/**
 * The reason codes a *probe* can report.
 *
 * A strict subset of the health catalog, because two of those nine are not
 * observations: `CONCURRENCY_EXHAUSTED` is a dispatch-time fact about the queue,
 * and `PROBE_STALE` is a statement about the age of a result, which only this
 * module can make. A runner claiming either would be answering a question it
 * cannot see.
 */
export const PROBE_REASON_CODES = [
  "INSTALL_MISSING",
  "VERSION_MISMATCH",
  "PROTOCOL_INCOMPATIBLE",
  "AUTH_MISSING",
  "MODEL_UNLISTED",
  "WORKSPACE_FAILED",
  "CAPABILITY_MISSING",
] as const satisfies readonly HealthReasonCode[];
export type ProbeReasonCode = (typeof PROBE_REASON_CODES)[number];

const NONCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_MESSAGE_LENGTH = 600;
const MAX_DETAIL_KEYS = 64;

/** The six capability flags every report must carry. */
export const CAPABILITY_FLAGS = [
  "session.resume",
  "activity.stream",
  "approval.request",
  "run.cancel",
  "end.stopReason",
  "session.multiTurn",
] as const;
export type CapabilityFlag = (typeof CAPABILITY_FLAGS)[number];

export interface ProbeReport {
  /**
   * The config version the runner measured.
   *
   * The report has to name it: the whole stale check turns on comparing what was
   * measured with what the catalog currently holds. A report that leaves it out
   * can only be attributed by guessing, and guessing here means either refusing
   * every honest report or adopting every stale one.
   */
  readonly configVersion: number;
  readonly status: ProbeStatus;
  readonly reasonCode: ProbeReasonCode | null;
  readonly failure: string | null;
  readonly version: { readonly harness: string; readonly agent: string | null };
  readonly protocol: { readonly mode: string; readonly version: number };
  readonly auth: { readonly state: "verified" | "missing" | "unknown"; readonly detail: string | null };
  readonly model: {
    readonly requested: string | null;
    readonly effective: string | null;
    readonly unlisted: boolean;
  };
  readonly capabilities: Readonly<Record<string, boolean>>;
  readonly missingCapabilities: readonly string[];
  readonly message: string;
  readonly probedAt: string;
  readonly durationMs: number;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface RecordProbeInput {
  /** sha256 the runner computed over the snapshot it measured. */
  readonly configHash: string;
  /** The nonce the probe intent carried. Serves as the idempotency key. */
  readonly probeNonce: string;
  readonly report: unknown;
  /** The intent this answers, when the runner was given one. */
  readonly requestId?: string | null;
}

export interface ProbeRecord {
  readonly probeId: string;
  readonly instanceId: string;
  readonly configVersion: number;
  readonly configHash: string;
  readonly probeNonce: string;
  readonly status: ProbeStatus;
  readonly reasonCode: ProbeReasonCode | null;
  readonly failure: string | null;
  readonly accepted: boolean;
  readonly rejection: ProbeRejection | null;
  readonly evidenceComplete: boolean;
  /** Which pieces of evidence were missing, when any were. */
  readonly missingEvidence: readonly string[];
  /** The health now in force for the instance, whatever this report did to it. */
  readonly health: {
    readonly status: HealthStatus;
    readonly reasonCode: HealthReasonCode | null;
    readonly probedAt: string | null;
    readonly updatedAt: string;
  };
  readonly reporter: string;
  readonly reportedAt: string;
  readonly replayed: boolean;
}

export interface ProbeEvidence {
  readonly complete: boolean;
  readonly missing: readonly string[];
}

export interface ProbeRecordDeps extends HarnessCatalogDeps {
  /** Extra ids for services, if the deployment keeps a list. Empty means any runner. */
  readonly reporters?: readonly string[];
}

/**
 * What a report had to bring with it.
 *
 * Deliberately not "did the handshake succeed": a failed handshake is a
 * perfectly good observation (it is how `INSTALL_MISSING` gets discovered). What
 * is required is that the report says *what it looked at* — a version, a
 * protocol, and when. Without those three a report cannot be attributed to
 * anything, so it cannot become health.
 */
export function assessEvidence(report: ProbeReport): ProbeEvidence {
  const missing: string[] = [];
  if (typeof report.version.harness !== "string" || report.version.harness.trim() === "") {
    missing.push("version");
  }
  if (!Number.isInteger(report.protocol.version) || report.protocol.version < 1) {
    missing.push("protocol");
  }
  if (Number.isNaN(Date.parse(report.probedAt))) {
    missing.push("probedAt");
  }
  if (typeof report.capabilities !== "object" || report.capabilities === null) {
    missing.push("capabilities");
  } else {
    const absent = CAPABILITY_FLAGS.filter((flag) => typeof report.capabilities[flag] !== "boolean");
    if (absent.length > 0) missing.push("capabilities");
  }
  return { complete: missing.length === 0, missing };
}

function assertNonce(raw: unknown): string {
  if (typeof raw !== "string" || !NONCE_PATTERN.test(raw)) {
    // The nonce is the idempotency key. Accepting a loose one would let two
    // different probes collide and silently collapse into one observation.
    throw apiError.validation("probeNonce 必须是 1–128 位的字母、数字或 . _ : - 组成的标识符", {
      field: "probeNonce",
    });
  }
  return raw;
}

function assertConfigHash(raw: unknown): string {
  if (typeof raw !== "string" || !HASH_PATTERN.test(raw)) {
    throw apiError.validation("configHash 必须是配置快照的 64 位小写十六进制 sha256", {
      field: "configHash",
    });
  }
  return raw;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Read a report defensively.
 *
 * Everything here arrives over HTTP from another process, so nothing is assumed
 * to have the shape our own code produces. A malformed report is a 422 — it is
 * not silently coerced into `unknown`, because "the runner sent nonsense" and
 * "the instance could not be measured" are different failures with different
 * owners.
 */
export function parseReport(raw: unknown): ProbeReport {
  const record = recordOf(raw);
  if (Object.keys(record).length === 0) {
    throw apiError.validation("探测回报必须是一个对象", { field: "report" });
  }

  const configVersion = record.configVersion;
  if (typeof configVersion !== "number" || !Number.isInteger(configVersion) || configVersion < 1) {
    throw apiError.validation("探测回报必须带上被测量配置的版本号（configVersion）", {
      field: "report.configVersion",
    });
  }

  const status = record.status;
  if (typeof status !== "string" || !(PROBE_STATUSES as readonly string[]).includes(status)) {
    throw apiError.validation(`探测状态必须是 ${PROBE_STATUSES.join(" / ")} 之一`, {
      field: "report.status",
    });
  }

  const reasonCode = record.reasonCode ?? null;
  if (reasonCode !== null && !(PROBE_REASON_CODES as readonly string[]).includes(reasonCode as string)) {
    throw apiError.validation(`未知的探测理由码：${String(reasonCode)}`, {
      field: "report.reasonCode",
      allowed: PROBE_REASON_CODES,
    });
  }
  if ((status === "degraded" || status === "unavailable") && reasonCode === null) {
    throw apiError.validation("降级或不可用的探测结果必须给出机器可读的理由码", {
      field: "report.reasonCode",
      allowed: PROBE_REASON_CODES,
    });
  }

  const version = recordOf(record.version);
  const protocol = recordOf(record.protocol);
  const auth = recordOf(record.auth);
  const model = recordOf(record.model);

  const message = stringOrNull(record.message) ?? "";
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw apiError.validation(`探测说明不能超过 ${MAX_MESSAGE_LENGTH} 个字符`, { field: "report.message" });
  }

  const detail = recordOf(record.detail);
  const detailKeys = Object.keys(detail);
  if (detailKeys.length > MAX_DETAIL_KEYS) {
    throw apiError.validation(`探测明细的键不能超过 ${MAX_DETAIL_KEYS} 个`, { field: "report.detail" });
  }
  if (/"(sk|ghp|gho|glpat|xox[bp])[-_]|eyJ[\w-]*\./.test(JSON.stringify(detail))) {
    // The runner redacts before sending; this is the second lock on the same
    // door, because a credential in this table would be readable to anyone who
    // can list probes.
    throw apiError.validation("探测明细里出现了形似凭据的值，已拒收", { field: "report.detail" });
  }

  const missingCapabilities = Array.isArray(record.missingCapabilities)
    ? record.missingCapabilities.filter((entry): entry is string => typeof entry === "string")
    : [];

  return {
    configVersion,
    status: status as ProbeStatus,
    reasonCode: reasonCode as ProbeReasonCode | null,
    failure: stringOrNull(record.failure),
    version: {
      harness: typeof version.harness === "string" ? version.harness : "",
      agent: stringOrNull(version.agent),
    },
    protocol: {
      mode: typeof protocol.mode === "string" ? protocol.mode : "",
      version: typeof protocol.version === "number" ? protocol.version : Number.NaN,
    },
    auth: {
      state: auth.state === "verified" || auth.state === "missing" ? auth.state : "unknown",
      detail: stringOrNull(auth.detail),
    },
    model: {
      requested: stringOrNull(model.requested),
      effective: stringOrNull(model.effective),
      unlisted: model.unlisted === true,
    },
    capabilities: Object.fromEntries(
      CAPABILITY_FLAGS.map((flag) => [flag, recordOf(record.capabilities)[flag] === true]),
    ),
    missingCapabilities,
    message,
    probedAt: typeof record.probedAt === "string" ? record.probedAt : "",
    durationMs: typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
      ? Math.max(0, Math.round(record.durationMs))
      : 0,
    detail,
  };
}

/**
 * The status we are willing to record.
 *
 * A report that cannot say what it measured is downgraded to `unknown` no matter
 * what status it claims. Adopting its claim would let a broken measurement
 * promote a machine, which is the one thing a probe must never do.
 */
export function effectiveStatus(report: ProbeReport, evidence: ProbeEvidence): ProbeStatus {
  if (!evidence.complete) return "unknown";
  return report.status;
}

/** Why this report cannot be adopted, or `null` when it can. */
export function staleReason(input: {
  reportVersion: number;
  reportHash: string;
  instanceVersion: number;
  stateVersion: number | null;
  stateHash: string | null;
}): ProbeRejection | null {
  if (input.reportVersion < input.instanceVersion) return "stale-config";
  if (input.reportVersion > input.instanceVersion) {
    // A report for a version that does not exist yet means the runner is ahead of
    // the catalog — either a race we lost or a fabricated report. Both are
    // rejected; the older-but-real case above is the common one.
    return "stale-config";
  }
  if (
    input.stateVersion === input.reportVersion &&
    input.stateHash !== null &&
    input.stateHash !== input.reportHash
  ) {
    return "config-hash-mismatch";
  }
  return null;
}

function assertReporter(principal: Principal, deps: ProbeRecordDeps): string {
  if (principal.kind !== PROBE_REPORTER_KIND) {
    throw apiError.forbidden(
      "只有 runner 可以回报探测结果；探测描述的是执行机器，人工与控制面身份都无法观测",
    );
  }
  const allowed = deps.reporters;
  if (allowed !== undefined && allowed.length > 0 && !allowed.includes(principal.id)) {
    throw apiError.forbidden(`runner「${principal.id}」不在允许回报探测结果的名单里`);
  }
  return principal.id;
}

interface ProbeRow {
  id: string;
  instance_id: string;
  config_version: number;
  config_hash: string;
  probe_nonce: string;
  status: string;
  reason_code: string | null;
  failure: string | null;
  result: unknown;
  accepted: boolean;
  rejection: string | null;
  evidence_complete: boolean;
  reporter: string;
  reported_at: Date;
}

const PROBE_COLUMNS = `id, instance_id, config_version, config_hash, probe_nonce, status,
  reason_code, failure, result, accepted, rejection, evidence_complete, reporter, reported_at`;

function toRecord(row: ProbeRow, health: ProbeRecord["health"], replayed: boolean): ProbeRecord {
  const result = recordOf(row.result);
  const missingEvidence = Array.isArray(result.missingEvidence)
    ? result.missingEvidence.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    probeId: row.id,
    instanceId: row.instance_id,
    configVersion: row.config_version,
    configHash: row.config_hash,
    probeNonce: row.probe_nonce,
    status: row.status as ProbeStatus,
    reasonCode: (row.reason_code ?? null) as ProbeReasonCode | null,
    failure: row.failure,
    accepted: row.accepted,
    rejection: (row.rejection ?? null) as ProbeRejection | null,
    evidenceComplete: row.evidence_complete,
    missingEvidence,
    health,
    reporter: row.reporter,
    reportedAt: row.reported_at.toISOString(),
    replayed,
  };
}

async function readHealth(client: PoolClient | Pool, instanceId: string): Promise<ProbeRecord["health"]> {
  const { rows } = await client.query<{
    status: string;
    reason_code: string | null;
    probed_at: Date | null;
    updated_at: Date;
  }>(
    `SELECT status, reason_code, probed_at, updated_at
       FROM harness_instance_health
      WHERE instance_id = $1::uuid`,
    [instanceId],
  );
  const row = rows[0];
  if (row === undefined) {
    // Not an error: an instance registered before any probe has no health row
    // until the first report. Reporting `unknown` is the truth.
    return { status: "unknown", reasonCode: null, probedAt: null, updatedAt: new Date(0).toISOString() };
  }
  return {
    status: row.status as HealthStatus,
    reasonCode: (row.reason_code ?? null) as HealthReasonCode | null,
    probedAt: row.probed_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

async function findByNonce(
  client: PoolClient | Pool,
  instanceId: string,
  nonce: string,
): Promise<ProbeRow | undefined> {
  const { rows } = await client.query<ProbeRow>(
    `SELECT ${PROBE_COLUMNS} FROM harness_probes
      WHERE instance_id = $1::uuid AND probe_nonce = $2`,
    [instanceId, nonce],
  );
  return rows[0];
}

/**
 * Record one probe result.
 *
 * Writes in one transaction: the probe row (always), the health row and the
 * state pointer (only when the report is adopted), and — when the runner named
 * an intent — the intent's own status. Splitting these would let a crash leave
 * a probe recorded as adopted while the health row still says `ready` from the
 * previous config, which is exactly the state that dispatches work onto an
 * unverified machine.
 */
export async function recordProbe(
  deps: ProbeRecordDeps,
  principal: Principal,
  instanceId: string,
  input: RecordProbeInput,
): Promise<ProbeRecord> {
  const reporter = assertReporter(principal, deps);
  const probeNonce = assertNonce(input.probeNonce);
  const configHash = assertConfigHash(input.configHash);
  const report = parseReport(input.report);
  const evidence = assessEvidence(report);
  const status = effectiveStatus(report, evidence);
  const now = deps.now?.() ?? new Date();
  // A report that cannot name when it looked is normalised to "now": the row
  // still has to be storable, and `now` is the honest answer — this is when the
  // claim reached us. The missing timestamp is recorded in `missingEvidence`
  // rather than hidden by the substitution.
  const probedAt = Number.isNaN(Date.parse(report.probedAt))
    ? now.toISOString()
    : new Date(report.probedAt).toISOString();
  const fingerprint = hashRequest(canonicalJson({ instanceId, configHash, probeNonce, report }));

  if (!/^[0-9a-f-]{36}$/i.test(instanceId)) {
    throw apiError.validation("instanceId 必须是 uuid", { field: "instanceId" });
  }

  return withTransaction(deps.pool, async (client) => {
    // Lock the instance first: `config_version` is the fact the whole decision
    // turns on, and reading it outside a lock is reading a value that may change
    // before we write.
    const instance = await client.query<{ config_version: number }>(
      `SELECT config_version FROM harness_instances WHERE id = $1::uuid FOR UPDATE`,
      [instanceId],
    );
    const instanceRow = instance.rows[0];
    if (instanceRow === undefined) {
      // Not a rejection row: there is no instance to attach it to, and inventing
      // a foreign row would make the audit log lie about which machines exist.
      throw apiError.notFound("执行实例不存在");
    }

    const existing = await findByNonce(client, instanceId, probeNonce);
    if (existing !== undefined) {
      if (recordOf(existing.result).fingerprint !== fingerprint) {
        // Same nonce, different content: a retry must resend the same report, so
        // this is a client bug or a key reuse, and both need to be visible.
        throw new ApiError("IDEMPOTENCY_MISMATCH", `探测 nonce「${probeNonce}」已经用于另一次探测`, {
          probeId: existing.id,
          instanceId,
          probeNonce,
        });
      }
      return toRecord(existing, await readHealth(client, instanceId), true);
    }

    const state = await client.query<{ config_version: number; config_hash: string }>(
      `SELECT config_version, config_hash FROM harness_probe_state WHERE instance_id = $1::uuid`,
      [instanceId],
    );
    const stateRow = state.rows[0];
    const rejection = staleReason({
      reportVersion: report.configVersion,
      reportHash: configHash,
      instanceVersion: instanceRow.config_version,
      stateVersion: stateRow?.config_version ?? null,
      stateHash: stateRow?.config_hash ?? null,
    });

    const accepted = rejection === null;
    const probeId = deps.newId?.() ?? randomUUID();
    const storedResult = {
      report,
      missingEvidence: evidence.missing,
      fingerprint,
      recordedStatus: status,
    };

    const inserted = await client.query<ProbeRow>(
      `INSERT INTO harness_probes (
         id, instance_id, config_version, config_hash, probe_nonce, request_id,
         status, reason_code, failure, result, accepted, rejection, evidence_complete,
         reporter, reported_at
       ) VALUES (
         $1, $2::uuid, $3, $4, $5, $6::uuid,
         $7, $8, $9, $10::jsonb, $11, $12, $13,
         $14, $15
       )
       RETURNING ${PROBE_COLUMNS}`,
      [
        probeId,
        instanceId,
        report.configVersion,
        configHash,
        probeNonce,
        input.requestId ?? null,
        accepted ? status : "unknown",
        accepted ? (status === "unknown" ? null : report.reasonCode) : null,
        accepted ? report.failure : report.failure,
        JSON.stringify(storedResult),
        accepted,
        rejection,
        evidence.complete,
        reporter,
        now.toISOString(),
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("探测结果未能写入");

    if (accepted) {
      // Health and the state pointer move together. The state row is what makes
      // the next stale check possible; the health row is what dispatch reads.
      await client.query(
        `INSERT INTO harness_probe_state (
           instance_id, probe_id, config_version, config_hash, status, reason_code,
           capabilities, probed_at, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9)
         ON CONFLICT (instance_id) DO UPDATE SET
           probe_id = EXCLUDED.probe_id,
           config_version = EXCLUDED.config_version,
           config_hash = EXCLUDED.config_hash,
           status = EXCLUDED.status,
           reason_code = EXCLUDED.reason_code,
           capabilities = EXCLUDED.capabilities,
           probed_at = EXCLUDED.probed_at,
           updated_at = EXCLUDED.updated_at`,
        [
          instanceId,
          probeId,
          instanceRow.config_version,
          configHash,
          status,
          status === "unknown" ? null : report.reasonCode,
          JSON.stringify(report.capabilities),
          probedAt,
          now.toISOString(),
        ],
      );

      // Written here rather than through `recordHealth`: that helper runs on its
      // own connection, which would take the health update outside this
      // transaction and let a crash leave the probe adopted but the health stale.
      await client.query(
        `INSERT INTO harness_instance_health (instance_id, status, reason_code, detail, probed_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (instance_id) DO UPDATE SET
           status = EXCLUDED.status,
           reason_code = EXCLUDED.reason_code,
           detail = EXCLUDED.detail,
           probed_at = EXCLUDED.probed_at,
           updated_at = EXCLUDED.updated_at`,
        [
          instanceId,
          status,
          status === "unknown" ? null : report.reasonCode,
          JSON.stringify({
            probeId,
            configVersion: instanceRow.config_version,
            configHash,
            evidenceComplete: evidence.complete,
            missingEvidence: evidence.missing,
            ...(status === "unknown" && evidence.missing.length > 0
              ? { note: "探测没有带回可归属的证据，健康状态保持未知" }
              : {}),
          }),
          probedAt,
          now.toISOString(),
        ],
      );
    }

    if (typeof input.requestId === "string" && input.requestId !== "") {
      await client.query(
        `UPDATE harness_probe_requests
            SET status = $2
          WHERE id = $1::uuid AND status IN ('requested', 'running')`,
        [input.requestId, accepted ? "completed" : "failed"],
      );
    }

    return toRecord(row, await readHealth(client, instanceId), false);
  });
}

/** The probe whose result is currently in force, or null before the first one. */
export async function readProbeState(
  deps: ProbeRecordDeps,
  instanceId: string,
): Promise<(ProbeRecord["health"] & { configVersion: number; configHash: string; capabilities: Readonly<Record<string, boolean>>; probeId: string }) | null> {
  const { rows } = await deps.pool.query<{
    probe_id: string;
    config_version: number;
    config_hash: string;
    status: string;
    reason_code: string | null;
    capabilities: unknown;
    probed_at: Date;
    updated_at: Date;
  }>(
    `SELECT probe_id, config_version, config_hash, status, reason_code, capabilities, probed_at, updated_at
       FROM harness_probe_state WHERE instance_id = $1::uuid`,
    [instanceId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    probeId: row.probe_id,
    configVersion: row.config_version,
    configHash: row.config_hash,
    status: row.status as HealthStatus,
    reasonCode: (row.reason_code ?? null) as HealthReasonCode | null,
    capabilities: recordOf(row.capabilities) as Record<string, boolean>,
    probedAt: row.probed_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * The probe log, newest first.
 *
 * Rejected reports are included by default. An audit trail that only shows what
 * was adopted cannot answer "did anyone try to tell us this machine was broken",
 * which is the question it exists for.
 */
export async function listProbes(
  deps: ProbeRecordDeps,
  instanceId: string,
  options: { limit?: number; acceptedOnly?: boolean } = {},
): Promise<readonly ProbeRecord[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const { rows } = await deps.pool.query<ProbeRow>(
    `SELECT ${PROBE_COLUMNS} FROM harness_probes
      WHERE instance_id = $1::uuid
        ${options.acceptedOnly === true ? "AND accepted" : ""}
      ORDER BY reported_at DESC, id DESC
      LIMIT $2`,
    [instanceId, limit],
  );
  const health = await readHealth(deps.pool, instanceId);
  return rows.map((row) => toRecord(row, health, false));
}
