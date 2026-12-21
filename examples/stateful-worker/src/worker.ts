// The worker process. Its settings come from environment variables, see .env.example.
import {
  BrowserPool,
  createLogger,
  CryptoVault,
  loadCoreConfig,
  ProxyManager,
  SqliteProfileStore,
} from "@pw-session-pool/core";
import { createRedisConnection, loadQueueConfig, onShutdownSignal, SessionWorker } from "@pw-session-pool/queue";
import { handlers } from "./handlers.js";

const core = loadCoreConfig();
const { redisUrl, ...queue } = loadQueueConfig();
const logger = createLogger({ level: core.logLevel, bindings: { service: "worker" } });

const store = new SqliteProfileStore({ path: core.databasePath, vault: new CryptoVault(core.vault) });
const proxyManager = new ProxyManager({ store, ...core.proxy, logger });
const browserPool = new BrowserPool({ store, proxyManager, ...core.browser, logger });
const redis = createRedisConnection(redisUrl, { logger });
const worker = new SessionWorker({ redis, store, browserPool, handlers, ...queue, logger });

// A forgotten `await` in one handler must not take every other session down with it.
process.on("unhandledRejection", (error) => logger.error("Unhandled rejection", { error }));

onShutdownSignal(async () => {
  await worker.shutdown();
  redis.disconnect();
  await store.close();
}, logger);

await worker.start();
