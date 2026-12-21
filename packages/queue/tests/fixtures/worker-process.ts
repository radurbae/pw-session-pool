// A worker process as a deployment would run it, with real Chromium. Reports each step as a JSON line.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserPool, CryptoVault, ProxyManager, SqliteProfileStore } from "@pw-session-pool/core";
import { createRedisConnection, onShutdownSignal, SessionWorker } from "../../src/index.js";

export interface WorkerProcessConfig {
  path: string;
  masterKey: string;
  redisUrl: string;
  keyPrefix: string;
  siteUrl: string;
  /** How long the handler stays on the first page. */
  holdMs: number;
  /** Short claims let a test see a crashed worker's jobs recovered quickly. */
  claimTtlMs: number;
  /** The handler forgets an `await`, so a promise rejects unnoticed once its page closes. */
  hasStrayPromise: boolean;
}

const config: WorkerProcessConfig = JSON.parse(process.argv[2] ?? "");
const report = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);

const store = new SqliteProfileStore({
  path: config.path,
  vault: new CryptoVault({ masterKey: config.masterKey }),
});
const browserPool = new BrowserPool({
  store,
  proxyManager: new ProxyManager({ store }),
  leaseTtlMs: config.claimTtlMs,
});
const redis = createRedisConnection(config.redisUrl);
const worker = new SessionWorker({
  redis,
  store,
  browserPool,
  keyPrefix: config.keyPrefix,
  concurrency: 1,
  lockTtlMs: config.claimTtlMs,
  busyRetryDelayMs: { min: 100, max: 200 },
  bullmq: { lockDuration: config.claimTtlMs, stalledInterval: config.claimTtlMs },
  handlers: {
    visit: async ({ page, job }) => {
      await page.goto(`${config.siteUrl}/start`);
      const children = execFileSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" });
      if (config.hasStrayPromise) void page.waitForEvent("dialog");
      report({ event: "running", jobId: job.id, browserPids: children.trim().split("\n").map(Number) });
      await sleep(config.holdMs);
      await page.goto(`${config.siteUrl}/finish`);
      report({ event: "finished", jobId: job.id });
    },
  },
});
onShutdownSignal(async () => {
  await worker.shutdown();
  redis.disconnect();
  await store.close();
  report({ event: "stopped" });
});
await worker.start();
report({ event: "ready" });
