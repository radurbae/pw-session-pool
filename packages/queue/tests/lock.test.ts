import { setTimeout as sleep } from "node:timers/promises";
import { createLogger, hasErrorCode } from "@pw-session-pool/core";
import { describe, expect, it, vi } from "vitest";
import { type LockRedis, RedisProfileLock } from "../src/index.js";
import { BACKENDS } from "./helpers/backends.js";

const PROFILE = "profile-1";

describe.each(BACKENDS)("RedisProfileLock ($name)", ({ create }) => {
  function setup(ttlMs = 60_000) {
    const backend = create();
    const newLock = () => new RedisProfileLock({ redis: backend.connect(), keyPrefix: backend.keyPrefix, ttlMs });
    return { redis: backend.redis, key: `${backend.keyPrefix}:lock:profile:${PROFILE}`, newLock };
  }

  it("gives a profile to one owner at a time", async () => {
    const { redis, key, newLock } = setup();
    const [a, b] = [newLock(), newLock()];
    const attempts = await Promise.all([a, b, a, b].map((locks) => locks.acquire(PROFILE)));
    const held = attempts.filter((lock) => lock !== null);
    expect(held).toHaveLength(1);
    expect(a.heldCount + b.heldCount).toBe(1);
    expect(await redis.get(key)).toBe(held[0]?.ownerToken);
    expect(await redis.pttl(key)).toBeGreaterThan(55_000);

    const other = await b.acquire("profile-2");
    expect(other).not.toBeNull();

    expect(await held[0]?.release()).toBe(true);
    expect(await redis.exists(key)).toBe(0);
    const next = await b.acquire(PROFILE);
    expect(next?.ownerToken).not.toBe(held[0]?.ownerToken);
    await Promise.all([next?.release(), other?.release()]);
  });

  it("does not delete or extend a lock that expired and went to another owner", async () => {
    const { redis, key, newLock } = setup(120);
    const late = await newLock().acquire(PROFILE);
    // Stands for a process that froze until its lock had expired and was taken over.
    await redis.set(key, "another owner", "PX", 400);

    await vi.waitFor(() => expect(late?.signal.aborted).toBe(true));
    expect(hasErrorCode(late?.signal.reason, "LEASE_LOST")).toBe(true);
    expect(await redis.pttl(key)).toBeGreaterThan(120);
    expect(await late?.release()).toBe(false);
    expect(await redis.get(key)).toBe("another owner");

    await sleep(450);
    expect(await redis.exists(key)).toBe(0);
  });

  it("renews the lock for as long as it is held and stops after the release", async () => {
    const { redis, key, newLock } = setup(600);
    const lock = await newLock().acquire(PROFILE);
    await sleep(2_000);
    expect(await redis.get(key)).toBe(lock?.ownerToken);
    expect(lock?.signal.aborted).toBe(false);

    expect(await lock?.release()).toBe(true);
    expect(await redis.exists(key)).toBe(0);
    // A heartbeat that is still running would recognise its token and keep the key alive.
    await redis.set(key, lock?.ownerToken ?? "", "PX", 400);
    await sleep(800);
    expect(await redis.exists(key)).toBe(0);
    // Releasing twice must not touch a lock somebody took in between.
    await redis.set(key, "another owner");
    expect(await lock?.release()).toBe(true);
    expect(await redis.get(key)).toBe("another owner");
  });

  it("releases everything it holds at once", async () => {
    const { redis, key, newLock } = setup();
    const locks = newLock();
    await Promise.all([locks.acquire(PROFILE), locks.acquire("profile-2"), locks.acquire("profile-3")]);
    expect(locks.heldCount).toBe(3);
    await locks.releaseAll();
    expect(locks.heldCount).toBe(0);
    expect(await redis.exists(key)).toBe(0);
  });
});

describe("RedisProfileLock when Redis fails", () => {
  function setup(evaluate: LockRedis["eval"]) {
    const logs: string[] = [];
    const locks = new RedisProfileLock({
      redis: { set: async () => "OK", eval: evaluate },
      ttlMs: 90,
      logger: createLogger({ write: (line) => logs.push(line) }),
    });
    return { locks, logs };
  }

  it("keeps the session through a short outage and gives it up after a whole TTL", async () => {
    let isDown = false;
    const { locks, logs } = setup(async () => {
      if (isDown) throw new Error("connect ECONNREFUSED");
      return 1;
    });
    const lock = await locks.acquire(PROFILE);
    isDown = true;
    await sleep(50);
    isDown = false;
    await sleep(120);
    expect(lock?.signal.aborted).toBe(false);

    isDown = true;
    await vi.waitFor(() => expect(lock?.signal.aborted).toBe(true));
    expect(logs.some((line) => line.includes("will retry"))).toBe(true);
    expect(await lock?.release()).toBe(false);
    expect(locks.heldCount).toBe(0);
  });

  it("gives the session up when renewals never get an answer", async () => {
    const { locks } = setup(() => new Promise(() => undefined));
    const lock = await locks.acquire(PROFILE);
    await vi.waitFor(() => expect(lock?.signal.aborted).toBe(true), { timeout: 1_000 });
  });

  it("leaves no timer behind", async () => {
    vi.useFakeTimers();
    try {
      const { locks } = setup(async () => 1);
      const lock = await locks.acquire(PROFILE);
      expect(vi.getTimerCount()).toBe(2);
      await lock?.release();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a TTL that Redis would refuse", () => {
    const redis: LockRedis = { set: async () => "OK", eval: async () => 1 };
    for (const ttlMs of [0, -1, 1.5, Number.NaN]) {
      expect(() => new RedisProfileLock({ redis, ttlMs })).toThrow(RangeError);
    }
  });
});
