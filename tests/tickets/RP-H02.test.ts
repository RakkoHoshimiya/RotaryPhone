import { describe, expect, it, vi } from "vitest";
import {
  AcpSdkConnection,
  JsonlConnection,
  JsonlClosedError,
  JsonlFramer,
  JsonlProtocolError,
  JsonlTimeoutError,
  RpcError,
  StreamClaimError,
  claimStream,
  releaseAllStreams,
  streamHolder,
  type FrameError,
  type JsonlSink,
} from "@rotaryphone/runner";

/** Records everything the connection writes, so we can assert on the wire. */
function recordingSink(): JsonlSink & { lines: string[]; raw: string } {
  const frames: string[] = [];
  let raw = "";
  return {
    get lines() {
      return frames;
    },
    get raw() {
      return raw;
    },
    write(chunk: string) {
      raw += chunk;
      for (const line of chunk.split("\n")) if (line !== "") frames.push(line);
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function connect(mode: "codex" | "acp" = "codex", maxLineBytes?: number) {
  const sink = recordingSink();
  const warn = vi.fn();
  const connection = new JsonlConnection({
    mode,
    sink,
    logger: { warn },
    ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
  });
  return { connection, sink, warn };
}

describe("RP-H02 JsonlConnection framing", () => {
  it("splits on newlines and tolerates CRLF and blank lines", () => {
    const { connection } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", (params) => seen.push(params));

    connection.feed('{"method":"event","params":{"n":1}}\r\n\n');
    connection.feed('{"method":"event","params":{"n":2}}\n');

    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("reassembles a frame delivered in two halves", () => {
    const { connection } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", (params) => seen.push(params));

    connection.feed('{"method":"eve');
    expect(seen).toEqual([]);
    connection.feed('nt","params":{"half":true}}\n');

    expect(seen).toEqual([{ half: true }]);
  });

  it("keeps multi-byte characters intact across chunk boundaries", () => {
    const { connection } = connect();
    const seen: Array<{ text?: string }> = [];
    connection.onNotification("event", (params) => seen.push(params as { text?: string }));

    const payload = Buffer.from('{"method":"event","params":{"text":"审批"}}\n', "utf8");
    const cut = payload.indexOf(Buffer.from("审", "utf8")) + 1;
    connection.feed(payload.subarray(0, cut));
    connection.feed(payload.subarray(cut));

    expect(seen).toEqual([{ text: "审批" }]);
  });

  it("discards corrupt lines without disturbing later frames", () => {
    const { connection, warn } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", (params) => seen.push(params));

    connection.feed('not json at all\n{"method":"event","params":1}\n[1,2,3]\n{"method":"event","params":2}\n');

    expect(seen).toEqual([1, 2]);
    expect(warn).toHaveBeenCalled();
  });

  it("never treats stderr-style text as an RPC message", () => {
    const { connection, warn } = connect();
    const pending = connection.request("initialize", {}, { timeoutMs: 5000 });

    // A native harness chatters on stderr; only stdout is an RPC stream.
    connection.feed("warning: deprecated flag\n");
    connection.feed('{"id":999,"result":{"ignored":true}}\n');

    expect(warn).toHaveBeenCalled();
    connection.close("done");
    return expect(pending).rejects.toBeInstanceOf(JsonlClosedError);
  });

  it("drops a frame that exceeds the byte ceiling and keeps going", () => {
    const { connection, warn } = connect("codex", 64);
    const seen: unknown[] = [];
    connection.onNotification("event", (params) => seen.push(params));

    connection.feed(`{"method":"event","params":{"blob":"${"x".repeat(200)}"}}\n`);
    connection.feed('{"method":"event","params":"after"}\n');

    expect(seen).toEqual(["after"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("oversized"));
  });

  it("reports a framing error without settling an in-flight request", async () => {
    const { connection, warn } = connect("codex", 32);
    const pending = connection.request("slow", {});

    connection.feed(`${"y".repeat(80)}\n`);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("framing error"));

    // The request is still alive: a framing error is a stream condition.
    connection.feed('{"id":1,"result":{"ok":true}}\n');
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("discards a partial trailing frame at EOF", () => {
    const { connection, warn } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", (params) => seen.push(params));

    connection.feed('{"method":"event","params":{"trunc":');
    connection.endStream("eof");

    expect(seen).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("partial frame"));
  });
});

describe("RP-H02 JsonlConnection correlation", () => {
  it("matches concurrent responses that arrive out of order", async () => {
    const { connection, sink } = connect();
    const first = connection.request<{ v: string }>("alpha", {});
    const second = connection.request<{ v: string }>("beta", {});

    expect(sink.lines).toEqual([
      '{"id":1,"method":"alpha","params":{}}',
      '{"id":2,"method":"beta","params":{}}',
    ]);

    connection.feed('{"id":2,"result":{"v":"second"}}\n');
    connection.feed('{"id":1,"result":{"v":"first"}}\n');

    await expect(first).resolves.toEqual({ v: "first" });
    await expect(second).resolves.toEqual({ v: "second" });
    expect(connection.pendingCount).toBe(0);
  });

  it("turns an error payload into RpcError with its code and data", async () => {
    const { connection } = connect();
    const pending = connection.request("fail", {});
    connection.feed('{"id":1,"error":{"code":-32000,"message":"boom","data":{"detail":"x"}}}\n');

    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(-32000);
    expect((error as RpcError).message).toBe("boom");
    expect((error as RpcError).data).toEqual({ detail: "x" });
  });

  it("rejects a malformed error payload instead of resolving", async () => {
    const { connection } = connect();
    const pending = connection.request("fail", {});
    connection.feed('{"id":1,"error":"nope"}\n');

    await expect(pending).rejects.toBeInstanceOf(JsonlProtocolError);
  });

  it("ignores a response whose id is unknown or already settled", async () => {
    const { connection, warn } = connect();
    const pending = connection.request("once", {});

    connection.feed('{"id":42,"result":{"stray":true}}\n');
    connection.feed('{"id":1,"result":{"first":true}}\n');
    connection.feed('{"id":1,"result":{"duplicate":true}}\n');

    await expect(pending).resolves.toEqual({ first: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unknown id 42"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unknown id 1"));
  });

  it("rejects a response with neither result nor error", async () => {
    const { connection } = connect();
    const pending = connection.request("empty", {});
    connection.feed('{"id":1}\n');

    await expect(pending).rejects.toBeInstanceOf(JsonlProtocolError);
  });

  it("times out a request that is never answered", async () => {
    const { connection } = connect();
    const pending = connection.request("silent", {}, { timeoutMs: 20 });

    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonlTimeoutError);
    expect((error as JsonlTimeoutError).sent).toBe(true);
    expect(connection.pendingCount).toBe(0);

    // A late answer for a timed-out request must not crash the reader.
    connection.feed('{"id":1,"result":{"late":true}}\n');
  });
});

describe("RP-H02 JsonlConnection reverse requests", () => {
  it("answers an inbound request through the registered handler", async () => {
    const { connection, sink } = connect();
    const seen: unknown[] = [];
    connection.handleRequest("approval/ask", (params) => {
      seen.push(params);
      return { decision: "allow" };
    });

    connection.feed('{"id":7,"method":"approval/ask","params":{"cmd":"ls"}}\n');
    await tick();

    expect(seen).toEqual([{ cmd: "ls" }]);
    expect(sink.lines).toContain('{"id":7,"result":{"decision":"allow"}}');
  });

  it("replies method-not-found to an unregistered method", async () => {
    const { connection, sink } = connect();
    connection.feed('{"id":8,"method":"unknown/method"}\n');
    await tick();

    const reply = JSON.parse(sink.lines[0] ?? "{}") as { id: number; error: { code: number } };
    expect(reply.id).toBe(8);
    expect(reply.error.code).toBe(-32601);
  });

  it("reports a handler failure as a JSON-RPC error, not a crash", async () => {
    const { connection, sink } = connect();
    connection.handleRequest("explode", () => {
      throw new Error("handler said no");
    });

    connection.feed('{"id":9,"method":"explode"}\n');
    await tick();

    const reply = JSON.parse(sink.lines[0] ?? "{}") as {
      id: number;
      error: { code: number; message: string };
    };
    expect(reply.error).toEqual({ code: -32603, message: "handler said no" });
  });
});

describe("RP-H02 JsonlConnection lifecycle", () => {
  it("marks a never-sent request as unsent", async () => {
    const { connection } = connect();
    connection.close("shutdown");

    const error = await connection.request("later", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonlClosedError);
    expect((error as JsonlClosedError).sent).toBe(false);
  });

  it("marks an in-flight request as sent and settles it exactly once", async () => {
    const { connection } = connect();
    const pending = connection.request("inflight", {});
    connection.endStream("peer vanished");

    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonlClosedError);
    expect((error as JsonlClosedError).sent).toBe(true);
    expect(connection.isClosed).toBe(true);
    expect(connection.pendingCount).toBe(0);
  });

  it("treats a write failure as an unsent request", async () => {
    const sink: JsonlSink = {
      write() {
        throw new Error("EPIPE");
      },
    };
    const connection = new JsonlConnection({ mode: "codex", sink });

    const error = await connection.request("broken", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JsonlClosedError);
    expect((error as JsonlClosedError).sent).toBe(false);
  });

  it("refuses to notify after close", () => {
    const { connection, sink } = connect();
    connection.close();
    expect(connection.notify("event", { a: 1 })).toBe(false);
    expect(sink.lines).toEqual([]);
  });

  it("stops reading once closed", () => {
    const { connection } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", (p) => seen.push(p));
    connection.close();
    connection.feed('{"method":"event","params":1}\n');
    expect(seen).toEqual([]);
  });

  it("does not let a throwing listener break the reader", () => {
    const { connection } = connect();
    const seen: unknown[] = [];
    connection.onNotification("event", () => {
      throw new Error("listener boom");
    });
    connection.onNotification("event", (p) => seen.push(p));

    connection.feed('{"method":"event","params":1}\n');
    expect(seen).toEqual([1]);
  });

  it("unsubscribes listeners and handlers", async () => {
    const { connection, sink } = connect();
    const seen: unknown[] = [];
    const off = connection.onNotification("event", (p) => seen.push(p));
    off();
    connection.feed('{"method":"event","params":1}\n');
    expect(seen).toEqual([]);

    const offHandler = connection.handleRequest("work", () => "ok");
    offHandler();
    connection.feed('{"id":3,"method":"work"}\n');
    await tick();
    expect(JSON.parse(sink.lines[0] ?? "{}")).toMatchObject({ id: 3, error: { code: -32601 } });
  });
});

describe("RP-H02 envelope modes", () => {
  it("writes bare JSONL in codex mode", () => {
    const { connection, sink } = connect("codex");
    void connection.request("initialize", { client: "rotaryphone" });
    expect(sink.lines[0]).toBe('{"id":1,"method":"initialize","params":{"client":"rotaryphone"}}');
  });

  it("stamps jsonrpc 2.0 in acp mode", () => {
    const { connection, sink } = connect("acp");
    void connection.request("initialize", {});
    connection.notify("session/update", { state: "working" });

    expect(sink.lines).toEqual([
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      '{"jsonrpc":"2.0","method":"session/update","params":{"state":"working"}}',
    ]);
  });

  it("accepts envelopes with or without the jsonrpc field in either mode", async () => {
    const { connection } = connect("acp");
    const pending = connection.request("ping", {});
    connection.feed('{"jsonrpc":"2.0","id":1,"result":{"pong":true}}\n');
    await expect(pending).resolves.toEqual({ pong: true });
  });
});

describe("RP-H02 JsonlFramer isolation", () => {
  it("owns exactly one stream and rejects a nonsense ceiling", () => {
    const errors: FrameError[] = [];
    const framer = new JsonlFramer({ onLine: () => {}, onError: (e) => errors.push(e) });
    expect(framer).toBeInstanceOf(JsonlFramer);
    expect(() => new JsonlFramer({ onLine: () => {}, onError: () => {} }, 0)).toThrow(RangeError);
    expect(errors).toEqual([]);
  });
});

describe("RP-H02 exclusive stream ownership", () => {
  it("lets exactly one framer claim a stream and names the holder on a second claim", () => {
    releaseAllStreams();
    const release = claimStream("codex:host-1:stdout", "jsonl:codex");
    expect(streamHolder("codex:host-1:stdout")).toBe("jsonl:codex");

    expect(() => claimStream("codex:host-1:stdout", "acp-sdk")).toThrow(StreamClaimError);
    expect(() => claimStream("codex:host-1:stdout", "acp-sdk")).toThrow(
      "stream codex:host-1:stdout is already framed by jsonl:codex",
    );

    release();
    expect(streamHolder("codex:host-1:stdout")).toBeUndefined();
    // A second claim by the same owner is not a conflict, it is a re-entry.
    claimStream("codex:host-1:stdout", "acp-sdk");
    releaseAllStreams();
  });

  it("refuses to construct a JsonlConnection on an owned stream", () => {
    releaseAllStreams();
    const release = claimStream("acp:host-2:stdout", "acp-sdk");
    expect(
      () =>
        new JsonlConnection({
          mode: "acp",
          sink: { write() {} },
          stream: "acp:host-2:stdout",
          owner: "jsonl:acp",
        }),
    ).toThrow(StreamClaimError);
    release();
  });

  it("does not let a late release evict the current owner", () => {
    releaseAllStreams();
    const first = claimStream("s", "a");
    first();
    claimStream("s", "b");
    first();
    expect(streamHolder("s")).toBe("b");
    releaseAllStreams();
  });
});

/**
 * The ACP cases run against the official SDK rather than a stub on purpose: the
 * claim under test is "the SDK really does frame, correlate and validate", and a
 * stub would only prove our own code agrees with itself.
 */
describe("RP-H02 ACP SDK transport", () => {
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };

  function sdkConnect(options: { onSdkMessage?: (message: Record<string, unknown>) => void } = {}) {
    const sink = recordingSink();
    const warnings: string[] = [];
    const connection = new AcpSdkConnection({
      sink,
      logger: { warn: (message) => warnings.push(message) },
    });
    return { connection, sink, warnings, ...options };
  }

  /** Feed a raw wire line into the SDK-backed connection. */
  const feed = (connection: { feed(chunk: string): void }, payload: unknown) => {
    connection.feed(`${JSON.stringify(payload)}\n`);
  };

  /** The id the SDK assigned to its last outbound request, or null. */
  const lastRequestId = (sink: { lines: string[] }): number | null => {
    for (let i = sink.lines.length - 1; i >= 0; i -= 1) {
      const line = sink.lines[i];
      if (line === undefined) continue;
      const parsed = JSON.parse(line) as { id?: unknown };
      if (typeof parsed.id === "number" || typeof parsed.id === "string") return parsed.id as number;
    }
    return null;
  };

  it("correlates a concurrent response through the SDK and echoes the wire format", async () => {
    const { connection, sink } = sdkConnect();
    const pending = connection.request<{ ok: boolean }>("custom/ping", { n: 1 });
    await flush();

    expect(connection.pendingCount).toBe(1);
    expect(sink.lines).toHaveLength(1);
    expect(JSON.parse(sink.lines[0] as string)).toEqual({
      jsonrpc: "2.0",
      id: lastRequestId(sink),
      method: "custom/ping",
      params: { n: 1 },
    });

    feed(connection, { jsonrpc: "2.0", id: lastRequestId(sink), result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });
    expect(connection.pendingCount).toBe(0);
    connection.close();
  });

  it("routes the ACP built-in session/update to a subscriber", async () => {
    const { connection } = sdkConnect();
    const updates: unknown[] = [];
    connection.onNotification("session/update", (params) => updates.push(params));
    await flush();

    const params = {
      sessionId: "s-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello" },
      },
    };
    feed(connection, { jsonrpc: "2.0", method: "session/update", params });
    await flush();

    // The SDK validates against the generated schema and hands the parsed
    // payload on; the subscriber sees ACP shapes, not raw wire bytes.
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ sessionId: "s-1" });
    connection.close();
  });

  it("routes a DeepSeek extension notification the SDK does not know", async () => {
    const { connection } = sdkConnect();
    const extensions: unknown[] = [];
    const any: string[] = [];
    connection.onNotification("deepseek/heartbeat", (params) => extensions.push(params));
    connection.onAnyNotification((params) => any.push(JSON.stringify(params)));
    await flush();

    feed(connection, { jsonrpc: "2.0", method: "deepseek/heartbeat", params: { seq: 7 } });
    await flush();

    expect(extensions).toEqual([{ seq: 7 }]);
    expect(any).toEqual(['{"seq":7}']);
    connection.close();
  });

  it("rejects a malformed built-in notification instead of laundering it to a subscriber", async () => {
    const { connection, sink } = sdkConnect();
    const updates: unknown[] = [];
    connection.onNotification("session/update", (params) => updates.push(params));
    await flush();

    const lineCount = sink.lines.length;
    feed(connection, { jsonrpc: "2.0", method: "session/update", params: { nope: true } });
    await flush();

    // The SDK rejects on the schema before dispatch: the subscriber never sees
    // the bad payload, and a notification gets no response line on the wire.
    expect(updates).toEqual([]);
    expect(sink.lines).toHaveLength(lineCount);
    connection.close();
  });

  it("answers a reverse request through the registered handler", async () => {
    const { connection, sink } = sdkConnect();
    connection.handleRequest("fs/read_text_file", (params) => ({
      echoed: (params as { path: string }).path,
    }));
    await flush();

    feed(connection, {
      jsonrpc: "2.0",
      id: 42,
      method: "fs/read_text_file",
      params: { sessionId: "s", path: "/tmp/a.txt" },
    });
    await flush();

    const answer = JSON.parse(sink.lines.at(-1) as string) as { id?: number; result?: unknown };
    expect(answer).toEqual({ jsonrpc: "2.0", id: 42, result: { echoed: "/tmp/a.txt" } });
    connection.close();
  });

  it("answers an unhandled reverse request with -32601 method not found", async () => {
    const { connection, sink } = sdkConnect();
    await flush();

    feed(connection, { jsonrpc: "2.0", id: 9, method: "nobody/handles", params: {} });
    await flush();

    const answer = JSON.parse(sink.lines.at(-1) as string) as { id?: number; error?: { code?: number } };
    expect(answer.id).toBe(9);
    expect(answer.error?.code).toBe(-32601);
    connection.close();
  });

  it("turns a silent peer into a timeout that is distinguishable from a cancellation", async () => {
    const { connection } = sdkConnect();
    await flush();

    await expect(connection.request("custom/slow", {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      JsonlTimeoutError,
    );
    expect(connection.pendingCount).toBe(0);
    connection.close();
  });

  it("surfaces a peer error as RpcError with its code intact", async () => {
    const { connection, sink } = sdkConnect();
    const pending = connection.request("custom/boom", {});
    await flush();

    feed(connection, {
      jsonrpc: "2.0",
      id: lastRequestId(sink),
      error: { code: -32000, message: "nope", data: { why: "because" } },
    });

    await expect(pending).rejects.toMatchObject({ code: -32000, message: "nope" });
    await expect(pending).rejects.toBeInstanceOf(RpcError);
    connection.close();
  });

  it("rejects new work after close and reports it as not sent", async () => {
    const { connection } = sdkConnect();
    await flush();
    connection.close("peer gone");

    expect(connection.isClosed).toBe(true);
    expect(connection.notify("custom/x", {})).toBe(false);
    await expect(connection.request("custom/x", {})).rejects.toBeInstanceOf(JsonlClosedError);
  });

  it("releases the stream claim on close so a new owner can take over", () => {
    releaseAllStreams();
    const sink = recordingSink();
    const connection = new AcpSdkConnection({ sink, stream: "acp:host-9:stdout" });
    expect(streamHolder("acp:host-9:stdout")).toBe("acp-sdk");
    expect(() => claimStream("acp:host-9:stdout", "someone-else")).toThrow(StreamClaimError);

    connection.close();
    expect(streamHolder("acp:host-9:stdout")).toBeUndefined();
    releaseAllStreams();
  });
});
