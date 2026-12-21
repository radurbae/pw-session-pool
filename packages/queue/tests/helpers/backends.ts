import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import RedisMock from "ioredis-mock";
import { onTestFinished } from "vitest";
import {
  createRedisConnection,
  type EnqueueInput,
  SessionQueue,
  type SessionJobState,
  type SessionWorkerOptions,
} from "../../src/index.js";
import { FakeBullQueue } from "./fake-bull.js";

export const REDIS_URL = process.env["REDIS_URL"];

export interface JobSnapshot {
  state: SessionJobState;
  attemptsMade: number;
  error: string | null;
  result: unknown;
  /** Epoch seconds. Null unless the job is delayed. */
  scheduledAt: number | null;
}

/** A queue and the Redis behind it, isolated per test by a random key prefix. */
export interface QueueBackend {
  keyPrefix: string;
  redis: Redis;
  connect(): Redis;
  enqueue(input: EnqueueInput): Promise<string>;
  getJob(id: string): Promise<JobSnapshot>;
  workerOptions: Pick<SessionWorkerOptions, "createBullWorker">;
}

export const BACKENDS: { name: string; create: () => QueueBackend }[] = [
  { name: "in memory", create: createMemoryBackend },
  ...(REDIS_URL === undefined ? [] : [{ name: "real Redis", create: () => createRedisBackend(REDIS_URL) }]),
];

function uniquePrefix(): string {
  return `pwsp-test-${randomUUID()}`;
}

function createMemoryBackend(): QueueBackend {
  const queue = new FakeBullQueue();
  // Every instance for the same host sees the same data, like connections to one server.
  const host = randomUUID();
  const connect = (): Redis => {
    const redis = new RedisMock({ host });
    onTestFinished(() => redis.disconnect());
    return redis;
  };
  return {
    keyPrefix: uniquePrefix(),
    redis: connect(),
    connect,
    enqueue: async (input) => queue.add(input),
    getJob: async (id) => {
      const { state, attemptsMade, error, result, dueAt } = queue.get(id);
      return {
        state,
        attemptsMade,
        error,
        result,
        scheduledAt: state === "delayed" ? Math.floor(dueAt / 1_000) : null,
      };
    },
    workerOptions: { createBullWorker: queue.createWorker },
  };
}

export function createRedisBackend(url: string): QueueBackend {
  const keyPrefix = uniquePrefix();
  const connect = (): Redis => {
    const redis = createRedisConnection(url);
    onTestFinished(() => redis.disconnect());
    return redis;
  };
  const redis = connect();
  onTestFinished(() => deleteKeys(redis, `${keyPrefix}:*`));
  const queue = new SessionQueue({ redis, keyPrefix, retryDelayMs: 20 });
  onTestFinished(() => queue.close());
  return {
    keyPrefix,
    redis,
    connect,
    enqueue: async (input) => (await queue.enqueue(input)).id,
    getJob: async (id) => {
      const job = await queue.getJob(id);
      if (job === null) throw new Error(`job ${id} disappeared`);
      return job;
    },
    workerOptions: {},
  };
}

async function deleteKeys(redis: Redis, pattern: string): Promise<void> {
  for await (const keys of redis.scanStream({ match: pattern, count: 500 })) {
    if (keys.length > 0) await redis.del(...keys);
  }
}
