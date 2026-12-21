import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { ApiError, errorResponse } from "../errors.js";

/**
 * Accepts `Authorization: Bearer <key>` or `X-API-Key: <key>`. Comparing digests keeps the
 * comparison constant-time for any input, including keys of a different length.
 */
export function apiKeyAuth(apiKey: string): MiddlewareHandler {
  if (apiKey === "") throw new TypeError("The API key must not be empty");
  const expected = sha256(apiKey);

  return async (c, next) => {
    const presented = readBearerToken(c.req.header("authorization")) ?? c.req.header("x-api-key");
    if (presented === undefined || !timingSafeEqual(sha256(presented), expected)) {
      c.header("WWW-Authenticate", "Bearer");
      return errorResponse(c, new ApiError(401, "UNAUTHORIZED", "A valid API key is required"));
    }
    return next();
  };
}

function readBearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer +(\S+)$/i)?.[1];
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}
