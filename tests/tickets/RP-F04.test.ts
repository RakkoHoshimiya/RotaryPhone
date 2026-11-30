import { beforeAll, describe, expect, it } from "vitest";
import { createHmac, generateKeyPairSync, randomUUID, sign as signPayload } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApi } from "@rotaryphone/api";
import {
  identityPlugin,
  requirePrincipal,
} from "@rotaryphone/api/auth/identity-plugin";
import {
  requireKind,
  resolvePrincipal,
  verifyHumanToken,
  type HumanVerifierConfig,
  type IdentityConfig,
  type Principal,
} from "@rotaryphone/api/auth/principal";

/**
 * Real signatures, throwaway keys. An auth ticket tested against a mocked
 * verifier proves the mock works; these cases make the actual crypto fail, which
 * is the only way to know expired and forged tokens are really rejected.
 */
const ISSUER = "https://idp.example.test/";
const AUDIENCE = "rotaryphone-api";
const SERVICE_SECRET = "s3cret-coordinator";

interface Fixture {
  config: IdentityConfig;
  rs256: { privateKey: string; publicKey: string };
  es256: { privateKey: string; publicKey: string };
  hmacSecret: string;
  now: Date;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

interface TokenOptions {
  alg?: "RS256" | "ES256" | "HS256";
  kid?: string;
  claims?: Record<string, unknown>;
  /** Sign with the wrong key but claim the right `kid`. */
  keyOverride?: string;
}

function mintToken(fixture: Fixture, options: TokenOptions = {}): string {
  const alg = options.alg ?? "RS256";
  const kid = options.kid ?? "test-key";
  const header = b64url(JSON.stringify({ alg, typ: "JWT", kid }));
  const claims = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "user-1",
    exp: Math.floor(fixture.now.getTime() / 1000) + 600,
    ...options.claims,
  };
  const payload = b64url(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;

  let signature: Buffer;
  if (alg === "HS256") {
    signature = createHmac("sha256", options.keyOverride ?? fixture.hmacSecret)
      .update(signingInput)
      .digest();
  } else if (alg === "ES256") {
    signature = signPayload("sha256", Buffer.from(signingInput), {
      key: options.keyOverride ?? fixture.es256.privateKey,
      dsaEncoding: "ieee-p1363",
    });
  } else {
    signature = signPayload("RSA-SHA256", Buffer.from(signingInput), {
      key: options.keyOverride ?? fixture.rs256.privateKey,
    });
  }
  return `${signingInput}.${b64url(signature)}`;
}

/** A request-shaped object; resolvePrincipal only reads headers. */
function request(authorization?: string) {
  return {
    headers: authorization === undefined ? {} : { authorization },
  } as never;
}

function expectUnauthenticated(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    const candidate = error as Error & { code?: string; status?: number };
    expect(candidate.code).toBe("UNAUTHENTICATED");
    expect(candidate.status).toBe(401);
    return candidate;
  }
  throw new Error("expected the call to be rejected");
}

let fixture: Fixture;

beforeAll(() => {
  const rsa = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const ec = generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const hmacSecret = "hmac-secret-for-tests";

  fixture = {
    rs256: rsa,
    es256: ec,
    hmacSecret,
    now: new Date("2026-11-30T12:00:00Z"),
    config: {
      humans: {
        issuer: ISSUER,
        audience: AUDIENCE,
        keys: {
          "test-key": { alg: "RS256", key: rsa.publicKey },
          "ec-key": { alg: "ES256", key: ec.publicKey },
          "hmac-key": { alg: "HS256", key: hmacSecret },
        },
      },
      services: {
        "coordinator-1": { kind: "coordinator", secret: SERVICE_SECRET },
        "runner-7": { kind: "runner", secret: "runner-secret" },
      },
      now: () => fixture.now,
    },
  };
});

describe("RP-F04 human identity", () => {
  it("accepts a correctly signed token and returns the human principal", () => {
    const token = mintToken(fixture);
    const principal = resolvePrincipal(request(`Bearer ${token}`), fixture.config);
    expect(principal).toEqual({ kind: "human", id: "user-1" });
  });

  it("accepts ES256 and HS256 tokens registered for their algorithm", () => {
    expect(resolvePrincipal(request(`Bearer ${mintToken(fixture, { alg: "ES256", kid: "ec-key" })}`), fixture.config))
      .toEqual({ kind: "human", id: "user-1" });
    expect(resolvePrincipal(request(`Bearer ${mintToken(fixture, { alg: "HS256", kid: "hmac-key" })}`), fixture.config))
      .toEqual({ kind: "human", id: "user-1" });
  });

  it("rejects an expired token with 401", () => {
    const token = mintToken(fixture, {
      claims: { exp: Math.floor(fixture.now.getTime() / 1000) - 60 },
    });
    expect(expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config)).message)
      .toMatch(/过期/);
  });

  it("rejects a token that is not valid yet", () => {
    const token = mintToken(fixture, {
      claims: { nbf: Math.floor(fixture.now.getTime() / 1000) + 300 },
    });
    expect(expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config)).message)
      .toMatch(/尚未生效/);
  });

  it("rejects a forged signature even with a valid header", () => {
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const token = mintToken(fixture, { keyOverride: other.privateKey });
    expect(expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config)).message)
      .toMatch(/签名无效/);
  });

  it("rejects a token whose payload was edited after signing", () => {
    const [header, , signature] = mintToken(fixture).split(".");
    const forgedPayload = b64url(
      JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: "admin", exp: 9_999_999_999 }),
    );
    const token = `${header}.${forgedPayload}.${signature}`;
    expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config));
  });

  it("rejects an unsigned token", () => {
    const header = b64url(JSON.stringify({ alg: "none", kid: "test-key" }));
    const payload = b64url(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: "user-1", exp: 9_999_999_999 }));
    expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${header}.${payload}.`), fixture.config));
  });

  it("rejects algorithm downgrade: an HS256 token cannot borrow an RS256 key id", () => {
    const token = mintToken(fixture, {
      alg: "HS256",
      kid: "test-key",
      keyOverride: fixture.rs256.publicKey,
    });
    expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config));
  });

  it("rejects a token from another issuer or audience", () => {
    expectUnauthenticated(() =>
      resolvePrincipal(request(`Bearer ${mintToken(fixture, { claims: { iss: "https://evil.test/" } })}`), fixture.config),
    );
    expectUnauthenticated(() =>
      resolvePrincipal(request(`Bearer ${mintToken(fixture, { claims: { aud: "another-api" } })}`), fixture.config),
    );
  });

  it("accepts an audience array that contains this API", () => {
    const token = mintToken(fixture, { claims: { aud: ["other-api", AUDIENCE] } });
    expect(resolvePrincipal(request(`Bearer ${token}`), fixture.config).id).toBe("user-1");
  });

  it("rejects an unknown key id instead of trying every key", () => {
    const token = mintToken(fixture, { kid: "unknown-key" });
    expect(expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config)).message)
      .toMatch(/密钥/);
  });

  it("rejects a token with no subject", () => {
    const token = mintToken(fixture, { claims: { sub: undefined } });
    expectUnauthenticated(() => resolvePrincipal(request(`Bearer ${token}`), fixture.config));
  });

  it("rejects malformed credentials", () => {
    expectUnauthenticated(() => resolvePrincipal(request("Bearer not-a-jwt"), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request("Bearer a.b"), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request("Bearer ****.****.****"), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request("Basic dXNlcjpwYXNz"), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request("Bearer "), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request(), fixture.config));
  });

  it("verifies directly with an explicit clock", () => {
    const config: HumanVerifierConfig = fixture.config.humans;
    const claims = verifyHumanToken(mintToken(fixture), config, fixture.now);
    expect(claims.sub).toBe("user-1");
    expect(() => verifyHumanToken(mintToken(fixture), config, new Date("2026-11-30T13:00:00Z")))
      .toThrow(/过期/);
  });
});

describe("RP-F04 service identity", () => {
  it("resolves a service credential to its configured kind", () => {
    const principal = resolvePrincipal(
      request(`Service coordinator-1.${SERVICE_SECRET}`),
      fixture.config,
    );
    expect(principal).toEqual({ kind: "coordinator", id: "coordinator-1" });
  });

  it("rejects a wrong service secret", () => {
    expectUnauthenticated(() =>
      resolvePrincipal(request("Service coordinator-1.wrong-secret"), fixture.config),
    );
  });

  it("rejects an unknown or disabled service", () => {
    expectUnauthenticated(() =>
      resolvePrincipal(request("Service retired-service.whatever"), fixture.config),
    );
  });

  it("rejects a malformed service token", () => {
    expectUnauthenticated(() => resolvePrincipal(request("Service coordinator-1"), fixture.config));
    expectUnauthenticated(() => resolvePrincipal(request("Service .secret"), fixture.config));
  });

  it("does not accept a human token as a service credential and vice versa", () => {
    const humanToken = mintToken(fixture);
    expectUnauthenticated(() =>
      resolvePrincipal(request(`Service user-1.${humanToken}`), fixture.config),
    );
    expectUnauthenticated(() =>
      resolvePrincipal(request(`Bearer coordinator-1.${SERVICE_SECRET}`), fixture.config),
    );
  });
});

describe("RP-F04 identity kinds", () => {
  it("lets a coordinator through a coordinator-only call", () => {
    const principal: Principal = { kind: "coordinator", id: "coordinator-1" };
    expect(requireKind(principal, ["coordinator", "runner"])).toEqual(principal);
  });

  it("refuses a human identity on a service-only call with 403, not 401", () => {
    const human: Principal = { kind: "human", id: "user-1" };
    try {
      requireKind(human, ["coordinator", "runner"]);
      throw new Error("expected rejection");
    } catch (error) {
      const candidate = error as Error & { code?: string; status?: number };
      expect(candidate.code).toBe("FORBIDDEN");
      expect(candidate.status).toBe(403);
    }
  });

  it("refuses a runner identity on a human-only call", () => {
    expect(() => requireKind({ kind: "runner", id: "runner-7" }, ["human"])).toThrowError(
      /无权/,
    );
  });
});

describe("RP-F04 identity plugin", () => {
  function appWith(config: IdentityConfig, publicPaths?: string[]): FastifyInstance {
    return buildApi({
      plugins: [
        identityPlugin(publicPaths === undefined ? { config } : { config, publicPaths }),
      ],
    });
  }

  it("attaches the principal and lets the route read it", async () => {
    const app = appWith(fixture.config);
    app.get("/whoami", async (request) => requirePrincipal(request));
    const token = mintToken(fixture);

    const response = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ kind: "human", id: "user-1" });
    await app.close();
  });

  it("answers 401 with the standard error envelope when the credential is missing", async () => {
    const app = appWith(fixture.config);
    app.get("/whoami", async (request) => requirePrincipal(request));

    const response = await app.inject({ method: "GET", url: "/whoami" });
    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body.code).toBe("UNAUTHENTICATED");
    expect(body.requestId).toBeTruthy();
    await app.close();
  });

  it("answers 401 for an expired token on a real route", async () => {
    const app = appWith(fixture.config);
    app.get("/whoami", async (request) => requirePrincipal(request));
    const expired = mintToken(fixture, {
      claims: { exp: Math.floor(fixture.now.getTime() / 1000) - 60 },
    });

    const response = await app.inject({
      method: "GET",
      url: "/whoami",
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe("UNAUTHENTICATED");
    await app.close();
  });

  it("leaves public paths unauthenticated and keeps liveness working", async () => {
    const app = appWith(fixture.config);
    const live = await app.inject({ method: "GET", url: "/health/live" });
    expect(live.statusCode).toBe(200);
    await app.close();
  });

  it("honours a custom public path list", async () => {
    const app = appWith(fixture.config, ["/open"]);
    app.get("/open", async () => ({ ok: true }));
    app.get("/closed", async (request) => requirePrincipal(request));

    expect((await app.inject({ method: "GET", url: "/open" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/closed" })).statusCode).toBe(401);
    // /health/live is no longer public once the list is replaced.
    expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(401);
    await app.close();
  });

  it("rejects a service credential on a human-only route with 403", async () => {
    const app = appWith(fixture.config);
    app.get("/human-only", async (request) => {
      const principal = requireKind(requirePrincipal(request), ["human"]);
      return principal;
    });

    const asService = await app.inject({
      method: "GET",
      url: "/human-only",
      headers: { authorization: `Service coordinator-1.${SERVICE_SECRET}` },
    });
    expect(asService.statusCode).toBe(403);
    expect(asService.json().code).toBe("FORBIDDEN");

    const asHuman = await app.inject({
      method: "GET",
      url: "/human-only",
      headers: { authorization: `Bearer ${mintToken(fixture)}` },
    });
    expect(asHuman.statusCode).toBe(200);
    await app.close();
  });

  it("never lets a request reach a route only because the header was shaped right", async () => {
    const app = appWith(fixture.config);
    app.post("/runs", async (request) => requireKind(requirePrincipal(request), ["runner"]));

    const forged = await app.inject({
      method: "POST",
      url: "/runs",
      headers: { authorization: `Service runner-7.${randomUUID()}` },
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().code).toBe("UNAUTHENTICATED");
    await app.close();
  });
});
