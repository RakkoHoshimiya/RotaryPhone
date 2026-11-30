import type { ErrorCode, ErrorBody } from "@rotaryphone/contracts";
import { ERROR_STATUS, isErrorCode } from "@rotaryphone/contracts";

/**
 * The single error type every route throws. Nothing else may carry a status:
 * routes describe *what* went wrong, this module decides the wire shape.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }
}

/** Convenience constructors for the codes used across the control plane. */
export const apiError = {
  unauthenticated: (m = "登录状态已失效") => new ApiError("UNAUTHENTICATED", m),
  forbidden: (m = "当前身份无权执行该操作") => new ApiError("FORBIDDEN", m),
  notFound: (m = "对象不存在或不可见") => new ApiError("NOT_FOUND", m),
  staleVersion: (m = "资源已被其他请求修改，请刷新后重试") => new ApiError("STALE_VERSION", m),
  conflict: (m = "当前状态不允许该操作") => new ApiError("CONFLICT", m),
  validation: (m = "请求内容不符合契约", details?: unknown) =>
    new ApiError("VALIDATION_FAILED", m, details),
  dependencyNotReady: (m = "前置依赖尚未满足") => new ApiError("DEPENDENCY_NOT_READY", m),
  internal: (m = "服务内部错误") => new ApiError("INTERNAL", m),
} as const;

/** Shape of a rejected value when it is not an ApiError. */
interface ForeignError {
  code?: unknown;
  message?: unknown;
  validation?: unknown;
  statusCode?: unknown;
}

function asForeignError(error: unknown): ForeignError {
  return typeof error === "object" && error !== null ? (error as ForeignError) : {};
}

/** Normalize any thrown value into the one error envelope. */
export function toErrorBody(error: unknown, requestId: string): { status: number; body: ErrorBody } {
  if (error instanceof ApiError) {
    const body: ErrorBody = { code: error.code, message: error.message, requestId };
    if (error.details !== undefined) body.details = error.details;
    return { status: error.status, body };
  }

  const foreign = asForeignError(error);
  const message = typeof foreign.message === "string" ? foreign.message : undefined;

  // Fastify's own schema validation errors arrive with a `validation` array.
  if (Array.isArray(foreign.validation)) {
    return {
      status: ERROR_STATUS.VALIDATION_FAILED,
      body: {
        code: "VALIDATION_FAILED",
        message: message ?? "请求内容不符合契约",
        requestId,
        details: foreign.validation,
      },
    };
  }

  // A plain object may still carry a known protocol code; honor it.
  if (isErrorCode(foreign.code)) {
    return {
      status: ERROR_STATUS[foreign.code],
      body: { code: foreign.code, message: message ?? "请求失败", requestId },
    };
  }

  // Never leak a stack trace or an internal message to the client.
  return {
    status: ERROR_STATUS.INTERNAL,
    body: { code: "INTERNAL", message: "服务内部错误", requestId },
  };
}
