import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BrowserPool,
  type BrowserPoolOptions,
  createLogger,
  JobTimeoutError,
  type Profile,
  ProfileLockedError,
  ProxyConnectionError,
  ProxyManager,
  ProxyUnavailableError,
  SessionAbortedError,
  SessionExpiredError,
  type SessionHandler,
  type SqliteProfileStore,
  startHeartbeat,
} from "../src/index.js";
import { Semaphore } from "../src/browser/semaphore.js";
import { createState, createStore, deferred, randomSecret } from "./helpers/core.js";
import { FakeEngine, fakeOf } from "./helpers/fake-engine.js";

const DIRECT = { requireProxy: false };

function setup(options: Partial<BrowserPoolOptions> = {}) {
  const store = createStore();
  const proxyManager = new ProxyManager({ store });
  const engine = new FakeEngine();
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", write: (line) => logs.push(line) });
  const pool = new BrowserPool({ store, proxyManager, engine, logger, closeTimeoutMs: 200, ...options });
  onTestFinished(() => pool.close({ drainTimeoutMs: 1 }));
  return { store, proxyManager, engine, pool, logs };
}

const never = () => new Promise<never>(() => undefined);

async function statusOf(store: SqliteProfileStore, profile: Profile): Promise<string | undefined> {
  return (await store.getProfile(profile.id))?.status;
}

async function storedCookie(store: SqliteProfileStore, profile: Profile): Promise<string | undefined> {
  return (await store.loadState(profile.id))?.state.cookies[0]?.value;
}

describe("concurrency", () => {
  it("never opens more contexts than configured", async () => {
    const { store, engine, pool } = setup({ maxConcurrentContexts: 3 });
    const profiles = await Promise.all(Array.from({ length: 20 }, () => store.createProfile(DIRECT)));
    const order: number[] = [];
    const results = await Promise.all(
      profiles.map((profile, index) =>
        pool.withProfileSession(profile.id, async () => {
          order.push(index);
          expect(pool.stats.activeContexts).toBeLessThanOrEqual(3);
          await new Promise((resolve) => setTimeout(resolve, 2));
          return index;
        }),
      ),
    );
    expect(results.map((outcome) => outcome.result)).toEqual(profiles.map((_, index) => index));
    expect(engine.peakOpenContexts).toBe(3);
    expect(engine.openContexts).toBe(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(pool.stats).toMatchObject({ activeContexts: 0, waitingSessions: 0, maxConcurrentContexts: 3 });
  });

  it("hands slots over in order and survives cancelled waiters and double release", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquire();
    const cancelled = new AbortController();
    const granted: string[] = [];
    const first = semaphore.acquire().then((done) => (granted.push("first"), done));
    const gone = semaphore.acquire(cancelled.signal);
    const second = semaphore.acquire().then((done) => (granted.push("second"), done));
    cancelled.abort(new Error("changed my mind"));
    await expect(gone).rejects.toThrow("changed my mind");
    expect(semaphore.waiting).toBe(2);

    release();
    release();
    const releaseFirst = await first;
    expect(granted).toEqual(["first"]);
    expect(semaphore.active).toBe(1);
    releaseFirst();
    (await second)();
    expect(granted).toEqual(["first", "second"]);
    expect(semaphore.active).toBe(0);
    expect(() => new Semaphore(0)).toThrow(RangeError);
  });

  it("lets only one session at a time use a profile", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    const started = deferred();
    const first = pool.withProfileSession(profile.id, async () => {
      started.resolve();
      await gate.promise;
    });
    await started.promise;
    await expect(pool.withProfileSession(profile.id, () => "second")).rejects.toThrow(ProfileLockedError);
    expect(engine.contexts).toHaveLength(1);
    gate.resolve();
    await first;
    expect((await pool.withProfileSession(profile.id, () => "third")).result).toBe("third");
  });
});

describe("browser recycling", () => {
  it("shares one launch between sessions that start together", async () => {
    const { store, engine, pool } = setup();
    const profiles = await Promise.all(Array.from({ length: 5 }, () => store.createProfile(DIRECT)));
    await Promise.all(profiles.map((profile) => pool.withProfileSession(profile.id, () => undefined)));
    expect(engine.browsers).toHaveLength(1);
  });

  it("replaces a browser after maxJobsPerBrowser sessions", async () => {
    const { store, engine, pool } = setup({ maxJobsPerBrowser: 3 });
    const profile = await store.createProfile(DIRECT);
    for (let count = 0; count < 7; count += 1) await pool.withProfileSession(profile.id, () => undefined);
    expect(engine.browsers.map((browser) => browser.contexts.length)).toEqual([3, 3, 1]);
    expect(engine.browsers.map((browser) => browser.connected)).toEqual([false, false, true]);
  });

  it("drains: a browser over its limit stays open until its last session ends", async () => {
    const { store, engine, pool } = setup({ maxJobsPerBrowser: 2 });
    const [slow, quick, next] = await Promise.all([1, 2, 3].map(() => store.createProfile(DIRECT)));
    if (!slow || !quick || !next) throw new Error("missing profiles");
    const gate = deferred();
    const started = deferred();
    const running = pool.withProfileSession(slow.id, async () => {
      started.resolve();
      await gate.promise;
      return "finished normally";
    });
    await started.promise;
    await pool.withProfileSession(quick.id, () => undefined);
    await pool.withProfileSession(next.id, () => undefined);

    expect(engine.browsers.map((browser) => browser.connected)).toEqual([true, true]);
    expect(pool.stats).toMatchObject({ activeBrowsers: 2, drainingBrowsers: 1, browsersLaunched: 2 });
    gate.resolve();
    expect((await running).result).toBe("finished normally");
    await vi.waitFor(() => expect(engine.browsers[0]?.connected).toBe(false));
    expect(engine.browsers[1]?.connected).toBe(true);
  });

  it("closes an idle browser once it reaches the age limit", async () => {
    const { store, engine, pool } = setup({ maxBrowserAgeMs: 30 });
    const profile = await store.createProfile(DIRECT);
    await pool.withProfileSession(profile.id, () => undefined);
    await vi.waitFor(() => expect(engine.browsers[0]?.connected).toBe(false));
    expect(pool.stats.activeBrowsers).toBe(0);
    await pool.withProfileSession(profile.id, () => undefined);
    expect(engine.browsers).toHaveLength(2);
  });

  it("recovers from a failed launch", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    engine.hooks.beforeLaunch = () => Promise.reject(new Error("Executable doesn't exist"));
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toThrow("Executable doesn't exist");
    expect(await statusOf(store, profile)).toBe("idle");
    engine.hooks = {};
    expect((await pool.withProfileSession(profile.id, () => "ok")).result).toBe("ok");
  });

  it("stops relaunching browsers that die immediately", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const launch = engine.launch.bind(engine);
    vi.spyOn(engine, "launch").mockImplementation(async (options) => {
      const browser = await launch(options);
      engine.browsers.at(-1)?.disconnect();
      return browser;
    });
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toMatchObject({ code: "BROWSER_CRASHED" });
    expect(engine.browsers).toHaveLength(3);
  });

  it("fails a session at once when its browser crashes, and replaces the browser", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const session = pool.withProfileSession(profile.id, () => {
      engine.browsers[0]?.disconnect();
      return never();
    });
    await expect(session).rejects.toMatchObject({ code: "BROWSER_CRASHED" });
    expect(await statusOf(store, profile)).toBe("idle");
    expect((await pool.withProfileSession(profile.id, () => "ok")).result).toBe("ok");
    expect(engine.browsers).toHaveLength(2);
  });
});

describe("context setup", () => {
  it("applies the profile's environment, proxy and decrypted state", async () => {
    const { store, engine, pool } = setup({ headless: false, launchArgs: ["--lang=id"] });
    const password = randomSecret();
    const proxy = await store.createProxy({ protocol: "http", host: "proxy.test", port: 8080, username: "user", password });
    const profile = await store.createProfile({
      proxyId: proxy.id,
      contextConfig: { locale: "id-ID", timezoneId: "Asia/Jakarta", viewport: { width: 1280, height: 720 } },
    });
    await store.saveState(profile.id, createState("restored"));

    const outcome = await pool.withProfileSession(profile.id, ({ profile: seen }) => seen.id);
    expect(outcome).toMatchObject({ result: profile.id, proxyId: proxy.id, savedState: { changed: false, stateVersion: 1 } });
    expect(engine.launches).toEqual([{ headless: false, args: ["--lang=id"] }]);
    expect(engine.contexts[0]?.options).toEqual({
      ...profile.contextConfig,
      proxy: { server: "http://proxy.test:8080", username: "user", password },
      storageState: createState("restored"),
    });
  });

  it("leaves the user agent to the engine when the profile says so", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile({ ...DIRECT, contextConfig: { userAgent: null } });
    await pool.withProfileSession(profile.id, () => undefined);
    expect(engine.contexts[0]?.options).not.toHaveProperty("userAgent");
    expect(engine.contexts[0]?.options).not.toHaveProperty("proxy");
  });

  it("never opens a context when a required proxy is unavailable", async () => {
    const { store, proxyManager, engine, pool } = setup();
    const unbound = await store.createProfile();
    await expect(pool.withProfileSession(unbound.id, () => undefined)).rejects.toThrow(ProxyUnavailableError);

    const proxy = await store.createProxy({ protocol: "http", host: "proxy.test", port: 80 });
    const bound = await store.createProfile({ proxyId: proxy.id });
    for (let count = 0; count < 3; count += 1) await proxyManager.reportProxyFailure(proxy.id, "down");
    const handler = vi.fn();
    await expect(pool.withProfileSession(bound.id, handler)).rejects.toMatchObject({ code: "PROXY_UNAVAILABLE" });

    expect(handler).not.toHaveBeenCalled();
    expect(engine.browsers).toHaveLength(0);
    expect(await statusOf(store, bound)).toBe("idle");
  });

  it("sees a proxy that was disabled while the session waited for a slot", async () => {
    const { store, engine, pool } = setup({ maxConcurrentContexts: 1 });
    const proxy = await store.createProxy({ protocol: "http", host: "proxy.test", port: 80 });
    const [busy, queued] = [await store.createProfile(DIRECT), await store.createProfile({ proxyId: proxy.id })];
    const gate = deferred();
    const first = pool.withProfileSession(busy.id, () => gate.promise);
    const second = pool.withProfileSession(queued.id, () => undefined);
    await vi.waitFor(() => expect(pool.stats.waitingSessions).toBe(1));
    await store.updateProxy(proxy.id, { status: "disabled" });
    gate.resolve();
    await first;
    await expect(second).rejects.toThrow(ProxyUnavailableError);
    expect(engine.contexts).toHaveLength(1);
  });

  it("closes a context that arrives after the setup deadline and replaces the browser", async () => {
    const { store, engine, pool } = setup({ setupTimeoutMs: 30 });
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    engine.hooks.beforeNewContext = () => gate.promise;
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toMatchObject({ code: "SETUP_TIMEOUT" });
    gate.resolve();
    await vi.waitFor(() => expect(engine.contexts[0]?.closed).toBe(true));
    await vi.waitFor(() => expect(engine.browsers[0]?.connected).toBe(false));
  });

  it("refuses to start from an empty session when the stored one cannot be decrypted", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("precious"));
    vi.spyOn(store, "loadState").mockRejectedValueOnce(Object.assign(new Error("bad key"), { code: "VAULT_DECRYPTION_FAILED" }));
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toThrow("bad key");
    expect(engine.contexts).toHaveLength(0);
    expect(await storedCookie(store, profile)).toBe("precious");
  });
});

describe("state persistence", () => {
  it("carries state from one session to the next and only writes changes", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const login = await pool.withProfileSession(profile.id, ({ context }) => {
      fakeOf(context).state = createState("fresh");
    });
    expect(login.savedState).toEqual({ changed: true, stateVersion: 1 });

    const visit = await pool.withProfileSession(profile.id, () => undefined);
    expect(engine.contexts[1]?.options.storageState).toEqual(createState("fresh"));
    expect(visit.savedState).toEqual({ changed: false, stateVersion: 1 });
  });

  it("asks for IndexedDB unless told not to, and says so if that is what fails", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    await pool.withProfileSession(profile.id, () => undefined);
    engine.hooks.beforeStorageState = () => Promise.reject(new Error("Unable to serialize IndexedDB: Database name is empty"));
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toMatchObject({
      code: "STATE_PERSIST_FAILED",
      message: expect.stringContaining("Set includeIndexedDB to false"),
    });
    expect(engine.contexts.map((context) => context.stateRequests)).toEqual([[{ indexedDB: true }], [{ indexedDB: true }]]);

    const without = setup({ includeIndexedDB: false });
    const other = await without.store.createProfile(DIRECT);
    await without.pool.withProfileSession(other.id, () => undefined);
    expect(without.engine.contexts[0]?.stateRequests).toEqual([{ indexedDB: false }]);
  });

  it("can leave the stored state alone", async () => {
    const { store, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const outcome = await pool.withProfileSession(
      profile.id,
      ({ context }) => {
        fakeOf(context).state = createState("discard me");
      },
      { saveStateOnSuccess: false },
    );
    expect(outcome.savedState).toBeNull();
    expect(await store.loadState(profile.id)).toBeNull();
  });

  it.each([
    ["directly", () => new SessionExpiredError()],
    ["as the cause of another error", () => new Error("dashboard failed", { cause: new SessionExpiredError() })],
    ["from another copy of the package", () => Object.assign(new Error("expired"), { code: "SESSION_EXPIRED" })],
  ])("keeps the old state and asks for a login when SessionExpiredError is thrown %s", async (_name, createError) => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("still valuable"));
    const session = pool.withProfileSession(profile.id, ({ context }) => {
      fakeOf(context).state = { cookies: [], origins: [] };
      throw createError();
    });
    await expect(session).rejects.toThrow();
    expect(await storedCookie(store, profile)).toBe("still valuable");
    expect(await store.getProfile(profile.id)).toMatchObject({ status: "needs_reauth", state: { stateVersion: 1 } });
    expect(engine.openContexts).toBe(0);
  });

  it("reopens a profile only after a successful login job", async () => {
    const { store, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const expire = () => Promise.reject(new SessionExpiredError());
    await expect(pool.withProfileSession(profile.id, expire)).rejects.toThrow(SessionExpiredError);

    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toMatchObject({ code: "PROFILE_NEEDS_REAUTH" });
    const failedLogin = pool.withProfileSession(profile.id, () => Promise.reject(new Error("wrong code")), { allowNeedsReauth: true });
    await expect(failedLogin).rejects.toThrow("wrong code");
    expect(await statusOf(store, profile)).toBe("needs_reauth");

    await pool.withProfileSession(
      profile.id,
      ({ context }) => {
        fakeOf(context).state = createState("new login");
      },
      { allowNeedsReauth: true },
    );
    expect(await statusOf(store, profile)).toBe("idle");
    expect(await storedCookie(store, profile)).toBe("new login");
  });

  it("reports a failed save instead of pretending the session succeeded", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("old"));
    engine.hooks.beforeStorageState = () => Promise.reject(new Error("renderer gone"));
    await expect(pool.withProfileSession(profile.id, () => "done")).rejects.toMatchObject({
      code: "STATE_PERSIST_FAILED",
      cause: expect.objectContaining({ message: "renderer gone" }),
    });
    expect(await storedCookie(store, profile)).toBe("old");
  });

  it("does not save after losing the lease, and stops the handler", async () => {
    const { store, engine, pool } = setup({ leaseTtlMs: 60 });
    const profile = await store.createProfile(DIRECT);
    await store.saveState(profile.id, createState("from the new owner"));
    vi.spyOn(store, "renewLease").mockResolvedValue(false);
    let aborted = false;
    const session = pool.withProfileSession(profile.id, async ({ context, signal }) => {
      fakeOf(context).state = createState("stale");
      signal.addEventListener("abort", () => (aborted = true));
      return never();
    });
    await expect(session).rejects.toMatchObject({ code: "LEASE_LOST" });
    expect(aborted).toBe(true);
    expect(await storedCookie(store, profile)).toBe("from the new owner");
    expect(engine.openContexts).toBe(0);
  });
});

describe("guaranteed cleanup", () => {
  it("closes pages and context when the handler throws", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const session = pool.withProfileSession(profile.id, async ({ context }) => {
      await context.newPage();
      throw new Error("handler crashed");
    });
    await expect(session).rejects.toThrow("handler crashed");
    expect(engine.contexts[0]?.closed).toBe(true);
    expect(engine.contexts[0]?.openPages.map((page) => page.closed)).toEqual([true, true]);
    expect(pool.stats.activeContexts).toBe(0);
    expect(await store.getProfile(profile.id)).toMatchObject({ status: "idle", leasedBy: null, state: null });
  });

  it("enforces the time limit even if the handler never returns", async () => {
    const { store, engine, pool } = setup({ jobTimeoutMs: 40 });
    const profile = await store.createProfile(DIRECT);
    let reason: unknown;
    const session = pool.withProfileSession(profile.id, ({ signal }) => {
      signal.addEventListener("abort", () => (reason = signal.reason));
      return never();
    });
    await expect(session).rejects.toThrow(JobTimeoutError);
    expect(reason).toBeInstanceOf(JobTimeoutError);
    expect(engine.contexts[0]?.closed).toBe(true);
    expect(await store.loadState(profile.id)).toBeNull();
    expect(await statusOf(store, profile)).toBe("idle");
  });

  it("moves on when a context refuses to close, and replaces its browser", async () => {
    const { store, engine, pool, logs } = setup({ closeTimeoutMs: 30 });
    const profile = await store.createProfile(DIRECT);
    engine.hooks.beforeContextClose = never;
    expect((await pool.withProfileSession(profile.id, () => "ok")).result).toBe("ok");
    expect(logs.join("\n")).toContain("did not close cleanly");
    await vi.waitFor(() => expect(engine.browsers[0]?.connected).toBe(false));
    expect(pool.stats.activeContexts).toBe(0);
    engine.hooks = {};
    await pool.withProfileSession(profile.id, () => undefined);
    expect(engine.browsers).toHaveLength(2);
  });

  it("releases the profile and slot when the caller aborts", async () => {
    const { store, engine, pool } = setup({ maxConcurrentContexts: 1 });
    const [running, waiting] = [await store.createProfile(DIRECT), await store.createProfile(DIRECT)];
    const stopRunning = new AbortController();
    const stopWaiting = new AbortController();
    const first = pool.withProfileSession(running.id, never, { signal: stopRunning.signal });
    const second = pool.withProfileSession(waiting.id, never, { signal: stopWaiting.signal });
    await vi.waitFor(() => expect(pool.stats).toMatchObject({ activeContexts: 1, waitingSessions: 1 }));

    stopWaiting.abort("not needed");
    await expect(second).rejects.toThrow(SessionAbortedError);
    stopRunning.abort("not needed");
    await expect(first).rejects.toThrow(SessionAbortedError);
    expect([await statusOf(store, running), await statusOf(store, waiting)]).toEqual(["idle", "idle"]);
    expect(engine.contexts).toHaveLength(1);
    expect(engine.openContexts).toBe(0);
  });

  it("rejects limits that would disable a safeguard", () => {
    for (const options of [{ maxConcurrentContexts: 0 }, { jobTimeoutMs: Number.POSITIVE_INFINITY }, { maxBrowserAgeMs: 2 ** 31 }]) {
      expect(() => setup(options)).toThrow(RangeError);
    }
  });
});

describe("proxy failures", () => {
  async function setupWithProxy() {
    const context = setup();
    const password = randomSecret();
    const proxy = await context.store.createProxy({ protocol: "http", host: "10.9.8.7", port: 8080, username: "user", password });
    const profile = await context.store.createProfile({ proxyId: proxy.id });
    await context.store.saveState(profile.id, createState("kept"));
    return { ...context, proxy, profile, password };
  }

  it.each([
    "page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://site.test/",
    "page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://site.test/",
    "407 Proxy Authentication Required",
    "page.goto: NS_ERROR_PROXY_CONNECTION_REFUSED",
    "apiRequestContext.get: connect ECONNREFUSED 10.9.8.7:8080",
  ])("counts %j against the proxy and keeps the stored state", async (message) => {
    const { store, pool, proxy, profile } = await setupWithProxy();
    const session = pool.withProfileSession(profile.id, ({ context }) => {
      fakeOf(context).state = { cookies: [], origins: [] };
      throw new Error("wrapped", { cause: new Error(message) });
    });
    await expect(session).rejects.toThrow(ProxyConnectionError);
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 1, status: "degraded" });
    expect(await storedCookie(store, profile)).toBe("kept");
    expect(await statusOf(store, profile)).toBe("idle");
  });

  it("trips the breaker after three sessions, then fails without opening a browser", async () => {
    const { store, engine, pool, proxy, profile } = await setupWithProxy();
    const fail = () => Promise.reject(new Error("net::ERR_PROXY_CONNECTION_FAILED"));
    for (let count = 0; count < 3; count += 1) {
      await expect(pool.withProfileSession(profile.id, fail)).rejects.toThrow(ProxyConnectionError);
    }
    expect(await store.getProxy(proxy.id)).toMatchObject({ status: "unhealthy" });
    await expect(pool.withProfileSession(profile.id, fail)).rejects.toThrow(ProxyUnavailableError);
    expect(engine.contexts).toHaveLength(3);
  });

  it("recognises rejected credentials that the handler only sees as a timeout", async () => {
    const { pool, profile } = await setupWithProxy();
    const overHttps = pool.withProfileSession(profile.id, ({ page }) => {
      fakeOf(page).emitRequest({ url: "https://site.test/", status: 407, errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" });
      throw new Error("page.goto: Timeout 8000ms exceeded.");
    });
    await expect(overHttps).rejects.toThrow(/ERR_TUNNEL_CONNECTION_FAILED/);
    const overHttp = pool.withProfileSession(profile.id, ({ page }) => {
      fakeOf(page).emitRequest({ url: "http://site.test/", status: 407 });
      throw new Error("locator.click: Timeout 5000ms exceeded.");
    });
    await expect(overHttp).rejects.toThrow(/407 Proxy Authentication Required/);
  });

  it.each([
    ["a blocked tracker", { url: "https://ads.test/x.js", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED", isNavigation: false }],
    ["a 407 sent by the site itself", { url: "https://site.test/", status: 407 }],
    ["an ordinary network error", { url: "https://site.test/", errorText: "net::ERR_NAME_NOT_RESOLVED" }],
  ])("does not blame the proxy for %s", async (_name, event) => {
    const { store, pool, proxy, profile } = await setupWithProxy();
    const session = pool.withProfileSession(profile.id, ({ page }) => {
      fakeOf(page).emitRequest(event);
      throw new Error("button not found");
    });
    await expect(session).rejects.toThrow("button not found");
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 0, status: "healthy" });
  });

  it("forgets an earlier proxy error once a navigation succeeds, and resets the breaker on success", async () => {
    const { store, proxyManager, pool, proxy, profile } = await setupWithProxy();
    await proxyManager.reportProxyFailure(proxy.id, "earlier");
    const retried = pool.withProfileSession(profile.id, ({ page }) => {
      fakeOf(page).emitRequest({ url: "https://site.test/", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" });
      fakeOf(page).emitRequest({ url: "https://site.test/", status: 200 });
      throw new Error("button not found");
    });
    await expect(retried).rejects.toThrow("button not found");
    await pool.withProfileSession(profile.id, ({ page }) => fakeOf(page).emitRequest({ url: "https://site.test/", status: 200 }));
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 0, status: "healthy" });
  });

  it.each<[string, SessionHandler<unknown>]>([
    ["made no requests", () => undefined],
    ["only used data: URLs", ({ page }) => fakeOf(page).emitRequest({ url: "data:text/html,hi", status: 200 })],
    ["was served by a service worker", ({ page }) => fakeOf(page).emitRequest({ url: "https://site.test/", status: 200, fromServiceWorker: true })],
    ["got the proxy's login page", ({ page }) => fakeOf(page).emitRequest({ url: "http://site.test/", status: 407 })],
    [
      "ended on a proxy error",
      ({ page }) => {
        fakeOf(page).emitRequest({ url: "https://site.test/", status: 200 });
        fakeOf(page).emitRequest({ url: "https://site.test/", errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" });
      },
    ],
  ])("does not credit the proxy for a session that %s", async (_name, handler) => {
    const { store, proxyManager, pool, proxy, profile } = await setupWithProxy();
    await proxyManager.reportProxyFailure(proxy.id, "earlier");
    await pool.withProfileSession(profile.id, handler);
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 1, status: "degraded" });
  });

  it.each<[string, SessionHandler<unknown>]>([
    ["another page", async ({ context }) => fakeOf(await context.newPage()).emitRequest({ url: "https://site.test/", status: 200 })],
    ["the API client", ({ context }) => context.request.get("https://site.test/api")],
  ])("credits the proxy for an answer to %s", async (_name, handler) => {
    const { store, proxyManager, pool, proxy, profile } = await setupWithProxy();
    await proxyManager.reportProxyFailure(proxy.id, "earlier");
    await pool.withProfileSession(profile.id, handler);
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 0, status: "healthy" });
  });

  it("ends the trial of a recovering proxy with whatever the session learned", async () => {
    const { store, pool, proxy, profile } = await setupWithProxy();
    const now = Math.floor(Date.now() / 1_000);
    const halfOpen = () =>
      store.updateProxyHealth(proxy.id, () => ({ status: "unhealthy", consecutiveFailures: 3, cooldownUntil: now - 1 }));
    const during: unknown[] = [];
    const observe = async () => during.push((await store.getProxy(proxy.id))?.probeClaimedUntil);

    await halfOpen();
    await pool.withProfileSession(profile.id, observe);
    await expect(pool.withProfileSession(profile.id, () => Promise.reject(new Error("button not found")))).rejects.toThrow();
    // Nothing was learned, so the breaker stays half open and the next session may try.
    expect(await store.getProxy(proxy.id)).toMatchObject({ status: "unhealthy", consecutiveFailures: 3, probeClaimedUntil: null });
    expect(during).toEqual([expect.any(Number)]);

    vi.spyOn(store, "loadState").mockRejectedValueOnce(new Error("bad key"));
    await expect(pool.withProfileSession(profile.id, () => undefined)).rejects.toThrow("bad key");
    expect(await store.getProxy(proxy.id)).toMatchObject({ probeClaimedUntil: null });

    const fail = () => Promise.reject(new Error("net::ERR_PROXY_CONNECTION_FAILED"));
    await expect(pool.withProfileSession(profile.id, fail)).rejects.toThrow(ProxyConnectionError);
    const failed = await store.getProxy(proxy.id);
    expect(failed).toMatchObject({ status: "unhealthy", consecutiveFailures: 4, probeClaimedUntil: null });
    expect((failed?.cooldownUntil ?? 0) - now).toBeGreaterThanOrEqual(120);
    expect((failed?.cooldownUntil ?? 0) - now).toBeLessThan(130);

    await halfOpen();
    await pool.withProfileSession(profile.id, ({ page }) => fakeOf(page).emitRequest({ url: "https://site.test/", status: 200 }));
    expect(await store.getProxy(proxy.id)).toMatchObject({ status: "healthy", probeClaimedUntil: null });
  });

  it("removes proxy credentials from errors and logs", async () => {
    const { pool, profile, password, logs } = await setupWithProxy();
    const session = pool.withProfileSession(profile.id, ({ context }) => {
      throw new Error(`bad options ${JSON.stringify(fakeOf(context).options.proxy)} and bare ${password}`);
    });
    const error = await session.then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("bad options");
    expect(`${error?.message} ${error?.stack} ${logs.join("\n")}`).not.toContain(password);
  });
});

describe("shutdown", () => {
  it("lets running sessions finish and save, and turns everything else away", async () => {
    const { store, engine, pool } = setup({ maxConcurrentContexts: 1 });
    const [running, queued, late] = await Promise.all([1, 2, 3].map(() => store.createProfile(DIRECT)));
    if (!running || !queued || !late) throw new Error("missing profiles");
    const gate = deferred();
    const first = pool.withProfileSession(running.id, async ({ context }) => {
      await gate.promise;
      fakeOf(context).state = createState("saved during shutdown");
    });
    const second = pool.withProfileSession(queued.id, () => undefined);
    const rejected = expect(second).rejects.toMatchObject({ code: "POOL_CLOSED" });
    await vi.waitFor(() => expect(pool.stats).toMatchObject({ activeContexts: 1, waitingSessions: 1 }));

    const closing = pool.close();
    await rejected;
    await expect(pool.withProfileSession(late.id, () => undefined)).rejects.toMatchObject({ code: "POOL_CLOSED" });
    expect(engine.browsers[0]?.connected).toBe(true);
    gate.resolve();
    await closing;
    await first;
    expect(await storedCookie(store, running)).toBe("saved during shutdown");
    expect(await statusOf(store, queued)).toBe("idle");
    expect(engine.browsers[0]?.connected).toBe(false);
    expect(pool.stats).toMatchObject({ activeContexts: 0, activeBrowsers: 0 });
  });

  it("aborts sessions that outlast the drain period without saving them", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const session = pool.withProfileSession(profile.id, ({ context }) => {
      fakeOf(context).state = createState("half done");
      return never();
    });
    const rejected = expect(session).rejects.toThrow(SessionAbortedError);
    await vi.waitFor(() => expect(engine.contexts).toHaveLength(1));
    await pool.close({ drainTimeoutMs: 20 });
    await rejected;
    expect(await store.loadState(profile.id)).toBeNull();
    expect(await statusOf(store, profile)).toBe("idle");
    expect(engine.openContexts).toBe(0);
  });

  it("closes a browser whose launch completes during shutdown", async () => {
    const { store, engine, pool } = setup();
    const profile = await store.createProfile(DIRECT);
    const gate = deferred();
    engine.hooks.beforeLaunch = () => gate.promise;
    const session = pool.withProfileSession(profile.id, () => undefined);
    const rejected = expect(session).rejects.toThrow(SessionAbortedError);
    await vi.waitFor(() => expect(engine.launches).toHaveLength(1));
    const closing = pool.close({ drainTimeoutMs: 10 });
    await rejected;
    gate.resolve();
    await closing;
    expect(engine.browsers.map((browser) => browser.connected)).toEqual([false]);
  });
});

describe("startHeartbeat", () => {
  it("reports a loss when renewals keep failing for a whole TTL, but not before", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const onLost = vi.fn();
    const onError = vi.fn();
    let healthy = true;
    startHeartbeat({ ttlMs: 900, renew: async () => healthy || Promise.reject(new Error("offline")), onLost, onError });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onLost).not.toHaveBeenCalled();
    healthy = false;
    await vi.advanceTimersByTimeAsync(600);
    expect(onError).toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a loss when a renewal never answers", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const onLost = vi.fn();
    startHeartbeat({ ttlMs: 900, renew: never, onLost });
    await vi.advanceTimersByTimeAsync(899);
    expect(onLost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  it("stays quiet after being stopped", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const onLost = vi.fn();
    const stop = startHeartbeat({ ttlMs: 300, renew: async () => false, onLost });
    stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
