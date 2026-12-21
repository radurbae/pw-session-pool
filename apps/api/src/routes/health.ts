import { type Logger, withDeadline } from "@pw-session-pool/core";
import { toMegabytes, type WorkerStats } from "@pw-session-pool/queue";
import { Hono } from "hono";
import type { AppDependencies } from "../app.js";

const CHECK_TIMEOUT_MS = 2_000;

/** Public, so it says only whether each part works. The reason for a failure goes to the log. */
export function healthRoutes({ store, pingRedis, logger }: AppDependencies & { logger: Logger }): Hono {
  return new Hono().get("/", async (c) => {
    const [database, redis] = await Promise.all([
      check("database", () => store.ping(), logger),
      check("redis", pingRedis, logger),
    ]);
    const isHealthy = database && redis;
    const describe = (isUp: boolean) => (isUp ? "up" : "down");
    return c.json(
      { status: isHealthy ? "ok" : "unavailable", checks: { database: describe(database), redis: describe(redis) } },
      isHealthy ? 200 : 503,
    );
  });
}

/** Whatever comes from Redis is null while Redis is unreachable. The rest is still reported. */
export function metricsRoutes({
  store,
  queue,
  readWorkerStats,
  logger,
}: AppDependencies & { logger: Logger }): Hono {
  return new Hono().get("/", async (c) => {
    const optional = async <T>(part: string, read: () => Promise<T>): Promise<T | null> => {
      try {
        return await withTimeout(read());
      } catch (error) {
        logger.warn("Metrics are incomplete", { part, error });
        return null;
      }
    };
    const [stats, workers, jobs] = await Promise.all([
      store.getStats(),
      optional("workers", readWorkerStats),
      optional("queue", () => queue.getCounts()),
    ]);
    const total = (read: (worker: WorkerStats) => number): number | null =>
      workers === null ? null : workers.reduce((sum, worker) => sum + read(worker), 0);

    return c.json({
      activeContexts: total((worker) => worker.activeContexts),
      maxConcurrentContexts: total((worker) => worker.maxConcurrentContexts),
      waitingSessions: total((worker) => worker.waitingSessions),
      activeBrowsers: total((worker) => worker.activeBrowsers),
      /** Resident memory of the Node.js processes. Chromium's own processes are not included. */
      memory: {
        apiRssMb: toMegabytes(process.memoryUsage.rss()),
        workersRssMb: total((worker) => worker.rssMb),
      },
      profiles: withTotal(stats.profiles),
      proxies: withTotal(stats.proxies),
      queue: jobs,
      workers,
    });
  });
}

async function check(name: string, probe: () => Promise<unknown>, logger: Logger): Promise<boolean> {
  try {
    await withTimeout(probe());
    return true;
  } catch (error) {
    logger.warn("Health check failed", { check: name, error });
    return false;
  }
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  return withDeadline(work, {
    timeoutMs: CHECK_TIMEOUT_MS,
    onTimeout: () => new Error(`No answer within ${CHECK_TIMEOUT_MS} ms`),
  });
}

function withTotal<K extends string>(counts: Record<K, number>): Record<K, number> & { total: number } {
  return { ...counts, total: Object.values<number>(counts).reduce((sum, count) => sum + count, 0) };
}
