import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { CryptoVault, type Logger, type ProfileStore, ProxyManager, SqliteProfileStore } from "@pw-session-pool/core";
import { createRedisConnection, readWorkerStats, SessionQueue } from "@pw-session-pool/queue";
import { createApp } from "./app.js";
import type { ApiConfig } from "./config.js";

const IDLE_SWEEP_MS = 50;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const SECONDS_PER_DAY = 24 * 60 * 60;

export interface RunningServer {
  url: string;
  /** Lets open requests finish, then closes every connection and the database. */
  close(): Promise<void>;
}

/** Wires the control plane together and starts listening. Redis may still be down at this point. */
export async function startServer(config: ApiConfig, logger: Logger): Promise<RunningServer> {
  const store = new SqliteProfileStore({ path: config.core.databasePath, vault: new CryptoVault(config.core.vault) });
  const { redisUrl, keyPrefix, queueName, shutdownTimeoutMs } = config.queue;
  const redis = createRedisConnection(redisUrl, { failFast: true, logger });
  const queue = new SessionQueue({ redis, keyPrefix, queueName, logger });
  const app = createApp({
    apiKey: config.apiKey,
    store,
    proxyManager: new ProxyManager({ store, ...config.core.proxy, logger }),
    queue,
    pingRedis: () => redis.ping(),
    readWorkerStats: () => readWorkerStats(redis, keyPrefix),
    logger,
  });
  const stopPruning = startPruning(store, config.runRetentionDays, logger);
  const releaseResources = async (): Promise<void> => {
    stopPruning();
    await queue.close();
    redis.disconnect();
    await store.close();
  };

  const server = createServer(getRequestListener(app.fetch));
  try {
    server.listen(config.port, config.host);
    await once(server, "listening");
  } catch (error) {
    await releaseResources();
    throw error;
  }
  return {
    url: describeAddress(server),
    close: async () => {
      await closeServer(server, shutdownTimeoutMs);
      await releaseResources();
    },
  };
}

async function closeServer(server: Server, timeoutMs: number): Promise<void> {
  const closed = once(server, "close");
  server.close();
  // close() hangs up on connections that are idle now, but not on those whose request ends later.
  const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);
  const cutOff = setTimeout(() => server.closeAllConnections(), timeoutMs);
  await closed;
  clearInterval(sweep);
  clearTimeout(cutOff);
}

function startPruning(store: ProfileStore, retentionDays: number, logger: Logger): () => void {
  if (retentionDays === 0) return () => undefined;
  const prune = (): void => {
    store.pruneRuns(Math.floor(Date.now() / 1_000) - retentionDays * SECONDS_PER_DAY).then(
      (removed) => logger.info("Removed old runs", { removed, retentionDays }),
      (error: unknown) => logger.error("Could not remove old runs", { error }),
    );
  };
  prune();
  const timer = setInterval(prune, PRUNE_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function describeAddress(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === "string") return String(address);
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return `http://${host}:${address.port}`;
}
