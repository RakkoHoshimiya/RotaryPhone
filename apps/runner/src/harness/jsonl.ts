import { JsonlFramer, type FrameError } from "./jsonl-framer.ts";
import { claimStream, streamHolder } from "./exclusive-stream.ts";

/** Wire dialect on the same stream. They differ only in envelope strictness. */
export type EnvelopeMode = "codex" | "acp";

export interface JsonlRequest {
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonlNotification {
  method: string;
  params?: unknown;
}

export interface JsonlErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

/** The peer answered with an error object. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(payload: JsonlErrorPayload) {
    super(payload.message);
    this.name = "RpcError";
    this.code = payload.code;
    this.data = payload.data;
  }
}

/**
 * The stream is gone.
 *
 * `sent` is the distinction the plan requires: `false` means the request never
 * reached the wire (safe to retry blindly), `true` means it was written and its
 * fate is unknown (must be reconciled, never blindly retried).
 */
export class JsonlClosedError extends Error {
  readonly sent: boolean;

  constructor(message: string, sent: boolean) {
    super(message);
    this.name = "JsonlClosedError";
    this.sent = sent;
  }
}

export class JsonlTimeoutError extends Error {
  readonly sent = true;

  constructor(method: string, timeoutMs: number) {
    super(`request ${method} timed out after ${timeoutMs}ms`);
    this.name = "JsonlTimeoutError";
  }
}

export class JsonlProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonlProtocolError";
  }
}

export interface JsonlSink {
  write(chunk: string): void;
}

export interface JsonlLogger {
  /** Diagnostics. Never part of the RPC stream. */
  debug?(message: string): void;
  warn?(message: string): void;
}

export interface JsonlConnectionOptions {
  mode: EnvelopeMode;
  /** The only writer to the peer's stdin. */
  sink: JsonlSink;
  logger?: JsonlLogger;
  maxLineBytes?: number;
  /**
   * Name of the byte stream this connection frames, e.g. `codex:host-1:stdout`.
   * When set, construction claims it so a second framer on the same stream
   * throws `StreamClaimError` instead of silently splitting messages.
   */
  stream?: string;
  /** Owner recorded in the claim. Defaults to `jsonl:<mode>`. */
  owner?: string;
}

export type NotificationListener = (params: unknown) => void;
export type RequestHandler = (params: unknown) => unknown | Promise<unknown>;

/**
 * The transport surface a harness adapter is written against.
 *
 * Both transports satisfy it: `JsonlConnection` (hand-rolled, used for Codex and
 * for harnesses whose dialect is not ACP) and `AcpSdkConnection` (the official
 * SDK). An adapter takes this type and stays unaware of which one it got, so the
 * choice of transport is a construction-site decision, not a fork in every
 * adapter.
 */
export interface HarnessConnection {
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number },
  ): Promise<T>;
  notify(method: string, params?: unknown): boolean;
  onNotification(method: string, listener: NotificationListener): () => void;
  onAnyNotification(listener: NotificationListener): () => void;
  handleRequest(method: string, handler: RequestHandler): () => void;
  close(reason?: string): void;
  readonly isClosed: boolean;
  readonly pendingCount: number;
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout | null;
  sent: boolean;
}

/** A callable handler plus whether it is currently installed. */
interface HandlerEntry {
  handler: RequestHandler;
}

type Outbound = Record<string, unknown>;

/**
 * Bidirectional JSONL RPC over one text stream.
 *
 * Responsibilities, and the boundaries between them:
 * - framing: delegated to `JsonlFramer` (one instance, one stream)
 * - correlation: responses are matched to pending requests by id, in any order
 * - dispatch: notifications and reverse requests go to registered handlers
 * - lifecycle: `close()`/EOF settles every pending request exactly once
 *
 * It deliberately does no retrying, no reconnection and no policy: a request is
 * either `sent` or `not sent`, and the caller decides what that means.
 */
export class JsonlConnection implements HarnessConnection {
  private readonly mode: EnvelopeMode;
  private readonly sink: JsonlSink;
  private readonly logger: JsonlLogger;
  private readonly framer: JsonlFramer;

  private nextId = 1;
  private pending = new Map<number, Pending>();
  private notificationHandlers = new Map<string, Set<NotificationListener>>();
  private anyNotification = new Set<NotificationListener>();
  private requestHandlers = new Map<string, HandlerEntry>();
  private closed = false;
  private closeReason: string | null = null;
  private readonly releaseStream: (() => void) | null;

  constructor(options: JsonlConnectionOptions) {
    this.mode = options.mode;
    this.sink = options.sink;
    this.logger = options.logger ?? {};
    this.framer = new JsonlFramer(
      {
        onLine: (line) => this.receive(line),
        onError: (error) => this.reportFrameError(error),
      },
      options.maxLineBytes,
    );
    const stream = options.stream;
    this.releaseStream =
      stream === undefined ? null : claimStream(stream, options.owner ?? `jsonl:${options.mode}`);
  }

  /** Which component currently owns a stream, for diagnostics. */
  static streamHolder(stream: string): string | undefined {
    return streamHolder(stream);
  }

  /** Feed raw bytes/strings from the peer's stdout. */
  feed(chunk: Buffer | string): void {
    if (this.closed) return;
    this.framer.push(chunk);
  }

  /** Signal end of stream: settle everything pending and stop accepting writes. */
  endStream(reason = "stream ended"): void {
    const leftover = this.framer.end();
    for (const line of leftover) {
      // A partial frame at EOF is corrupt, not a message.
      this.logger.warn?.(`discarded partial frame at EOF (${line.length} chars)`);
    }
    this.shutdown(reason);
  }

  /** Close locally and reject everything still pending. Idempotent. */
  close(reason = "connection closed"): void {
    this.shutdown(reason);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Send a request and await its response.
   *
   * Rejects with `JsonlClosedError` where `sent` tells the caller whether the
   * bytes reached the peer. Requests that are already closed never touch the
   * sink, so no id is consumed and no timer is started.
   */
  request<T = unknown>(
    method: string,
    params?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new JsonlClosedError(this.closeReason ?? "connection closed", false));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        sent: false,
      };
      this.pending.set(id, entry);

      try {
        this.write({ id, method, ...(params === undefined ? {} : { params }) });
        entry.sent = true;
      } catch (error) {
        this.pending.delete(id);
        reject(
          error instanceof JsonlClosedError
            ? error
            : new JsonlClosedError(`failed to send ${method}: ${String(error)}`, false),
        );
        return;
      }

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new JsonlTimeoutError(method, options.timeoutMs as number));
        }, options.timeoutMs);
        entry.timer.unref?.();
      }
    });
  }

  /** Fire-and-forget message. Returns false when the connection is closed. */
  notify(method: string, params?: unknown): boolean {
    if (this.closed) return false;
    try {
      this.write({ method, ...(params === undefined ? {} : { params }) });
      return true;
    } catch (error) {
      this.logger.warn?.(`notify ${method} failed: ${String(error)}`);
      return false;
    }
  }

  /** Answer an inbound reverse request. */
  respond(id: number | string, result: unknown): boolean {
    if (this.closed) return false;
    this.write({ id, result });
    return true;
  }

  /** Answer an inbound reverse request with an error. */
  respondError(id: number | string, error: JsonlErrorPayload): boolean {
    if (this.closed) return false;
    this.write({ id, error });
    return true;
  }

  /** Listen for one notification method. Returns an unsubscribe function. */
  onNotification(method: string, listener: NotificationListener): () => void {
    const set = this.notificationHandlers.get(method) ?? new Set<NotificationListener>();
    set.add(listener);
    this.notificationHandlers.set(method, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.notificationHandlers.delete(method);
    };
  }

  /** Listen for every notification, including unregistered methods. */
  onAnyNotification(listener: NotificationListener): () => void {
    this.anyNotification.add(listener);
    return () => this.anyNotification.delete(listener);
  }

  /**
   * Install the handler that answers an inbound request. Registering the same
   * method twice replaces the handler; only one handler may own a method.
   */
  handleRequest(method: string, handler: RequestHandler): () => void {
    const entry: HandlerEntry = { handler };
    this.requestHandlers.set(method, entry);
    return () => {
      if (this.requestHandlers.get(method) === entry) this.requestHandlers.delete(method);
    };
  }

  // ---------------------------------------------------------------------------

  private write(message: Outbound): void {
    if (this.closed) {
      throw new JsonlClosedError(this.closeReason ?? "connection closed", false);
    }
    const envelope = this.mode === "acp" ? { jsonrpc: "2.0", ...message } : message;
    let line: string;
    try {
      line = `${JSON.stringify(envelope)}\n`;
    } catch (error) {
      throw new JsonlProtocolError(`unserializable message: ${String(error)}`);
    }
    this.sink.write(line);
  }

  private reportFrameError(error: FrameError): void {
    // A framing error is a stream condition, not an RPC reply. It never settles
    // a pending request: the request may still be answered by a later frame.
    this.logger.warn?.(`framing error: ${error.kind} (${error.bytes} bytes)`);
  }

  private receive(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.logger.warn?.(`discarded non-JSON line (${line.length} chars)`);
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.logger.warn?.("discarded JSON that is not an object");
      return;
    }

    const message = parsed as Record<string, unknown>;
    const hasId = typeof message.id === "number" || typeof message.id === "string";
    const hasMethod = typeof message.method === "string";

    if (hasId && hasMethod) {
      void this.dispatchRequest(message.id as number | string, message.method as string, message.params);
      return;
    }

    if (hasId) {
      this.dispatchResponse(message.id as number | string, message);
      return;
    }

    if (hasMethod) {
      this.dispatchNotification(message.method as string, message.params);
      return;
    }

    this.logger.warn?.("discarded JSONL message with neither id nor method");
  }

  private dispatchResponse(id: number | string, message: Record<string, unknown>): void {
    const numericId = typeof id === "number" ? id : Number(id);
    const entry = Number.isSafeInteger(numericId) ? this.pending.get(numericId) : undefined;

    if (!entry) {
      // An unknown or already-settled id must not crash the reader.
      this.logger.warn?.(`discarded response for unknown id ${String(id)}`);
      return;
    }

    this.pending.delete(numericId);
    if (entry.timer) clearTimeout(entry.timer);

    if ("error" in message && message.error !== undefined) {
      entry.reject(toRpcError(message.error));
      return;
    }
    if (!("result" in message)) {
      entry.reject(new JsonlProtocolError(`response for ${entry.method} has neither result nor error`));
      return;
    }
    entry.resolve(message.result);
  }

  private dispatchNotification(method: string, params: unknown): void {
    const handlers = this.notificationHandlers.get(method);
    if (handlers) for (const handler of handlers) safeCall(() => handler(params));
    for (const handler of this.anyNotification) safeCall(() => handler(params));
  }

  private async dispatchRequest(id: number | string, method: string, params: unknown): Promise<void> {
    const entry = this.requestHandlers.get(method);
    if (!entry) {
      this.respondError(id, {
        code: -32601,
        message: `method not found: ${method}`,
      });
      return;
    }
    try {
      const result = await entry.handler(params);
      this.respond(id, result ?? null);
    } catch (error) {
      this.respondError(id, {
        code: error instanceof RpcError ? error.code : -32603,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;

    const pending = [...this.pending.entries()];
    this.pending.clear();
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new JsonlClosedError(reason, entry.sent));
    }

    this.notificationHandlers.clear();
    this.anyNotification.clear();
    this.requestHandlers.clear();
    this.releaseStream?.();
  }
}

function toRpcError(error: unknown): Error {
  if (typeof error === "object" && error !== null) {
    const payload = error as { code?: unknown; message?: unknown; data?: unknown };
    if (typeof payload.code === "number" && typeof payload.message === "string") {
      return new RpcError({ code: payload.code, message: payload.message, data: payload.data });
    }
  }
  return new JsonlProtocolError(`malformed error payload: ${JSON.stringify(error)}`);
}

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    // A listener must never break the reader.
  }
}
