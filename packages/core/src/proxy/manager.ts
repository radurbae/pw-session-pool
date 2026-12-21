import { redactSecrets } from "../crypto/redact.js";
import { ProxyNotFoundError, ProxyUnavailableError } from "../errors.js";
import { type Logger, silentLogger } from "../logger.js";
import type { ProfileStore, ProxyHealthUpdate } from "../storage/store.js";
import type { Clock, Profile, ProxyCredentials, ProxyRecord, ResolvedProxy } from "../types.js";
import { formatProxyServer } from "./parser.js";
import { basicAuth, type ProxyProbe, probeThroughProxy } from "./probe.js";

const MAX_BACKOFF_EXPONENT = 4;
/** Below this length a username is likely an ordinary word that should stay readable in logs. */
const MIN_REDACTED_USERNAME_LENGTH = 8;

export interface ProxyManagerOptions {
  store: ProfileStore;
  /** Consecutive failures that take a proxy out of rotation. Defaults to 3. */
  failureThreshold?: number;
  /** First cooldown. Doubles with each further failure, up to 16 times. Defaults to 60. */
  baseCooldownSec?: number;
  /** Defaults to 3600. */
  maxCooldownSec?: number;
  /**
   * How long one session may take to try an unhealthy proxy after its cooldown. Meanwhile no
   * other session uses that proxy, also if the worker crashed. Should exceed the longest
   * session, or a second trial can start before the first one ends. Defaults to 180000.
   */
  probeClaimTtlMs?: number;
  /**
   * Off by default: a profile whose proxy is down fails instead of quietly changing IP.
   * When on, it is permanently rebound to another proxy of the same pool. Either way a
   * profile that requires a proxy never connects directly.
   */
  allowPoolFallbackOnStickyFailure?: boolean;
  /** Endpoint used when `probeProxy` is called without a URL. Should echo the caller's IP. */
  probeUrl?: string;
  /** Defaults to 8000. */
  probeTimeoutMs?: number;
  probe?: ProxyProbe;
  clock?: Clock;
  logger?: Logger;
}

export interface ProxyProbeResult {
  ok: boolean;
  exitIp: string | null;
  latencyMs: number | null;
  error: string | null;
  /** The proxy after its circuit breaker took the result into account. */
  proxy: ProxyRecord;
}

/** Chooses proxies, binds them to profiles and tracks their health. Fails closed. */
export class ProxyManager {
  readonly #store: ProfileStore;
  readonly #failureThreshold: number;
  readonly #baseCooldownSec: number;
  readonly #maxCooldownSec: number;
  readonly #probeClaimTtlMs: number;
  readonly #allowPoolFallback: boolean;
  readonly #probeUrl: string;
  readonly #probeTimeoutMs: number;
  readonly #probe: ProxyProbe;
  readonly #clock: Clock;
  readonly #logger: Logger;

  constructor(options: ProxyManagerOptions) {
    this.#store = options.store;
    this.#failureThreshold = options.failureThreshold ?? 3;
    this.#baseCooldownSec = options.baseCooldownSec ?? 60;
    this.#maxCooldownSec = options.maxCooldownSec ?? 3_600;
    this.#probeClaimTtlMs = options.probeClaimTtlMs ?? 180_000;
    this.#allowPoolFallback = options.allowPoolFallbackOnStickyFailure ?? false;
    this.#probeUrl = options.probeUrl ?? "https://api.ipify.org?format=json";
    this.#probeTimeoutMs = options.probeTimeoutMs ?? 8_000;
    this.#probe = options.probe ?? probeThroughProxy;
    this.#clock = options.clock ?? Date.now;
    this.#logger = options.logger ?? silentLogger;
  }

  /**
   * Returns the proxy this profile must use, binding one permanently on first use.
   * `null` means a direct connection, which only happens when `requireProxy` is false.
   *
   * If `probeClaimedUntil` is set on the result, this session is the only one trying the proxy
   * after its cooldown. Report how it went, or call `releaseProbeClaim` if nothing was learned.
   */
  async resolveForProfile(profile: Profile): Promise<ResolvedProxy | null> {
    if (profile.proxyId === null) {
      return profile.requireProxy ? this.#bindFromPool(profile) : null;
    }

    const admission = await this.#admit(profile.proxyId);
    if (admission.proxy !== null) return this.#withCredentials(admission.proxy, admission.probeClaimed);

    const { problem, retryAt } = admission;
    const context = { profileId: profile.id, proxyId: profile.proxyId, problem };
    if (!profile.requireProxy) {
      this.#logger.warn("Bound proxy is unusable, connecting directly because requireProxy is off", context);
      return null;
    }
    if (this.#allowPoolFallback) {
      this.#logger.warn("Bound proxy is unusable, rebinding the profile to another proxy", context);
      return this.#bindFromPool(profile);
    }
    throw new ProxyUnavailableError(`Proxy ${profile.proxyId} bound to profile ${profile.id} is ${problem}`, {
      retryAt,
    });
  }

  /** Lets the next session try the proxy, after a trial that says nothing about it. */
  async releaseProbeClaim(proxy: Pick<ResolvedProxy, "proxyId" | "probeClaimedUntil">): Promise<void> {
    if (proxy.probeClaimedUntil !== null) {
      await this.#store.releaseProxyProbe(proxy.proxyId, proxy.probeClaimedUntil);
    }
  }

  /** Counts a failure, and opens the circuit breaker once the threshold is reached. */
  async reportProxyFailure(proxyId: string, reason: string): Promise<ProxyRecord | null> {
    return this.#recordFailure(proxyId, reason, {});
  }

  /** Closes the circuit breaker. A proxy an operator disabled stays disabled. */
  async reportProxySuccess(proxyId: string, latencyMs?: number): Promise<ProxyRecord | null> {
    return this.#recordSuccess(proxyId, latencyMs === undefined ? {} : { lastLatencyMs: latencyMs });
  }

  /** Operator override: back to healthy, even if disabled. */
  async resetProxy(proxyId: string): Promise<ProxyRecord | null> {
    return this.#store.updateProxy(proxyId, { status: "healthy" });
  }

  /** Makes a real request through the proxy and feeds the result to the circuit breaker. */
  async probeProxy(proxyId: string, probeUrl: string = this.#probeUrl): Promise<ProxyProbeResult> {
    const proxy = await this.#store.getProxy(proxyId);
    if (proxy === null) throw new ProxyNotFoundError(proxyId);
    const resolved = await this.#withCredentials(proxy, false);
    const lastCheckedAt = this.#now();

    try {
      const { latencyMs, exitIp } = await this.#probe({
        proxy: resolved,
        url: probeUrl,
        timeoutMs: this.#probeTimeoutMs,
      });
      const updated = await this.#recordSuccess(proxyId, {
        lastCheckedAt,
        lastLatencyMs: latencyMs,
        lastExitIp: exitIp ?? proxy.lastExitIp,
      });
      return { ok: true, exitIp, latencyMs, error: null, proxy: updated ?? proxy };
    } catch (error) {
      const reason = redactSecrets(describeError(error), { secrets: proxySecrets(resolved) });
      const updated = await this.#recordFailure(proxyId, reason, { lastCheckedAt });
      return { ok: false, exitIp: null, latencyMs: null, error: reason, proxy: updated ?? proxy };
    }
  }

  async #bindFromPool(profile: Profile): Promise<ResolvedProxy> {
    // Only a profile without a proxy takes an unproven one. A bound one had better wait for its own.
    const binding = await this.#store.bindProxyFromPool(
      profile.id,
      profile.proxyId,
      profile.proxyId === null ? { probeClaimTtlMs: this.#probeClaimTtlMs } : {},
    );
    if (binding === null) {
      throw new ProxyUnavailableError(
        `No usable proxy in pool "${profile.proxyPoolTag}" for profile ${profile.id}. ` +
          "Add a proxy, or probe or reset an unhealthy one",
        { retryAt: await this.#nextTrialAt(profile) },
      );
    }
    const { proxy, probeClaimed } = binding;
    if (probeClaimed) {
      this.#logger.info("Bound profile to an unhealthy proxy to try it", { profileId: profile.id, proxyId: proxy.id });
      return this.#withCredentials(proxy, true);
    }

    // Another process may have bound a different proxy first, so check what came back.
    const admission = await this.#admit(proxy.id);
    if (admission.proxy === null) {
      throw new ProxyUnavailableError(`Proxy ${proxy.id} bound to profile ${profile.id} is ${admission.problem}`, {
        retryAt: admission.retryAt,
      });
    }
    this.#logger.info("Bound profile to proxy", { profileId: profile.id, proxyId: proxy.id });
    return this.#withCredentials(admission.proxy, admission.probeClaimed);
  }

  /** Decides whether a session may use the proxy now. After a cooldown, only one gets to try it. */
  async #admit(proxyId: string): Promise<Admission> {
    let proxy = await this.#store.getProxy(proxyId);
    if (proxy?.status === "unhealthy" && proxy.cooldownUntil !== null && proxy.cooldownUntil <= this.#now()) {
      const claimed = await this.#store.claimProxyProbe(proxyId, this.#probeClaimTtlMs);
      if (claimed !== null) return { proxy: claimed, probeClaimed: true };
      // Somebody else was faster, and may even be done by now.
      proxy = await this.#store.getProxy(proxyId);
    }

    if (proxy === null) return { proxy: null, problem: "missing" };
    if (proxy.status === "disabled") return { proxy: null, problem: "disabled" };
    if (proxy.status !== "unhealthy") return { proxy, probeClaimed: false };
    if (proxy.cooldownUntil === null) return { proxy: null, problem: "unhealthy" };
    const isCoolingDown = proxy.cooldownUntil > this.#now();
    return {
      proxy: null,
      problem: isCoolingDown
        ? `unhealthy until ${new Date(proxy.cooldownUntil * 1_000).toISOString()}`
        : "unhealthy, and another session is trying it",
      retryAt: this.#retryAt(proxy),
    };
  }

  /** When an unhealthy proxy may be usable, in epoch seconds. Undefined without a cooldown. */
  #retryAt({ cooldownUntil, probeClaimedUntil }: ProxyRecord): number | undefined {
    const now = this.#now();
    if (cooldownUntil === null || cooldownUntil > now) return cooldownUntil ?? undefined;
    // A trial usually ends long before its claim does, so do not wait for all of it.
    return Math.max(now, Math.min(probeClaimedUntil ?? now, now + this.#baseCooldownSec));
  }

  /** The earliest time at which a proxy of the profile's pool can be tried, if there is one. */
  async #nextTrialAt(profile: Profile): Promise<number | undefined> {
    if (profile.proxyId !== null) {
      const own = await this.#store.getProxy(profile.proxyId);
      return own?.status === "unhealthy" ? this.#retryAt(own) : undefined;
    }
    const { items } = await this.#store.listProxies({
      status: "unhealthy",
      poolTag: profile.proxyPoolTag,
      limit: 500,
    });
    const times = items.map((proxy) => this.#retryAt(proxy)).filter((time) => time !== undefined);
    return times.length === 0 ? undefined : Math.min(...times);
  }

  async #withCredentials(proxy: ProxyRecord, probeClaimed: boolean): Promise<ResolvedProxy> {
    const probeClaimedUntil = probeClaimed ? proxy.probeClaimedUntil : null;
    const credentials = await this.#store.getProxyCredentials(proxy.id).catch(async (error: unknown) => {
      await this.releaseProbeClaim({ proxyId: proxy.id, probeClaimedUntil });
      throw error;
    });
    if (credentials === null) throw new ProxyUnavailableError(`Proxy ${proxy.id} was deleted`);
    return {
      ...credentials,
      proxyId: proxy.id,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      server: formatProxyServer(proxy),
      probeClaimedUntil,
    };
  }

  async #recordFailure(proxyId: string, reason: string, extra: ProxyHealthUpdate): Promise<ProxyRecord | null> {
    const updated = await this.#store.updateProxyHealth(proxyId, (current) => {
      const consecutiveFailures = current.consecutiveFailures + 1;
      if (current.status === "disabled") return { ...extra, consecutiveFailures };
      if (consecutiveFailures < this.#failureThreshold) {
        return { ...extra, consecutiveFailures, status: "degraded" };
      }
      const exponent = Math.min(consecutiveFailures - this.#failureThreshold, MAX_BACKOFF_EXPONENT);
      const cooldownSec = Math.min(this.#baseCooldownSec * 2 ** exponent, this.#maxCooldownSec);
      return { ...extra, consecutiveFailures, status: "unhealthy", cooldownUntil: this.#now() + cooldownSec };
    });
    this.#logger.warn("Proxy failure recorded", {
      proxyId,
      reason,
      status: updated?.status,
      consecutiveFailures: updated?.consecutiveFailures,
      cooldownUntil: updated?.cooldownUntil,
    });
    return updated;
  }

  async #recordSuccess(proxyId: string, extra: ProxyHealthUpdate): Promise<ProxyRecord | null> {
    return this.#store.updateProxyHealth(proxyId, (current) => ({
      ...extra,
      consecutiveFailures: 0,
      cooldownUntil: null,
      // A session that finishes after an operator disabled the proxy must not re-enable it.
      status: current.status === "disabled" ? "disabled" : "healthy",
    }));
  }

  #now(): number {
    return Math.floor(this.#clock() / 1_000);
  }
}

type Admission =
  | { proxy: ProxyRecord; probeClaimed: boolean }
  | { proxy: null; problem: string; retryAt?: number | undefined };

/** Every form in which this proxy's credentials could show up in an error message. */
export function proxySecrets(proxy: ProxyCredentials): string[] {
  const { username, password } = proxy;
  if (username === null) return [];
  return [
    `${username}:${password ?? ""}`,
    basicAuth(username, password ?? "").slice("Basic ".length),
    ...(password === null ? [] : [password]),
    ...(username.length >= MIN_REDACTED_USERNAME_LENGTH ? [username] : []),
  ];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
