import { setTimeout as sleep } from "node:timers/promises";
import { BrowserPool, type CreateProfileInput, ProxyManager } from "@pw-session-pool/core";
import { DelayedError, UnrecoverableError } from "bullmq";
import RedisMock from "ioredis-mock";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type JobContext,
  type JobHandlers,
  type ProcessableJob,
  RedisProfileLock,
  SessionJobProcessor,
  type SessionJobProcessorOptions,
} from "../src/index.js";
import { createState, createStore, deferred, randomSecret } from "../../core/tests/helpers/core.js";
import { FakeEngine, fakeOf } from "../../core/tests/helpers/fake-engine.js";

const DIRECT: CreateProfileInput = { requireProxy: false };

describe("SessionJobProcessor", () => {
  function setupProcessor(handlers: JobHandlers, options: Partial<SessionJobProcessorOptions> = {}) {
    const store = createStore();
    const engine = new FakeEngine();
    const browserPool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }), engine });
    const redis = new RedisMock({ host: randomSecret("host") });
    const locks = new RedisProfileLock({ redis });
    const processor = new SessionJobProcessor({ store, browserPool, locks, handlers, ...options });
    onTestFinished(() => browserPool.close({ drainTimeoutMs: 1 }));
    const createJob = (data: unknown) => {
      const moveToDelayed = vi.fn<ProcessableJob["moveToDelayed"]>().mockResolvedValue(undefined);
      const updateData = vi.fn<ProcessableJob["updateData"]>().mockResolvedValue(undefined);
      return { id: "job-1", data, attemptsMade: 0, moveToDelayed, updateData } satisfies ProcessableJob;
    };
    return { store, engine, browserPool, locks, processor, createJob };
  }

  it("postpones a busy profile by 3 to 7 seconds and tells BullMQ it did", async () => {
    const { store, locks, processor, createJob } = setupProcessor({ visit: () => undefined });
    const profile = await store.createProfile(DIRECT);
    const lock = await locks.acquire(profile.id);
    const delays: number[] = [];
    for (let round = 0; round < 50; round += 1) {
      const job = createJob({ profileId: profile.id, jobType: "visit" });
      const before = Date.now();
      await expect(processor.process(job, "token-1")).rejects.toThrow(DelayedError);
      const [timestamp, token] = job.moveToDelayed.mock.calls[0] ?? [0];
      expect(token).toBe("token-1");
      delays.push(timestamp - before);
    }
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(3_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(7_050);
    // Without spread, jobs that collided once would collide again.
    expect(new Set(delays).size).toBeGreaterThan(20);
    await lock?.release();
  });

  it("also postpones when only the database lease is taken, for example by a script", async () => {
    const { store, browserPool, locks, processor, createJob } = setupProcessor({ visit: () => undefined });
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    const started = deferred();
    const script = browserPool.withProfileSession(profile.id, async () => {
      started.resolve();
      await gate.promise;
    });
    await started.promise;
    const job = createJob({ profileId: profile.id, jobType: "visit" });
    await expect(processor.process(job, "token")).rejects.toThrow(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
    expect(locks.heldCount).toBe(0);
    gate.resolve();
    await script;
  });

  it("counts an attempt once the handler ran, even if it fails with a retryable code", async () => {
    const { store, processor, createJob, browserPool } = setupProcessor({
      visit: ({ profile }: JobContext) => browserPool.withProfileSession(profile.id, () => "nested"),
    });
    const profile = await store.createProfile(DIRECT);
    const job = createJob({ profileId: profile.id, jobType: "visit" });
    await expect(processor.process(job, "token")).rejects.toThrow(/^PROFILE_LOCKED: /);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it("postpones a job that was fetched just before the pool closed", async () => {
    const { store, processor, createJob, browserPool } = setupProcessor({ visit: () => undefined });
    const profile = await store.createProfile(DIRECT);
    await browserPool.close();
    const job = createJob({ profileId: profile.id, jobType: "visit" });
    await expect(processor.process(job, "token")).rejects.toThrow(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
  });

  it("does not count an attempt if the shutdown limit is reached while the browser still starts", async () => {
    const { store, engine, processor, createJob, browserPool } = setupProcessor({ visit: () => undefined });
    const profile = await store.createProfile(DIRECT);
    const launching = deferred();
    engine.hooks.beforeLaunch = () => {
      launching.resolve();
      return sleep(100);
    };
    const job = createJob({ profileId: profile.id, jobType: "visit" });
    const processing = expect(processor.process(job, "token")).rejects.toThrow(DelayedError);
    await launching.promise;
    await browserPool.close({ drainTimeoutMs: 1 });
    await processing;
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
    expect(await store.listRuns({ jobId: "job-1" })).toMatchObject([
      { status: "aborted", errorCode: "SESSION_ABORTED" },
    ]);
  });

  it("waits for a proxy until its cooldown ends, and counts the waits in the job", async () => {
    const { store, processor, createJob } = setupProcessor({ visit: () => undefined });
    const proxy = await store.createProxy({ protocol: "http", host: "a.test", port: 80 });
    const profile = await store.createProfile({ proxyId: proxy.id });
    const cooldownUntil = Math.floor(Date.now() / 1_000) + 60;
    await store.updateProxyHealth(proxy.id, () => ({ status: "unhealthy", cooldownUntil }));
    const data = { profileId: profile.id, jobType: "visit", fromNewerProducer: true };

    for (const proxyDeferrals of [undefined, 7]) {
      const job = createJob({ ...data, proxyDeferrals });
      await expect(processor.process(job, "token")).rejects.toThrow(DelayedError);
      expect(job.updateData).toHaveBeenCalledWith({ ...data, proxyDeferrals: (proxyDeferrals ?? 0) + 1 });
      const [timestamp = 0, token] = job.moveToDelayed.mock.calls[0] ?? [];
      expect(token).toBe("token");
      expect(timestamp - cooldownUntil * 1_000).toBeGreaterThanOrEqual(3_000);
      expect(timestamp - cooldownUntil * 1_000).toBeLessThanOrEqual(7_000);
    }

    const last = createJob({ ...data, proxyDeferrals: 8 });
    const error: unknown = await processor.process(last, "token").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(String(error)).toMatch(/PROXY_UNAVAILABLE: .*Gave up after waiting 8 times$/);
    expect(last.moveToDelayed).not.toHaveBeenCalled();
  });

  it("uses an ordinary attempt if the proxy cannot recover by itself", async () => {
    const { store, processor, createJob } = setupProcessor({ visit: () => undefined });
    const job = createJob({ profileId: (await store.createProfile()).id, jobType: "visit" });
    const error: unknown = await processor.process(job, "token").catch((reason: unknown) => reason);
    expect(String(error)).toContain("PROXY_UNAVAILABLE: No usable proxy");
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(() => setupProcessor({}, { maxProxyDeferrals: -1 })).toThrow(RangeError);
  });

  it("redacts and labels errors from Redis, and does not keep the lock", async () => {
    const { store, locks, processor, createJob } = setupProcessor({ visit: () => undefined });
    const password = randomSecret();
    const broken = new Error(`connect ECONNREFUSED redis://:${password}@10.0.0.1:6379`);
    const expected = "QUEUE_UNAVAILABLE: connect ECONNREFUSED redis://[REDACTED]@10.0.0.1:6379";
    const cooling = await store.createProfile(DIRECT);
    await store.updateProfile(cooling.id, { status: "cooldown", cooldownUntil: Math.floor(Date.now() / 1_000) + 60 });
    const job = createJob({ profileId: cooling.id, jobType: "visit" });
    job.moveToDelayed.mockRejectedValue(broken);
    const run = () => processor.process(job, "token").catch((reason: unknown) => reason);

    const postponing = await run();
    expect(postponing).toMatchObject({ code: "QUEUE_UNAVAILABLE", message: expected });
    expect(locks.heldCount).toBe(0);
    vi.spyOn(locks, "acquire").mockRejectedValue(broken);
    const locking = await run();
    expect(locking).toMatchObject({ code: "QUEUE_UNAVAILABLE", message: expected });
    for (const error of [postponing, locking]) expect((error as Error).stack).not.toContain(password);
  });

  it("releases the lock no matter how the job ends", async () => {
    const { store, processor, createJob, locks } = setupProcessor({
      ok: () => "fine",
      throws: () => {
        throw new Error("boom");
      },
      throwsText: () => {
        throw "just text";
      },
    });
    const profile = await store.createProfile(DIRECT);
    const run = (jobType: string) => processor.process(createJob({ profileId: profile.id, jobType }), "token");
    await expect(run("ok")).resolves.toMatchObject({ result: "fine" });
    await expect(run("throws")).rejects.toThrow("HANDLER_ERROR: boom");
    await expect(run("throwsText")).rejects.toThrow(/^HANDLER_ERROR: .*just text/);
    expect(locks.heldCount).toBe(0);
  });

  it("rejects malformed job data for good and does not echo it", async () => {
    const { processor, createJob } = setupProcessor({ visit: () => undefined });
    for (const data of [null, {}, { profileId: "p" }, { profileId: "p", jobType: "a b\u0000secret-value" }, "text"]) {
      const error: unknown = await processor.process(createJob(data), "token").catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(String(error)).toContain("JOB_INVALID: ");
      expect(String(error)).not.toContain("secret-value");
    }
    expect(() => setupProcessor({ "not valid!": () => undefined })).toThrow("Invalid job type name");
  });

  it("does not save the session when the handler's result cannot be stored", async () => {
    const { store, processor, createJob } = setupProcessor({
      visit: ({ context }) => {
        fakeOf(context).state = createState("must not be saved");
        return { count: 1n };
      },
    });
    const profile = await store.createProfile(DIRECT);
    await expect(processor.process(createJob({ profileId: profile.id, jobType: "visit" }))).rejects.toThrow(/BigInt/);
    expect(await store.loadState(profile.id)).toBeNull();
  });

  it("passes the job's options on to the session", async () => {
    const seen: unknown[] = [];
    const { store, processor, createJob } = setupProcessor({
      visit: ({ payload, job, context }) => {
        seen.push(payload, job);
        fakeOf(context).state = createState("not wanted");
      },
      slow: { timeoutMs: 20, run: () => sleep(5_000, undefined, { ref: false }) },
    });
    const profile = await store.createProfile(DIRECT);
    const result = await processor.process(
      createJob({ profileId: profile.id, jobType: "visit", payload: { url: "/" }, saveStateOnSuccess: false }),
    );
    expect(seen).toEqual([{ url: "/" }, { id: "job-1", type: "visit", attempt: 1 }]);
    expect(result.state).toBeNull();
    expect(await store.loadState(profile.id)).toBeNull();
    await expect(processor.process(createJob({ profileId: profile.id, jobType: "slow" }))).rejects.toThrow(
      "JOB_TIMEOUT: Session handler exceeded its 20 ms limit",
    );
  });

  it("keeps the job's outcome when the run history cannot be written", async () => {
    const { store, processor, createJob } = setupProcessor({ visit: () => "fine" });
    const profile = await store.createProfile(DIRECT);
    vi.spyOn(store, "finishRun").mockRejectedValue(new Error("disk full"));
    await expect(processor.process(createJob({ profileId: profile.id, jobType: "visit" }))).resolves.toMatchObject({
      result: "fine",
    });
  });

  it("removes credentials from errors that did not pass through the browser pool", async () => {
    const { store, processor, createJob } = setupProcessor({ visit: () => undefined });
    const password = randomSecret();
    const profile = await store.createProfile(DIRECT);
    vi.spyOn(store, "startRun").mockRejectedValue(new Error(`insert failed for http://agent:${password}@10.0.0.1:80`));
    const error: unknown = await processor
      .process(createJob({ profileId: profile.id, jobType: "visit" }))
      .catch((reason: unknown) => reason);
    if (!(error instanceof Error)) throw new Error("expected an error");
    expect(error.message).toBe("INTERNAL_ERROR: insert failed for http://[REDACTED]@10.0.0.1:80");
    expect(error.stack).not.toContain(password);
  });

  it("labels failures outside the handler and limits what is kept in Redis", async () => {
    const { store, engine, processor, createJob } = setupProcessor({
      visit: () => {
        throw new Error("x".repeat(1_000_000));
      },
    });
    const profile = await store.createProfile(DIRECT);
    const run = () =>
      processor.process(createJob({ profileId: profile.id, jobType: "visit" })).catch((reason: unknown) => reason);
    engine.hooks.beforeLaunch = () => {
      throw new Error("Executable doesn't exist");
    };
    expect(String(await run())).toBe("Error: INTERNAL_ERROR: Executable doesn't exist");
    engine.hooks = {};
    const error = await run();
    if (!(error instanceof Error)) throw new Error("expected an error");
    expect(error.message.length).toBeLessThan(2_100);
    expect(error.stack?.length).toBeLessThanOrEqual(8_000);
  });
});
