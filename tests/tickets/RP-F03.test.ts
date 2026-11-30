import { describe, expect, it } from "vitest";
import { buildApi } from "@rotaryphone/api";
import { apiError } from "@rotaryphone/api/http/errors";
import type { FastifyPluginAsync } from "fastify";

const PINNED = "req-fixed-001";

/** A plugin that exercises every route shape this ticket promises. */
const probePlugin: FastifyPluginAsync = async (app) => {
  app.get("/probe/ok", async () => ({ ok: true }));

  app.get("/probe/forbidden", async () => {
    throw apiError.forbidden();
  });

  app.get("/probe/boom", async () => {
    throw new Error("database password is hunter2");
  });

  app.post(
    "/probe/schema",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string" } },
        },
      },
    },
    async (request) => ({ got: (request.body as { name: string }).name }),
  );
};

function api() {
  return buildApi({ plugins: [probePlugin], services: { newRequestId: () => PINNED } });
}

describe("RP-F03 Fastify 应用和错误响应", () => {
  it("answers the liveness probe with 200", async () => {
    const app = api();
    const res = await app.inject({ method: "GET", url: "/health/live" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("loads the injected plugin", async () => {
    const app = api();
    const res = await app.inject({ method: "GET", url: "/probe/ok" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });

  it("returns the {code,message,requestId} envelope for an unknown route", async () => {
    const app = api();
    const res = await app.inject({ method: "GET", url: "/no/such/route" });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(["code", "message", "requestId"]);
    expect(body.code).toBe("NOT_FOUND");
    expect(body.requestId).toBe(PINNED);
    await app.close();
  });

  it("maps a typed ApiError to its protocol status", async () => {
    const app = api();
    const res = await app.inject({ method: "GET", url: "/probe/forbidden" });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("FORBIDDEN");
    await app.close();
  });

  it("maps a schema violation to 422 without leaking internals", async () => {
    const app = api();
    const res = await app.inject({
      method: "POST",
      url: "/probe/schema",
      payload: { wrong: 1 },
    });
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.requestId).toBe(PINNED);
    await app.close();
  });

  it("accepts a request that satisfies the schema", async () => {
    const app = api();
    const res = await app.inject({
      method: "POST",
      url: "/probe/schema",
      payload: { name: "feature-042" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ got: "feature-042" });
    await app.close();
  });

  it("never puts a stack trace or internal message in the HTTP body", async () => {
    const app = api();
    const res = await app.inject({ method: "GET", url: "/probe/boom" });
    expect(res.statusCode).toBe(500);
    const raw = res.body;
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("at ");
    expect(raw).not.toContain(".ts:");
    expect(res.json()).toEqual({
      code: "INTERNAL",
      message: "服务内部错误",
      requestId: PINNED,
    });
    await app.close();
  });

  it("echoes an inbound request id instead of minting one", async () => {
    const app = buildApi({ plugins: [probePlugin] });
    const res = await app.inject({
      method: "GET",
      url: "/probe/forbidden",
      headers: { "x-request-id": "inbound-abc" },
    });
    expect(res.json().requestId).toBe("inbound-abc");
    await app.close();
  });
});
