import { type Logger, type PoolStats, silentLogger } from "@pw-session-pool/core";
import { z } from "zod";
import { DEFAULT_KEY_PREFIX } from "./redis.js";

const DEFAULT_INTERVAL_MS = 5_000;
/** A worker that has been silent for this long is considered gone. */
const STALE_AFTER_SEC = 30;
/** Lets the whole hash disappear once no worker has reported for a day. */
const HASH_TTL_MS = 24 * 60 * 60 * 1_000;

const workerStatsSchema = z.object({
  workerId: z.string(),
  engine: z.string(),
  activeContexts: z.int(),
  waitingSessions: z.int(),
  maxConcurrentContexts: z.int(),
  activeBrowsers: z.int(),
  drainingBrowsers: z.int(),
  browsersLaunched: z.int(),
  /** Resident memory of the worker's Node.js process. Chromium runs in processes of its own. */
  rssMb: z.number(),
  /** Unix epoch seconds. */
  reportedAt: z.int(),
});
export type WorkerStats = z.infer<typeof workerStatsSchema>;

/** The commands used to share worker statistics. Any ioredis client has them. */
export interface StatsRedis {
  hset(key: string, field: string, value: string): Promise<number>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  pexpire(key: string, ttlMs: number): Promise<number>;
}

export interface WorkerStatsReporterOptions {
  redis: StatsRedis;
  workerId: string;
  getStats: () => PoolStats;
  keyPrefix?: string;
  /** Defaults to 5 seconds. */
  intervalMs?: number;
  logger?: Logger;
}

/**
 * Publishes what only the worker process knows, so the API can include it in its metrics.
 * Reporting is best effort and never affects jobs.
 */
export class WorkerStatsReporter {
  readonly #options: WorkerStatsReporterOptions;
  readonly #key: string;
  readonly #logger: Logger;
  #timer: NodeJS.Timeout | undefined;
  #reporting: Promise<void> | null = null;

  constructor(options: WorkerStatsReporterOptions) {
    this.#options = options;
    this.#key = statsKey(options.keyPrefix);
    this.#logger = options.logger ?? silentLogger;
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.#report(), this.#options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#timer.unref();
    this.#report();
  }

  /** Stops reporting and removes this worker from the list. */
  async stop(): Promise<void> {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    // A report still on its way would put the entry back.
    await this.#reporting;
    await this.#options.redis.hdel(this.#key, this.#options.workerId);
  }

  #report(): void {
    // While Redis is down a report waits for it, so do not queue up more of them.
    this.#reporting ??= this.#send()
      .catch((error: unknown) => this.#logger.warn("Could not publish worker statistics", { error }))
      .finally(() => {
        this.#reporting = null;
      });
  }

  async #send(): Promise<void> {
    const { redis, workerId, getStats } = this.#options;
    const stats: WorkerStats = {
      workerId,
      ...getStats(),
      rssMb: toMegabytes(process.memoryUsage.rss()),
      reportedAt: nowInSeconds(),
    };
    await redis.hset(this.#key, workerId, JSON.stringify(stats));
    await redis.pexpire(this.#key, HASH_TTL_MS);
  }
}

/** Statistics of every live worker. Also forgets workers that crashed without saying goodbye. */
export async function readWorkerStats(redis: StatsRedis, keyPrefix?: string): Promise<WorkerStats[]> {
  const key = statsKey(keyPrefix);
  const live: WorkerStats[] = [];
  const gone: string[] = [];
  for (const [workerId, text] of Object.entries(await redis.hgetall(key))) {
    const parsed = workerStatsSchema.safeParse(JSON.parse(text));
    if (parsed.success && nowInSeconds() - parsed.data.reportedAt < STALE_AFTER_SEC) live.push(parsed.data);
    else gone.push(workerId);
  }
  if (gone.length > 0) await redis.hdel(key, ...gone);
  return live.sort((a, b) => a.workerId.localeCompare(b.workerId));
}

export function toMegabytes(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1_000);
}

function statsKey(keyPrefix: string = DEFAULT_KEY_PREFIX): string {
  return `${keyPrefix}:workers`;
}
