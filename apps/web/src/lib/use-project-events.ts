/**
 * Live project updates over Server-Sent Events.
 *
 * The rule this module exists to enforce: **SSE is a hint, not the truth**. A
 * frame says "project event 412 happened to resource X"; it never contains the
 * resource's new value. The only reaction to a frame is "that cache entry is
 * stale, refetch it". Anything else — patching a work order's status from an
 * event payload, appending a comment from a `summary` field — would create a
 * second source of truth that drifts from the database the moment a frame is
 * missed or replayed.
 *
 * Four things make the hook safe to run for hours:
 *
 * 1. **Resume from a cursor, never from zero.** The caller passes the watermark
 *    it read alongside its snapshot (`after`). Starting from zero would replay
 *    the entire project log on every page load.
 * 2. **Deduplicate by `seq`.** A reconnect can overlap with frames already
 *    delivered (the server replays from `after` inclusive on some paths, and a
 *    proxy may resend). Every `seq` at or below the cursor is dropped, so a
 *    flapping connection cannot cause a refresh storm.
 * 3. **A gap is not fatal.** If the browser observes 412 then 415, the missing
 *    events are *not* invented and no refetch is triggered per missing seq: the
 *    cursor jumps to the highest seen value, and the next reconnect asks for
 *    what it actually holds. Refetching on every gap would turn one dropped
 *    frame into a request per skipped event.
 * 4. **`resetRequired` means "my cursor is useless".** The server sends it when
 *    the cursor is older than the retained log or ahead of it. The correct
 *    reaction is to refetch the snapshot (which carries a fresh watermark), not
 *    to reconnect with the same broken cursor — that would spin forever.
 *
 * Everything time- and network-shaped is injected (EventSource factory,
 * scheduler, token getter) so the tests can drive this without a browser and
 * without sleeping.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { QueryClient, useQueryClient } from "@tanstack/react-query";

import { DEFAULT_BASE_PREFIX } from "./http.ts";

/** The control events the API's SSE route emits. */
export const PROJECT_EVENT_CONTROLS = ["resetRequired", "streamClosed"] as const;
export type ProjectEventControl = (typeof PROJECT_EVENT_CONTROLS)[number];

/** Why the caller is being asked to invalidate. */
export type InvalidateReason =
  /** One event frame arrived; `seq` is the event that triggered it. */
  | "event"
  /** The cursor was rejected; the snapshot must be refetched wholesale. */
  | "reset"
  /** The stream was re-established; caches may have changed while we were away. */
  | "reconnect";

export interface ProjectEventEnvelope {
  projectId: string;
  seq: string;
  type: string;
  resourceId: string;
  version: number;
  summary: Readonly<Record<string, string | number | boolean | null>>;
  recordedAt: string;
}

export interface InvalidateContext {
  projectId: string;
  reason: InvalidateReason;
  /** Present for `reason: "event"`; null for reset and reconnect. */
  event: ProjectEventEnvelope | null;
  /** The cursor after handling this notification. */
  cursor: string | null;
}

export type InvalidateResource = (context: InvalidateContext) => void;

/** The subset of `EventSource` this module needs, so tests can supply a fake. */
export interface EventSourceLike {
  readonly readyState: number;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export interface ProjectEventFeedOptions {
  projectId: string;
  /** Snapshot watermark. The feed asks for events strictly after it. */
  after?: string | null;
  /** Base path of the API, e.g. `/api/v1`. */
  basePrefix?: string;
  createEventSource: EventSourceFactory;
  invalidate: InvalidateResource;
  /** Called on every cursor advance, so the caller can persist it. */
  onCursor?: (cursor: string, event: ProjectEventEnvelope | null) => void;
  /** Injected so tests never wait on real time. */
  schedule?: (run: () => void, delayMs: number) => () => void;
  /** Backoff after a failed connection. Doubles up to `maxReconnectDelayMs`. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  /** Access token for the stream URL; EventSource cannot send headers. */
  getAccessToken?: () => string | null;
}

export const DEFAULT_RECONNECT_DELAY_MS = 1_000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

const NUMERIC = /^\d+$/u;

/** Parse the `id:` field the server sets to the event's `seq`. */
export function parseCursor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "" || !NUMERIC.test(text)) return null;
  return BigInt(text).toString();
}

function compareSeq(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * The URL to open for a project stream.
 *
 * `after` is a query parameter rather than a `Last-Event-ID` header because
 * `EventSource` cannot set headers. The token has the same problem, so it goes
 * in the query string too — which is exactly why the API must accept an
 * `Authorization`-equivalent that is safe to log; the web client is same-origin
 * and the deployment is expected to keep this path out of access logs.
 */
export function projectEventStreamUrl(options: {
  projectId: string;
  after?: string | null;
  basePrefix?: string;
  getAccessToken?: () => string | null;
}): string {
  const base = options.basePrefix ?? DEFAULT_BASE_PREFIX;
  const params = new URLSearchParams();
  const after = options.after == null ? null : parseCursor(options.after);
  if (after !== null && after !== "0") params.set("after", after);
  // 令牌**不进 URL**。
  //
  // 查询串会落到代理访问日志、浏览器历史、Referer 与监控面板里，而 EventSource
  // 没法自定义请求头 —— 所以凭据只能走同源 Cookie（`withCredentials`），
  // 由服务端在会话里取身份。把 `access_token` 挂在这里，等于让长期凭据在
  // 每一个中间层留一份副本。
  void options.getAccessToken;
  const query = params.toString();
  const path = `${base}/projects/${encodeURIComponent(options.projectId)}/events`;
  return query === "" ? path : `${path}?${query}`;
}

/** Which cache entry a project event invalidates. */
export function resourceQueryKey(projectId: string, event: ProjectEventEnvelope): readonly unknown[] {
  const resource = event.resourceId;
  const key = `[${projectId},${event.type},${resource}]`;
  return ["projects", projectId, "resource", key] as const;
}

/**
 * A single project's event stream.
 *
 * Kept as a class rather than inline `useEffect` logic because the interesting
 * behaviour (dedupe, gap handling, backoff, reset) is stateful and needs to be
 * driven deterministically by tests.
 */
export class ProjectEventFeed {
  private source: EventSourceLike | null = null;
  private cursor: string | null;
  private stopped = false;
  private cancelRetry: (() => void) | null = null;
  private delay: number;
  private readonly listeners: Array<[string, (event: unknown) => void]> = [];
  private readonly schedule: (run: () => void, delayMs: number) => () => void;

  readonly projectId: string;
  private readonly options: ProjectEventFeedOptions;

  constructor(options: ProjectEventFeedOptions) {
    this.options = options;
    this.projectId = options.projectId;
    this.cursor = parseCursor(options.after ?? null);
    this.delay = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.schedule =
      options.schedule ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        // Never hold the process open for a reconnect.
        (timer as { unref?: () => void }).unref?.();
        return () => clearTimeout(timer);
      });
  }

  /** The highest `seq` this feed has acted on. */
  get lastCursor(): string | null {
    return this.cursor;
  }

  /** Open the stream. Idempotent: a second call is ignored while connected. */
  start(): void {
    if (this.stopped) return;
    if (this.source !== null) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.disconnect();
  }

  /** Replace the cursor, e.g. after the caller refetched its snapshot. */
  seek(after: string | null): void {
    const next = parseCursor(after);
    this.cursor = next;
    if (this.stopped) return;
    this.disconnect();
    this.connect();
  }

  private connect(): void {
    const url = projectEventStreamUrl({
      projectId: this.projectId,
      after: this.cursor,
      basePrefix: this.options.basePrefix,
      getAccessToken: this.options.getAccessToken,
    });

    const source = this.options.createEventSource(url);
    this.source = source;

    const onMessage = (raw: unknown) => this.handleMessage(raw);
    const onControl = (raw: unknown) => this.handleControl(raw);
    const onError = () => this.handleError();

    this.listeners.push(["message", onMessage], ["resetRequired", onControl], ["streamClosed", onControl], ["error", onError]);
    for (const [type, listener] of this.listeners) source.addEventListener(type, listener);
  }

  private disconnect(): void {
    const source = this.source;
    if (source === null) return;
    for (const [type, listener] of this.listeners) source.removeEventListener(type, listener);
    this.listeners.length = 0;
    source.close();
    this.source = null;
  }

  private reconnect(): void {
    if (this.stopped || this.cancelRetry !== null) return;
    this.disconnect();
    const delay = this.delay;
    // Back off so a dead API does not get hammered; reset on the next good frame.
    this.delay = Math.min(delay * 2, this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS);
    this.cancelRetry = this.schedule(() => {
      this.cancelRetry = null;
      if (this.stopped) return;
      this.connect();
      // Caches may have moved on while the connection was down.
      this.options.invalidate({
        projectId: this.projectId,
        reason: "reconnect",
        event: null,
        cursor: this.cursor,
      });
    }, delay);
  }

  private handleMessage(raw: unknown): void {
    const event = parseEventMessage(raw);
    if (event === null) return;
    if (event.projectId !== this.projectId) {
      // A frame for another project means the stream is not what we asked for.
      // Ignoring it is the safe read; acting on it would touch unrelated caches.
      return;
    }

    const seq = parseCursor(event.seq);
    if (seq === null) return;
    if (this.cursor !== null && compareSeq(seq, this.cursor) <= 0) {
      // Already applied. This is the duplicate that a reconnect produces, and
      // skipping it is what keeps a flapping socket from doubling every refresh.
      return;
    }

    // A gap (seq > cursor + 1) is recorded by simply moving the cursor: the
    // events we never saw are not invented, and the next reconnect asks for
    // everything after the highest seq we actually observed.
    this.cursor = seq;
    this.delay = this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.options.onCursor?.(seq, event);
    this.options.invalidate({
      projectId: this.projectId,
      reason: "event",
      event,
      cursor: seq,
    });
  }

  private handleControl(raw: unknown): void {
    const detail = parseControlMessage(raw);
    // `streamClosed` is the server ending the stream on purpose (revoked access
    // or client-close). Neither is worth reconnecting to on the same credentials.
    if (detail.name === "streamClosed") {
      const reason = typeof detail.reason === "string" ? detail.reason : "unknown";
      if (reason === "revoked" || reason === "reset-required") {
        this.stopped = true;
        this.cancelRetry?.();
        this.cancelRetry = null;
        this.disconnect();
        if (reason === "reset-required") {
          this.options.invalidate({
            projectId: this.projectId,
            reason: "reset",
            event: null,
            cursor: this.cursor,
          });
        }
        return;
      }
      this.reconnect();
      return;
    }

    // `resetRequired`: the cursor cannot be resumed. Refetch the snapshot, which
    // hands back a new watermark; reconnecting with the same cursor would loop.
    const reason = typeof detail.reason === "string" ? detail.reason : "unknown";
    this.cursor = null;
    // 先记原因再通知：`invalidate` 一返回，订阅方就会去读
    // `lastResetReason`，此时它必须已经是这一次的值。原来顺序反了，
    // 读者拿到的是上一次的（首次是 null）。
    this.lastResetReason = reason;
    this.options.invalidate({
      projectId: this.projectId,
      reason: "reset",
      event: null,
      cursor: null,
    });
    // 旧连接带着作废的游标，留着它只会一直重连到同一个错误上。走正常的
    // 重连路径：断开、按退避重新连一次（这次游标是空的，服务端会从水位重新发）。
    this.reconnect();
  }

  /** The last `resetRequired` reason, for diagnostics in the UI. */
  lastResetReason: string | null = null;

  private handleError(): void {
    // `EventSource` calls `error` for a transient drop and for a fatal close; the
    // difference is not observable from the event, so treat both as "reopen with
    // the cursor we hold" and let `streamClosed` stop us when the server says so.
    this.reconnect();
  }
}

function parseEventMessage(raw: unknown): ProjectEventEnvelope | null {
  const data = extractData(raw);
  if (data === null) return null;
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.projectId !== "string") return null;
  if (typeof record.seq !== "string" && typeof record.seq !== "number") return null;
  if (typeof record.type !== "string") return null;
  return {
    projectId: record.projectId,
    seq: String(record.seq),
    type: record.type,
    resourceId: typeof record.resourceId === "string" ? record.resourceId : "",
    version: typeof record.version === "number" ? record.version : 0,
    summary: (typeof record.summary === "object" && record.summary !== null
      ? record.summary
      : {}) as Readonly<Record<string, string | number | boolean | null>>,
    recordedAt: typeof record.recordedAt === "string" ? record.recordedAt : "",
  };
}

function parseControlMessage(raw: unknown): { name: string; reason: string | null } {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const name = typeof record.type === "string" ? record.type : "";
  const data = extractData(raw);
  let reason: string | null = null;
  if (data !== null) {
    try {
      const body = JSON.parse(data) as { reason?: unknown };
      if (typeof body.reason === "string") reason = body.reason;
    } catch {
      reason = null;
    }
  }
  return { name, reason };
}

function extractData(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const data = (raw as { data?: unknown }).data;
  return typeof data === "string" ? data : null;
}

/**
 * The React binding.
 *
 * `after` is the snapshot watermark. When it changes (a refetch produced a newer
 * one) the feed is re-seeked rather than restarted from zero, and when
 * `projectId` changes the old stream is closed before the new one opens — a
 * detail that matters because a client that leaves the previous subscription
 * open will invalidate caches in the wrong project after a navigation.
 */
export function useProjectEvents(
  projectId: string | null | undefined,
  after: string | null | undefined,
  invalidateResource?: InvalidateResource,
  options: {
    queryClient?: QueryClient;
    createEventSource?: EventSourceFactory;
    getAccessToken?: () => string | null;
    basePrefix?: string;
    enabled?: boolean;
  } = {},
): { cursor: string | null; connected: boolean; resetReason: string | null } {
  const queryClient = useQueryClient();
  const client = options.queryClient ?? queryClient;
  const [cursor, setCursor] = useState<string | null>(parseCursor(after ?? null));
  const [connected, setConnected] = useState(false);
  const [resetReason, setResetReason] = useState<string | null>(null);

  const invalidateRef = useRef(invalidateResource);
  invalidateRef.current = invalidateResource;

  const feedRef = useRef<ProjectEventFeed | null>(null);
  const enabled = options.enabled ?? true;

  // Every injected callback lives in a ref, so a caller that passes a fresh arrow
  // function on each render (which is the normal React style) cannot tear down and
  // reopen the stream. Only `projectId` and `enabled` may do that.
  const createRef = useRef(options.createEventSource);
  createRef.current = options.createEventSource;
  const tokenRef = useRef(options.getAccessToken);
  tokenRef.current = options.getAccessToken;
  const basePrefixRef = useRef(options.basePrefix);
  basePrefixRef.current = options.basePrefix;

  const defaultInvalidate = useMemo<InvalidateResource>(
    () => (context) => {
      if (context.reason === "reset") {
        // The cursor is gone; everything under this project may have changed.
        void client.invalidateQueries({ queryKey: ["projects", context.projectId] });
        return;
      }
      const targets =
        context.event === null
          ? [["projects", context.projectId]]
          : [resourceQueryKey(context.projectId, context.event), ["projects", context.projectId, "events"]];
      for (const queryKey of targets) void client.invalidateQueries({ queryKey });
    },
    [client],
  );

  const defaultInvalidateRef = useRef(defaultInvalidate);
  defaultInvalidateRef.current = defaultInvalidate;

  useEffect(() => {
    if (!enabled || projectId == null || projectId === "") {
      setConnected(false);
      return;
    }

    const feed = new ProjectEventFeed({
      projectId,
      after: after ?? null,
      basePrefix: basePrefixRef.current,
      createEventSource: (url) => {
        const injected = createRef.current;
        if (injected !== undefined) return injected(url);
        return new EventSource(url, { withCredentials: true }) as unknown as EventSourceLike;
      },
      invalidate: (context) => {
        // Read the current callback through refs: the feed outlives a render.
        defaultInvalidateRef.current(context);
        invalidateRef.current?.(context);
        if (context.reason === "reset") {
          setResetReason(feed.lastResetReason);
          setCursor(null);
          return;
        }
        if (context.cursor !== null) setCursor(context.cursor);
      },
      onCursor: (next) => setCursor(next),
      getAccessToken: () => tokenRef.current?.() ?? null,
    });
    feedRef.current = feed;
    setCursor(feed.lastCursor);
    setConnected(true);
    feed.start();

    return () => {
      // Closing on cleanup is what makes "switch project → old stream stops" true
      // rather than hoped for.
      feed.stop();
      if (feedRef.current === feed) feedRef.current = null;
      setConnected(false);
    };
    // `after` is intentionally not a dependency: a refetch that produces the same
    // watermark must not tear down a healthy stream. A *changed* watermark is
    // handled by the seek effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, enabled]);

  // Re-seek when the snapshot watermark moves ahead of the live cursor.
  useEffect(() => {
    const feed = feedRef.current;
    if (feed === null) return;
    const next = parseCursor(after ?? null);
    if (next === null) return;
    const current = feed.lastCursor;
    if (current === null || compareSeq(next, current) > 0) feed.seek(next);
  }, [after]);

  return { cursor, connected, resetReason };
}
