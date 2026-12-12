import { describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  createHttpClient,
  isApiRequestError,
  isRetryableError,
  toDisplayMessage,
  type FetchLike,
} from "@rotaryphone/web/http";

const PROJECT = "prj_01HQ8";
const PROJECT_PATH = `${DEFAULT_BASE_PREFIX}/projects/${PROJECT}`;

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch stub that records calls and replays scripted responses. */
function stubFetch(
  responder: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return responder(url, init);
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function errorResponse(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(
    { code, message: `server said ${code}`, requestId: "req-from-body", ...extra },
    status,
    headers,
  );
}

function headersOf(call: Call): Record<string, string> {
  return (call.init.headers ?? {}) as Record<string, string>;
}

describe("RP-U02 request shape", () => {
  it("builds the project path from the configured prefix", async () => {
    const stub = stubFetch(() => jsonResponse({ id: PROJECT }));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.projectRequest(PROJECT, "/work-orders");

    expect(stub.calls[0]?.url).toBe(`${PROJECT_PATH}/work-orders`);
    expect(stub.calls[0]?.init.method).toBe("GET");
  });

  it("sends a top-level path without a project segment", async () => {
    // 项目列表、建项目、实例目录这些发生在「选定项目之前」，路径里没有
    // `/projects/{id}`。此前它们各自手写裸 `fetch`，代价是**没有超时、没有
    // 取消、没有统一的错误分类** —— 断了网就是一个裸 TypeError。
    const stub = stubFetch(() => jsonResponse({ items: [] }));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.topLevelRequest("/projects");
    expect(stub.calls[0]?.url).toBe(`${DEFAULT_BASE_PREFIX}/projects`);

    await client.topLevelRequest("/harness/instances", { query: { kind: "codex" } });
    expect(stub.calls[1]?.url).toBe(`${DEFAULT_BASE_PREFIX}/harness/instances?kind=codex`);
  });

  it("classifies a top-level failure the same way as a project one", async () => {
    // 走同一个 client 之后，项目外请求也能拿到 ApiRequestError 的分类与文案，
    // 而不是各页面自己猜「这个 TypeError 算哪种失败」。
    const stub = stubFetch(() => errorResponse(503, "HARNESS_UNAVAILABLE"));
    const client = createHttpClient({ fetch: stub.fetch });

    const result = await client.tryTopLevelRequest("/harness/instances");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.kind).toBe("unavailable");
    expect(result.error.retryable).toBe(true);
  });

  it("accepts a different prefix from configuration and nothing else", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch, basePrefix: "/internal/api/v2/" });

    await client.projectRequest(PROJECT, "/runs");

    expect(client.basePrefix).toBe("/internal/api/v2");
    expect(stub.calls[0]?.url).toBe(`/internal/api/v2/projects/${PROJECT}/runs`);
  });

  it("refuses a cross-origin or malformed base prefix", () => {
    for (const prefix of ["", "  ", "api/v1", "//evil.example/api", "https://evil.example/api", "/api?x=1", "/api#f"]) {
      expect(() => createHttpClient({ basePrefix: prefix })).toThrow(TypeError);
    }
  });

  it("refuses a path that escapes the project or another origin", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    for (const path of [
      "work-orders",
      "//evil.example/steal",
      "https://evil.example/steal",
      "/../projects/other",
      "/runs/../..",
      "/runs?direct=1",
      "/runs#frag",
    ]) {
      await expect(client.projectRequest(PROJECT, path)).rejects.toBeInstanceOf(TypeError);
    }
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses an empty project id", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });
    await expect(client.projectRequest("", "/work-orders")).rejects.toBeInstanceOf(TypeError);
    await expect(client.projectRequest("   ", "/work-orders")).rejects.toBeInstanceOf(TypeError);
    expect(stub.calls).toHaveLength(0);
  });

  it("encodes the project id and query values", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.projectRequest("prj/with space", "/work-orders", {
      query: { state: "ready", cursor: 42, archived: false, skip: undefined, none: null, tag: ["a", "b"] },
    });

    const url = stub.calls[0]?.url ?? "";
    expect(url).toBe(
      `${DEFAULT_BASE_PREFIX}/projects/prj%2Fwith%20space/work-orders?state=ready&cursor=42&archived=false&tag=a&tag=b`,
    );
  });

  it("does not append a query separator when nothing survives", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.projectRequest(PROJECT, "/runs", { query: { a: undefined, b: null } });

    expect(stub.calls[0]?.url).toBe(`${PROJECT_PATH}/runs`);
  });

  it("sends JSON bodies with a content type and keeps GET bodiless", async () => {
    const stub = stubFetch(() => jsonResponse({ ok: true }));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.projectRequest(PROJECT, "/work-orders", { body: { title: "修复登录" } });
    const post = stub.calls[0];
    expect(post?.init.method).toBe("POST");
    expect(post?.init.body).toBe(JSON.stringify({ title: "修复登录" }));
    expect(headersOf(post as Call)["content-type"]).toBe("application/json");

    await client.projectRequest(PROJECT, "/work-orders");
    expect(headersOf(stub.calls[1] as Call)["content-type"]).toBeUndefined();
    expect(stub.calls[1]?.init.body).toBeUndefined();
  });

  it("sends same-origin credentials only", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });
    await client.projectRequest(PROJECT, "/runs");
    expect(stub.calls[0]?.init.credentials).toBe("same-origin");
  });

  it("returns the parsed payload", async () => {
    const stub = stubFetch(() => jsonResponse({ items: [{ id: "wo_1" }], total: 1 }));
    const client = createHttpClient({ fetch: stub.fetch });

    const payload = await client.projectRequest<{ items: Array<{ id: string }>; total: number }>(
      PROJECT,
      "/work-orders",
    );
    expect(payload).toEqual({ items: [{ id: "wo_1" }], total: 1 });
  });

  it("returns undefined for an empty successful body", async () => {
    const stub = stubFetch(() => new Response(null, { status: 204 }));
    const client = createHttpClient({ fetch: stub.fetch });
    await expect(client.projectRequest(PROJECT, "/runs/1", { method: "DELETE" })).resolves.toBeUndefined();
  });
});

describe("RP-U02 idempotency", () => {
  it("forwards the caller's key verbatim", async () => {
    const stub = stubFetch(() => jsonResponse({ id: "cmd_1" }));
    const client = createHttpClient({ fetch: stub.fetch });
    const key = "018f3c2e-7b1a-7c3e-9f2a-0b6f2c1d4e5f";

    await client.projectRequest(PROJECT, "/work-orders", { body: { title: "t" }, idempotencyKey: key });
    expect(headersOf(stub.calls[0] as Call)["idempotency-key"]).toBe(key);

    // A replay of the same command reuses the same key: the server keys its
    // receipt on the principal + resource, so a fresh key would double-apply.
    await client.projectRequest(PROJECT, "/work-orders", { body: { title: "t" }, idempotencyKey: key });
    expect(headersOf(stub.calls[1] as Call)["idempotency-key"]).toBe(key);
  });

  it("keeps keys distinct across different commands", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    await client.projectRequest(PROJECT, "/work-orders", { body: {}, idempotencyKey: "k1" });
    await client.projectRequest(PROJECT, "/work-orders", { body: {}, idempotencyKey: "k2" });

    expect(headersOf(stub.calls[0] as Call)["idempotency-key"]).toBe("k1");
    expect(headersOf(stub.calls[1] as Call)["idempotency-key"]).toBe("k2");
  });

  it("rejects a key on a GET, where there is nothing to deduplicate", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    await expect(client.projectRequest(PROJECT, "/work-orders", { idempotencyKey: "k1" })).rejects.toBeInstanceOf(
      TypeError,
    );
    expect(stub.calls).toHaveLength(0);
  });

  it("rejects a blank key instead of sending an empty header", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });

    await expect(
      client.projectRequest(PROJECT, "/work-orders", { body: {}, idempotencyKey: "  " }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(stub.calls).toHaveLength(0);
  });
});

describe("RP-U02 error mapping", () => {
  it("maps 401 to unauthenticated and reports it once", async () => {
    const onUnauthenticated = vi.fn();
    const stub = stubFetch(() => errorResponse(401, "UNAUTHENTICATED"));
    const client = createHttpClient({ fetch: stub.fetch, onUnauthenticated });

    const error = await client.projectRequest(PROJECT, "/work-orders").catch((e: unknown) => e);

    expect(isApiRequestError(error)).toBe(true);
    expect((error as ApiRequestError).status).toBe(401);
    expect((error as ApiRequestError).code).toBe("UNAUTHENTICATED");
    expect((error as ApiRequestError).kind).toBe("unauthenticated");
    expect((error as ApiRequestError).retryable).toBe(false);
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it("keeps 403, 404, 409 and 422 apart", async () => {
    const cases: Array<[number, string, string, string]> = [
      [403, "FORBIDDEN", "forbidden", "你没有执行该操作的权限。"],
      [404, "NOT_FOUND", "not-found", "目标不存在，或你没有访问权限。"],
      [409, "STALE_VERSION", "conflict", "数据已被他人修改，请刷新后重试。"],
      // A validation failure is the one family whose server prose is kept: it names
      // the offending field, which a static sentence cannot.
      [422, "VALIDATION_FAILED", "invalid", "server said VALIDATION_FAILED"],
    ];

    for (const [status, code, kind, message] of cases) {
      const stub = stubFetch(() => errorResponse(status, code, { message: "server said " + code }));
      const client = createHttpClient({ fetch: stub.fetch });
      const error = (await client.projectRequest(PROJECT, "/work-orders").catch((e: unknown) => e)) as ApiRequestError;

      expect(error.status).toBe(status);
      expect(error.code).toBe(code);
      expect(error.kind).toBe(kind);
      expect(toDisplayMessage(error)).toBe(message);
    }
  });

  it("tells the 409 family apart by code, not just status", async () => {
    const expected: Array<[string, string, boolean]> = [
      ["STALE_VERSION", "数据已被他人修改，请刷新后重试。", true],
      ["DEPENDENCY_NOT_READY", "前置条件尚未完成。", false],
      ["IDEMPOTENCY_MISMATCH", "该操作已被提交过，且内容不同。", false],
      ["RUN_LEASE_EXPIRED", "执行租约已过期，请重新开始。", false],
      ["CONFLICT", "与当前状态冲突，操作未生效。", false],
    ];

    for (const [code, message, retryable] of expected) {
      const stub = stubFetch(() => errorResponse(409, code));
      const client = createHttpClient({ fetch: stub.fetch });
      const error = (await client.projectRequest(PROJECT, "/commands").catch((e: unknown) => e)) as ApiRequestError;

      expect(error.code).toBe(code);
      expect(error.retryable).toBe(retryable);
      expect(toDisplayMessage(error)).toBe(message);
    }
  });

  it("maps 503 to a retryable unavailability", async () => {
    const stub = stubFetch(() => errorResponse(503, "HARNESS_UNAVAILABLE"));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;

    expect(error.kind).toBe("unavailable");
    expect(error.retryable).toBe(true);
    expect(isRetryableError(error)).toBe(true);
  });

  it("never surfaces a server stack trace", async () => {
    const stack = "Error: boom\n    at Pool.query (/srv/app/dist/db.js:42:13)";
    const stub = stubFetch(() =>
      jsonResponse(
        {
          code: "INTERNAL",
          message: stack,
          requestId: "req-500",
          details: { stack, sql: "select * from secrets" },
        },
        500,
      ),
    );
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;

    expect(error.message).not.toContain("at Pool.query");
    expect(error.message).not.toContain("select *");
    expect(error.details).toBeUndefined();
    expect(toDisplayMessage(error)).toBe("服务暂时不可用，请稍后重试。");
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain("/srv/app");
    // The request id survives: it is how an operator finds the real cause.
    expect(error.requestId).toBe("req-500");
  });

  it("does not leak a 5xx prose message either, even when it looks harmless", async () => {
    const stub = stubFetch(() => jsonResponse({ code: "INTERNAL", message: "pq: relation users missing" }, 500));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;
    expect(error.message).toBe("服务暂时不可用，请稍后重试。");
  });

  it("falls back to the status when the body has no usable code", async () => {
    const stub = stubFetch(() => jsonResponse({ message: "nope" }, 403));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;
    expect(error.code).toBe("FORBIDDEN");
    expect(error.kind).toBe("forbidden");
  });

  it("falls back to the status when the body is not JSON at all", async () => {
    const stub = stubFetch(() => new Response("<html>gateway</html>", { status: 404 }));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;
    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe("目标不存在，或你没有访问权限。");
  });

  it("takes the request id from the header when the body omits it", async () => {
    const stub = stubFetch(() => jsonResponse({ code: "CONFLICT" }, 409, { "x-request-id": "req-from-header" }));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;
    expect(error.requestId).toBe("req-from-header");
  });

  it("distinguishes a network failure from a server error", async () => {
    const stub = stubFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;

    expect(error.code).toBe("NETWORK");
    expect(error.status).toBe(0);
    expect(error.kind).toBe("network");
    expect(error.retryable).toBe(true);
    expect(toDisplayMessage(error)).toBe("网络连接失败，请检查网络后重试。");
  });

  it("reports a timeout as retryable and not as a network failure", async () => {
    const stub = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation timed out.", "TimeoutError"));
          });
        }),
    );
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs", { timeoutMs: 5 }).catch((e: unknown) => e)) as
      | ApiRequestError
      | Error;

    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).code).toBe("TIMEOUT");
    expect((error as ApiRequestError).kind).toBe("timeout");
    expect((error as ApiRequestError).retryable).toBe(true);
  });

  it("lets a caller cancellation stay a cancellation", async () => {
    const controller = new AbortController();
    const stub = stubFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const client = createHttpClient({ fetch: stub.fetch });

    const pending = client.projectRequest(PROJECT, "/runs", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toSatisfy((error: unknown) => !(error instanceof ApiRequestError));
  });

  it("reports a 200 with a broken body instead of pretending it parsed", async () => {
    const stub = stubFetch(() => new Response("{not json", { status: 200 }));
    const client = createHttpClient({ fetch: stub.fetch });
    const error = (await client.projectRequest(PROJECT, "/runs").catch((e: unknown) => e)) as ApiRequestError;
    expect(error.code).toBe("UNPARSEABLE_RESPONSE");
    expect(error.retryable).toBe(false);
  });
});

describe("RP-U02 credentials", () => {
  it("attaches the token at request time", async () => {
    let token: string | null = "token-1";
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch, getAccessToken: () => token });

    await client.projectRequest(PROJECT, "/runs");
    expect(headersOf(stub.calls[0] as Call).authorization).toBe("Bearer token-1");

    token = "token-2";
    await client.projectRequest(PROJECT, "/runs");
    expect(headersOf(stub.calls[1] as Call).authorization).toBe("Bearer token-2");
  });

  it("sends no authorization header when there is no token", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch, getAccessToken: () => null });
    await client.projectRequest(PROJECT, "/runs");
    expect(headersOf(stub.calls[0] as Call).authorization).toBeUndefined();
  });

  it("never writes a token to browser storage", async () => {
    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
      clear: () => storage.clear(),
      key: (i: number) => [...storage.keys()][i] ?? null,
      get length() {
        return storage.size;
      },
    };
    const setSpy = vi.spyOn(localStorageStub, "setItem");
    vi.stubGlobal("localStorage", localStorageStub);
    const sessionStorageStub = { ...localStorageStub, setItem: vi.fn() };
    vi.stubGlobal("sessionStorage", sessionStorageStub);

    try {
      const stub = stubFetch(() => jsonResponse({}));
      const client = createHttpClient({ fetch: stub.fetch, getAccessToken: () => "secret-token" });
      await client.projectRequest(PROJECT, "/runs");
      await client.projectRequest(PROJECT, "/runs").catch(() => undefined);

      expect(setSpy).not.toHaveBeenCalled();
      expect(sessionStorageStub.setItem).not.toHaveBeenCalled();
      expect(storage.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("RP-U02 result helpers", () => {
  it("returns a result object instead of throwing when asked to", async () => {
    const stub = stubFetch(() => errorResponse(404, "NOT_FOUND"));
    const client = createHttpClient({ fetch: stub.fetch });

    const result = await client.tryProjectRequest(PROJECT, "/work-orders/wo_1");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a failure");
    expect(result.error.kind).toBe("not-found");
    expect(result.status).toBe(404);
    expect(result.requestId).toBe("req-from-body");
  });

  it("reports the status of a success", async () => {
    const stub = stubFetch(() => jsonResponse({ id: "wo_1" }, 201, { "x-request-id": "req-201" }));
    const client = createHttpClient({ fetch: stub.fetch });

    const result = await client.tryProjectRequest<{ id: string }>(PROJECT, "/work-orders", { body: {} });
    expect(result).toMatchObject({ ok: true, data: { id: "wo_1" }, status: 201, requestId: "req-201" });
  });

  it("does not swallow a caller bug as a request failure", async () => {
    const stub = stubFetch(() => jsonResponse({}));
    const client = createHttpClient({ fetch: stub.fetch });
    await expect(client.tryProjectRequest(PROJECT, "bad-path")).rejects.toBeInstanceOf(TypeError);
  });

  it("describes an unknown thrown value without leaking it", () => {
    expect(toDisplayMessage(new Error("internal detail"))).toBe("发生了未预期的错误。");
    expect(isRetryableError(new Error("x"))).toBe(false);
  });
});
