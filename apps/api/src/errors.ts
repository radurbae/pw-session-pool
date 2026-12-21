import { findErrorCode, type Logger, redactSecrets, type SessionPoolErrorCode } from "@pw-session-pool/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface ErrorDetail {
  /** Dotted path of the field, or an empty string for the request as a whole. */
  path: string;
  message: string;
}

/** An error whose message is meant for the API client. */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function notFound(what: string, id: string): ApiError {
  return new ApiError(404, `${what.toUpperCase()}_NOT_FOUND`, `${what} ${id} does not exist`);
}

/** Expected failures. Everything else is a bug or an outage, and its message stays in the log. */
const STATUS_BY_CODE: Partial<Record<SessionPoolErrorCode, ContentfulStatusCode>> = {
  JOB_INVALID: 400,
  PROXY_INVALID: 400,
  PROFILE_NOT_FOUND: 404,
  PROXY_NOT_FOUND: 404,
  PROFILE_CONFLICT: 409,
  PROFILE_LOCKED: 409,
  QUEUE_UNAVAILABLE: 503,
};

export function errorResponse(c: Context, error: ApiError): Response {
  const { status, code, message, details } = error;
  return c.json({ error: { code, message, details } }, status);
}

export function createErrorHandler(logger: Logger): (error: Error, c: Context) => Response {
  return (error, c) => {
    if (error instanceof ApiError) return errorResponse(c, error);
    const code = findErrorCode(error);
    const status = code === null ? undefined : STATUS_BY_CODE[code];
    if (code !== null && status !== undefined) {
      return errorResponse(c, new ApiError(status, code, redactSecrets(error.message)));
    }
    logger.error("Request failed", { method: c.req.method, path: c.req.path, error });
    return errorResponse(c, new ApiError(500, "INTERNAL_ERROR", "Unexpected error. The server log has the details"));
  };
}
