import { type Logger, type SessionContext, SessionPoolError } from "@pw-session-pool/core";
import { z } from "zod";

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1_000;

export const jobTypeSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/, "must be 1 to 64 letters, digits, dots, colons, dashes or underscores");

const jobDataShape = {
  profileId: z.string().min(1).max(128),
  jobType: jobTypeSchema,
  /** Any JSON value. Redis stores it in plain text, so it must not contain secrets. */
  payload: z.unknown().default(null),
  /** Set to false for jobs that must not change the saved session. */
  saveStateOnSuccess: z.boolean().default(true),
};

/** `job.data` in BullMQ. Unknown keys are dropped, so a newer producer does not break older workers. */
export const sessionJobDataSchema = z.object({
  ...jobDataShape,
  /** How often the job already waited for its proxy to recover. Kept by the worker. */
  proxyDeferrals: z.int().min(0).optional(),
});
export type SessionJobData = z.output<typeof sessionJobDataSchema>;

/** Input of `SessionQueue.enqueue` and of `POST /v1/jobs`. */
export const enqueueInputSchema = z.strictObject({
  ...jobDataShape,
  /** 1 runs first. Jobs without a priority run before every job that has one. */
  priority: z.int().min(0).max(2_097_151).optional(),
  delayMs: z.int().min(0).max(ONE_YEAR_MS).optional(),
  /** How often the job may fail before it is given up. Waiting for a busy profile or a proxy in cooldown does not count. */
  attempts: z.int().min(1).max(100).optional(),
});
export type EnqueueInput = z.input<typeof enqueueInputSchema>;

export interface JobContext extends SessionContext {
  /** As enqueued. Validate it before use: anything with access to the queue can send jobs. */
  payload: unknown;
  job: {
    id: string;
    type: string;
    /** 1 on the first try. */
    attempt: number;
  };
  /** Adds the job and profile to every line. */
  logger: Logger;
}

/**
 * Runs inside the profile's browser context. The return value is stored in Redis as plain
 * JSON and shown by the API, so it must not contain cookies, tokens or passwords.
 */
export type JobHandler = (context: JobContext) => unknown;

export interface JobDefinition {
  run: JobHandler;
  /** Overrides the pool's handler time limit. */
  timeoutMs?: number;
  /** Set this on login jobs, so they can run on a profile in `needs_reauth`. */
  allowNeedsReauth?: boolean;
}

/** Handlers by job type. */
export type JobHandlers = Readonly<Record<string, JobHandler | JobDefinition>>;

/** Return value of a completed job. */
export interface SessionJobResult {
  runId: string;
  /** What the handler returned. */
  result: unknown;
  proxyId: string | null;
  /** Null if the job does not save state. */
  state: { version: number; changed: boolean } | null;
  durationMs: number;
}

/** Validates job input and reports every problem by field name, without the values. */
export function parseJob<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "job"} ${issue.message}`);
  throw new SessionPoolError("JOB_INVALID", `Invalid job: ${problems.join("; ")}`);
}

/** The value as it will look after a round trip through Redis. Throws if it is not serializable. */
export function toJsonValue(value: unknown): unknown {
  const text: string | undefined = JSON.stringify(value);
  return text === undefined ? null : JSON.parse(text);
}
