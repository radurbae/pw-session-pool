import type { Context } from "hono";
import { z } from "zod";
import { ApiError } from "./errors.js";

const idSchema = z.string().min(1).max(128);

/** Query parameters of every list endpoint. */
export const pageShape = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
};

export async function readBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiError(400, "MALFORMED_JSON", "The request body is not valid JSON");
  }
  return validate(schema, body);
}

export function readQuery<T extends z.ZodType>(c: Context, schema: T): z.output<T> {
  return validate(schema, c.req.query());
}

export function readId(c: Context): string {
  return validate(idSchema, c.req.param("id"));
}

/** Problems are reported by field name. The rejected values are not repeated, as they may be secrets. */
function validate<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
  throw new ApiError(400, "VALIDATION_FAILED", "The request is invalid", details);
}
