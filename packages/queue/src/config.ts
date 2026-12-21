import { parseEnv } from "@pw-session-pool/core";
import { z } from "zod";
import { DEFAULT_MAX_PROXY_DEFERRALS } from "./processor.js";
import { DEFAULT_KEY_PREFIX, DEFAULT_QUEUE_NAME } from "./redis.js";

const keyPart = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "must be 1 to 64 letters, digits, dots, dashes or underscores");

const envSchema = z.object({
  REDIS_URL: z.url({ protocol: /^rediss?$/, error: "must be a redis:// or rediss:// URL" }),
  REDIS_KEY_PREFIX: keyPart.default(DEFAULT_KEY_PREFIX),
  QUEUE_NAME: keyPart.default(DEFAULT_QUEUE_NAME),
  PROXY_MAX_DEFERRALS: z.coerce.number().int().min(0).max(1_000).default(DEFAULT_MAX_PROXY_DEFERRALS),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().max(600_000).default(25_000),
});

/** Settings shared by everything that talks to the queue. */
export interface QueueConfig {
  redisUrl: string;
  keyPrefix: string;
  queueName: string;
  /** How often a job waits for its proxy to recover before it fails. */
  maxProxyDeferrals: number;
  /** How long a process waits for running work before it stops. */
  shutdownTimeoutMs: number;
}

export function loadQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
  const values = parseEnv(envSchema, env);
  return {
    redisUrl: values.REDIS_URL,
    keyPrefix: values.REDIS_KEY_PREFIX,
    queueName: values.QUEUE_NAME,
    maxProxyDeferrals: values.PROXY_MAX_DEFERRALS,
    shutdownTimeoutMs: values.SHUTDOWN_TIMEOUT_MS,
  };
}
