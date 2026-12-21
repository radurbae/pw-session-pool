// Whole worker processes with real Redis and real Chromium, ended the way an operator or the
// kernel would end them.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CryptoVault } from "@pw-session-pool/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createStore, createTempDir, randomSecret } from "../../core/tests/helpers/core.js";
import { startSite } from "../../core/tests/helpers/network.js";
import type { WorkerProcessConfig } from "./fixtures/worker-process.js";
import { createRedisBackend, REDIS_URL } from "./helpers/backends.js";
import { startRedisGate } from "./helpers/redis-gate.js";

const isEnabled = REDIS_URL !== undefined && process.env["SKIP_BROWSER_TESTS"] !== "1";

interface WorkerEvent {
  event: "ready" | "running" | "finished" | "stopped";
  jobId?: string;
  browserPids?: number[];
}

async function setup() {
  const redisUrl = REDIS_URL ?? "";
  const backend = createRedisBackend(redisUrl);
  const gate = await startRedisGate(redisUrl);
  const path = join(createTempDir(), "pool.sqlite");
  const masterKey = randomBytes(32).toString("hex");
  const store = createStore({ path, vault: new CryptoVault({ masterKey }) });
  const cookie = randomSecret("cookie");
  const site = await startSite((request, response) => {
    if (request.url === "/finish") response.setHeader("set-cookie", `sid=${cookie}; Path=/; Max-Age=3600`);
    response.setHeader("content-type", "text/html");
    response.end("<title>site</title>");
  });

  const spawnWorker = (options: Partial<WorkerProcessConfig> = {}) => {
    const config: WorkerProcessConfig = {
      path,
      masterKey,
      redisUrl: gate.url,
      keyPrefix: backend.keyPrefix,
      siteUrl: site.url,
      holdMs: 700,
      claimTtlMs: 30_000,
      hasStrayPromise: false,
      ...options,
    };
    const fixture = fileURLToPath(new URL("./fixtures/worker-process.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--conditions=pwsp-source", "--import", "tsx", fixture, JSON.stringify(config)],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    onTestFinished(() => void child.kill("SIGKILL"));
    return new WorkerProcess(child);
  };
  return { backend, gate, store, cookie, spawnWorker };
}

class WorkerProcess {
  readonly events: WorkerEvent[] = [];
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
  stoppedAt = 0;

  constructor(readonly child: ChildProcess) {
    this.exited = once(child, "exit").then(([code, signal]) => ({ code, signal, at: performance.now() }));
    if (child.stdout === null) throw new Error("expected a pipe");
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event: WorkerEvent = JSON.parse(line);
      if (event.event === "stopped") this.stoppedAt = performance.now();
      this.events.push(event);
    });
  }

  async waitFor(event: WorkerEvent["event"]): Promise<WorkerEvent> {
    return vi.waitFor(
      () => {
        const found = this.events.find((candidate) => candidate.event === event);
        if (found === undefined) throw new Error(`no ${event} event yet`);
        return found;
      },
      { timeout: 20_000, interval: 10 },
    );
  }
}

async function expectGone(pids: number[] | undefined): Promise<void> {
  expect(pids?.length).toBeGreaterThan(0);
  await vi.waitFor(() => {
    for (const pid of pids ?? []) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  }, 5_000);
}

describe.skipIf(!isEnabled)("worker process", { timeout: 60_000 }, () => {
  it.each(["SIGTERM", "SIGINT"] as const)("on %s finishes the running job, saves its session and exits", async (signal) => {
    const { backend, store, cookie, spawnWorker } = await setup();
    const [first, second] = await Promise.all([
      store.createProfile({ requireProxy: false }),
      store.createProfile({ requireProxy: false }),
    ]);
    const running = await backend.enqueue({ profileId: first.id, jobType: "visit" });
    const worker = spawnWorker({ hasStrayPromise: true });
    const { browserPids } = await worker.waitFor("running");
    const queued = await backend.enqueue({ profileId: second.id, jobType: "visit" });

    worker.child.kill(signal);
    // Ctrl+C under a package manager arrives twice. Signals sent back to back would merge into one.
    await sleep(100);
    worker.child.kill(signal);
    const exit = await worker.exited;
    expect(worker.events.map(({ event }) => event)).toEqual(["ready", "running", "finished", "stopped"]);
    expect(exit).toMatchObject({ code: 0, signal: null });
    // It ended because nothing was left open, not because of the fallback timer.
    expect(exit.at - worker.stoppedAt).toBeLessThan(1_500);

    expect((await store.loadState(first.id))?.state.cookies).toMatchObject([{ name: "sid", value: cookie }]);
    expect(await backend.getJob(running)).toMatchObject({ state: "completed" });
    expect(await backend.getJob(queued)).toMatchObject({ state: "waiting", attemptsMade: 0 });
    expect(await store.getProfile(first.id)).toMatchObject({ status: "idle", leasedBy: null });
    expect(await backend.redis.keys(`${backend.keyPrefix}:lock:*`)).toEqual([]);
    expect(await backend.redis.hlen(`${backend.keyPrefix}:workers`)).toBe(0);
    await expectGone(browserPids);
  });

  it("exits at once when the operator repeats the signal", async () => {
    const { backend, store, spawnWorker } = await setup();
    const profile = await store.createProfile({ requireProxy: false });
    await backend.enqueue({ profileId: profile.id, jobType: "visit" });
    const worker = spawnWorker({ holdMs: 60_000 });
    const { browserPids } = await worker.waitFor("running");
    worker.child.kill("SIGTERM");
    await sleep(1_200);
    expect(worker.child.exitCode).toBeNull();
    worker.child.kill("SIGTERM");
    expect(await worker.exited).toMatchObject({ code: 1 });
    expect(worker.events.map(({ event }) => event)).toEqual(["ready", "running"]);
    await expectGone(browserPids);
  });

  it("recovers the job and the profile of a worker that was killed", async () => {
    const { backend, store, cookie, spawnWorker } = await setup();
    const profile = await store.createProfile({ requireProxy: false });
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 1 });
    const claimTtlMs = 1_500;
    const crashed = spawnWorker({ claimTtlMs, holdMs: 60_000 });
    const { browserPids } = await crashed.waitFor("running");
    crashed.child.kill("SIGKILL");
    await crashed.exited;
    expect(await store.getProfile(profile.id)).toMatchObject({ status: "leased" });

    const successor = spawnWorker({ claimTtlMs, holdMs: 10 });
    await successor.waitFor("finished");
    await vi.waitFor(async () => expect((await backend.getJob(id)).state).toBe("completed"), 5_000);
    expect((await store.loadState(profile.id))?.state.cookies).toMatchObject([{ name: "sid", value: cookie }]);
    expect(await store.listRuns({ jobId: id })).toMatchObject([
      { status: "succeeded" },
      { status: "aborted", errorCode: "WORKER_LOST" },
    ]);
    await expectGone(browserPids);
  });

  it("still saves the session and exits when Redis is down at shutdown", async () => {
    const { backend, gate, store, cookie, spawnWorker } = await setup();
    const profile = await store.createProfile({ requireProxy: false });
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit" });
    const worker = spawnWorker();
    const { browserPids } = await worker.waitFor("running");
    await gate.cut();
    const startedAt = performance.now();
    worker.child.kill("SIGTERM");

    const exit = await Promise.race([worker.exited, sleep(20_000, undefined, { ref: false })]);
    expect(exit).toMatchObject({ code: 0, signal: null });
    expect((exit?.at ?? 0) - startedAt).toBeLessThan(12_000);
    expect((await store.loadState(profile.id))?.state.cookies).toMatchObject([{ name: "sid", value: cookie }]);
    expect(await store.getProfile(profile.id)).toMatchObject({ status: "idle", leasedBy: null });
    // Redis never heard that the job succeeded, so it is still marked as running and will be recovered.
    expect(await backend.getJob(id)).toMatchObject({ state: "active" });
    await expectGone(browserPids);
  });
});
