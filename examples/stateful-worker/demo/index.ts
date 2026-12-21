// Shows that a session outlives both its browser context and the worker process.
// Needs a Redis at REDIS_URL. Everything else is temporary and removed again.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CryptoVault, loadCoreConfig, type Profile, SqliteProfileStore, withDeadline } from "@pw-session-pool/core";
import { createRedisConnection, loadQueueConfig, SessionQueue } from "@pw-session-pool/queue";
import { startCountingSite } from "./site.js";

const directory = mkdtempSync(join(tmpdir(), "pwsp-demo-"));
const env = {
  ...process.env,
  DATABASE_PATH: join(directory, "pool.sqlite"),
  VAULT_MASTER_KEY: randomBytes(32).toString("hex"),
  REDIS_URL: process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379",
  REDIS_KEY_PREFIX: "pwsp-demo-stateful",
  LOG_LEVEL: "warn",
};
const core = loadCoreConfig(env);
const { redisUrl, ...queueConfig } = loadQueueConfig(env);

const site = await startCountingSite();
const store = new SqliteProfileStore({ path: core.databasePath, vault: new CryptoVault(core.vault) });
const redis = createRedisConnection(redisUrl);
const queue = new SessionQueue({ redis, ...queueConfig });
let worker: ChildProcess | undefined;

try {
  await withDeadline(redis.ping(), {
    timeoutMs: 3_000,
    onTimeout: () => new Error("Redis does not answer. Start it with: pnpm redis:up"),
  });
  // Left over if an earlier run was interrupted.
  await deleteDemoKeys();
  const alice = await store.createProfile({ label: "alice", requireProxy: false });
  const bob = await store.createProfile({ label: "bob", requireProxy: false });

  worker = startWorker();
  await visit(alice, 1);
  await visit(alice, 2);
  await visit(bob, 1);

  console.log("Stopping the worker with SIGTERM and starting a new one");
  await stopWorker(worker);
  worker = startWorker();
  await visit(alice, 3);
  console.log("Alice's session survived, and Bob never saw it");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (worker !== undefined) await stopWorker(worker);
  site.close();
  await store.close();
  await queue.close();
  if (redis.status === "ready") await deleteDemoKeys();
  redis.disconnect();
  rmSync(directory, { recursive: true });
}

async function deleteDemoKeys(): Promise<void> {
  for await (const keys of redis.scanStream({ match: `${env.REDIS_KEY_PREFIX}:*` })) {
    if (keys.length > 0) await redis.unlink(keys);
  }
}

/** Runs one job and checks that the site recognized the visitor. */
async function visit(profile: Profile, expectedVisits: number): Promise<void> {
  const { id } = await queue.enqueue({ profileId: profile.id, jobType: "visit", payload: { url: site.url } });
  const deadline = Date.now() + 60_000;
  let job = await queue.getJob(id);
  while (job?.state !== "completed") {
    if (job?.state === "failed") throw new Error(`The job failed: ${job.error}`);
    if (Date.now() > deadline) throw new Error("The job did not finish within a minute");
    await sleep(100);
    job = await queue.getJob(id);
  }
  const { title } = Object(Object(job.result).result);
  console.log(`${profile.label.padEnd(6)} ${title}`);
  if (title !== `visit ${expectedVisits}`) throw new Error(`Expected visit ${expectedVisits}`);
}

function startWorker(): ChildProcess {
  const entry = fileURLToPath(new URL("../src/worker.ts", import.meta.url));
  // The same loader flags this process was started with.
  return spawn(process.execPath, [...process.execArgv, entry], { env, stdio: "inherit" });
}

async function stopWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await once(child, "exit");
}
