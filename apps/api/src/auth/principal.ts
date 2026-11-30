import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { apiError } from "../http/errors.ts";

/**
 * Who is calling. Everything downstream — project membership, command receipts,
 * run ownership — keys off this triple, so it is resolved once, at the edge, and
 * never re-derived from client-supplied ids.
 *
 * - `human`: a person, proven by the OIDC proxy's signed claims.
 * - `coordinator` / `runner`: services, proven by their own credential path.
 */
export const PRINCIPAL_KINDS = ["human", "coordinator", "runner"] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export interface Principal {
  kind: PrincipalKind;
  /** Stable subject id: the OIDC `sub` for people, the service id for services. */
  id: string;
}

/** Which signature algorithm a configured human key may use. */
export const HUMAN_ALGS = ["RS256", "ES256", "HS256"] as const;
export type HumanAlg = (typeof HUMAN_ALGS)[number];

export interface HumanKeyConfig {
  alg: HumanAlg;
  /** PEM public key for RS256/ES256, shared secret for HS256. */
  key: string | KeyObject;
}

export interface HumanVerifierConfig {
  /** Expected `iss`; a token from any other issuer is rejected. */
  issuer: string;
  /** Expected `aud`; the deployment's own audience, not the IdP's. */
  audience: string;
  /** `kid` → key. A token naming an unknown key is rejected, never guessed. */
  keys: Record<string, HumanKeyConfig>;
  /** Clock skew tolerated on `exp`/`nbf`, in seconds. Default 30. */
  clockSkewSeconds?: number;
  /** Claim holding the person's stable id. Default `sub`. */
  subjectClaim?: string;
}

export interface ServiceCredentialConfig {
  kind: Exclude<PrincipalKind, "human">;
  /** Shared secret the service presents; compared in constant time. */
  secret: string;
}

export interface IdentityConfig {
  humans: HumanVerifierConfig;
  /** Service id → credential. A disabled service is simply absent from here. */
  services: Record<string, ServiceCredentialConfig>;
  /** Injectable clock so expiry tests do not sleep. */
  now?: () => Date;
}

export const AUTH_HEADER = "authorization";
/** Human tokens are `Bearer <jwt>`; service tokens are `Service <id>.<secret>`. */
export const SERVICE_SCHEME = "service";

interface ClaimSet {
  [claim: string]: unknown;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodeSegment(segment: string): Buffer {
  if (!BASE64URL.test(segment)) throw new Error("segment is not base64url");
  return Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(decodeSegment(segment).toString("utf8"));
  } catch {
    throw new Error("segment is not JSON");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify one compact JWS and return its claims.
 *
 * Deliberately narrow: only the three algorithms this deployment configures are
 * accepted, and `none` is rejected before any key lookup. `alg` from the header
 * must match the algorithm the configured key was registered for, so a token
 * cannot downgrade RS256 to HS256 by relabelling itself.
 */
export function verifyHumanToken(
  token: string,
  config: HumanVerifierConfig,
  now: Date,
): ClaimSet {
  const parts = token.split(".");
  if (parts.length !== 3) throw apiError.unauthenticated("身份凭据格式不正确");
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];

  // Decoding is the one place malformed input reaches Buffer/JSON directly, so a
  // failure here must still leave as a 401 rather than an unhandled 500.
  let header: unknown;
  let claims: unknown;
  try {
    header = decodeJsonSegment(rawHeader);
    claims = decodeJsonSegment(rawPayload);
  } catch {
    throw apiError.unauthenticated("身份凭据格式不正确");
  }
  if (!isRecord(header) || !isRecord(claims)) {
    throw apiError.unauthenticated("身份凭据格式不正确");
  }

  const alg = header.alg;
  const kid = header.kid;
  if (typeof alg !== "string" || !(HUMAN_ALGS as readonly string[]).includes(alg)) {
    throw apiError.unauthenticated("身份凭据使用了不受支持的签名算法");
  }
  if (typeof kid !== "string" || kid === "") {
    throw apiError.unauthenticated("身份凭据缺少密钥标识");
  }
  const keyConfig = config.keys[kid];
  if (!keyConfig || keyConfig.alg !== alg) {
    throw apiError.unauthenticated("身份凭据的签名密钥不可信");
  }

  const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, "utf8");
  const signature = decodeSegment(rawSignature);
  let valid = false;
  try {
    if (alg === "HS256") {
      const secret = typeof keyConfig.key === "string" ? keyConfig.key : null;
      if (secret === null) throw new Error("HS256 key must be a secret string");
      const expected = createHmac("sha256", secret).update(signingInput).digest();
      valid = expected.length === signature.length && timingSafeEqual(expected, signature);
    } else {
      const publicKey =
        typeof keyConfig.key === "string" ? createPublicKey(keyConfig.key) : keyConfig.key;
      valid = verifySignature(
        alg === "RS256" ? "RSA-SHA256" : "sha256",
        signingInput,
        alg === "ES256" ? { key: publicKey, dsaEncoding: "ieee-p1363" } : publicKey,
        signature,
      );
    }
  } catch {
    valid = false;
  }
  if (!valid) throw apiError.unauthenticated("身份凭据签名无效");

  // Issuer and audience pin the token to this deployment: a valid token minted
  // for another app must not unlock this one.
  if (claims.iss !== config.issuer) {
    throw apiError.unauthenticated("身份凭据签发方不可信");
  }
  const audience = claims.aud;
  const audienceOk = Array.isArray(audience)
    ? audience.includes(config.audience)
    : audience === config.audience;
  if (!audienceOk) throw apiError.unauthenticated("身份凭据受众不匹配");

  const skew = config.clockSkewSeconds ?? 30;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (typeof claims.exp !== "number") throw apiError.unauthenticated("身份凭据缺少有效期");
  if (nowSeconds - skew >= claims.exp) throw apiError.unauthenticated("身份凭据已过期");
  if (typeof claims.nbf === "number" && nowSeconds + skew < claims.nbf) {
    throw apiError.unauthenticated("身份凭据尚未生效");
  }

  const subjectClaim = config.subjectClaim ?? "sub";
  const subject = claims[subjectClaim];
  if (typeof subject !== "string" || subject === "") {
    throw apiError.unauthenticated("身份凭据缺少主体标识");
  }

  return claims;
}

/** Split `Service <id>.<secret>` into its two halves, or null when malformed. */
function parseServiceToken(value: string): { serviceId: string; secret: string } | null {
  const [serviceId, ...rest] = value.split(".");
  const secret = rest.join(".");
  if (!serviceId || !secret) return null;
  return { serviceId, secret };
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  // Length is compared first because timingSafeEqual throws on a length mismatch;
  // the length itself is not secret (it is a fixed-size digest per deployment).
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Read the credential out of the request, or 401. */
export function readCredential(request: FastifyRequest): string {
  const header = request.headers[AUTH_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || value.trim() === "") {
    throw apiError.unauthenticated("缺少身份凭据");
  }
  return value.trim();
}

/**
 * Resolve the caller's identity.
 *
 * The two credential shapes are told apart by their scheme, and each has its own
 * verification path: a human token is never checked with the service table, and a
 * service secret is never accepted from a `Bearer` header. That split is what
 * stops a person's token from being replayed as a service identity.
 */
export function resolvePrincipal(request: FastifyRequest, config: IdentityConfig): Principal {
  const credential = readCredential(request);
  const now = (config.now ?? (() => new Date()))();

  const [scheme, ...rest] = credential.split(/\s+/);
  const token = rest.join(" ").trim();
  if (!token) throw apiError.unauthenticated("缺少身份凭据");

  if (scheme?.toLowerCase() === SERVICE_SCHEME) {
    const parsed = parseServiceToken(token);
    if (!parsed) throw apiError.unauthenticated("服务凭据格式不正确");
    const entry = config.services[parsed.serviceId];
    if (!entry) throw apiError.unauthenticated("服务凭据不可信");
    if (!constantTimeEquals(parsed.secret, entry.secret)) {
      throw apiError.unauthenticated("服务凭据不可信");
    }
    return { kind: entry.kind, id: parsed.serviceId };
  }

  if (scheme?.toLowerCase() !== "bearer") {
    throw apiError.unauthenticated("不支持的身份凭据方案");
  }

  const claims = verifyHumanToken(token, config.humans, now);
  const subjectClaim = config.humans.subjectClaim ?? "sub";
  return { kind: "human", id: claims[subjectClaim] as string };
}

/** Thrown when an authenticated identity is the wrong kind for the call. */
export function requireKind(principal: Principal, allowed: readonly PrincipalKind[]): Principal {
  if (!allowed.includes(principal.kind)) {
    throw apiError.forbidden("当前身份类型无权执行该操作");
  }
  return principal;
}
