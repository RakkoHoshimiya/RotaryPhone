/**
 * The one HTTP client the Web app talks to the API through.
 *
 * Two rules the rest of the Web code depends on:
 *
 * 1. The API base prefix comes from configuration only. Nothing here reads
 *    `import.meta.env`, a global, or a URL parameter at call time, so a build
 *    cannot silently start talking to a different host.
 * 2. An access token is never persisted by this module. It is asked for on every
 *    request through a callback the caller owns, which keeps the token in memory
 *    and out of `localStorage`.
 *
 * Failures surface as `ApiRequestError` carrying both the HTTP status and the
 * shared error code, because the UI must tell 401 from 403 from 404 from 409 —
 * those are four different screens, not four spellings of "something broke".
 */
import { isErrorCode, type ErrorCode } from "@rotaryphone/contracts";

export const DEFAULT_BASE_PREFIX = "/api/v1";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Methods that change state, and therefore may carry an Idempotency-Key. */
const MUTATING_METHODS: ReadonlySet<HttpMethod> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** How a failure should be treated by the caller. */
export type FailureKind =
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "invalid"
  | "unavailable"
  | "server"
  | "network"
  | "timeout"
  | "unknown";

/** Error codes the client itself can produce, beyond the shared API codes. */
export type ClientErrorCode = "NETWORK" | "TIMEOUT" | "UNPARSEABLE_RESPONSE";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpClientConfig {
  /**
   * Path prefix the API is mounted at. Configuration only — the caller passes
   * whatever its deployment uses; the default matches the API contract.
   */
  basePrefix?: string;
  /** Injected so tests never touch the network. Defaults to global `fetch`. */
  fetch?: FetchLike;
  /**
   * Returns the bearer token for the current session, or nothing. Read at
   * request time so a rotated token is picked up without rebuilding the client.
   */
  getAccessToken?: () => string | null | undefined;
  /** Called once per 401 so the app can clear its session and route to login. */
  onUnauthenticated?: (error: ApiRequestError) => void;
  /** Per-request budget when neither the call nor the config sets one. */
  defaultTimeoutMs?: number;
}

export interface RequestOptions {
  method?: HttpMethod;
  /** Serialised into the query string; `undefined` entries are dropped. */
  query?: Record<string, string | number | boolean | null | undefined | ReadonlyArray<string | number>>;
  /** Serialised as JSON when present. Implies POST when no method is given. */
  body?: unknown;
  /**
   * Idempotency key for a command. Sent verbatim: the caller's key is what the
   * server stored a receipt under, so any rewriting would break replay.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/** A typed failure. `payload` is absent by design: there is nothing to read. */
export class ApiRequestError extends Error {
  readonly code: ErrorCode | ClientErrorCode;
  readonly status: number;
  readonly kind: FailureKind;
  readonly requestId: string | null;
  readonly details: unknown;
  readonly retryable: boolean;

  constructor(init: {
    code: ErrorCode | ClientErrorCode;
    status: number;
    kind: FailureKind;
    message: string;
    requestId?: string | null;
    details?: unknown;
    retryable: boolean;
    cause?: unknown;
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ApiRequestError";
    this.code = init.code;
    this.status = init.status;
    this.kind = init.kind;
    this.requestId = init.requestId ?? null;
    this.details = init.details;
    this.retryable = init.retryable;
  }
}

/** A result-shaped read: lets a caller branch without a try/catch. */
export type RequestResult<T> =
  | { ok: true; data: T; status: number; requestId: string | null }
  | { ok: false; error: ApiRequestError; status: number; requestId: string | null };

export interface HttpClient {
  readonly basePrefix: string;
  projectRequest<T = unknown>(projectId: string, path: string, options?: RequestOptions): Promise<T>;
  tryProjectRequest<T = unknown>(
    projectId: string,
    path: string,
    options?: RequestOptions,
  ): Promise<RequestResult<T>>;
  /** 项目外路径（项目列表、建项目、实例目录…）：不加 `/projects/{id}` 前缀。 */
  topLevelRequest<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  tryTopLevelRequest<T = unknown>(path: string, options?: RequestOptions): Promise<RequestResult<T>>;
}

const STATUS_FALLBACK_CODE: Readonly<Record<number, ErrorCode>> = {
  401: "UNAUTHENTICATED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "VALIDATION_FAILED",
  503: "HARNESS_UNAVAILABLE",
};

const KIND_BY_STATUS: Readonly<Record<number, FailureKind>> = {
  401: "unauthenticated",
  403: "forbidden",
  404: "not-found",
  409: "conflict",
  422: "invalid",
  503: "unavailable",
};

const KIND_BY_CODE: Readonly<Partial<Record<ErrorCode | ClientErrorCode, FailureKind>>> = {
  UNAUTHENTICATED: "unauthenticated",
  FORBIDDEN: "forbidden",
  NOT_FOUND: "not-found",
  STALE_VERSION: "conflict",
  CONFLICT: "conflict",
  IDEMPOTENCY_MISMATCH: "conflict",
  DEPENDENCY_NOT_READY: "conflict",
  RUN_LEASE_EXPIRED: "conflict",
  VALIDATION_FAILED: "invalid",
  HARNESS_UNAVAILABLE: "unavailable",
  INTERNAL: "server",
  NETWORK: "network",
  TIMEOUT: "timeout",
  UNPARSEABLE_RESPONSE: "unknown",
};

/**
 * A stale write is worth retrying after a refetch: the caller was looking at an
 * old version, not sending an illegal command. Everything else in the 409 family
 * means the command itself was wrong, so retrying just repeats the failure.
 */
function isRetryable(code: ErrorCode | ClientErrorCode): boolean {
  switch (code) {
    case "NETWORK":
    case "TIMEOUT":
    case "HARNESS_UNAVAILABLE":
    case "INTERNAL":
    case "STALE_VERSION":
      return true;
    default:
      return false;
  }
}

/** Messages the UI can show verbatim, one per distinguishable failure. */
export function toDisplayMessage(error: unknown): string {
  if (!isApiRequestError(error)) return "发生了未预期的错误。";
  switch (error.kind) {
    case "unauthenticated":
      return "登录已失效，请重新登录。";
    case "forbidden":
      return "你没有执行该操作的权限。";
    case "not-found":
      return "目标不存在，或你没有访问权限。";
    case "conflict":
      switch (error.code) {
        case "STALE_VERSION":
          return "数据已被他人修改，请刷新后重试。";
        case "DEPENDENCY_NOT_READY":
          return "前置条件尚未完成。";
        case "IDEMPOTENCY_MISMATCH":
          return "该操作已被提交过，且内容不同。";
        case "RUN_LEASE_EXPIRED":
          return "执行租约已过期，请重新开始。";
        default:
          return "与当前状态冲突，操作未生效。";
      }
    case "invalid":
      return error.message;
    case "unavailable":
      return "执行实例暂不可用，请稍后重试。";
    case "server":
      return "服务暂时不可用，请稍后重试。";
    case "network":
      return "网络连接失败，请检查网络后重试。";
    case "timeout":
      return "请求超时，请重试。";
    default:
      return "发生了未预期的错误。";
  }
}

export function isApiRequestError(value: unknown): value is ApiRequestError {
  return value instanceof ApiRequestError;
}

/** True when retrying the same request can reasonably succeed. */
export function isRetryableError(error: unknown): boolean {
  return isApiRequestError(error) && error.retryable;
}

function assertBasePrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.trim() === "") {
    throw new TypeError("base prefix must be a non-empty path");
  }
  if (!prefix.startsWith("/")) {
    throw new TypeError(`base prefix must be rooted, got ${prefix}`);
  }
  if (prefix.startsWith("//") || prefix.includes("://")) {
    throw new TypeError(`base prefix must be same-origin, got ${prefix}`);
  }
  if (prefix.includes("?") || prefix.includes("#")) {
    throw new TypeError(`base prefix must not carry a query or fragment, got ${prefix}`);
  }
  return prefix.replace(/\/+$/, "") || "/";
}

function assertProjectId(projectId: string): string {
  if (typeof projectId !== "string" || projectId.trim() === "") {
    throw new TypeError("projectId must be a non-empty string");
  }
  return projectId;
}

/**
 * Ticket paths are relative to one project. Anything that could escape it, or
 * silently switch origin, is a caller bug we refuse to serialise.
 */
function assertRelativePath(path: string): void {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new TypeError(`path must start with "/", got ${String(path)}`);
  }
  if (path.startsWith("//") || path.includes("://")) {
    throw new TypeError(`path must be relative to the project, got ${path}`);
  }
  if (path.includes("?") || path.includes("#")) {
    throw new TypeError(`put query values in options.query, not in path: ${path}`);
  }
  for (const segment of path.split("/")) {
    if (segment === ".." || segment === ".") {
      throw new TypeError(`path must not contain ${segment} segments: ${path}`);
    }
  }
}

function buildQuery(query: RequestOptions["query"], base: string): string {
  if (!query) return base;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const entry of value) search.append(key, String(entry));
      continue;
    }
    search.append(key, String(value));
  }
  const encoded = search.toString();
  return encoded === "" ? base : `${base}?${encoded}`;
}

/** Server prose is fine for a 4xx; for a 5xx we never repeat it. */
const GENERIC_SERVER_MESSAGE = "服务暂时不可用，请稍后重试。";
const FALLBACK_MESSAGE = "请求失败。";

interface ParsedFailure {
  code: ErrorCode;
  message: string | null;
  requestId: string | null;
  details: unknown;
}

function parseFailureBody(body: unknown, status: number): ParsedFailure {
  if (typeof body === "object" && body !== null) {
    const record = body as Record<string, unknown>;
    const rawCode = record.code;
    const code = isErrorCode(rawCode) ? rawCode : (STATUS_FALLBACK_CODE[status] ?? "INTERNAL");
    const message = typeof record.message === "string" && record.message.trim() !== "" ? record.message : null;
    const requestId = typeof record.requestId === "string" && record.requestId !== "" ? record.requestId : null;
    return { code, message, requestId, details: record.details };
  }
  return { code: STATUS_FALLBACK_CODE[status] ?? "INTERNAL", message: null, requestId: null, details: undefined };
}

function failureFromResponse(input: {
  status: number;
  body: unknown;
  headerRequestId: string | null;
}): ApiRequestError {
  const parsed = parseFailureBody(input.body, input.status);
  const kind: FailureKind =
    KIND_BY_CODE[parsed.code] ?? KIND_BY_STATUS[input.status] ?? (input.status >= 500 ? "server" : "unknown");
  const serverError = kind === "server";
  const message = serverError ? GENERIC_SERVER_MESSAGE : (parsed.message ?? toStaticMessage(kind));

  return new ApiRequestError({
    code: parsed.code,
    status: input.status,
    kind,
    message,
    requestId: parsed.requestId ?? input.headerRequestId,
    // A server error must not leak internals (stack traces, SQL text) into the UI.
    details: serverError ? undefined : parsed.details,
    retryable: isRetryable(parsed.code),
  });
}

/**
 * 某个失败类别在没有具体错误对象时该显示的话。
 *
 * 它一直存在，但**没有导出** —— 这正是 19 处调用写成
 * `toStaticMessage(kind)` 的原因：调用方手里只有 `kind`（响应体里没有
 * message，要在构造 `ApiRequestError` 之前先兜一句），而唯一可用的
 * `toDisplayMessage` 第一行是 `instanceof` 判断，普通对象永远过不了，
 * 于是每一处都退化成「发生了未预期的错误。」
 */
export function toStaticMessage(kind: FailureKind): string {
  switch (kind) {
    case "unauthenticated":
      return "登录已失效，请重新登录。";
    case "forbidden":
      return "你没有执行该操作的权限。";
    case "not-found":
      return "目标不存在，或你没有访问权限。";
    case "conflict":
      return "与当前状态冲突，操作未生效。";
    case "invalid":
      return "提交的内容未通过校验。";
    case "unavailable":
      return "执行实例暂不可用，请稍后重试。";
    case "server":
      return GENERIC_SERVER_MESSAGE;
    default:
      return FALLBACK_MESSAGE;
  }
}

function isAbortReason(reason: unknown): boolean {
  return (
    reason instanceof Error &&
    (reason.name === "AbortError" || reason.name === "TimeoutError")
  );
}

export function createHttpClient(config: HttpClientConfig = {}): HttpClient {
  const basePrefix = assertBasePrefix(config.basePrefix ?? DEFAULT_BASE_PREFIX);
  const fetchImpl: FetchLike = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const getAccessToken = config.getAccessToken;
  const onUnauthenticated = config.onUnauthenticated;
  const defaultTimeoutMs = config.defaultTimeoutMs;

  interface Sent<T> {
    data: T;
    status: number;
    requestId: string | null;
  }

  /**
   * `projectId` 为 `null` 表示这是一条**项目外**路径（项目列表、建项目、
   * 实例目录……），此时不加 `/projects/{id}` 前缀。
   *
   * 这些接口此前各自手写裸 `fetch`，理由是 `createHttpClient` 只认项目内路径 ——
   * 那确实是它的限制，但代价是它们全都**没有超时、没有取消、没有统一的错误
   * 分类**：断了网就是一个裸 `TypeError`，各页面自己猜它算哪种失败。
   */
  async function send<T>(
    projectId: string | null,
    path: string,
    options: RequestOptions = {},
  ): Promise<Sent<T>> {
    const id = projectId === null ? null : assertProjectId(projectId);
    assertRelativePath(path);

    const hasBody = options.body !== undefined;
    const method = options.method ?? (hasBody ? "POST" : "GET");
    const idempotencyKey = options.idempotencyKey;
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== "string" || idempotencyKey.trim() === "") {
        throw new TypeError("idempotencyKey must be a non-empty string when provided");
      }
      if (!MUTATING_METHODS.has(method)) {
        throw new TypeError(`idempotencyKey is only valid on mutating requests, got ${method}`);
      }
    }

    const target = buildQuery(
      options.query,
      id === null ? `${basePrefix}${path}` : `${basePrefix}/projects/${encodeURIComponent(id)}${path}`,
    );

    const headers: Record<string, string> = { accept: "application/json" };
    const token = getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
    if (hasBody) headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) headers[key.toLowerCase()] = value;
    }

    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
    const signals = [options.signal, timeoutSignal].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    let response: Response;
    try {
      response = await fetchImpl(target, {
        method,
        headers,
        // Same-origin only: the client is not a place to opt into cross-site cookies.
        credentials: "same-origin",
        ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause) {
      if (timeoutSignal?.aborted === true) {
        throw new ApiRequestError({
          code: "TIMEOUT",
          status: 0,
          kind: "timeout",
          message: toStaticMessage("timeout"),
          retryable: true,
          cause,
        });
      }
      // A caller-cancelled request is not a failure: let the abort travel as an
      // abort so TanStack Query and effects can recognise the cancellation.
      if (options.signal?.aborted === true || isAbortReason(cause)) throw cause;
      throw new ApiRequestError({
        code: "NETWORK",
        status: 0,
        kind: "network",
        message: toStaticMessage("network"),
        retryable: true,
        cause,
      });
    }

    const requestId = response.headers.get("x-request-id");
    const text = await response.text();

    if (response.ok) {
      if (text.trim() === "") return { data: undefined as T, status: response.status, requestId };
      try {
        return { data: JSON.parse(text) as T, status: response.status, requestId };
      } catch (cause) {
        throw new ApiRequestError({
          code: "UNPARSEABLE_RESPONSE",
          status: response.status,
          kind: "unknown",
          message: "服务返回了无法解析的内容。",
          requestId,
          retryable: false,
          cause,
        });
      }
    }

    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }

    const error = failureFromResponse({ status: response.status, body, headerRequestId: requestId });
    if (error.kind === "unauthenticated") onUnauthenticated?.(error);
    throw error;
  }

  return {
    basePrefix,
    async projectRequest<T = unknown>(projectId: string, path: string, options?: RequestOptions): Promise<T> {
      const sent = await send<T>(projectId, path, options);
      return sent.data;
    },
    async tryProjectRequest<T = unknown>(
      projectId: string,
      path: string,
      options?: RequestOptions,
    ): Promise<RequestResult<T>> {
      try {
        const sent = await send<T>(projectId, path, options);
        return { ok: true, data: sent.data, status: sent.status, requestId: sent.requestId };
      } catch (error) {
        if (!isApiRequestError(error)) throw error;
        return { ok: false, error, status: error.status, requestId: error.requestId };
      }
    },
    async topLevelRequest<T = unknown>(path: string, options?: RequestOptions): Promise<T> {
      const sent = await send<T>(null, path, options);
      return sent.data;
    },
    async tryTopLevelRequest<T = unknown>(
      path: string,
      options?: RequestOptions,
    ): Promise<RequestResult<T>> {
      try {
        const sent = await send<T>(null, path, options);
        return { ok: true, data: sent.data, status: sent.status, requestId: sent.requestId };
      } catch (error) {
        if (!isApiRequestError(error)) throw error;
        return { ok: false, error, status: error.status, requestId: error.requestId };
      }
    },
  };
}
