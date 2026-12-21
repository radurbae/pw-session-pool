import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BrowserPool,
  type BrowserPoolOptions,
  createLogger,
  type CreateProfileInput,
  ProxyManager,
  type ProxyManagerOptions,
  SessionExpiredError,
} from "@pw-session-pool/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type BullWorkerFactory,
  createRedisConnection,
  type JobHandlers,
  readWorkerStats,
  SessionWorker,
  type SessionWorkerOptions,
} from "../src/index.js";
import { createState, createStore, createTempDir, createVault, deferred, randomSecret } from "../../core/tests/helpers/core.js";
import { FakeEngine, fakeOf } from "../../core/tests/helpers/fake-engine.js";
import { unusedPort } from "../../core/tests/helpers/network.js";
import { BACKENDS, type JobSnapshot, type QueueBackend } from "./helpers/backends.js";

const DIRECT: CreateProfileInput = { requireProxy: false };

interface WorkerSetup extends Partial<SessionWorkerOptions> {
  pool?: Partial<BrowserPoolOptions>;
  proxies?: Partial<ProxyManagerOptions>;
}

/** Workers share the database file and Redis, and nothing else, like separate processes would. */
async function setup(backend: QueueBackend) {
  const path = join(createTempDir(), "pool.sqlite");
  const vault = createVault();
  const store = createStore({ path, vault });
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", write: (line) => logs.push(line) });

  const startWorker = async (handlers: JobHandlers, { pool, proxies, ...options }: WorkerSetup = {}) => {
    const workerStore = createStore({ path, vault });
    const engine = new FakeEngine();
    const browserPool = new BrowserPool({
      store: workerStore,
      proxyManager: new ProxyManager({ store: workerStore, ...proxies }),
      engine,
      logger,
      ...pool,
    });
    const worker = new SessionWorker({
      redis: backend.connect(),
      store: workerStore,
      browserPool,
      handlers,
      keyPrefix: backend.keyPrefix,
      busyRetryDelayMs: { min: 20, max: 40 },
      logger,
      ...backend.workerOptions,
      ...options,
    });
    onTestFinished(() => worker.shutdown());
    await worker.start();
    return { worker, engine, browserPool, workerStore };
  };

  const waitForJob = (id: string, expected: Partial<JobSnapshot>) =>
    vi.waitFor(
      async () => {
        const job = await backend.getJob(id);
        expect(job).toMatchObject(expected);
        return job;
      },
      { timeout: 5_000, interval: 10 },
    );

  return { store, logs, startWorker, waitForJob };
}

describe("SessionWorker without Redis", () => {
  it("waits for Redis before it takes jobs, and can be shut down while it waits", async () => {
    const store = createStore();
    const redis = createRedisConnection(`redis://127.0.0.1:${await unusedPort()}`);
    onTestFinished(() => redis.disconnect());
    const browserPool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }), engine: new FakeEngine() });
    const createBullWorker = vi.fn<BullWorkerFactory>();
    const worker = new SessionWorker({ redis, store, browserPool, handlers: {}, createBullWorker });

    const starting = worker.start();
    await expect(worker.start()).rejects.toThrow("already started");
    await sleep(100);
    const startedAt = performance.now();
    await worker.shutdown();
    await starting;
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(createBullWorker).not.toHaveBeenCalled();
    await expect(worker.start()).rejects.toThrow("shut down");
  });
});

describe.each(BACKENDS)("SessionWorker ($name)", ({ create }) => {
  it("runs one job per profile at a time and postpones the other without using an attempt", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    const started: string[] = [];
    const handlers: JobHandlers = {
      visit: async ({ job, context }) => {
        started.push(job.id);
        expect(job.attempt).toBe(1);
        fakeOf(context).state = createState(`from ${job.id}`);
        await gate.promise;
      },
    };
    await Promise.all([startWorker(handlers), startWorker(handlers)]);

    // One attempt each: a postponement that used it up would fail the job.
    const ids = await Promise.all(
      [1, 2].map(() => backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 1 })),
    );
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const waiting = ids.find((id) => id !== started[0]) ?? "";
    await waitForJob(waiting, { state: "delayed", attemptsMade: 0, error: null });
    // Long enough for several more tries.
    await sleep(200);
    expect(started).toHaveLength(1);
    expect((await backend.getJob(waiting)).attemptsMade).toBe(0);

    gate.resolve();
    for (const id of ids) await waitForJob(id, { state: "completed", error: null });
    expect(started).toEqual([started[0], waiting]);
    const stored = await store.loadState(profile.id);
    expect(stored?.state.cookies[0]?.value).toBe(`from ${waiting}`);
    expect(stored?.metadata.stateVersion).toBe(2);
    expect((await store.listRuns({ profileId: profile.id })).map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("never overlaps sessions of a profile under load, and finishes every job", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profiles = await Promise.all([1, 2, 3].map(() => store.createProfile(DIRECT)));
    const active = new Map<string, number>();
    let overlaps = 0;
    let peak = 0;
    const handlers: JobHandlers = {
      visit: async ({ profile }) => {
        const count = (active.get(profile.id) ?? 0) + 1;
        active.set(profile.id, count);
        if (count > 1) overlaps += 1;
        peak = Math.max(peak, [...active.values()].reduce((sum, value) => sum + value, 0));
        await sleep(10);
        active.set(profile.id, (active.get(profile.id) ?? 1) - 1);
      },
    };
    await Promise.all([1, 2, 3].map(() => startWorker(handlers)));
    const ids = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        backend.enqueue({ profileId: profiles[index % 3]?.id ?? "", jobType: "visit", attempts: 1 }),
      ),
    );
    for (const id of ids) await waitForJob(id, { state: "completed" });
    expect(overlaps).toBe(0);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("takes as many jobs at once as its pool has contexts", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profiles = await Promise.all([1, 2, 3, 4].map(() => store.createProfile(DIRECT)));
    const gate = deferred();
    const { browserPool } = await startWorker({ visit: () => gate.promise }, { pool: { maxConcurrentContexts: 2 } });
    const ids = await Promise.all(profiles.map(({ id }) => backend.enqueue({ profileId: id, jobType: "visit" })));
    await vi.waitFor(() => expect(browserPool.stats.activeContexts).toBe(2));
    await sleep(50);
    // A job that waited for a context here would keep its profile locked for nothing.
    expect(browserPool.stats).toMatchObject({ activeContexts: 2, waitingSessions: 0 });
    gate.resolve();
    for (const id of ids) await waitForJob(id, { state: "completed" });
  });

  it("finishes and saves the running session before shutdown ends, and starts nothing new", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const [first, second] = await Promise.all([store.createProfile(DIRECT), store.createProfile(DIRECT)]);
    const started: string[] = [];
    const { worker, engine, browserPool, workerStore } = await startWorker(
      {
        visit: async ({ context, profile }) => {
          started.push(profile.id);
          await sleep(150);
          fakeOf(context).state = createState("saved during shutdown");
          return "done";
        },
      },
      { concurrency: 1 },
    );
    const running = await backend.enqueue({ profileId: first.id, jobType: "visit" });
    await vi.waitFor(() => expect(started).toEqual([first.id]));
    const queued = await backend.enqueue({ profileId: second.id, jobType: "visit" });
    // Bookkeeping that outlasts the session itself. Shutdown has to wait for it as well.
    const finishRun = workerStore.finishRun.bind(workerStore);
    vi.spyOn(workerStore, "finishRun").mockImplementation(async (...args) => {
      await sleep(80);
      return finishRun(...args);
    });

    await worker.shutdown();
    // Nothing is awaited in between: all of this must already be true.
    expect(engine.openContexts).toBe(0);
    expect(engine.browsers.every((browser) => !browser.connected)).toBe(true);
    expect(browserPool.stats.activeContexts).toBe(0);
    expect((await store.loadState(first.id))?.state.cookies[0]?.value).toBe("saved during shutdown");
    expect(await backend.redis.keys(`${backend.keyPrefix}:lock:*`)).toEqual([]);
    expect(await backend.getJob(running)).toMatchObject({ state: "completed", result: { result: "done" } });
    expect(await store.getProfile(first.id)).toMatchObject({ status: "idle", leasedBy: null });
    expect(started).toEqual([first.id]);
    expect(await backend.getJob(queued)).toMatchObject({ state: "waiting", attemptsMade: 0 });

    await worker.shutdown();
    await expect(worker.start()).rejects.toThrow("was shut down");
    await startWorker({ visit: () => "picked up" });
    await waitForJob(queued, { state: "completed" });
  });

  it("aborts a session that outlasts the shutdown limit, and leaves its job to another worker", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("before"));
    const started = deferred();
    let sawAbort = false;
    const { worker, engine } = await startWorker(
      {
        visit: async ({ context, signal }) => {
          signal.addEventListener("abort", () => (sawAbort = true));
          fakeOf(context).state = createState("half done");
          started.resolve();
          await sleep(60_000, undefined, { ref: false });
        },
      },
      { shutdownTimeoutMs: 50 },
    );
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 2 });
    await started.promise;
    await worker.shutdown();

    expect(sawAbort).toBe(true);
    expect(engine.openContexts).toBe(0);
    expect(await backend.redis.keys(`${backend.keyPrefix}:lock:*`)).toEqual([]);
    expect((await store.loadState(profile.id))?.state.cookies[0]?.value).toBe("before");
    const job = await waitForJob(id, { state: "delayed", attemptsMade: 1 });
    expect(job.error).toBe("SESSION_ABORTED: The pool shut down before the session finished");
    expect((await store.listRuns({ jobId: id }))[0]).toMatchObject({ status: "aborted", errorCode: "SESSION_ABORTED" });

    await startWorker({ visit: () => "second try" });
    await waitForJob(id, { state: "completed" });
  });

  it("retries a failing handler and records every attempt without leaking credentials", async () => {
    const backend = create();
    const { store, logs, startWorker, waitForJob } = await setup(backend);
    const password = randomSecret();
    const profile = await store.createProfile(DIRECT);
    const attempts: number[] = [];
    await startWorker({
      visit: ({ job, context }) => {
        attempts.push(job.attempt);
        fakeOf(context).state = createState(`attempt ${job.attempt}`);
        if (job.attempt < 3) throw new Error(`fetch via http://agent:${password}@10.0.0.1:8080 failed`);
        return { attempt: job.attempt, dropped: undefined };
      },
    });
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit" });
    const job = await waitForJob(id, { state: "completed" });

    expect(attempts).toEqual([1, 2, 3]);
    const runs = await store.listRuns({ jobId: id });
    expect(runs.map((run) => run.status)).toEqual(["succeeded", "failed", "failed"]);
    expect(runs[2]).toMatchObject({
      jobType: "visit",
      errorCode: "HANDLER_ERROR",
      errorMessage: "fetch via http://[REDACTED]@10.0.0.1:8080 failed",
    });
    expect(job.result).toEqual({
      runId: runs[0]?.id,
      result: { attempt: 3 },
      proxyId: null,
      state: { version: 1, changed: true },
      durationMs: runs[0]?.durationMs,
    });
    expect((await store.loadState(profile.id))?.state.cookies[0]?.value).toBe("attempt 3");
    expect(logs.join("\n")).toContain("Job failed");
    expect(logs.join("\n")).not.toContain(password);
  });

  it("fails closed and at once when the bound proxy is unusable", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const proxy = await store.createProxy({ protocol: "http", host: "10.0.0.1", port: 8080 });
    await store.updateProxy(proxy.id, { status: "disabled" });
    const profile = await store.createProfile({ proxyId: proxy.id });
    const handler = vi.fn();
    const { engine } = await startWorker({ visit: handler });

    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 1 });
    const job = await waitForJob(id, { state: "failed", attemptsMade: 1 });
    expect(job.error).toBe(`PROXY_UNAVAILABLE: Proxy ${proxy.id} bound to profile ${profile.id} is disabled`);
    expect(handler).not.toHaveBeenCalled();
    expect(engine.launches).toEqual([]);
    expect(await store.listRuns({ jobId: id })).toMatchObject([
      { status: "proxy_error", errorCode: "PROXY_UNAVAILABLE", proxyId: null },
    ]);
    expect((await store.getProfile(profile.id))?.status).toBe("idle");
  });

  it("lets one job try a proxy after its cooldown, while the others wait without using an attempt", async () => {
    const backend = create();
    const { store, startWorker } = await setup(backend);
    const proxy = await store.createProxy({ protocol: "http", host: "10.0.0.1", port: 8080 });
    const now = Math.floor(Date.now() / 1_000);
    await store.updateProxyHealth(proxy.id, () => ({
      status: "unhealthy",
      consecutiveFailures: 3,
      cooldownUntil: now - 1,
    }));
    const profiles = await Promise.all(Array.from({ length: 6 }, () => store.createProfile({ proxyId: proxy.id })));

    const othersWait = deferred();
    const visit = vi.fn(async () => {
      await othersWait.promise;
      throw new Error("page.goto: net::ERR_PROXY_CONNECTION_FAILED");
    });
    // Two workers, each with its own database connection.
    await startWorker({ visit });
    await startWorker({ visit });
    const ids = await Promise.all(
      profiles.map(({ id }) => backend.enqueue({ profileId: id, jobType: "visit", attempts: 1 })),
    );
    const countDelayed = async () =>
      (await Promise.all(ids.map((id) => backend.getJob(id)))).filter((job) => job.state === "delayed").length;
    await vi.waitFor(async () => expect(await countDelayed()).toBe(5), { timeout: 5_000 });
    othersWait.resolve();
    await vi.waitFor(async () => expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 4 }));

    const { cooldownUntil } = (await store.getProxy(proxy.id)) ?? {};
    // One step up from the first cooldown of 60 seconds, not one step for each of the six jobs.
    expect((cooldownUntil ?? 0) - now).toBeGreaterThanOrEqual(120);
    expect((cooldownUntil ?? 0) - now).toBeLessThan(130);
    await vi.waitFor(async () => {
      const jobs = await Promise.all(ids.map((id) => backend.getJob(id)));
      expect(jobs.map((job) => [job.state, job.attemptsMade]).sort()).toEqual([
        ...Array.from({ length: 5 }, () => ["delayed", 0]),
        ["failed", 1],
      ]);
      for (const job of jobs) {
        if (job.state === "delayed") expect((job.scheduledAt ?? 0) - now).toBeGreaterThanOrEqual(60);
        else expect(job.error).toMatch(/^PROXY_CONNECTION_FAILED: /);
      }
    });
    expect(visit).toHaveBeenCalledOnce();
  });

  it("gives up on a proxy that never recovers after a limited number of waits", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const proxy = await store.createProxy({ protocol: "http", host: "10.0.0.1", port: 8080 });
    const now = Math.floor(Date.now() / 1_000);
    await store.updateProxyHealth(proxy.id, () => ({ status: "unhealthy", consecutiveFailures: 9, cooldownUntil: now - 1 }));
    // Somebody else keeps trying it, so it stays out of reach while this test runs.
    await store.claimProxyProbe(proxy.id, 60_000);
    const profile = await store.createProfile({ proxyId: proxy.id });
    const visit = vi.fn();
    const { engine } = await startWorker({ visit }, { proxies: { baseCooldownSec: 1 }, maxProxyDeferrals: 2 });

    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 5 });
    await waitForJob(id, { state: "delayed", attemptsMade: 0 });
    const job = await waitForJob(id, { state: "failed", attemptsMade: 1 });
    expect(job.error).toMatch(/^PROXY_UNAVAILABLE: Proxy .* another session is trying it\. Gave up after waiting 2 times$/);
    expect((await store.listRuns({ jobId: id })).map((run) => run.status)).toEqual(["proxy_error", "proxy_error", "proxy_error"]);
    expect(visit).not.toHaveBeenCalled();
    expect(engine.launches).toEqual([]);
    expect((await store.getProfile(profile.id))?.status).toBe("idle");
  });

  it("parks an expired session until a login job renews it", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    let isLoggedIn = false;
    await startWorker({
      visit: () => {
        if (!isLoggedIn) throw new SessionExpiredError("redirected to /login");
      },
      login: {
        allowNeedsReauth: true,
        run: () => {
          isLoggedIn = true;
        },
      },
    });
    const enqueue = (jobType: string) => backend.enqueue({ profileId: profile.id, jobType, attempts: 5 });

    const expired = await enqueue("visit");
    expect(await waitForJob(expired, { state: "failed", attemptsMade: 1 })).toMatchObject({
      error: "SESSION_EXPIRED: redirected to /login",
    });
    expect((await store.getProfile(profile.id))?.status).toBe("needs_reauth");
    expect((await store.listRuns({ jobId: expired }))[0]?.status).toBe("expired_session");

    const blocked = await enqueue("visit");
    expect((await waitForJob(blocked, { state: "failed", attemptsMade: 1 })).error).toMatch(/^PROFILE_NEEDS_REAUTH: /);

    await waitForJob(await enqueue("login"), { state: "completed" });
    expect((await store.getProfile(profile.id))?.status).toBe("idle");
    await waitForJob(await enqueue("visit"), { state: "completed" });
  });

  it("waits for the end of a cooldown without using an attempt", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    const cooldownUntil = Math.floor(Date.now() / 1_000) + 2;
    await store.updateProfile(profile.id, { status: "cooldown", cooldownUntil });
    let ranAt = 0;
    await startWorker({
      visit: () => {
        ranAt = Date.now();
      },
    });
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 1 });
    const job = await waitForJob(id, { state: "delayed", attemptsMade: 0 });
    expect(job.scheduledAt).toBe(cooldownUntil);
    await waitForJob(id, { state: "completed" });
    expect(ranAt).toBeGreaterThanOrEqual(cooldownUntil * 1_000);
    expect(await store.listRuns({ jobId: id })).toHaveLength(1);
  });

  it("ends the session when the Redis lock is taken over, and keeps the saved state", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("before"));
    const started = deferred();
    let reason: unknown;
    await startWorker(
      {
        visit: async ({ context, signal, job }) => {
          if (job.attempt > 1) return;
          fakeOf(context).state = createState("written without the lock");
          started.resolve();
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          reason = signal.reason;
        },
      },
      { lockTtlMs: 150 },
    );
    const id = await backend.enqueue({ profileId: profile.id, jobType: "visit", attempts: 1 });
    await started.promise;
    const key = `${backend.keyPrefix}:lock:profile:${profile.id}`;
    await backend.redis.set(key, "somebody else", "PX", 10_000);

    const job = await waitForJob(id, { state: "failed" });
    expect(job.error).toMatch(/^LEASE_LOST: /);
    expect(reason).toMatchObject({ code: "LEASE_LOST" });
    expect((await store.loadState(profile.id))?.state.cookies[0]?.value).toBe("before");
    expect((await store.listRuns({ jobId: id }))[0]).toMatchObject({ status: "aborted", errorCode: "LEASE_LOST" });
    expect(await backend.redis.get(key)).toBe("somebody else");
  });

  it("fails a job for good when no retry can help", async () => {
    const backend = create();
    const { store, startWorker, waitForJob } = await setup(backend);
    const disabled = await store.createProfile(DIRECT);
    await store.updateProfile(disabled.id, { status: "disabled" });
    await startWorker({ visit: () => undefined });

    const cases = [
      { profileId: disabled.id, jobType: "unheard-of", error: /^JOB_TYPE_UNKNOWN: / },
      { profileId: disabled.id, jobType: "visit", error: /^PROFILE_DISABLED: / },
      { profileId: "no-such-profile", jobType: "visit", error: /^PROFILE_NOT_FOUND: / },
    ];
    for (const { profileId, jobType, error } of cases) {
      const id = await backend.enqueue({ profileId, jobType, attempts: 5 });
      expect((await waitForJob(id, { state: "failed", attemptsMade: 1 })).error).toMatch(error);
      expect(await store.listRuns({ jobId: id })).toEqual([]);
    }
  });

  it("reports its statistics while it runs and withdraws them on shutdown", async () => {
    const backend = create();
    const { store, startWorker } = await setup(backend);
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    const { worker } = await startWorker(
      { visit: () => gate.promise },
      { pool: { maxConcurrentContexts: 4 } },
    );
    await vi.waitFor(async () => {
      expect(await readWorkerStats(backend.redis, backend.keyPrefix)).toMatchObject([
        { workerId: worker.id, engine: "fake", activeContexts: 0, maxConcurrentContexts: 4 },
      ]);
    });
    // A worker that crashed earlier, and one that is still alive.
    const entry = (reportedAt: number) =>
      JSON.stringify({
        workerId: "other",
        engine: "fake",
        activeContexts: 2,
        waitingSessions: 0,
        maxConcurrentContexts: 6,
        activeBrowsers: 1,
        drainingBrowsers: 0,
        browsersLaunched: 3,
        rssMb: 120.5,
        reportedAt,
      });
    const now = Math.floor(Date.now() / 1_000);
    const key = `${backend.keyPrefix}:workers`;
    await backend.redis.hset(key, "crashed", entry(now - 3_600), "other", entry(now));
    expect((await readWorkerStats(backend.redis, backend.keyPrefix)).map((stats) => stats.workerId).sort()).toEqual(
      ["other", worker.id].sort(),
    );
    expect(await backend.redis.hexists(key, "crashed")).toBe(0);

    await backend.enqueue({ profileId: profile.id, jobType: "visit" });
    gate.resolve();
    await worker.shutdown();
    expect((await readWorkerStats(backend.redis, backend.keyPrefix)).map((stats) => stats.workerId)).toEqual(["other"]);
  });
});
