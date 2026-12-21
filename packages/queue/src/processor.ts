import {
  bindLogger,
  type BrowserPool,
  findErrorCode,
  type Logger,
  type ProfileStore,
  redactSecrets,
  type SessionOutcome,
  SessionPoolError,
  type SessionPoolErrorCode,
  type SessionRunStatus,
  silentLogger,
} from "@pw-session-pool/core";
import { DelayedError, UnrecoverableError } from "bullmq";
import {
  type JobDefinition,
  type JobHandlers,
  jobTypeSchema,
  parseJob,
  type SessionJobData,
  sessionJobDataSchema,
  type SessionJobResult,
  toJsonValue,
} from "./jobs.js";
import type { HeldProfileLock, RedisProfileLock } from "./lock.js";

const MAX_MESSAGE_LENGTH = 2_000;
const MAX_STACK_LENGTH = 8_000;

/** Another attempt cannot succeed until somebody changes something, so none is made. */
const PERMANENT_ERRORS: ReadonlySet<SessionPoolErrorCode> = new Set([
  "JOB_INVALID",
  "JOB_TYPE_UNKNOWN",
  "PROFILE_DISABLED",
  "PROFILE_NEEDS_REAUTH",
  "PROFILE_NOT_FOUND",
  "SESSION_EXPIRED",
  "VAULT_DECRYPTION_FAILED",
]);

const RUN_STATUS_BY_ERROR: Partial<Record<SessionPoolErrorCode, Exclude<SessionRunStatus, "running">>> = {
  LEASE_LOST: "aborted",
  POOL_CLOSED: "aborted",
  PROXY_CONNECTION_FAILED: "proxy_error",
  PROXY_UNAVAILABLE: "proxy_error",
  SESSION_ABORTED: "aborted",
  SESSION_EXPIRED: "expired_session",
};

/** The part of a BullMQ `Job` the processor uses. */
export interface ProcessableJob {
  id?: string | undefined;
  data: unknown;
  attemptsMade: number;
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

export interface SessionJobProcessorOptions {
  store: ProfileStore;
  browserPool: BrowserPool;
  locks: RedisProfileLock;
  handlers: JobHandlers;
  /** Range of the random wait before a job tries a busy profile again. Defaults to 3 to 7 seconds. */
  busyRetryDelayMs?: { min: number; max: number };
  logger?: Logger;
}

/** Runs one job: lock the profile, open its session, call the handler, record the outcome. */
export class SessionJobProcessor {
  readonly #store: ProfileStore;
  readonly #browserPool: BrowserPool;
  readonly #locks: RedisProfileLock;
  readonly #definitions: ReadonlyMap<string, JobDefinition>;
  readonly #busyRetryDelayMs: { min: number; max: number };
  readonly #logger: Logger;

  constructor(options: SessionJobProcessorOptions) {
    this.#store = options.store;
    this.#browserPool = options.browserPool;
    this.#locks = options.locks;
    this.#definitions = new Map(
      Object.entries(options.handlers).map(([jobType, handler]) => {
        if (!jobTypeSchema.safeParse(jobType).success) throw new TypeError(`Invalid job type name "${jobType}"`);
        return [jobType, typeof handler === "function" ? { run: handler } : handler];
      }),
    );
    this.#busyRetryDelayMs = options.busyRetryDelayMs ?? { min: 3_000, max: 7_000 };
    this.#logger = options.logger ?? silentLogger;
  }

  /**
   * Processor function for a BullMQ worker. If the profile cannot run yet, the job goes back
   * to the delayed set without using up one of its attempts.
   */
  async process(job: ProcessableJob, token?: string): Promise<SessionJobResult> {
    const { data, definition } = this.#interpret(job);
    const logger = bindLogger(this.#logger, {
      jobId: job.id,
      jobType: data.jobType,
      profileId: data.profileId,
      attempt: job.attemptsMade + 1,
    });

    const lock = await this.#locks.acquire(data.profileId);
    if (lock === null) return this.#postpone(job, token, this.#busyRetryAt(), "PROFILE_LOCKED", logger);
    try {
      return await this.#runSession(job, token, data, definition, lock, logger);
    } finally {
      await lock.release();
    }
  }

  #interpret(job: ProcessableJob): { data: SessionJobData; definition: JobDefinition } {
    try {
      const data = parseJob(sessionJobDataSchema, job.data);
      const definition = this.#definitions.get(data.jobType);
      if (definition === undefined) {
        throw new SessionPoolError("JOB_TYPE_UNKNOWN", `This worker has no handler for "${data.jobType}" jobs`);
      }
      return { data, definition };
    } catch (error) {
      const failure = toJobError(error, "JOB_INVALID");
      this.#logger.error("Rejected a job", { jobId: job.id, error: failure });
      throw failure;
    }
  }

  async #runSession(
    job: ProcessableJob,
    token: string | undefined,
    data: SessionJobData,
    definition: JobDefinition,
    lock: HeldProfileLock,
    logger: Logger,
  ): Promise<SessionJobResult> {
    const run = new RunRecorder(this.#store, logger, {
      profileId: data.profileId,
      jobType: data.jobType,
      jobId: job.id ?? null,
    });
    let handlerStarted = false;

    let outcome: SessionOutcome<unknown>;
    try {
      outcome = await this.#browserPool.withProfileSession(
        data.profileId,
        async (session) => {
          handlerStarted = true;
          const result = await definition.run({
            ...session,
            payload: data.payload,
            job: { id: job.id ?? "", type: data.jobType, attempt: job.attemptsMade + 1 },
            logger,
          });
          // Converted here, so a result Redis cannot store fails the run before its state is saved.
          return toJsonValue(result);
        },
        {
          owner: lock.ownerToken,
          signal: lock.signal,
          saveStateOnSuccess: data.saveStateOnSuccess,
          allowNeedsReauth: definition.allowNeedsReauth ?? false,
          jobTimeoutMs: definition.timeoutMs,
          onLeased: () => run.start(),
          onProxyResolved: (proxyId) => run.useProxy(proxyId),
        },
      );
    } catch (error) {
      const failure = toJobError(error, handlerStarted ? "HANDLER_ERROR" : "INTERNAL_ERROR");
      await run.finish(RUN_STATUS_BY_ERROR[failure.code] ?? "failed", failure);
      // Once the handler ran it may have changed something, so from there on every end counts.
      const retryAt = handlerStarted ? null : this.#retryAtWithoutAttempt(error);
      if (retryAt !== null) return this.#postpone(job, token, retryAt, failure.code, logger);
      logger.warn("Job failed", { runId: run.id, error: failure });
      throw failure;
    }

    const durationMs = await run.finish("succeeded");
    const { result, proxyId, savedState } = outcome;
    logger.info("Job succeeded", { runId: run.id, proxyId, durationMs, stateVersion: savedState?.stateVersion });
    return {
      runId: run.id,
      result,
      proxyId,
      state: savedState === null ? null : { version: savedState.stateVersion, changed: savedState.changed },
      durationMs,
    };
  }

  async #postpone(
    job: ProcessableJob,
    token: string | undefined,
    retryAt: number,
    reason: SessionPoolErrorCode,
    logger: Logger,
  ): Promise<never> {
    logger.debug("Job postponed", { reason, retryAt: new Date(retryAt).toISOString() });
    await job.moveToDelayed(retryAt, token);
    // Tells BullMQ the job was moved on purpose, so it neither completes nor fails it.
    throw new DelayedError();
  }

  /** When to try again (epoch ms) if the session could not start yet through no fault of the job. */
  #retryAtWithoutAttempt(error: unknown): number | null {
    switch (findErrorCode(error)) {
      case "PROFILE_LOCKED":
      case "LEASE_LOST":
      case "POOL_CLOSED":
      case "SESSION_ABORTED":
        return this.#busyRetryAt();
      case "PROFILE_COOLDOWN": {
        const retryAt = error instanceof Error && "retryAt" in error ? error.retryAt : null;
        return typeof retryAt === "number" ? retryAt * 1_000 : this.#busyRetryAt();
      }
      default:
        return null;
    }
  }

  #busyRetryAt(): number {
    const { min, max } = this.#busyRetryDelayMs;
    return Date.now() + Math.round(min + Math.random() * (max - min));
  }
}

/** Keeps the `session_runs` row of one attempt. Trouble with it never changes the job's outcome. */
class RunRecorder {
  readonly #store: ProfileStore;
  readonly #logger: Logger;
  readonly #input: { profileId: string; jobType: string; jobId: string | null };
  #runId = "";
  #startedAt = performance.now();
  #proxyId: string | null = null;

  constructor(store: ProfileStore, logger: Logger, input: { profileId: string; jobType: string; jobId: string | null }) {
    this.#store = store;
    this.#logger = logger;
    this.#input = input;
  }

  /** Empty until the profile was leased and the run started. */
  get id(): string {
    return this.#runId;
  }

  async start(): Promise<void> {
    this.#startedAt = performance.now();
    this.#runId = (await this.#store.startRun(this.#input)).id;
  }

  useProxy(proxyId: string | null): void {
    this.#proxyId = proxyId;
  }

  /** Returns how long the run took. */
  async finish(status: Exclude<SessionRunStatus, "running">, failure?: JobError): Promise<number> {
    const durationMs = Math.round(performance.now() - this.#startedAt);
    if (this.#runId === "") return durationMs;
    try {
      await this.#store.finishRun(this.#runId, {
        status,
        durationMs,
        proxyId: this.#proxyId,
        errorCode: failure?.code ?? null,
        errorMessage: failure?.reason ?? null,
      });
    } catch (error) {
      this.#logger.error("Could not record the end of the run", { runId: this.#runId, error });
    }
    return durationMs;
  }
}

type JobError = Error & { code: SessionPoolErrorCode; reason: string };

/**
 * The error handed to BullMQ, which keeps message and stack in Redis in plain text. Both are
 * redacted and cut to size, and the message starts with the error code.
 */
function toJobError(error: unknown, fallbackCode: SessionPoolErrorCode): JobError {
  const code = findErrorCode(error) ?? fallbackCode;
  const safe = redactSecrets(error instanceof Error ? error : new Error(String(error)));
  const reason = safe.message.slice(0, MAX_MESSAGE_LENGTH);
  const message = `${code}: ${reason}`;
  const jobError = PERMANENT_ERRORS.has(code) ? new UnrecoverableError(message) : new Error(message);
  jobError.stack = (safe.stack ?? message).slice(0, MAX_STACK_LENGTH);
  return Object.assign(jobError, { code, reason });
}
