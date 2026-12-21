import { createId, LeaseLostError, type Logger, silentLogger, startHeartbeat } from "@pw-session-pool/core";
import { DEFAULT_KEY_PREFIX } from "./redis.js";

/** Only the owner may extend the lock. After an expiry the key can belong to someone else. */
const RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0`;

/** Only the owner may delete it, so a late release never frees somebody else's lock. */
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

/** The two commands the lock uses. Any ioredis client has them. */
export interface LockRedis {
  set(key: string, value: string, unit: "PX", ttlMs: number, mode: "NX"): Promise<"OK" | null>;
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export interface RedisProfileLockOptions {
  redis: LockRedis;
  keyPrefix?: string;
  /** How long a crashed process blocks a profile. Renewed every third of it while held. Defaults to 60 seconds. */
  ttlMs?: number;
  /** Put in front of every owner token, so a held lock can be traced back to a process. */
  ownerPrefix?: string;
  logger?: Logger;
}

export interface HeldProfileLock {
  readonly profileId: string;
  /** The value stored under the lock's key. Unique per acquisition. */
  readonly ownerToken: string;
  /** Aborts with a LeaseLostError once the lock expired or someone else holds it. */
  readonly signal: AbortSignal;
  /**
   * Stops the heartbeat and deletes the lock. Resolves to false if it was no longer ours.
   * Never rejects: if Redis fails, the lock expires by itself.
   */
  release(): Promise<boolean>;
}

/** One holder per profile across every process that shares this Redis. */
export class RedisProfileLock {
  readonly #redis: LockRedis;
  readonly #keyPrefix: string;
  readonly #ttlMs: number;
  readonly #ownerPrefix: string;
  readonly #logger: Logger;
  readonly #held = new Set<HeldProfileLock>();

  constructor(options: RedisProfileLockOptions) {
    this.#redis = options.redis;
    this.#keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#ownerPrefix = options.ownerPrefix === undefined ? "" : `${options.ownerPrefix}:`;
    this.#logger = options.logger ?? silentLogger;
    if (!Number.isInteger(this.#ttlMs) || this.#ttlMs < 1) {
      throw new RangeError("ttlMs must be a positive whole number");
    }
  }

  /** Locks this instance holds right now. */
  get heldCount(): number {
    return this.#held.size;
  }

  /** Takes the lock, or resolves to null right away if someone else has it. */
  async acquire(profileId: string): Promise<HeldProfileLock | null> {
    const key = `${this.#keyPrefix}:lock:profile:${profileId}`;
    const ownerToken = `${this.#ownerPrefix}${createId()}`;
    if ((await this.#redis.set(key, ownerToken, "PX", this.#ttlMs, "NX")) !== "OK") return null;

    const lost = new AbortController();
    const stopHeartbeat = startHeartbeat({
      ttlMs: this.#ttlMs,
      renew: async () => (await this.#redis.eval(RENEW_SCRIPT, 1, key, ownerToken, this.#ttlMs)) === 1,
      onLost: () => {
        this.#logger.error("Lost the profile lock", { profileId });
        lost.abort(new LeaseLostError(profileId));
      },
      onError: (error) => this.#logger.warn("Could not renew the profile lock, will retry", { profileId, error }),
    });

    const release = async (): Promise<boolean> => {
      stopHeartbeat();
      try {
        return (await this.#redis.eval(RELEASE_SCRIPT, 1, key, ownerToken)) === 1;
      } catch (error) {
        this.#logger.error("Could not release the profile lock, it will expire", { profileId, error });
        return false;
      } finally {
        this.#held.delete(lock);
      }
    };
    let releasing: Promise<boolean> | undefined;
    const lock: HeldProfileLock = {
      profileId,
      ownerToken,
      signal: lost.signal,
      release: () => (releasing ??= release()),
    };
    this.#held.add(lock);
    return lock;
  }

  /** Frees every lock this instance still holds. */
  async releaseAll(): Promise<void> {
    await Promise.all([...this.#held].map((lock) => lock.release()));
  }
}
