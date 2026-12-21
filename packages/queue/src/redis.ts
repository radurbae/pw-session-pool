import { type Logger, silentLogger } from "@pw-session-pool/core";
import { Redis, type RedisOptions } from "ioredis";

/** Every key this package writes starts with it. Change it to share one Redis between deployments. */
export const DEFAULT_KEY_PREFIX = "pwsp";
export const DEFAULT_QUEUE_NAME = "sessions";

export interface RedisConnectionOptions {
  /**
   * Off by default: commands wait until Redis is reachable again, which a worker needs.
   * When on, they fail right away instead, which is what an HTTP request handler needs.
   */
  failFast?: boolean;
  logger?: Logger;
}

/**
 * Connects to a `redis://` or `rediss://` URL, or with ioredis options for anything a URL
 * cannot express. The caller owns the connection and closes it last.
 */
export function createRedisConnection(target: string | RedisOptions, options: RedisConnectionOptions = {}): Redis {
  const behaviour: RedisOptions = options.failFast
    ? { maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 5_000 }
    : { maxRetriesPerRequest: null };
  const redis = typeof target === "string" ? new Redis(target, behaviour) : new Redis({ ...target, ...behaviour });
  logOutages(redis, options.logger ?? silentLogger);
  return redis;
}

/** ioredis reports every failed reconnect. One line per outage is enough. */
function logOutages(redis: Redis, logger: Logger): void {
  let isDown = false;
  redis.on("error", (error: Error) => {
    if (!isDown) logger.error("Redis is unreachable, reconnecting", { error });
    isDown = true;
  });
  redis.on("ready", () => {
    if (isDown) logger.info("Redis connection restored");
    isDown = false;
  });
}
