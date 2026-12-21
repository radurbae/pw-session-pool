// The worker process. Its settings come from environment variables: those in .env.example,
// plus SITE_URL, AUTO_OTP_BASE_URL and AUTO_OTP_API_KEY.
import {
  BrowserPool,
  createLogger,
  CryptoVault,
  loadCoreConfig,
  ProxyManager,
  parseEnv,
  SqliteProfileStore,
} from "@pw-session-pool/core";
import { createRedisConnection, loadQueueConfig, onShutdownSignal, SessionWorker } from "@pw-session-pool/queue";
import { z } from "zod";
import { createHandlers } from "./handlers.js";

const settings = parseEnv(
  z.object({ SITE_URL: z.url(), AUTO_OTP_BASE_URL: z.url(), AUTO_OTP_API_KEY: z.string() }),
  process.env,
);
const core = loadCoreConfig();
const { redisUrl, ...queue } = loadQueueConfig();
const logger = createLogger({ level: core.logLevel, bindings: { service: "worker" } });

const store = new SqliteProfileStore({ path: core.databasePath, vault: new CryptoVault(core.vault) });
const proxyManager = new ProxyManager({ store, ...core.proxy, logger });
const browserPool = new BrowserPool({ store, proxyManager, ...core.browser, logger });
const redis = createRedisConnection(redisUrl, { logger });
const handlers = createHandlers({
  siteUrl: settings.SITE_URL,
  autoOtp: { baseUrl: settings.AUTO_OTP_BASE_URL, apiKey: settings.AUTO_OTP_API_KEY },
});
const worker = new SessionWorker({ redis, store, browserPool, handlers, ...queue, logger });

// A forgotten `await` in one handler must not take every other session down with it.
process.on("unhandledRejection", (error) => logger.error("Unhandled rejection", { error }));

onShutdownSignal(async () => {
  await worker.shutdown();
  redis.disconnect();
  await store.close();
}, logger);

await worker.start();
