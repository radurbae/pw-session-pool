import { createId, type Logger, SessionPoolError, silentLogger } from "@pw-session-pool/core";
import { type Job, type JobsOptions, Queue } from "bullmq";
import type { Redis } from "ioredis";
import { z } from "zod";
import {
  type EnqueueInput,
  enqueueInputSchema,
  parseJob,
  type SessionJobData,
  sessionJobDataSchema,
  toJsonValue,
} from "./jobs.js";
import { DEFAULT_KEY_PREFIX, DEFAULT_QUEUE_NAME } from "./redis.js";

const jobIdSchema = z.uuid();

export const JOB_STATES = ["waiting", "prioritized", "delayed", "active", "completed", "failed"] as const;
export type SessionJobState = (typeof JOB_STATES)[number];

/** All `*At` fields are Unix epoch seconds. */
export interface SessionJobStatus {
  id: string;
  profileId: string;
  jobType: string;
  state: SessionJobState;
  priority: number;
  /** Attempts that ended. Waiting for a busy profile or a proxy in cooldown does not count. */
  attemptsMade: number;
  maxAttempts: number;
  /** Why the last attempt failed. Starts with an error code. */
  error: string | null;
  /** A `SessionJobResult` once the job completed. */
  result: unknown;
  createdAt: number;
  /** When a delayed job becomes due. */
  scheduledAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export type QueueCounts = Record<SessionJobState, number>;

export interface SessionQueueOptions {
  /** Stays open after `close()`. With `failFast`, calls reject right away while Redis is down. */
  redis: Redis;
  queueName?: string;
  keyPrefix?: string;
  /** Attempts per job unless the job says otherwise. Defaults to 3. */
  attempts?: number;
  /** Wait before the first retry. Doubles with each further one. Defaults to 5 seconds. */
  retryDelayMs?: number;
  /** Finished jobs kept in Redis. `session_runs` keeps the history beyond that. */
  retention?: { completedSec?: number; failedSec?: number; maxJobs?: number };
  logger?: Logger;
}

/** Adds session jobs to the queue and reports on them. */
export class SessionQueue {
  readonly #redis: Redis;
  readonly #queueName: string;
  readonly #keyPrefix: string;
  readonly #logger: Logger;
  readonly #attempts: number;
  readonly #defaults: JobsOptions;
  #queue: Queue | null = null;
  #isClosed = false;

  constructor(options: SessionQueueOptions) {
    const { completedSec = 24 * 60 * 60, failedSec = 7 * 24 * 60 * 60, maxJobs = 5_000 } = options.retention ?? {};
    this.#redis = options.redis;
    this.#queueName = options.queueName ?? DEFAULT_QUEUE_NAME;
    this.#keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.#logger = options.logger ?? silentLogger;
    this.#attempts = options.attempts ?? 3;
    this.#defaults = {
      backoff: { type: "exponential", delay: options.retryDelayMs ?? 5_000 },
      removeOnComplete: { age: completedSec, count: maxJobs },
      removeOnFail: { age: failedSec, count: maxJobs },
    };
  }

  async enqueue(input: EnqueueInput): Promise<{ id: string }> {
    const job = this.#prepare(input);
    await this.#call((queue) => queue.add(job.name, job.data, job.opts));
    return { id: job.opts.jobId };
  }

  /** Validates every job before adding the first one. Ids come back in the order of the input. */
  async enqueueBulk(inputs: readonly EnqueueInput[]): Promise<{ id: string }[]> {
    const jobs = inputs.map((input) => this.#prepare(input));
    if (jobs.length > 0) await this.#call((queue) => queue.addBulk(jobs));
    return jobs.map((job) => ({ id: job.opts.jobId }));
  }

  /** Null if the job never existed or was already removed from Redis. */
  async getJob(jobId: string): Promise<SessionJobStatus | null> {
    // Job ids share a namespace with BullMQ's own keys, such as "wait" and "events".
    if (!jobIdSchema.safeParse(jobId).success) return null;
    const job = await this.#call((queue) => queue.getJob(jobId));
    if (job === undefined) return null;
    const state = toKnownState(await this.#call(() => job.getState()));
    if (state === null) return null;
    if (state === "completed" || state === "failed") {
      // The job may have ended after it was read. Read it again, now that its outcome is stored,
      // because callers stop asking once they see a final state.
      const ended = await this.#call((queue) => queue.getJob(jobId));
      return ended === undefined ? null : describeJob(ended, jobId, state, null);
    }
    return describeJob(job, jobId, state, state === "delayed" ? await this.#dueAt(jobId) : null);
  }

  async getCounts(): Promise<QueueCounts> {
    const counts = await this.#call((queue) => queue.getJobCounts(...JOB_STATES));
    const count = (state: SessionJobState): number => counts[state] ?? 0;
    return {
      waiting: count("waiting"),
      prioritized: count("prioritized"),
      delayed: count("delayed"),
      active: count("active"),
      completed: count("completed"),
      failed: count("failed"),
    };
  }

  async close(): Promise<void> {
    this.#isClosed = true;
    await this.#queue?.close();
  }

  /** BullMQ orders delayed jobs by due time, shifted by 12 bits. The job itself only knows its last delay. */
  async #dueAt(jobId: string): Promise<number | null> {
    const score = await this.#call((queue) => this.#redis.zscore(queue.toKey("delayed"), jobId));
    return score === null ? null : toSeconds(Number(score) / 0x1000);
  }

  #prepare(input: EnqueueInput): { name: string; data: SessionJobData; opts: JobsOptions & { jobId: string } } {
    const { priority, delayMs, attempts = this.#attempts, ...data } = parseJob(enqueueInputSchema, input);
    return {
      name: data.jobType,
      data: { ...data, payload: toJsonValue(data.payload) },
      opts: {
        ...this.#defaults,
        // BullMQ's own ids restart at 1 when Redis is emptied and would then match old session_runs.
        jobId: createId(),
        priority,
        delay: delayMs,
        attempts,
      },
    };
  }

  async #call<T>(work: (queue: Queue) => Promise<T>): Promise<T> {
    try {
      return await work(await this.#connect());
    } catch (error) {
      if (this.#redis.status === "ready" && !isTimeout(error)) throw error;
      throw queueUnavailable(error);
    }
  }

  /**
   * The BullMQ queue is created on first use, after Redis answered. One whose first connection
   * attempt fails would stay broken, and would wait for Redis even if the client fails fast.
   */
  async #connect(): Promise<Queue> {
    if (this.#queue === null) await this.#redis.ping();
    if (this.#isClosed) throw queueUnavailable();
    const queue = (this.#queue ??= this.#createQueue());
    try {
      await queue.waitUntilReady();
      return queue;
    } catch (error) {
      if (this.#queue === queue) this.#queue = null;
      throw error;
    }
  }

  #createQueue(): Queue {
    const queue = new Queue(this.#queueName, { connection: this.#redis, prefix: this.#keyPrefix });
    // Failed calls reject, and the connection reports outages. An unhandled event would end the process.
    queue.on("error", (error) => this.#logger.debug("Queue error", { error }));
    return queue;
  }
}

function describeJob(job: Job, id: string, state: SessionJobState, scheduledAt: number | null): SessionJobStatus {
  const data = parseJob(sessionJobDataSchema, job.data);
  return {
    id,
    profileId: data.profileId,
    jobType: data.jobType,
    state,
    priority: job.priority,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts.attempts ?? 1,
    error: job.failedReason ?? null,
    result: state === "completed" ? job.returnvalue : null,
    createdAt: toSeconds(job.timestamp),
    scheduledAt,
    startedAt: job.processedOn === undefined ? null : toSeconds(job.processedOn),
    finishedAt: job.finishedOn === undefined ? null : toSeconds(job.finishedOn),
  };
}

function toKnownState(state: string): SessionJobState | null {
  return JOB_STATES.find((known) => known === state) ?? null;
}

function toSeconds(epochMs: number): number {
  return Math.floor(epochMs / 1_000);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "Command timed out";
}

function queueUnavailable(cause?: unknown): SessionPoolError {
  return new SessionPoolError("QUEUE_UNAVAILABLE", "The job queue is unreachable", { cause });
}
