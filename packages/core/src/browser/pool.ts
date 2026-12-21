import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import { MAX_TIMER_MS, startHeartbeat, withDeadline } from "../async.js";
import { redactSecrets } from "../crypto/redact.js";
import {
  hasErrorCode,
  JobTimeoutError,
  LeaseLostError,
  PoolClosedError,
  ProfileLockedError,
  ProfileNotFoundError,
  ProfileUnavailableError,
  ProxyConnectionError,
  SessionAbortedError,
  SessionPoolError,
} from "../errors.js";
import { createId } from "../ids.js";
import { type Logger, silentLogger } from "../logger.js";
import { type ProxyManager, proxySecrets } from "../proxy/manager.js";
import type { LeaseResult, ProfileStore, SaveStateResult } from "../storage/store.js";
import type { Profile, ResolvedProxy, StorageState } from "../types.js";
import { type BrowserEngineAdapter, PlaywrightAdapter } from "./adapter.js";
import { findProxyFault, NavigationFaultMonitor, ProxyTrafficMonitor } from "./proxy-faults.js";
import { type BrowserLoan, BrowserRecycler } from "./recycler.js";
import { Semaphore } from "./semaphore.js";

export interface BrowserPoolOptions {
  store: ProfileStore;
  proxyManager: ProxyManager;
  /** Defaults to Playwright's Chromium. */
  engine?: BrowserEngineAdapter;
  /** Defaults to true. */
  headless?: boolean;
  /** Extra command line switches for the browser. */
  launchArgs?: readonly string[];
  /** Upper bound on open contexts, and with it on memory. Defaults to 6. */
  maxConcurrentContexts?: number;
  /** Sessions a browser serves before it is replaced. Defaults to 50. */
  maxJobsPerBrowser?: number;
  /** Age at which a browser is replaced. Defaults to 30 minutes. */
  maxBrowserAgeMs?: number;
  /** Time limit for the handler. Defaults to 2 minutes. */
  jobTimeoutMs?: number;
  /** Time limit for launching the browser and opening the context. Defaults to 45 seconds. */
  setupTimeoutMs?: number;
  /** Time limit for reading the state and for closing a context or browser. Defaults to 10 seconds. */
  closeTimeoutMs?: number;
  /**
   * Saves IndexedDB with the session, and restores it. Many sites keep their login there, such as
   * those using Firebase Authentication. Playwright cannot copy every value: `Blob` and `CryptoKey`
   * come back empty. Set to false for sites that depend on those. Defaults to true.
   */
  includeIndexedDB?: boolean;
  /** How long a crashed process blocks its profiles. Renewed while a session runs. Defaults to 60 seconds. */
  leaseTtlMs?: number;
  logger?: Logger;
}

export interface SessionContext {
  page: Page;
  context: BrowserContext;
  profile: Profile;
  /** Aborts on timeout, shutdown or loss of the profile lock. Pass it to any non-Playwright work. */
  signal: AbortSignal;
}

export type SessionHandler<T> = (session: SessionContext) => Promise<T> | T;

export interface SessionOptions {
  /** Identifies this session as the lease owner. Defaults to a random id. */
  owner?: string;
  /** Overrides the pool's handler time limit. */
  jobTimeoutMs?: number;
  /** Set to false for sessions that must not change the saved state. Defaults to true. */
  saveStateOnSuccess?: boolean;
  /** Lets a login handler run on a profile in `needs_reauth`. Success returns it to `idle`. */
  allowNeedsReauth?: boolean;
  /** Aborting it ends the session without saving state. */
  signal?: AbortSignal;
  /** Called once the profile is exclusively held, before waiting for a browser slot. */
  onLeased?: (profile: Profile) => void | Promise<void>;
  /** Called with the proxy the session is about to use, or null for a direct connection. */
  onProxyResolved?: (proxyId: string | null) => void;
}

export interface SessionOutcome<T> {
  result: T;
  proxyId: string | null;
  /** Null if saving was turned off. */
  savedState: SaveStateResult | null;
  durationMs: number;
}

export interface PoolStats {
  engine: string;
  activeContexts: number;
  waitingSessions: number;
  maxConcurrentContexts: number;
  activeBrowsers: number;
  drainingBrowsers: number;
  browsersLaunched: number;
}

/**
 * Runs handlers inside isolated, stateful browser contexts. Enforces one session per profile,
 * a fixed number of contexts, the profile's proxy policy, and cleanup on every exit path.
 */
export class BrowserPool {
  readonly #store: ProfileStore;
  readonly #proxyManager: ProxyManager;
  readonly #engineName: string;
  readonly #logger: Logger;
  readonly #jobTimeoutMs: number;
  readonly #setupTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #includeIndexedDB: boolean;
  readonly #leaseTtlMs: number;
  readonly #slots: Semaphore;
  readonly #browsers: BrowserRecycler;
  readonly #sessions = new Set<Promise<unknown>>();
  /** Aborted first on shutdown: turns away sessions that have not started yet. */
  readonly #intake = new AbortController();
  /** Aborted when draining takes too long: ends sessions that are still running. */
  readonly #shutdown = new AbortController();
  #openContexts = 0;
  #closing: Promise<void> | null = null;

  constructor(options: BrowserPoolOptions) {
    const engine = options.engine ?? new PlaywrightAdapter();
    this.#store = options.store;
    this.#proxyManager = options.proxyManager;
    this.#engineName = engine.name;
    this.#logger = options.logger ?? silentLogger;
    this.#jobTimeoutMs = positiveInt("jobTimeoutMs", options.jobTimeoutMs ?? 120_000);
    this.#setupTimeoutMs = positiveInt("setupTimeoutMs", options.setupTimeoutMs ?? 45_000);
    this.#closeTimeoutMs = positiveInt("closeTimeoutMs", options.closeTimeoutMs ?? 10_000);
    this.#includeIndexedDB = options.includeIndexedDB ?? true;
    this.#leaseTtlMs = positiveInt("leaseTtlMs", options.leaseTtlMs ?? 60_000);
    this.#slots = new Semaphore(positiveInt("maxConcurrentContexts", options.maxConcurrentContexts ?? 6));
    this.#browsers = new BrowserRecycler({
      launch: () => engine.launch({ headless: options.headless ?? true, args: options.launchArgs ?? [] }),
      maxJobsPerBrowser: positiveInt("maxJobsPerBrowser", options.maxJobsPerBrowser ?? 50),
      maxBrowserAgeMs: positiveInt("maxBrowserAgeMs", options.maxBrowserAgeMs ?? 30 * 60 * 1_000),
      closeTimeoutMs: this.#closeTimeoutMs,
      logger: this.#logger,
    });
  }

  get stats(): PoolStats {
    return {
      engine: this.#engineName,
      activeContexts: this.#openContexts,
      waitingSessions: this.#slots.waiting,
      maxConcurrentContexts: this.#slots.capacity,
      ...this.#browsers.stats,
    };
  }

  /**
   * Opens the profile in its own context, runs the handler and saves the resulting state.
   *
   * State is saved only if the handler succeeds while this session still holds the profile.
   * Every error that leaves this method has credentials removed.
   */
  async withProfileSession<T>(
    profileId: string,
    handler: SessionHandler<T>,
    options: SessionOptions = {},
  ): Promise<SessionOutcome<T>> {
    if (this.#intake.signal.aborted) throw new PoolClosedError();
    const session = this.#runLeased(profileId, handler, options);
    this.#sessions.add(session);
    try {
      return await session;
    } finally {
      this.#sessions.delete(session);
    }
  }

  /**
   * Stops accepting sessions, lets running ones finish and save, then closes every browser.
   * Sessions still running after `drainTimeoutMs` are aborted without saving.
   */
  close(options: { drainTimeoutMs?: number } = {}): Promise<void> {
    this.#closing ??= this.#drainAndClose(options.drainTimeoutMs ?? 25_000);
    return this.#closing;
  }

  async #drainAndClose(drainTimeoutMs: number): Promise<void> {
    this.#intake.abort(new PoolClosedError());
    const settled = Promise.allSettled([...this.#sessions]);
    try {
      await withDeadline(settled, {
        timeoutMs: drainTimeoutMs,
        onTimeout: () => new SessionAbortedError("The pool shut down before the session finished"),
      });
    } catch (reason) {
      this.#logger.warn("Aborting sessions that did not finish in time", { sessions: this.#sessions.size });
      this.#shutdown.abort(reason);
      await settled;
    }
    await this.#browsers.close();
  }

  async #runLeased<T>(
    profileId: string,
    handler: SessionHandler<T>,
    options: SessionOptions,
  ): Promise<SessionOutcome<T>> {
    const owner = options.owner ?? createId();
    const lease = await this.#store.acquireLease({
      profileId,
      owner,
      ttlMs: this.#leaseTtlMs,
      allowNeedsReauth: options.allowNeedsReauth ?? false,
    });
    if (!lease.acquired) throw describeLeaseFailure(profileId, lease);

    const abort = new AbortController();
    const unlink = linkAbort(abort, [options.signal, this.#shutdown.signal]);
    const stopHeartbeat = startHeartbeat({
      ttlMs: this.#leaseTtlMs,
      renew: () => this.#store.renewLease(profileId, owner, this.#leaseTtlMs),
      onLost: () => abort.abort(new LeaseLostError(profileId)),
      onError: (error) => this.#logger.warn("Could not renew the profile lease, will retry", { profileId, error }),
    });

    let nextStatus: "idle" | "needs_reauth" = lease.previousStatus === "needs_reauth" ? "needs_reauth" : "idle";
    try {
      await options.onLeased?.(lease.profile);
      const releaseSlot = await this.#acquireSlot(abort.signal);
      try {
        const outcome = await this.#runSession(profileId, owner, handler, options, abort);
        nextStatus = "idle";
        return outcome;
      } finally {
        releaseSlot();
      }
    } catch (error) {
      if (hasErrorCode(error, "SESSION_EXPIRED")) nextStatus = "needs_reauth";
      throw error;
    } finally {
      stopHeartbeat();
      unlink();
      await this.#releaseLease(profileId, owner, nextStatus);
    }
  }

  async #acquireSlot(signal: AbortSignal): Promise<() => void> {
    const waiting = new AbortController();
    const unlink = linkAbort(waiting, [this.#intake.signal, signal]);
    try {
      return await this.#slots.acquire(waiting.signal);
    } finally {
      unlink();
    }
  }

  async #releaseLease(profileId: string, owner: string, nextStatus: "idle" | "needs_reauth"): Promise<void> {
    try {
      await this.#store.releaseLease(profileId, owner, nextStatus);
    } catch (error) {
      // The outcome of the session stands. The profile frees itself when the lease expires.
      this.#logger.error("Could not release the profile lease", { profileId, error });
    }
  }

  async #runSession<T>(
    profileId: string,
    owner: string,
    handler: SessionHandler<T>,
    options: SessionOptions,
    abort: AbortController,
  ): Promise<SessionOutcome<T>> {
    const startedAt = performance.now();
    // Read again: the wait for a slot may have been long enough for an operator to change things.
    const profile = await this.#store.getProfile(profileId);
    if (profile === null) throw new ProfileNotFoundError(profileId);

    const proxy = await this.#proxyManager.resolveForProfile(profile);
    options.onProxyResolved?.(proxy?.proxyId ?? null);
    try {
      return await this.#runThroughProxy(profile, proxy, owner, handler, options, abort, startedAt);
    } finally {
      // A trial that said nothing about the proxy must not keep it blocked. After a report, this
      // changes nothing.
      if (proxy !== null) await this.#reportProxyHealth(() => this.#proxyManager.releaseProbeClaim(proxy));
    }
  }

  async #runThroughProxy<T>(
    profile: Profile,
    proxy: ResolvedProxy | null,
    owner: string,
    handler: SessionHandler<T>,
    options: SessionOptions,
    abort: AbortController,
    startedAt: number,
  ): Promise<SessionOutcome<T>> {
    const profileId = profile.id;
    const secrets = proxy === null ? [] : proxySecrets(proxy);
    const stored = await this.#store.loadState(profileId);

    let monitor: NavigationFaultMonitor | undefined;
    let proxyWorked = false;
    try {
      const { result, savedState } = await this.#withContext(
        toContextOptions(profile, proxy, stored?.state),
        abort,
        async (context, page) => {
          monitor = new NavigationFaultMonitor(page);
          const traffic = proxy === null ? null : new ProxyTrafficMonitor(context);
          const value = await this.#runHandler(handler, { page, context, profile, signal: abort.signal }, options, abort);
          proxyWorked = traffic?.sawResponse === true && monitor.fault === null;
          const save = options.saveStateOnSuccess ?? true;
          return { result: value, savedState: save ? await this.#persistState(context, profileId, owner, abort) : null };
        },
      );
      if (proxy !== null && proxyWorked) {
        await this.#reportProxyHealth(() => this.#proxyManager.reportProxySuccess(proxy.proxyId));
      }
      return {
        result,
        proxyId: proxy?.proxyId ?? null,
        savedState,
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      const safe = redactSecrets(toError(error), { secrets });
      if (proxy === null || isNotProxyRelated(error)) throw safe;
      const fault = findProxyFault(error, proxy) ?? monitor?.fault ?? null;
      if (fault === null) throw safe;
      await this.#reportProxyHealth(() => this.#proxyManager.reportProxyFailure(proxy.proxyId, fault));
      throw new ProxyConnectionError(`Proxy ${proxy.proxyId} failed: ${fault}`, { cause: safe });
    }
  }

  /** Opens a context, runs `use` and closes the context again no matter how `use` ends. */
  async #withContext<T>(
    contextOptions: BrowserContextOptions,
    abort: AbortController,
    use: (context: BrowserContext, page: Page) => Promise<T>,
  ): Promise<T> {
    const setupDeadline = { timeoutMs: this.#setupTimeoutMs, signal: abort.signal, onTimeout: () => this.#setupTimeout() };
    const loan = await withDeadline(this.#browsers.checkout(), {
      ...setupDeadline,
      dispose: (late) => late.release(),
    });
    const unlink = linkAbort(abort, [loan.crashed]);
    try {
      const context = await withDeadline(loan.instance.newContext(contextOptions), {
        ...setupDeadline,
        dispose: (late) => void this.#closeContext(late, loan),
      }).catch((error: unknown) => {
        if (hasErrorCode(error, "SETUP_TIMEOUT")) loan.retire("stopped responding");
        throw error;
      });
      this.#openContexts += 1;
      try {
        const page = await withDeadline(context.newPage(), setupDeadline);
        return await use(context, page);
      } finally {
        await this.#closeContext(context, loan);
        this.#openContexts -= 1;
      }
    } finally {
      unlink();
      loan.release();
    }
  }

  #runHandler<T>(
    handler: SessionHandler<T>,
    session: SessionContext,
    options: SessionOptions,
    abort: AbortController,
  ): Promise<T> {
    const timeoutMs = positiveInt("jobTimeoutMs", options.jobTimeoutMs ?? this.#jobTimeoutMs);
    const work = Promise.resolve().then(() => handler(session));
    return withDeadline(work, {
      timeoutMs,
      signal: abort.signal,
      onTimeout: () => {
        const error = new JobTimeoutError(timeoutMs);
        abort.abort(error);
        return error;
      },
    });
  }

  async #persistState(
    context: BrowserContext,
    profileId: string,
    owner: string,
    abort: AbortController,
  ): Promise<SaveStateResult> {
    try {
      const state = await withDeadline(context.storageState({ indexedDB: this.#includeIndexedDB }), {
        timeoutMs: this.#closeTimeoutMs,
        signal: abort.signal,
        onTimeout: () => new Error(`Reading the session state took longer than ${this.#closeTimeoutMs} ms`),
      });
      abort.signal.throwIfAborted();
      return await this.#store.saveState(profileId, state, { leaseOwner: owner });
    } catch (error) {
      if (abort.signal.aborted || hasErrorCode(error, "LEASE_LOST")) throw error;
      // Reporting success here would hide that the next run starts from an outdated session.
      const hint = String(error).includes("IndexedDB") ? ". Set includeIndexedDB to false to save it without IndexedDB" : "";
      throw new SessionPoolError(
        "STATE_PERSIST_FAILED",
        `The handler succeeded but its session state was not saved${hint}`,
        { cause: error },
      );
    }
  }

  async #closeContext(context: BrowserContext, loan: BrowserLoan): Promise<void> {
    const close = async (): Promise<void> => {
      await Promise.allSettled(context.pages().map((page) => page.close()));
      await context.close();
    };
    try {
      await withDeadline(close(), {
        timeoutMs: this.#closeTimeoutMs,
        onTimeout: () => new Error(`Context did not close within ${this.#closeTimeoutMs} ms`),
      });
    } catch (error) {
      // Retiring the browser guarantees the leaked context dies with its process.
      this.#logger.warn("Context did not close cleanly, replacing its browser", { error });
      loan.retire("context did not close");
    }
  }

  async #reportProxyHealth(report: () => Promise<unknown>): Promise<void> {
    try {
      await report();
    } catch (error) {
      this.#logger.error("Could not record proxy health", { error });
    }
  }

  #setupTimeout(): SessionPoolError {
    return new SessionPoolError("SETUP_TIMEOUT", `The browser was not ready within ${this.#setupTimeoutMs} ms`);
  }
}

function toContextOptions(
  profile: Profile,
  proxy: ResolvedProxy | null,
  state: StorageState | undefined,
): BrowserContextOptions {
  const { userAgent, ...environment } = profile.contextConfig;
  const options: BrowserContextOptions = { ...environment };
  if (userAgent !== null) options.userAgent = userAgent;
  if (state !== undefined) options.storageState = state;
  if (proxy !== null) {
    options.proxy = { server: proxy.server };
    if (proxy.username !== null) options.proxy.username = proxy.username;
    if (proxy.password !== null) options.proxy.password = proxy.password;
  }
  return options;
}

function describeLeaseFailure(profileId: string, lease: Extract<LeaseResult, { acquired: false }>): Error {
  switch (lease.reason) {
    case "not_found":
      return new ProfileNotFoundError(profileId);
    case "locked":
      return new ProfileLockedError(profileId);
    case "disabled":
      return new ProfileUnavailableError("PROFILE_DISABLED", `Profile ${profileId} is disabled`);
    case "needs_reauth":
      return new ProfileUnavailableError(
        "PROFILE_NEEDS_REAUTH",
        `Profile ${profileId} needs to log in again before it can run`,
      );
    case "cooldown":
      return new ProfileUnavailableError("PROFILE_COOLDOWN", `Profile ${profileId} is cooling down`, lease.retryAt);
  }
}

/** Outcomes that say nothing about the proxy, even if a request also failed along the way. */
function isNotProxyRelated(error: unknown): boolean {
  return (["SESSION_EXPIRED", "SESSION_ABORTED", "LEASE_LOST", "BROWSER_CRASHED", "POOL_CLOSED"] as const).some((code) =>
    hasErrorCode(error, code),
  );
}

/** Aborts `target` as soon as any source aborts. Returns a function that removes the listeners. */
function linkAbort(target: AbortController, sources: readonly (AbortSignal | undefined)[]): () => void {
  const listeners = sources
    .filter((source) => source !== undefined)
    .map((source) => {
      const listener = (): void => target.abort(toAbortReason(source.reason));
      if (source.aborted) listener();
      else source.addEventListener("abort", listener, { once: true });
      return () => source.removeEventListener("abort", listener);
    });
  return () => {
    for (const remove of listeners) remove();
  };
}

function toAbortReason(reason: unknown): SessionPoolError {
  return reason instanceof SessionPoolError ? reason : new SessionAbortedError(undefined, { cause: reason });
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(`Handler threw a non-error value: ${String(value)}`);
}

function positiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be a whole number between 1 and ${MAX_TIMER_MS}`);
  }
  return value;
}
