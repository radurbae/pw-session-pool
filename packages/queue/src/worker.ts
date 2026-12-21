import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { hostname } from "node:os";
import { type BrowserPool, type Logger, type ProfileStore, silentLogger, withDeadline } from "@pw-session-pool/core";
import { Worker, type WorkerOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { JobHandlers, SessionJobResult } from "./jobs.js";
import { RedisProfileLock } from "./lock.js";
import { type ProcessableJob, SessionJobProcessor } from "./processor.js";
import { DEFAULT_KEY_PREFIX, DEFAULT_QUEUE_NAME } from "./redis.js";
import { WorkerStatsReporter } from "./worker-stats.js";

/** Limit for the Redis round trips that end a shutdown. They take milliseconds if Redis is up. */
const FLUSH_TIMEOUT_MS = 5_000;
/** Time the pool needs to close contexts and browsers after the last session ended or was aborted. */
const POOL_CLOSE_ALLOWANCE_MS = 30_000;

/** The part of a BullMQ `Worker` that is used here. */
export interface BullWorker {
  run(): Promise<unknown>;
  /** Stops taking jobs and resolves once running ones are done. */
  close(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "stalled", listener: (jobId: string) => void): unknown;
}

export type BullWorkerFactory = (
  queueName: string,
  process: (job: ProcessableJob, token?: string) => Promise<SessionJobResult>,
  options: WorkerOptions,
) => BullWorker;

export interface SessionWorkerOptions {
  /** From `createRedisConnection`, without `failFast`. Stays open after `shutdown()`. */
  redis: Redis;
  /** Stays open after `shutdown()`. */
  store: ProfileStore;
  /** Closed by `shutdown()`, so do not share it with another worker. */
  browserPool: BrowserPool;
  handlers: JobHandlers;
  /** Defaults to `sessions`. Use one queue per kind of worker: each must handle every job type in its queue. */
  queueName?: string;
  keyPrefix?: string;
  /** Jobs processed at once. Defaults to the pool's number of contexts, so no job waits while holding a profile. */
  concurrency?: number;
  /** How long a crashed worker blocks its profiles. Defaults to 60 seconds. */
  lockTtlMs?: number;
  /** Range of the random wait before a job tries a busy profile again. Defaults to 3 to 7 seconds. */
  busyRetryDelayMs?: { min: number; max: number };
  /** How often a job waits for its proxy to recover before it fails for good. Defaults to 8. */
  maxProxyDeferrals?: number;
  /** How long `shutdown()` waits for running sessions. Defaults to 25 seconds. */
  shutdownTimeoutMs?: number;
  /** Further BullMQ worker options, such as `limiter` or `lockDuration`. */
  bullmq?: Omit<WorkerOptions, "connection" | "prefix" | "name" | "autorun" | "concurrency">;
  logger?: Logger;
  /** Replaces BullMQ in unit tests. */
  createBullWorker?: BullWorkerFactory;
}

/**
 * Takes session jobs from the queue and runs them in the browser pool, one job per profile at
 * a time no matter how many workers there are.
 */
export class SessionWorker {
  /** `host:pid:random`. Appears in the metrics and in front of every lock owner token. */
  readonly id = `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
  readonly #options: SessionWorkerOptions;
  readonly #logger: Logger;
  readonly #locks: RedisProfileLock;
  readonly #processor: SessionJobProcessor;
  readonly #stats: WorkerStatsReporter;
  readonly #stopRequest = new AbortController();
  #isStarted = false;
  #bullWorker: BullWorker | null = null;
  #stopping: Promise<void> | null = null;

  constructor(options: SessionWorkerOptions) {
    const { redis, store, browserPool, handlers, keyPrefix = DEFAULT_KEY_PREFIX, lockTtlMs, busyRetryDelayMs } = options;
    this.#options = options;
    this.#logger = options.logger ?? silentLogger;
    this.#locks = new RedisProfileLock({
      redis,
      keyPrefix,
      ownerPrefix: this.id,
      ttlMs: lockTtlMs,
      logger: this.#logger,
    });
    this.#processor = new SessionJobProcessor({
      store,
      browserPool,
      locks: this.#locks,
      handlers,
      busyRetryDelayMs,
      maxProxyDeferrals: options.maxProxyDeferrals,
      logger: this.#logger,
    });
    this.#stats = new WorkerStatsReporter({
      redis,
      workerId: this.id,
      getStats: () => browserPool.stats,
      keyPrefix,
      logger: this.#logger,
    });
  }

  /** Starts taking jobs. Waits until Redis is reachable, or until `shutdown()` is called. */
  async start(): Promise<void> {
    if (this.#stopping !== null) throw new Error("This worker was shut down. Create a new one instead");
    if (this.#isStarted) throw new Error("This worker was already started");
    this.#isStarted = true;

    const { redis, browserPool, queueName = DEFAULT_QUEUE_NAME, keyPrefix = DEFAULT_KEY_PREFIX } = this.#options;
    // Redis may be down for long. A shutdown in the meantime ends the wait.
    await Promise.race([redis.ping(), once(this.#stopRequest.signal, "abort")]);
    if (this.#stopping !== null) return;
    const createBullWorker = this.#options.createBullWorker ?? createRealBullWorker;
    const bullWorker = createBullWorker(queueName, (job, token) => this.#processor.process(job, token), {
      ...this.#options.bullmq,
      connection: redis,
      prefix: keyPrefix,
      name: this.id,
      autorun: false,
      concurrency: this.#options.concurrency ?? browserPool.stats.maxConcurrentContexts,
    });
    this.#bullWorker = bullWorker;
    bullWorker.on("error", (error) => {
      // The connection itself reports outages, once each. BullMQ repeats them on every retry.
      if (!isConnectionError(error)) this.#logger.error("Queue worker error", { error });
    });
    bullWorker.on("stalled", (jobId) => {
      this.#logger.warn("A worker stopped responding while running this job, so it runs again", { jobId });
    });
    bullWorker.run().catch((error: unknown) => this.#logger.error("Queue worker stopped", { error }));

    this.#stats.start();
    this.#logger.info("Worker started", { workerId: this.id, queueName });
  }

  /**
   * Stops taking jobs, lets running sessions finish and save their state, then frees every
   * lock and closes every browser. Sessions that exceed `shutdownTimeoutMs` are aborted and
   * their jobs fail, which BullMQ retries if attempts are left. Safe to call more than once.
   */
  shutdown(): Promise<void> {
    this.#stopping ??= this.#drain();
    return this.#stopping;
  }

  async #drain(): Promise<void> {
    this.#stopRequest.abort();
    const drainTimeoutMs = this.#options.shutdownTimeoutMs ?? 25_000;
    this.#logger.info("Worker is shutting down", { workerId: this.id, activeSessions: this.#locks.heldCount });

    // BullMQ reports trouble while closing as error events, which are logged already.
    const stopped = Promise.allSettled([this.#bullWorker?.close()]);
    await this.#step(
      "close the browser pool",
      this.#options.browserPool.close({ drainTimeoutMs }),
      drainTimeoutMs + POOL_CLOSE_ALLOWANCE_MS,
    );
    // Every session has ended by now. What is left are the outcomes of their jobs.
    const flush = async (): Promise<void> => {
      await stopped;
      await this.#locks.releaseAll();
      await this.#stats.stop();
    };
    await this.#step("update Redis", flush(), FLUSH_TIMEOUT_MS);
    this.#logger.info("Worker stopped", { workerId: this.id });
  }

  /** A step that fails or hangs is logged, so it never keeps the later ones from running. */
  async #step(description: string, work: Promise<unknown>, timeoutMs: number): Promise<void> {
    try {
      await withDeadline(work, {
        timeoutMs,
        onTimeout: () => new Error(`Not done after ${timeoutMs} ms`),
      });
    } catch (error) {
      this.#logger.error(`Shutdown could not ${description}`, { error });
    }
  }
}

const createRealBullWorker: BullWorkerFactory = (queueName, process, options) =>
  new Worker(queueName, process, options);

function isConnectionError(error: Error): boolean {
  return error.message === "Connection is closed." || ("code" in error && error.code === "ECONNREFUSED");
}
