/**
 * Shared error codes. Every HTTP facing failure carries one of these so the
 * Web client can map a code to a stable message without parsing prose.
 */
export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "STALE_VERSION",
  "CONFLICT",
  "VALIDATION_FAILED",
  "DEPENDENCY_NOT_READY",
  "RUN_LEASE_EXPIRED",
  "HARNESS_UNAVAILABLE",
  "IDEMPOTENCY_MISMATCH",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Canonical HTTP status for each error code. */
export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  STALE_VERSION: 409,
  CONFLICT: 409,
  IDEMPOTENCY_MISMATCH: 409,
  VALIDATION_FAILED: 422,
  DEPENDENCY_NOT_READY: 409,
  RUN_LEASE_EXPIRED: 409,
  HARNESS_UNAVAILABLE: 503,
  INTERNAL: 500,
};

/** The one error envelope every non-2xx response uses. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: unknown;
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}
