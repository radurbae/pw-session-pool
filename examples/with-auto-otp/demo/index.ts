// Signs in to a local demo shop with a code sent by e-mail, then keeps using the saved session.
// A stand-in for cf-auto-otp receives the mail, so this runs offline. Needs a Redis at REDIS_URL.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AutoOtpClient } from "@cf-auto-otp/sdk";
import {
  BrowserPool,
  createLogger,
  CryptoVault,
  type Profile,
  ProxyManager,
  SqliteProfileStore,
  withDeadline,
} from "@pw-session-pool/core";
import { createRedisConnection, SessionQueue, SessionWorker } from "@pw-session-pool/queue";
import { createHandlers } from "../src/handlers.js";
import { startInbox } from "./inbox.js";
import { startShop } from "./shop.js";

const apiKey = randomBytes(32).toString("hex");
const keyPrefix = "pwsp-demo-otp";
const directory = mkdtempSync(join(tmpdir(), "pwsp-demo-"));

const inbox = await startInbox(apiKey);
const shop = await startShop(inbox.deliver);
const store = new SqliteProfileStore({
  path: join(directory, "pool.sqlite"),
  vault: new CryptoVault({ masterKey: randomBytes(32).toString("hex") }),
});
const redis = createRedisConnection(process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379");
const queue = new SessionQueue({ redis, keyPrefix });
// The worker runs in this process to keep the demo short. Deployed, it is src/worker.ts.
const worker = new SessionWorker({
  redis,
  store,
  browserPool: new BrowserPool({ store, proxyManager: new ProxyManager({ store }) }),
  handlers: createHandlers({ siteUrl: shop.url, autoOtp: { baseUrl: inbox.url, apiKey } }),
  keyPrefix,
  logger: createLogger({ level: "error" }),
});

try {
  await withDeadline(redis.ping(), {
    timeoutMs: 3_000,
    onTimeout: () => new Error("Redis does not answer. Start it with: pnpm redis:up"),
  });
  // Left over if an earlier run was interrupted.
  await deleteDemoKeys();
  await worker.start();
  const { email } = await new AutoOtpClient({ baseUrl: inbox.url, apiKey }).generateAlias({ prefix: "shop" });
  const account = await store.createProfile({ externalKey: email, label: "shop account", requireProxy: false });
  console.log(`Created a profile for ${email}`);

  await readBalance(account);
  await readBalance(account);
  console.log("The shop ends every session");
  shop.signOutEverybody();
  await readBalance(account);

  if (shop.codesSent !== 2) throw new Error(`Expected 2 codes, the shop sent ${shop.codesSent}`);
  console.log("Two logins for three visits: the saved session was used whenever it was still valid");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await worker.shutdown();
  await queue.close();
  if (redis.status === "ready") await deleteDemoKeys();
  redis.disconnect();
  await store.close();
  shop.close();
  inbox.close();
  rmSync(directory, { recursive: true });
}

async function deleteDemoKeys(): Promise<void> {
  for await (const keys of redis.scanStream({ match: `${keyPrefix}:*` })) {
    if (keys.length > 0) await redis.unlink(keys);
  }
}

/** What a producer does: run the job, and sign in first if the profile needs it. */
async function readBalance(profile: Profile): Promise<void> {
  try {
    console.log(`Balance: ${Object(await runJob(profile, "read-balance")).balance}`);
  } catch (error) {
    if ((await store.getProfile(profile.id))?.status !== "needs_reauth") throw error;
    console.log("No valid session, so a login job runs first");
    console.log(`Signed in as ${Object(await runJob(profile, "login")).signedInAs}`);
    console.log(`Balance: ${Object(await runJob(profile, "read-balance")).balance}`);
  }
}

async function runJob(profile: Profile, jobType: string): Promise<unknown> {
  const { id } = await queue.enqueue({ profileId: profile.id, jobType });
  const deadline = Date.now() + 120_000;
  for (let job = await queue.getJob(id); ; job = await queue.getJob(id)) {
    if (job?.state === "completed") return Object(job.result).result;
    if (job?.state === "failed") throw new Error(`Job ${jobType} failed: ${job.error}`);
    if (Date.now() > deadline) throw new Error(`Job ${jobType} did not finish in time`);
    await sleep(100);
  }
}
