/**
 * Managing the machines jobs run on: the catalog of harness instances, their
 * frozen configuration versions, and what the last probe actually saw.
 *
 * Five rules keep this page honest, and every one of them is a screen the
 * operator would otherwise have to read logs to reach.
 *
 * 1. **A credential value never reaches the DOM.** The catalog stores
 *    *references* — `envRefs` holds variable names, `credentialRef` holds a
 *    store entry name — and this page renders exactly those strings. Anything
 *    that looks like material (a token prefix, an inline `token=…`, a private
 *    key header) is refused twice: the save path blocks it before the request,
 *    and the render path replaces the row with a warning rather than printing
 *    what arrived. A page that shows a leaked key once has already leaked it to
 *    every screenshot and every browser cache.
 *
 * 2. **A probe result is only about the configuration it measured.** Every
 *    health reading carries the `configVersion` it belongs to. Once an operator
 *    saves a new configuration, the old "可派发" stops being an answer about the
 *    current setup — it is a statement about a binary that is no longer the one
 *    that would run. So the reading is shown as 过期, and the badge drops back to
 *    the same weight as 尚未探测 rather than continuing to green-light dispatch.
 *
 * 3. **Unavailable is reported with its reason.** "不可用" alone tells the
 *    operator to go read something else. Each reason code has its own sentence
 *    ("运行时未安装" vs "缺少凭据" vs "并发已满"), because the fixes are different
 *    actions by different people.
 *
 * 4. **Read and write are different questions.** Which instances exist is visible
 *    to project owners — they pick one when dispatching. Pointing the whole
 *    deployment at an executable is a platform-admin action. The page therefore
 *    renders fully for a reader and disables every mutating control with the
 *    reason stated, instead of hiding them and leaving the reader wondering
 *    whether the feature exists.
 *
 * 5. **Saving is a compare-and-set on `revision`.** A save carries the revision
 *    the form was built from; the server rejects a stale one. The page renders
 *    that rejection as "别人刚改过，请刷新", not as a generic failure, because
 *    retrying from the same stale form would simply lose the other edit again.
 *
 * Nothing here probes. Pressing 请求探测 records intent for the runner to pick
 * up — the control plane has no access to the machines, and a page that claimed
 * to have measured them would be inventing the result.
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";

import { DEFAULT_BASE_PREFIX, ApiRequestError, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Mirrors RP-H01's kinds; the server is the authority. */
export const HARNESS_KINDS = ["codex", "deepseek-acp"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

export const KIND_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  "deepseek-acp": "DeepSeek ACP",
};

/** Mirrors RP-H01's `HEALTH_STATUSES`. */
export const HEALTH_STATUSES = ["unknown", "ready", "degraded", "unavailable"] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export const HEALTH_LABELS: Readonly<Record<HealthStatus, string>> = {
  unknown: "尚未探测",
  ready: "可派发",
  degraded: "降级",
  unavailable: "不可用",
};

/**
 * One sentence per reason code. Grouped by what somebody has to do: install,
 * reconfigure, authenticate, or wait.
 */
export const HEALTH_REASON_LABELS: Readonly<Record<string, string>> = {
  INSTALL_MISSING: "运行时未安装：在这台机器上装好可执行文件后重新探测。",
  VERSION_MISMATCH: "版本不匹配：已安装的版本与目录要求的版本不一致。",
  PROTOCOL_INCOMPATIBLE: "协议不兼容：该 harness 的协议版本与本服务不一致。",
  AUTH_MISSING: "缺少凭据：配置里的 credentialRef 没有解析出可用凭据。",
  MODEL_UNLISTED: "模型不在目录中：配置的模型不在该实例可用的模型列表里。",
  WORKSPACE_FAILED: "工作区准备失败：无法创建或复用运行目录。",
  CAPABILITY_MISSING: "缺少所需能力：该实例不支持任务需要的至少一项能力。",
  CONCURRENCY_EXHAUSTED: "并发已满：当前槽位全被占用，等运行结束后再派工。",
  PROBE_STALE: "探测结果过期：配置已改过，需要重新探测。",
};

/** Mirrors the six capability flags every probe reports. */
export const CAPABILITY_FLAGS = [
  "session.resume",
  "activity.stream",
  "approval.request",
  "run.cancel",
  "end.stopReason",
  "session.multiTurn",
] as const;
export type CapabilityFlag = (typeof CAPABILITY_FLAGS)[number];

export const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  "session.resume": "可恢复会话",
  "activity.stream": "可流式活动",
  "approval.request": "需人工批准",
  "run.cancel": "可中断",
  "end.stopReason": "报告停止原因",
  "session.multiTurn": "多轮会话",
};

export const INSTANCES_QUERY_KEY = ["harness", "instances"] as const;

/** Bounds mirrored from RP-H01's `assertInstanceConfig`. */
export const MAX_ARGS = 64;
export const MAX_ARG_LENGTH = 200;
export const MAX_ENV_REFS = 32;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 64;
export const MAX_NAME_LENGTH = 63;

export const KIND_UNKNOWN = "未知类型";
export const CONFIG_UNAVAILABLE = "配置不可展示";

/** A configuration as it is *shown*: references only, never material. */
export interface InstanceConfigView {
  executable: string;
  args: readonly string[];
  imageDigest: string | null;
  envRefs: readonly string[];
  credentialRef: string | null;
  concurrency: number;
  model: string | null;
  reasoningEffort: string | null;
}

/** What the last probe measured. `configVersion` is what makes it attributable. */
export interface ProbeStateView {
  probeId: string | null;
  configVersion: number;
  configHash: string | null;
  status: HealthStatus;
  reasonCode: string | null;
  probedAt: string | null;
  updatedAt: string | null;
}

export interface InstanceRow {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  /** Bumped by every edit; the form's compare-and-set value. */
  revision: number;
  /** Bumped only when the frozen configuration changes. */
  configVersion: number;
  config: InstanceConfigView;
  capabilities: Readonly<Record<string, boolean>>;
  health: ProbeStateView;
  /** Set when the row could not be shown safely at all. */
  withheld?: string | null;
}

export interface ConfigDraft {
  executable: string;
  args: readonly string[];
  imageDigest: string;
  envRefs: readonly string[];
  credentialRef: string;
  concurrency: number;
  model: string;
  reasoningEffort: string;
}

export interface ConfigProblem {
  field: keyof ConfigDraft | "name";
  message: string;
}

/**
 * Credential-shaped material.
 *
 * Deliberately the same catalogue the server scans for — a page that lets a
 * value through and waits for the 422 has already put it in a DOM node, in the
 * browser's form state, and possibly in a crash report.
 */
const SECRET_PREFIXES: readonly string[] = [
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

/** `--token=abc`, `api_key: x` — an inline assignment to a secret-shaped key. */
const INLINE_SECRET_ASSIGNMENT =
  /(api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|credential)\s*[:=]\s*\S/i;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/**
 * Returns the reason a string cannot be shown, or `null` when it is safe.
 *
 * Used for both directions: validating what the operator typed, and checking
 * what the server sent back before it is rendered.
 */
export function secretMaterialIn(value: string): string | null {
  if (value === "") return null;
  if (CONTROL_CHARS.test(value)) return "包含控制字符";
  if (SECRET_PREFIXES.some((prefix) => value.trimStart().startsWith(prefix))) {
    return "看起来是凭据本身";
  }
  if (value.includes("-----BEGIN")) return "看起来是私钥";
  if (INLINE_SECRET_ASSIGNMENT.test(value)) return "包含明文凭据赋值";
  return null;
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function healthStatusOf(value: unknown): HealthStatus {
  return typeof value === "string" && (HEALTH_STATUSES as readonly string[]).includes(value)
    ? (value as HealthStatus)
    : "unknown";
}

/**
 * Reads a config out of an untrusted payload, refusing to pass material on.
 *
 * When a field holds something credential-shaped the whole config is withheld:
 * blanking one field would still show the rest of a row an operator could
 * mistake for the real setup, and the operator's actual task is to go fix the
 * stored value.
 */
function configOf(raw: unknown): { config: InstanceConfigView; withheld: string | null } {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const unsafes: string[] = [];
  for (const field of ["executable", "credentialRef", "model", "reasoningEffort", "imageDigest"]) {
    const value = record[field];
    if (typeof value !== "string") continue;
    const problem = secretMaterialIn(value);
    if (problem !== null) unsafes.push(`${field}（${problem}）`);
  }
  for (const arg of stringsOf(record["args"])) {
    if (secretMaterialIn(arg) !== null) unsafes.push("args");
  }
  for (const ref of stringsOf(record["envRefs"])) {
    if (secretMaterialIn(ref) !== null) unsafes.push("envRefs");
  }

  const config: InstanceConfigView = {
    executable: typeof record["executable"] === "string" ? record["executable"] : "",
    args: stringsOf(record["args"]),
    imageDigest: stringOrNull(record["imageDigest"]),
    envRefs: stringsOf(record["envRefs"]),
    credentialRef: stringOrNull(record["credentialRef"]),
    concurrency: numberOr(record["concurrency"], MIN_CONCURRENCY),
    model: stringOrNull(record["model"]),
    reasoningEffort: stringOrNull(record["reasoningEffort"]),
  };
  if (unsafes.length > 0) {
    return {
      config: {
        executable: CONFIG_UNAVAILABLE,
        args: [],
        imageDigest: null,
        envRefs: [],
        credentialRef: null,
        concurrency: MIN_CONCURRENCY,
        model: null,
        reasoningEffort: null,
      },
      withheld: `该实例的配置里出现了疑似凭据的内容（${[...new Set(unsafes)].join("、")}），页面不做展示；请改回 envRefs / credentialRef 引用。`,
    };
  }
  return { config, withheld: null };
}

function probeOf(raw: unknown, fallbackVersion: number): ProbeStateView {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  // Both shapes are accepted: the catalog's health projection (no probe id) and
  // the probe-state projection (with one). The page only needs the version.
  const version = numberOr(record["configVersion"], fallbackVersion);
  return {
    probeId: stringOrNull(record["probeId"]),
    configVersion: version,
    configHash: stringOrNull(record["configHash"]),
    status: healthStatusOf(record["status"]),
    reasonCode: stringOrNull(record["reasonCode"]),
    probedAt: stringOrNull(record["probedAt"]),
    updatedAt: stringOrNull(record["updatedAt"]),
  };
}

export function normalizeInstance(raw: unknown): InstanceRow {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const configVersion = numberOr(record["configVersion"] ?? record["config_version"], 1);
  const { config, withheld } = configOf(record["config"] ?? record["configView"]);
  const healthSource = record["probe"] ?? record["health"];
  return {
    id: typeof record["id"] === "string" ? record["id"] : "",
    name: typeof record["name"] === "string" ? record["name"] : "",
    kind: typeof record["kind"] === "string" ? record["kind"] : "",
    enabled: record["enabled"] === true,
    revision: numberOr(record["revision"], 1),
    configVersion,
    config,
    capabilities:
      typeof record["capabilities"] === "object" && record["capabilities"] !== null
        ? (record["capabilities"] as Record<string, boolean>)
        : {},
    health: probeOf(healthSource, configVersion),
    withheld,
  };
}

/**
 * Reads a list, dropping rows that cannot be identified.
 *
 * A row without an id cannot be edited, probed, or toggled, and rendering it
 * would produce a Save button that targets nothing.
 */
export function normalizeInstanceList(raw: unknown): InstanceRow[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { instances?: unknown } | null)?.instances)
      ? ((raw as { instances: unknown[] }).instances as unknown[])
      : [];
  return list
    .map(normalizeInstance)
    .filter((instance) => instance.id !== "" && instance.name !== "");
}

/**
 * A probe result describes one frozen configuration.
 *
 * Once the instance's `configVersion` moves past the version the probe measured,
 * the reading answers a question nobody asked any more — the executable, model
 * or budget it examined is not the one a new dispatch would use. Reporting it as
 * current would green-light a machine nobody has verified.
 */
export function probeIsStale(instance: InstanceRow): boolean {
  return instance.health.configVersion !== instance.configVersion;
}

export interface ProbeDescription {
  /** The status as it should be *read*, after staleness is applied. */
  status: HealthStatus;
  reasonCode: string | null;
  label: string;
  detail: string;
  stale: boolean;
  probedAt: string | null;
  /** True when a new dispatch would be refused on health grounds. */
  blocking: boolean;
}

/**
 * What the health badge should say.
 *
 * A stale reading keeps its reason (`PROBE_STALE` is exactly this situation) but
 * loses its status: `ready` from two configurations ago is not permission to
 * dispatch, it is the last thing anyone measured.
 */
export function describeProbe(instance: InstanceRow): ProbeDescription {
  const stale = probeIsStale(instance);
  if (stale) {
    return {
      status: "unknown",
      reasonCode: instance.health.status === "unknown" ? instance.health.reasonCode : "PROBE_STALE",
      label: HEALTH_LABELS.unknown,
      // Both versions are named even when the old reading was never recorded:
      // "which configuration did we measure" is the only question that matters
      // here, and "the current one" is not an answer to it.
      detail:
        instance.health.probedAt === null
          ? `配置已更新到版本 ${instance.configVersion}，还没有对新配置做过探测；上次探测针对版本 ${instance.health.configVersion}，结果已过期。`
          : `配置已更新到版本 ${instance.configVersion}；上次探测针对版本 ${instance.health.configVersion}，结果已过期。`,
      stale: true,
      probedAt: instance.health.probedAt,
      // A stale reading cannot green-light anything: the machine nobody probed
      // since the config changed is by definition not the one that was measured.
      blocking: true,
    };
  }
  const status = instance.health.status;
  const reasonCode = instance.health.reasonCode;
  return {
    status,
    reasonCode,
    label: HEALTH_LABELS[status],
    detail:
      reasonCode !== null && HEALTH_REASON_LABELS[reasonCode] !== undefined
        ? (HEALTH_REASON_LABELS[reasonCode] as string)
        : status === "ready"
          ? "最近一次探测成功，可以派发。"
          : status === "unknown"
            ? "还没有探测结果，派工前需要先探测。"
            : "状态异常，请查看探测详情。",
    stale: false,
    probedAt: instance.health.probedAt,
    blocking: !instance.enabled || status !== "ready",
  };
}

/** Why this instance cannot receive a dispatch, in one line, or `null`. */
export function dispatchBlocker(instance: InstanceRow): string | null {
  if (instance.withheld !== null && instance.withheld !== undefined) return instance.withheld;
  if (!instance.enabled) return "该实例已停用，派工不会选中它。";
  const probe = describeProbe(instance);
  if (probe.stale) return "配置已更新，需要重新探测后才能派工。";
  if (probe.status === "unavailable") return "该实例当前不可用，需要按上面的原因处理。";
  if (probe.status === "degraded") return "该实例处于降级状态，派工可能失败。";
  if (probe.status === "unknown") return "还没有探测结果，派工前需要先探测。";
  return null;
}

/**
 * Who may change the catalog.
 *
 * Two independent gates, mirroring the server: the platform admin list (a
 * deployment-level file) and, for everyone else, nothing at all. Project roles
 * deliberately do not grant it — a project owner chooses among instances, they
 * do not add machines to everyone's deployment.
 */
export function canWriteInstances(input: {
  isPlatformAdmin: boolean;
  principalKind?: string;
}): boolean {
  if (input.principalKind !== undefined && input.principalKind !== "human") return false;
  return input.isPlatformAdmin === true;
}

export function writeRefusal(adminCount: number): string {
  if (adminCount === 0) {
    return "尚未配置平台管理员（platformAdmins），无法管理执行实例；请联系部署方。";
  }
  return "只有平台管理员可以管理执行实例；你可以查看目录并在派工时选择实例。";
}

export function draftOf(instance: InstanceRow): ConfigDraft {
  return {
    executable: instance.config.executable,
    args: [...instance.config.args],
    imageDigest: instance.config.imageDigest ?? "",
    envRefs: [...instance.config.envRefs],
    credentialRef: instance.config.credentialRef ?? "",
    concurrency: instance.config.concurrency,
    model: instance.config.model ?? "",
    reasoningEffort: instance.config.reasoningEffort ?? "",
  };
}

/** Splits a textarea into args, one per line, dropping blank lines. */
export function parseArgs(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Splits a comma/space separated list of names, preserving order without repeats. */
export function parseNames(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of text.split(/[\s,]+/u)) {
    const name = piece.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Everything the server would reject, reported before the request.
 *
 * Bounded like RP-H01 on purpose: the two must agree, or the form accepts an
 * argument count the API then refuses with a message about a field the operator
 * cannot see.
 */
export function validateDraft(draft: ConfigDraft): ConfigProblem[] {
  const problems: ConfigProblem[] = [];

  if (draft.executable.trim() === "") {
    problems.push({ field: "executable", message: "必须填写可执行文件路径或命令名。" });
  } else {
    const problem = secretMaterialIn(draft.executable);
    if (problem !== null) {
      problems.push({ field: "executable", message: `可执行文件字段${problem}，请改用 envRefs 引用。` });
    }
  }

  if (draft.args.length > MAX_ARGS) {
    problems.push({ field: "args", message: `参数最多 ${MAX_ARGS} 项。` });
  } else {
    const tooLong = draft.args.findIndex((arg) => arg.length > MAX_ARG_LENGTH);
    if (tooLong >= 0) {
      problems.push({
        field: "args",
        message: `第 ${tooLong + 1} 项参数超过 ${MAX_ARG_LENGTH} 个字符。`,
      });
    } else if (draft.args.some((arg) => secretMaterialIn(arg) !== null)) {
      problems.push({ field: "args", message: "参数里出现了疑似凭据的内容；请改用 envRefs 引用。" });
    }
  }

  if (draft.envRefs.length > MAX_ENV_REFS) {
    problems.push({ field: "envRefs", message: `环境变量引用最多 ${MAX_ENV_REFS} 项。` });
  } else if (draft.envRefs.some((ref) => !/^[A-Z_][A-Z0-9_]{0,63}$/u.test(ref))) {
    problems.push({
      field: "envRefs",
      message: "环境变量引用只能是大写字母、数字和下划线，且以字母或下划线开头。",
    });
  }

  if (draft.credentialRef !== "") {
    const problem = secretMaterialIn(draft.credentialRef);
    if (problem !== null) {
      problems.push({
        field: "credentialRef",
        message: `这里要填凭据仓库里的条目名，不是凭据本身（${problem}）。`,
      });
    } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/u.test(draft.credentialRef)) {
      problems.push({
        field: "credentialRef",
        message: "凭据引用只能包含字母、数字、点、下划线和连字符，最长 40 个字符。",
      });
    }
  }

  if (
    !Number.isInteger(draft.concurrency) ||
    draft.concurrency < MIN_CONCURRENCY ||
    draft.concurrency > MAX_CONCURRENCY
  ) {
    problems.push({
      field: "concurrency",
      message: `并发槽位必须是 ${MIN_CONCURRENCY} 到 ${MAX_CONCURRENCY} 之间的整数。`,
    });
  }

  if (draft.imageDigest !== "" && !/^sha256:[0-9a-f]{64}$/u.test(draft.imageDigest)) {
    problems.push({
      field: "imageDigest",
      message: "镜像必须按 sha256 摘要固定，格式为 sha256:<64 位十六进制>。",
    });
  }

  if (draft.model !== "") {
    const problem = secretMaterialIn(draft.model);
    if (problem !== null) {
      problems.push({ field: "model", message: `模型字段${problem}。` });
    }
  }

  if (draft.reasoningEffort !== "" && !/^[a-z][a-z0-9_-]{0,31}$/u.test(draft.reasoningEffort)) {
    problems.push({
      field: "reasoningEffort",
      message: "推理强度只能是小写字母、数字、下划线和连字符。",
    });
  }

  return problems;
}

/** The wire shape of a save, built only from a validated draft. */
export function toConfigPayload(draft: ConfigDraft): InstanceConfigView {
  return {
    executable: draft.executable.trim(),
    args: [...draft.args],
    imageDigest: draft.imageDigest === "" ? null : draft.imageDigest,
    envRefs: [...draft.envRefs],
    credentialRef: draft.credentialRef === "" ? null : draft.credentialRef,
    concurrency: draft.concurrency,
    model: draft.model === "" ? null : draft.model,
    reasoningEffort: draft.reasoningEffort === "" ? null : draft.reasoningEffort,
  };
}

export interface SaveInstanceInput {
  instanceId: string;
  expectedRevision: number;
  name?: string;
  enabled?: boolean;
  config?: InstanceConfigView;
}

export type InstanceSaver = (input: SaveInstanceInput) => Promise<InstanceRow>;
export type ProbeRequester = (instanceId: string) => Promise<{ probeId: string; configVersion: number }>;
export type InstanceLoader = () => Promise<InstanceRow[]>;

export interface InstancesLoaderOptions {
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
  /** Published by the API at boot; the page cannot invent a platform admin. */
  platformAdmins?: readonly string[];
}

function requestHeaders(options: InstancesLoaderOptions, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  const token = options.getAccessToken?.();
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

async function send(
  options: InstancesLoaderOptions,
  path: string,
  init: { method: string; body?: unknown },
): Promise<unknown> {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/u, "") || "/";
  const fetchImpl = options.fetch ?? ((input, requestInit) => globalThis.fetch(input, requestInit));
  const response = await fetchImpl(`${basePrefix}${path}`, {
    method: init.method,
    headers: requestHeaders(options, init.body !== undefined),
    credentials: "same-origin",
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const headerRequestId = response.headers.get("x-request-id");
  const text = await response.text();
  let body: unknown;
  try {
    body = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const kind =
      response.status === 401
        ? "unauthenticated"
        : response.status === 403
          ? "forbidden"
          : response.status === 404
            ? "not-found"
            : response.status === 409
              ? "conflict"
              : response.status === 422
                ? "invalid"
                : response.status >= 500
                  ? "server"
                  : "unknown";
    throw new ApiRequestError({
      code: typeof record["code"] === "string" ? (record["code"] as never) : "INTERNAL",
      status: response.status,
      kind,
      message:
        typeof record["message"] === "string" && record["message"] !== ""
          ? record["message"]
          : `请求失败（HTTP ${response.status}）`,
      requestId: typeof record["requestId"] === "string" ? record["requestId"] : headerRequestId,
      details: record["details"],
      retryable: response.status >= 500 || record["code"] === "STALE_VERSION",
    });
  }
  return body;
}

/**
 * The catalog lives at a platform path, not under `/projects/{id}` — instances
 * are machine-level (RP-H01), so a loader that took a project id would be
 * claiming a scope the resource does not have.
 */
export function createInstancesLoader(
  options: InstancesLoaderOptions = {},
): InstanceLoader {
  return async () => normalizeInstanceList(await send(options, "/harness/instances", { method: "GET" }));
}

export function createInstanceSaver(options: InstancesLoaderOptions = {}): InstanceSaver {
  return async (input) => {
    const body: Record<string, unknown> = { expectedRevision: input.expectedRevision };
    if (input.name !== undefined) body["name"] = input.name;
    if (input.enabled !== undefined) body["enabled"] = input.enabled;
    if (input.config !== undefined) body["config"] = input.config;
    const raw = await send(options, `/harness/instances/${encodeURIComponent(input.instanceId)}`, {
      method: "PATCH",
      body,
    });
    return normalizeInstance(raw);
  };
}

export function createProbeRequester(options: InstancesLoaderOptions = {}): ProbeRequester {
  return async (instanceId) => {
    const raw = await send(
      options,
      `/harness/instances/${encodeURIComponent(instanceId)}/probe`,
      { method: "POST", body: {} },
    );
    const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    return {
      probeId: typeof record["probeId"] === "string" ? record["probeId"] : "",
      configVersion: numberOr(record["configVersion"], 0),
    };
  };
}

export interface InstancesFailure {
  message: string;
  kind: "signed-out" | "forbidden" | "offline" | "server" | "invalid" | "unknown";
  retryable: boolean;
}

export function classifyInstancesFailure(error: unknown): InstancesFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden") {
    // The server's sentence already names the remedy (who may do this instead);
    // replacing it with a generic one would hide the only actionable part.
    return { message: error.message, kind: "forbidden", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，实例目录没取到。请检查网络后重试。"
          : "网络不可达，实例目录没取到。请检查网络后重试。",
      kind: "offline",
      retryable: true,
    };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，实例目录没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

export interface SaveFailure {
  message: string;
  /** True when the form was built from an outdated revision. */
  stale: boolean;
  retryable: boolean;
}

export function classifySaveFailure(error: unknown): SaveFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), stale: false, retryable: false };
  }
  if (error.code === "STALE_VERSION") {
    return {
      message: "别人刚改过这个实例，你的表单已过期。刷新后重新填写。",
      stale: true,
      retryable: true,
    };
  }
  if (error.kind === "forbidden") return { message: error.message, stale: false, retryable: false };
  if (error.kind === "invalid") return { message: error.message, stale: false, retryable: false };
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络中断，保存没有确认成功；请先刷新确认当前配置。", stale: false, retryable: true };
  }
  if (error.kind === "server") {
    return { message: "服务暂时不可用，保存没有成功。稍后重试。", stale: false, retryable: true };
  }
  return { message: toDisplayMessage(error), stale: false, retryable: false };
}

export interface InstancesProps {
  loader: InstanceLoader;
  /** Omitted means "no saver configured": the form refuses rather than no-ops. */
  saver?: InstanceSaver;
  requestProbe?: ProbeRequester;
  canWrite: boolean;
  /** Rendered as-is above the table when the caller knows why writing is off. */
  writeRefusalMessage?: string;
  platformAdminCount?: number;
  enabled?: boolean;
  /** Called after a successful save so the caller can refetch or navigate. */
  onSaved?: (instance: InstanceRow) => void;
}

type Panel = "loading" | "error" | "empty" | "list";

function Badge({ tone, children }: { tone: string; children: unknown }) {
  return (
    <span className={`instances-badge instances-badge-${tone}`} data-tone={tone}>
      {children as ReactElement | string}
    </span>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: unknown;
}) {
  return (
    <label className="instances-field">
      <span className="instances-field-label">{label}</span>
      {children as ReactElement}
      {hint === undefined ? null : <span className="instances-field-hint">{hint}</span>}
    </label>
  );
}

export function InstancesPage({
  loader,
  saver,
  requestProbe,
  canWrite,
  writeRefusalMessage,
  platformAdminCount = 1,
  enabled = true,
  onSaved,
}: InstancesProps): ReactElement {
  const query = useQuery({
    queryKey: INSTANCES_QUERY_KEY,
    queryFn: () => loader(),
    enabled,
    retry: false,
  });

  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const [baseRevision, setBaseRevision] = useState(1);
  const [problems, setProblems] = useState<ConfigProblem[]>([]);
  const [saveError, setSaveError] = useState<SaveFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const instances = useMemo(() => query.data ?? [], [query.data]);

  // A refetch that replaces the row being edited must not silently keep the old
  // draft pointing at a revision the server has moved past — the save would be
  // rejected for a reason the operator did not cause.
  useEffect(() => {
    if (editing === null) return;
    const current = instances.find((instance) => instance.id === editing);
    if (current !== undefined && current.revision !== baseRevision) {
      setBaseRevision(current.revision);
      setSaveError({
        message: "该实例在你编辑期间被改过，表单已按最新版本重新绑定；请确认字段后再次保存。",
        stale: true,
        retryable: true,
      });
    }
  }, [instances, editing, baseRevision]);

  function beginEdit(instance: InstanceRow) {
    if (!canWrite) return;
    setEditing(instance.id);
    setDraft(draftOf(instance));
    setBaseRevision(instance.revision);
    setProblems([]);
    setSaveError(null);
    setNotice(null);
  }

  function cancelEdit() {
    setEditing(null);
    setDraft(null);
    setProblems([]);
    setSaveError(null);
  }

  function patchDraft(patch: Partial<ConfigDraft>) {
    setDraft((current) => (current === null ? current : { ...current, ...patch }));
  }

  async function save() {
    if (!canWrite || draft === null || editing === null || saver === undefined) return;
    const found = validateDraft(draft);
    setProblems(found);
    if (found.length > 0) return;

    setSaving(true);
    setSaveError(null);
    try {
      const saved = await saver({
        instanceId: editing,
        expectedRevision: baseRevision,
        config: toConfigPayload(draft),
      });
      setEditing(null);
      setDraft(null);
      setNotice(
        `已保存；配置版本 ${saved.configVersion}，实例版本 ${saved.revision}。旧探测结果已作废，需要重新探测。`,
      );
      onSaved?.(saved);
      await query.refetch();
    } catch (error) {
      setSaveError(classifySaveFailure(error));
    } finally {
      setSaving(false);
    }
  }

  async function toggle(instance: InstanceRow) {
    if (!canWrite || saver === undefined) return;
    setSaveError(null);
    try {
      const saved = await saver({
        instanceId: instance.id,
        expectedRevision: instance.revision,
        enabled: !instance.enabled,
      });
      setNotice(`${saved.name} 已${saved.enabled ? "启用" : "停用"}。`);
      await query.refetch();
    } catch (error) {
      setSaveError(classifySaveFailure(error));
    }
  }

  async function requestProbeInstance(instance: InstanceRow) {
    if (!canWrite || requestProbe === undefined) return;
    setSaveError(null);
    try {
      const intent = await requestProbe(instance.id);
      setNotice(
        `已为 ${instance.name} 的配置版本 ${intent.configVersion} 登记探测请求；结果要等 runner 执行后才有。`,
      );
    } catch (error) {
      setSaveError(classifySaveFailure(error));
    }
  }

  let panel: Panel = "list";
  if (query.isPending) panel = "loading";
  else if (query.error !== null && query.error !== undefined) panel = "error";
  else if (instances.length === 0) panel = "empty";

  const failure =
    query.error === null || query.error === undefined ? null : classifyInstancesFailure(query.error);
  const refusal = writeRefusalMessage ?? writeRefusal(platformAdminCount);

  return (
    <section className="instances" aria-labelledby="instances-heading" data-testid="instances-page">
      <header className="instances-header">
        <h2 id="instances-heading">执行实例</h2>
        <p className="instances-subcount" data-testid="instances-counts">
          {panel === "list" ? `共 ${instances.length} 个实例` : null}
          {panel === "list" ? `　可派发 ${instances.filter((i) => dispatchBlocker(i) === null).length} 个` : null}
        </p>
      </header>

      {canWrite ? null : (
        <p className="instances-readonly" role="status" data-testid="instances-readonly">
          只读：{refusal}
        </p>
      )}

      {notice === null ? null : (
        <p className="instances-notice" role="status" data-testid="instances-notice">
          {notice}
        </p>
      )}

      {saveError === null ? null : (
        <p
          className="instances-error"
          role="alert"
          data-testid="instances-save-error"
          data-stale={saveError.stale ? "true" : "false"}
        >
          {saveError.message}
        </p>
      )}

      {problems.length === 0 ? null : (
        <ul className="instances-problems" data-testid="instances-problems">
          {problems.map((problem) => (
            <li key={`${problem.field}:${problem.message}`} data-field={problem.field}>
              {problem.message}
            </li>
          ))}
        </ul>
      )}

      {panel === "loading" ? (
        <p className="instances-loading" data-testid="instances-loading">
          正在加载实例目录…
        </p>
      ) : null}

      {panel === "error" && failure !== null ? (
        <div className="instances-failure" data-testid="instances-failure">
          <p role="alert">{failure.message}</p>
          {failure.retryable ? (
            <button type="button" onClick={() => void query.refetch()}>
              重试
            </button>
          ) : null}
        </div>
      ) : null}

      {panel === "empty" ? (
        <p className="instances-empty" data-testid="instances-empty">
          还没有登记任何执行实例。没有实例时工单无法派工；请联系平台管理员登记。
        </p>
      ) : null}

      {panel === "list" ? (
        <ul className="instances-list" data-testid="instances-list">
          {instances.map((instance) => {
            const reading = describeProbe(instance);
            const blocker = dispatchBlocker(instance);
            const isEditing = editing === instance.id && draft !== null;
            return (
              <li key={instance.id} className="instances-row" data-testid={`instance-${instance.id}`}>
                <div className="instances-row-head">
                  <h3 className="instances-name">{instance.name}</h3>
                  <Badge tone={instance.enabled ? "on" : "off"}>
                    {instance.enabled ? "已启用" : "已停用"}
                  </Badge>
                  <Badge tone={reading.stale ? "stale" : reading.status}>{reading.label}</Badge>
                  <span className="instances-kind">{KIND_LABELS[instance.kind] ?? instance.kind ?? KIND_UNKNOWN}</span>
                  <span className="instances-versions" data-testid={`instance-versions-${instance.id}`}>
                    配置版本 {instance.configVersion}　实例版本 {instance.revision}
                  </span>
                </div>

                <p
                  className="instances-probe"
                  data-testid={`instance-probe-${instance.id}`}
                  data-stale={reading.stale ? "true" : "false"}
                >
                  探测：{reading.detail}
                  {reading.probedAt === null ? null : `（记录于 ${reading.probedAt}）`}
                </p>

                {blocker === null ? null : (
                  <p
                    className="instances-blocker"
                    role="status"
                    data-testid={`instance-blocker-${instance.id}`}
                  >
                    派工受阻：{blocker}
                  </p>
                )}

                {instance.withheld === null || instance.withheld === undefined ? null : (
                  <p
                    className="instances-withheld"
                    role="alert"
                    data-testid={`instance-withheld-${instance.id}`}
                  >
                    {instance.withheld}
                  </p>
                )}

                <dl className="instances-config" data-testid={`instance-config-${instance.id}`}>
                  <dt>可执行文件</dt>
                  <dd>{instance.config.executable}</dd>
                  <dt>参数</dt>
                  <dd>{instance.config.args.length === 0 ? "（无）" : instance.config.args.join(" ")}</dd>
                  <dt>镜像</dt>
                  <dd>{instance.config.imageDigest ?? "（不固定镜像）"}</dd>
                  <dt>环境变量引用</dt>
                  <dd>
                    {instance.config.envRefs.length === 0
                      ? "（无）"
                      : instance.config.envRefs.join("、")}
                  </dd>
                  <dt>凭据引用</dt>
                  <dd>{instance.config.credentialRef ?? "（无）"}</dd>
                  <dt>并发槽位</dt>
                  <dd>{instance.config.concurrency}</dd>
                  <dt>模型</dt>
                  <dd>{instance.config.model ?? "（未指定）"}</dd>
                  <dt>推理强度</dt>
                  <dd>{instance.config.reasoningEffort ?? "（未指定）"}</dd>
                </dl>

                <ul className="instances-capabilities" data-testid={`instance-caps-${instance.id}`}>
                  {CAPABILITY_FLAGS.map((flag) => (
                    <li key={flag} data-on={instance.capabilities[flag] === true ? "true" : "false"}>
                      {CAPABILITY_LABELS[flag] ?? flag}：
                      {instance.capabilities[flag] === true ? "支持" : "不支持"}
                    </li>
                  ))}
                </ul>

                <div className="instances-actions">
                  <button
                    type="button"
                    data-testid={`instance-edit-${instance.id}`}
                    disabled={!canWrite}
                    title={canWrite ? undefined : refusal}
                    onClick={() => beginEdit(instance)}
                  >
                    编辑配置
                  </button>
                  <button
                    type="button"
                    data-testid={`instance-toggle-${instance.id}`}
                    disabled={!canWrite}
                    title={canWrite ? undefined : refusal}
                    onClick={() => void toggle(instance)}
                  >
                    {instance.enabled ? "停用" : "启用"}
                  </button>
                  <button
                    type="button"
                    data-testid={`instance-probe-${instance.id}-action`}
                    disabled={!canWrite}
                    title={canWrite ? undefined : refusal}
                    onClick={() => void requestProbeInstance(instance)}
                  >
                    请求探测
                  </button>
                </div>

                {isEditing ? (
                  <form
                    className="instances-editor"
                    data-testid={`instance-editor-${instance.id}`}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void save();
                    }}
                  >
                    <Field label="可执行文件" hint="绝对路径或 PATH 上的命令名；不要填凭据。">
                      <input
                        name="executable"
                        value={draft.executable}
                        data-testid="draft-executable"
                        onChange={(event) => patchDraft({ executable: event.target.value })}
                      />
                    </Field>

                    <Field label="参数" hint="每行一项，按顺序追加在可执行文件之后。">
                      <textarea
                        name="args"
                        rows={3}
                        value={draft.args.join("\n")}
                        data-testid="draft-args"
                        onChange={(event) => patchDraft({ args: parseArgs(event.target.value) })}
                      />
                    </Field>

                    <Field label="镜像摘要" hint="按 sha256 摘要固定；留空表示不固定镜像。">
                      <input
                        name="imageDigest"
                        value={draft.imageDigest}
                        data-testid="draft-image-digest"
                        onChange={(event) => patchDraft({ imageDigest: event.target.value })}
                      />
                    </Field>

                    <Field label="环境变量引用" hint="只写变量名，用逗号或空格分隔；值在运行机上解析。">
                      <input
                        name="envRefs"
                        value={draft.envRefs.join(", ")}
                        data-testid="draft-env-refs"
                        onChange={(event) => patchDraft({ envRefs: parseNames(event.target.value) })}
                      />
                    </Field>

                    <Field label="凭据引用" hint="凭据仓库里的条目名，不是凭据本身。">
                      <input
                        name="credentialRef"
                        value={draft.credentialRef}
                        data-testid="draft-credential-ref"
                        onChange={(event) => patchDraft({ credentialRef: event.target.value })}
                      />
                    </Field>

                    <Field label="并发槽位" hint={`${MIN_CONCURRENCY}–${MAX_CONCURRENCY}，所有项目共用。`}>
                      <input
                        name="concurrency"
                        type="number"
                        min={MIN_CONCURRENCY}
                        max={MAX_CONCURRENCY}
                        value={String(draft.concurrency)}
                        data-testid="draft-concurrency"
                        onChange={(event) =>
                          patchDraft({ concurrency: Number(event.target.value) })
                        }
                      />
                    </Field>

                    <Field label="默认模型" hint="工单可以固定另一个模型；留空表示不指定。">
                      <input
                        name="model"
                        value={draft.model}
                        data-testid="draft-model"
                        onChange={(event) => patchDraft({ model: event.target.value })}
                      />
                    </Field>

                    <Field label="推理强度" hint="小写字母、数字、下划线或连字符；留空表示不指定。">
                      <input
                        name="reasoningEffort"
                        value={draft.reasoningEffort}
                        data-testid="draft-reasoning-effort"
                        onChange={(event) => patchDraft({ reasoningEffort: event.target.value })}
                      />
                    </Field>

                    <div className="instances-editor-actions">
                      <button type="submit" data-testid="draft-save" disabled={saving}>
                        {saving ? "正在保存…" : "保存配置"}
                      </button>
                      <button type="button" data-testid="draft-cancel" onClick={cancelEdit}>
                        取消
                      </button>
                    </div>

                    <p className="instances-editor-note" data-testid="draft-note">
                      保存会冻结一个新配置版本，并作废旧探测结果；正在按旧版本派工的工单不受影响。
                    </p>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * The route object, for the shell to mount. The path is a platform-level one
 * because the resource is: RP-I09 decides where it appears in the menu.
 */
export function createInstancesRoute(
  options: Omit<InstancesProps, "loader"> & { loader: InstanceLoader; path?: string; label?: string; order?: number },
): ShellRoute {
  const { path = "/harness/instances", label = "执行实例", order = 8, loader, ...props } = options;
  return { path, label, order, element: <InstancesPage loader={loader} {...props} /> };
}
