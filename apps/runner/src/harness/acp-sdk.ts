import {
  CLIENT_METHODS,
  client as createClientApp,
  DEFAULT_MAX_MESSAGE_BYTES,
  ndJsonStream,
  RequestError,
} from "@agentclientprotocol/sdk";
import { claimStream } from "./exclusive-stream.ts";
import {
  JsonlClosedError,
  JsonlProtocolError,
  JsonlTimeoutError,
  RpcError,
  type HarnessConnection,
  type JsonlLogger,
  type JsonlSink,
  type NotificationListener,
  type RequestHandler,
} from "./jsonl.ts";

export interface AcpSdkConnectionOptions {
  /** The one writer to the agent process's stdin. */
  sink: JsonlSink;
  /** Byte stream this connection frames, e.g. `acp:host-1:stdout`. */
  stream?: string;
  /** Owner recorded in the stream claim. Defaults to `acp-sdk`. */
  owner?: string;
  logger?: JsonlLogger;
  /** Defaults to the SDK's own 32 MiB ceiling. */
  maxMessageBytes?: number;
  /** Name shown in the SDK's diagnostics. */
  name?: string;
}

type Unsubscribe = () => void;

/**
 * The SDK's built-in ACP methods, registered explicitly.
 *
 * They cannot be reached through the SDK's `"*"` fallback: built-ins are
 * validated against the generated schema before any handler runs, and a
 * fallback never sees them. That validation is a feature — the transport must
 * not launder an invalid `session/update` into a listener that cannot tell the
 * difference — so each built-in gets a thin forwarding handler and every
 * unknown method keeps falling through to the raw fallback.
 */
const BUILTIN_NOTIFICATIONS = [CLIENT_METHODS.session_update, CLIENT_METHODS.elicitation_complete];

const BUILTIN_REQUESTS = [
  CLIENT_METHODS.session_request_permission,
  CLIENT_METHODS.fs_read_text_file,
  CLIENT_METHODS.fs_write_text_file,
  CLIENT_METHODS.terminal_create,
  CLIENT_METHODS.terminal_output,
  CLIENT_METHODS.terminal_wait_for_exit,
  CLIENT_METHODS.terminal_kill,
  CLIENT_METHODS.terminal_release,
  CLIENT_METHODS.elicitation_create,
];

/** Abort reason used to distinguish our timeout from a peer cancellation. */
class TimeoutAbort extends JsonlTimeoutError {}

/**
 * ACP transport built on the official `@agentclientprotocol/sdk`.
 *
 * The plan's rule is to reuse the SDK wherever it already does the job and keep
 * only a narrow adapter for what it does not. The SDK owns framing, the 32 MiB
 * message ceiling, request correlation, cancellation forwarding and
 * schema-checked dispatch of the built-in ACP vocabulary. This class adds
 * exactly three things, all of them small:
 *
 * 1. method-routed subscription on top of the SDK's fallback, so an extension
 *    method (the DSH probe found several) is a first-class subscriber;
 * 2. a promise timeout, which the SDK deliberately lacks — it ships cooperative
 *    cancellation, so a timeout is an abort plus our own error mapping;
 * 3. the same `sent` / `not sent` failure vocabulary the Codex path uses, so an
 *    adapter cannot tell which transport it was handed.
 *
 * It satisfies `HarnessConnection`, which is also what `JsonlConnection`
 * satisfies, and claims the byte stream it frames so two framers on one stdout
 * fail loudly instead of each seeing half a protocol.
 */
export class AcpSdkConnection implements HarnessConnection {
  private readonly app: ReturnType<typeof createClientApp>;
  private readonly logger: JsonlLogger;
  private readonly releaseStream: (() => void) | null;
  private readonly encoder = new TextEncoder();

  private readonly toSdk: WritableStreamDefaultWriter<Uint8Array>;
  private connection: {
    close(error?: unknown): void;
    agent: {
      request(method: string, params?: unknown, options?: RequestOptions): Promise<unknown>;
      notify(method: string, params?: unknown): Promise<void>;
    };
  };

  private closed = false;
  private closeReason: string | null = null;
  private pending = 0;
  private readonly timeoutReasons = new WeakSet<object>();

  private readonly notificationRoutes = new Map<string, Set<NotificationListener>>();
  private readonly anyNotification = new Set<NotificationListener>();
  private readonly requestRoutes = new Map<string, RequestHandler>();

  constructor(options: AcpSdkConnectionOptions) {
    this.logger = options.logger ?? {};
    this.app = createClientApp({ name: options.name ?? "rotaryphone-runner" });

    const stream = options.stream;
    this.releaseStream = stream === undefined ? null : claimStream(stream, options.owner ?? "acp-sdk");

    // Two byte pipes: SDK inbound (fed by `feed`) and SDK outbound (drained into
    // the sink). The SDK's framer sits on both, so no second parser ever sees
    // these bytes.
    const inbound = new TransformStream<Uint8Array, Uint8Array>();
    const outbound = new TransformStream<Uint8Array, Uint8Array>();
    this.toSdk = inbound.writable.getWriter();

    // The SDK types each built-in method with its generated schema, which is
    // exactly what we want for the wire contract and exactly what we cannot use
    // for a router: the router decides at dispatch time, not at registration
    // time, who handles which method. These registrations are therefore loose
    // by design — the SDK still validates params before calling them.
    const loose = this.app as unknown as LooseClientApp;

    for (const method of BUILTIN_NOTIFICATIONS) {
      loose.onNotification(method, (context: { params: unknown }) => {
        this.dispatchNotification(method, context.params);
      });
    }
    loose.onNotification("*", (context: { method: string; params: unknown }) => {
      this.dispatchNotification(context.method, context.params);
    });

    for (const method of BUILTIN_REQUESTS) {
      loose.onRequest(method, (context: { params: unknown }) => {
        const route = this.requestRoutes.get(method);
        if (!route) throw RequestError.methodNotFound(method);
        return route(context.params);
      });
    }
    loose.onRequest("*", (context: { method: string; params: unknown }) => {
      const route = this.requestRoutes.get(context.method);
      if (!route) throw RequestError.methodNotFound(context.method);
      return route(context.params);
    });

    const acpStream = ndJsonStream(
      outbound.writable,
      inbound.readable,
      options.maxMessageBytes === undefined
        ? {}
        : { maxMessageBytes: options.maxMessageBytes },
    );
    const connection = this.app.connect(acpStream);
    this.connection = {
      close: (error?: unknown) => connection.close(error),
      agent: connection.agent as unknown as {
        request(method: string, params?: unknown, options?: RequestOptions): Promise<unknown>;
        notify(method: string, params?: unknown): Promise<void>;
      },
    };

    void this.drain(outbound.readable, options.sink);
  }

  /** The effective message ceiling, for diagnostics and tests. */
  static readonly defaultMaxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES;

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return this.pending;
  }

  /** Feed raw bytes from the agent's stdout. */
  feed(chunk: Buffer | Uint8Array | string): void {
    if (this.closed) return;
    const bytes =
      typeof chunk === "string" ? this.encoder.encode(chunk) : new Uint8Array(chunk);
    void this.toSdk.write(bytes).catch((error: unknown) => {
      this.logger.warn?.(`acp feed failed: ${String(error)}`);
    });
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.closed) throw new JsonlClosedError(this.closeReason ?? "connection closed", false);

    const timeoutMs = options.timeoutMs;
    const controller = timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    if (controller) {
      const reason = new TimeoutAbort(method, timeoutMs as number);
      this.timeoutReasons.add(reason);
      timer = setTimeout(() => controller.abort(reason), timeoutMs);
      timer.unref?.();
    }

    this.pending += 1;
    try {
      return (await this.connection.agent.request(method, params ?? {}, {
        ...(controller ? { cancellationSignal: controller.signal, stopWaitingOnCancel: true } : {}),
      })) as T;
    } catch (error) {
      throw this.translate(error, method);
    } finally {
      if (timer) clearTimeout(timer);
      this.pending -= 1;
    }
  }

  notify(method: string, params?: unknown): boolean {
    if (this.closed) return false;
    void this.connection.agent.notify(method, params ?? {}).catch((error: unknown) => {
      if (!this.closed) this.logger.warn?.(`acp notify ${method} failed: ${String(error)}`);
    });
    return true;
  }

  onNotification(method: string, listener: NotificationListener): Unsubscribe {
    const set = this.notificationRoutes.get(method) ?? new Set<NotificationListener>();
    set.add(listener);
    this.notificationRoutes.set(method, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.notificationRoutes.delete(method);
    };
  }

  onAnyNotification(listener: NotificationListener): Unsubscribe {
    this.anyNotification.add(listener);
    return () => this.anyNotification.delete(listener);
  }

  handleRequest(method: string, handler: RequestHandler): Unsubscribe {
    this.requestRoutes.set(method, handler);
    return () => {
      if (this.requestRoutes.get(method) === handler) this.requestRoutes.delete(method);
    };
  }

  /**
   * Close locally. The SDK rejects everything still pending; we do not retry,
   * because a request that reached the wire has unknown fate by definition.
   */
  close(reason = "connection closed"): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.notificationRoutes.clear();
    this.anyNotification.clear();
    this.requestRoutes.clear();
    this.releaseStream?.();
    try {
      this.connection.close(new JsonlClosedError(reason, false));
    } catch (error) {
      this.logger.warn?.(`acp close failed: ${String(error)}`);
    }
    void this.toSdk.close().catch(() => {
      // Already closed by the peer.
    });
  }

  // ---------------------------------------------------------------- internals

  private async drain(readable: ReadableStream<Uint8Array>, sink: JsonlSink): Promise<void> {
    const reader = readable.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) sink.write(decoder.decode(value, { stream: true }));
      }
    } catch (error) {
      if (!this.closed) this.logger.warn?.(`acp outbound drain failed: ${String(error)}`);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Nothing to release.
      }
    }
  }

  private dispatchNotification(method: string, params: unknown): void {
    const handlers = this.notificationRoutes.get(method);
    if (handlers) for (const handler of [...handlers]) this.safeCall(() => handler(params));
    for (const handler of [...this.anyNotification]) this.safeCall(() => handler(params));
  }

  private safeCall(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.logger.warn?.(`acp listener threw: ${String(error)}`);
    }
  }

  /**
   * Map SDK errors onto the transport's vocabulary.
   *
   * `-32800` is the SDK's cancellation: when our own abort won the race the
   * rejection carries our timeout as `data`, so the two cases stay
   * distinguishable instead of both looking like "cancelled".
   */
  private translate(error: unknown, method: string): Error {
    if (error instanceof JsonlTimeoutError || error instanceof JsonlClosedError) return error;
    if (error instanceof RequestError) {
      if (error.code === -32800 && error.data && typeof error.data === "object") {
        if (this.timeoutReasons.has(error.data as object)) return error.data as JsonlTimeoutError;
      }
      return new RpcError({ code: error.code, message: error.message, data: error.data });
    }
    if (error instanceof Error) {
      if (this.closed) return new JsonlClosedError(this.closeReason ?? error.message, true);
      return new JsonlProtocolError(`${method}: ${error.message}`);
    }
    return new JsonlProtocolError(`${method}: ${String(error)}`);
  }
}

interface LooseClientApp {
  onNotification(method: string, handler: (context: { method: string; params: unknown }) => void): unknown;
  onRequest(
    method: string,
    handler: (context: { method: string; params: unknown }) => unknown,
  ): unknown;
}

interface RequestOptions {
  cancellationSignal?: AbortSignal;
  stopWaitingOnCancel?: boolean;
}
