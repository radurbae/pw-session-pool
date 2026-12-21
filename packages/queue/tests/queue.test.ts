import { randomUUID } from "node:crypto";
import { createLogger } from "@pw-session-pool/core";
import { Job, Queue, Worker } from "bullmq";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { unusedPort } from "../../core/tests/helpers/network.js";
import { createRedisConnection, loadQueueConfig, SessionQueue } from "../src/index.js";
import { createRedisBackend, REDIS_URL } from "./helpers/backends.js";
import { startRedisGate } from "./helpers/redis-gate.js";

describe("SessionQueue without Redis", () => {
  it("answers right away that the queue is unavailable, and logs the outage once", async () => {
    const logs: string[] = [];
    const redis = createRedisConnection(`redis://:not-a-real-password@127.0.0.1:${await unusedPort()}`, {
      failFast: true,
      logger: createLogger({ write: (line) => logs.push(line) }),
    });
    const queue = new SessionQueue({ redis });
    onTestFinished(() => redis.disconnect());
    const startedAt = performance.now();
    const calls = [
      () => queue.enqueue({ profileId: "p", jobType: "visit" }),
      () => queue.enqueueBulk([{ profileId: "p", jobType: "visit" }]),
      () => queue.getJob(randomUUID()),
      () => queue.getCounts(),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    expect(performance.now() - startedAt).toBeLessThan(500);

    // Long enough for several reconnects.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Redis is unreachable");
    expect(logs[0]).not.toContain("not-a-real-password");
  });

  it("rejects invalid jobs before anything is added", async () => {
    const redis = createRedisConnection(`redis://127.0.0.1:${await unusedPort()}`);
    const queue = new SessionQueue({ redis });
    onTestFinished(() => redis.disconnect());
    const valid = { profileId: "p", jobType: "visit" };
    const invalid = [
      { ...valid, profileId: "" },
      { ...valid, jobType: "has spaces" },
      { ...valid, jobType: "x".repeat(65) },
      { ...valid, priority: -1 },
      { ...valid, priority: 2_097_152 },
      { ...valid, delayMs: 0.5 },
      { ...valid, attempts: 0 },
      { ...valid, unknownOption: true },
      { ...valid, proxyDeferrals: 0 },
    ];
    for (const input of invalid) {
      await expect(queue.enqueue(input)).rejects.toMatchObject({ code: "JOB_INVALID" });
      await expect(queue.enqueueBulk([valid, input])).rejects.toMatchObject({ code: "JOB_INVALID" });
    }
    await expect(queue.enqueue({ ...valid, payload: 1n })).rejects.toThrow("BigInt");
    await expect(queue.enqueueBulk([])).resolves.toEqual([]);
  });
});

describe("loadQueueConfig", () => {
  it("has defaults for everything but the URL, and never prints a bad one", () => {
    expect(loadQueueConfig({ REDIS_URL: "redis://127.0.0.1:6379", QUEUE_NAME: "" })).toEqual({
      redisUrl: "redis://127.0.0.1:6379",
      keyPrefix: "pwsp",
      queueName: "sessions",
      maxProxyDeferrals: 8,
      shutdownTimeoutMs: 25_000,
    });
    expect(() => loadQueueConfig({})).toThrow("REDIS_URL is required");
    for (const url of ["http://user:hunter22@host", "hunter22", "redis//hunter22"]) {
      expect(() => loadQueueConfig({ REDIS_URL: url })).toThrow("REDIS_URL must be a redis:// or rediss:// URL");
      expect(() => loadQueueConfig({ REDIS_URL: url })).not.toThrow("hunter22");
    }
    expect(() => loadQueueConfig({ REDIS_URL: "redis://h", QUEUE_NAME: "a:b" })).toThrow("QUEUE_NAME");
  });
});

describe.skipIf(REDIS_URL === undefined)("SessionQueue with real Redis", () => {
  function setup() {
    const redisUrl = REDIS_URL ?? "";
    const { redis, keyPrefix } = createRedisBackend(redisUrl);
    const queue = new SessionQueue({ redis, keyPrefix });
    onTestFinished(() => queue.close());
    return { redisUrl, redis, keyPrefix, queue };
  }

  it("stores jobs with their options and reports on them", async () => {
    const { redis, keyPrefix, queue } = setup();
    const now = Math.floor(Date.now() / 1_000);
    const { id } = await queue.enqueue({ profileId: "p1", jobType: "visit", payload: { url: "/", skipped: undefined } });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const job = await queue.getJob(id);
    expect(job).toMatchObject({
      id,
      profileId: "p1",
      jobType: "visit",
      state: "waiting",
      priority: 0,
      attemptsMade: 0,
      maxAttempts: 3,
      error: null,
      result: null,
      scheduledAt: null,
      startedAt: null,
      finishedAt: null,
    });
    expect(Math.abs((job?.createdAt ?? 0) - now)).toBeLessThanOrEqual(1);
    const raw = await redis.hgetall(`${keyPrefix}:sessions:${id}`);
    expect(JSON.parse(raw["data"] ?? "")).toEqual({
      profileId: "p1",
      jobType: "visit",
      payload: { url: "/" },
      saveStateOnSuccess: true,
    });
    expect(JSON.parse(raw["opts"] ?? "")).toMatchObject({
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: { age: 86_400, count: 5_000 },
      removeOnFail: { age: 604_800, count: 5_000 },
    });

    const delayed = await queue.enqueue({ profileId: "p1", jobType: "visit", delayMs: 60_000, attempts: 1 });
    const status = await queue.getJob(delayed.id);
    expect(status).toMatchObject({ state: "delayed", maxAttempts: 1 });
    expect(Math.abs((status?.scheduledAt ?? 0) - (now + 60))).toBeLessThanOrEqual(1);

    expect(await queue.getJob(randomUUID())).toBeNull();
    // BullMQ keeps its own data next to the jobs, under names like these.
    for (const name of ["wait", "delayed", "events", "meta", ""]) expect(await queue.getJob(name)).toBeNull();
    expect(await queue.getCounts()).toEqual({
      waiting: 1,
      prioritized: 0,
      delayed: 1,
      active: 0,
      completed: 0,
      failed: 0,
    });
  });

  it("adds many jobs at once and returns their ids in order", async () => {
    const { queue } = setup();
    const ids = await queue.enqueueBulk(
      Array.from({ length: 200 }, (_, index) => ({
        profileId: `p${index}`,
        jobType: "visit",
        ...(index % 2 === 0 ? { priority: index + 1 } : {}),
      })),
    );
    expect(new Set(ids.map(({ id }) => id)).size).toBe(200);
    expect(await queue.getJob(ids[199]?.id ?? "")).toMatchObject({ profileId: "p199", state: "waiting" });
    expect(await queue.getJob(ids[10]?.id ?? "")).toMatchObject({ profileId: "p10", state: "prioritized", priority: 11 });
    expect(await queue.getCounts()).toMatchObject({ waiting: 100, prioritized: 100 });
  });

  it("never reports a final state without the outcome, even if the job ends between two reads", async () => {
    const { redis, keyPrefix, queue } = setup();
    const bull = new Queue("sessions", { connection: redis, prefix: keyPrefix });
    const worker = new Worker("sessions", null, { connection: redis, prefix: keyPrefix });
    onTestFinished(async () => {
      await worker.close();
      await bull.close();
    });
    const readWhileJobEnds = async (end: (job: Job) => Promise<unknown>) => {
      const { id } = await queue.enqueue({ profileId: "p", jobType: "visit", attempts: 1 });
      const active = await worker.getNextJob("token");
      if (active === undefined) throw new Error("no job to run");
      expect(active.id).toBe(id);
      const getState = Job.prototype.getState;
      vi.spyOn(Job.prototype, "getState").mockImplementationOnce(async function (this: Job) {
        await end(active);
        return getState.call(this);
      });
      return queue.getJob(id);
    };

    expect(await readWhileJobEnds((job) => job.moveToCompleted({ fine: true }, "token", false))).toMatchObject({
      state: "completed",
      result: { fine: true },
      finishedAt: expect.any(Number),
    });
    expect(await readWhileJobEnds((job) => job.moveToFailed(new Error("HANDLER_ERROR: boom"), "token", false))).toMatchObject({
      state: "failed",
      attemptsMade: 1,
      error: "HANDLER_ERROR: boom",
      finishedAt: expect.any(Number),
    });

    const { id } = await queue.enqueue({ profileId: "p", jobType: "visit" });
    vi.spyOn(Job.prototype, "getState").mockImplementationOnce(async () => {
      await bull.remove(id);
      return "completed";
    });
    expect(await queue.getJob(id)).toBeNull();
  });

  it("recovers if the connection breaks while BullMQ sets up", async () => {
    const { redis, queue } = setup();
    // Once the connection is up, only BullMQ still asks for this.
    await redis.ping();
    vi.spyOn(redis, "info").mockRejectedValueOnce(new Error("Connection is closed."));
    await expect(queue.getCounts()).rejects.toThrow();
    await expect(queue.getCounts()).resolves.toMatchObject({ waiting: 0 });
  });

  it("refuses to work once it is closed", async () => {
    const { redis, keyPrefix, queue } = setup();
    await queue.getCounts();
    await queue.close();
    await expect(queue.getCounts()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });

    const unused = new SessionQueue({ redis, keyPrefix });
    const underWay = expect(unused.getCounts()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    await unused.close();
    await underWay;
  });

  it("fails fast during an outage and recovers by itself", async () => {
    const { redisUrl, keyPrefix } = setup();
    const gate = await startRedisGate(redisUrl);
    const redis = createRedisConnection(gate.url, { failFast: true });
    onTestFinished(() => redis.disconnect());
    const queue = new SessionQueue({ redis, keyPrefix });
    await vi.waitFor(() => expect(queue.getCounts()).resolves.toMatchObject({ waiting: 0 }));

    await gate.cut();
    const startedAt = performance.now();
    await expect(queue.getCounts()).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    await expect(queue.enqueue({ profileId: "p", jobType: "visit" })).rejects.toMatchObject({ code: "QUEUE_UNAVAILABLE" });
    expect(performance.now() - startedAt).toBeLessThan(500);

    await gate.restore();
    // The rejected job was not kept back and added later behind the caller's back.
    await vi.waitFor(() => expect(queue.getCounts()).resolves.toMatchObject({ waiting: 0 }), { timeout: 5_000 });
  });
});
