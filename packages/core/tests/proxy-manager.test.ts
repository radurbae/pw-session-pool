import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createLogger,
  formatProxyServer,
  parseProxyUrl,
  type Profile,
  ProxyConfigError,
  ProxyManager,
  type ProxyManagerOptions,
  ProxyNotFoundError,
  type ResolvedProxy,
  ProxyUnavailableError,
} from "../src/index.js";
import { findIpAddress } from "../src/proxy/probe.js";
import { createStore, createTempDir, createVault, ManualClock, randomSecret } from "./helpers/core.js";
import { startHttpProxy, startSilentServer, startSite, startSocks5Proxy, unusedPort } from "./helpers/network.js";

function setup(options: Partial<ProxyManagerOptions> = {}) {
  const clock = new ManualClock();
  const store = createStore({ clock: clock.read });
  const manager = new ProxyManager({ store, clock: clock.read, ...options });
  const addProxy = (host: string, poolTag = "default") => store.createProxy({ protocol: "http", host, port: 80, poolTag });
  const refresh = async (profile: Profile): Promise<Profile> => {
    const current = await store.getProfile(profile.id);
    if (current === null) throw new Error("profile disappeared");
    return current;
  };
  const trip = async (proxyId: string, failures = 3) => {
    for (let count = 0; count < failures; count += 1) await manager.reportProxyFailure(proxyId, "test");
  };
  return { clock, store, manager, addProxy, refresh, trip };
}

describe("parseProxyUrl", () => {
  it.each([
    ["http://user:pass@host.test:8080", { protocol: "http", host: "host.test", port: 8080, username: "user", password: "pass" }],
    ["https://host.test:8443", { protocol: "https", host: "host.test", port: 8443, username: null, password: null }],
    ["socks5://10.0.0.1:9050", { protocol: "socks5", host: "10.0.0.1", port: 9050, username: null, password: null }],
    ["http://user:p%40ss%2Fw%3Ard@HOST.test:80", { protocol: "http", host: "host.test", port: 80, username: "user", password: "p@ss/w:rd" }],
    ["http://token-only@host.test:3128/", { protocol: "http", host: "host.test", port: 3128, username: "token-only", password: null }],
    ["https://host.test", { protocol: "https", host: "host.test", port: 443, username: null, password: null }],
    ["socks5://host.test", { protocol: "socks5", host: "host.test", port: 1080, username: null, password: null }],
    ["http://[2001:db8::1]:8080", { protocol: "http", host: "2001:db8::1", port: 8080, username: null, password: null }],
  ])("parses %s", (url, expected) => {
    expect(parseProxyUrl(url)).toEqual(expected);
  });

  it.each([
    "not a url",
    "ftp://host.test:21",
    "socks4://host.test:1080",
    "http://host.test:99999",
    "http://host.test:80/path",
    "http://host.test:80?x=1",
    "http://:only-password@host.test:80",
    "http://user:100%sure@host.test:80",
    "socks5://user:pass@host.test:1080",
    "http://bad_host!:80",
  ])("rejects %s", (url) => {
    expect(() => parseProxyUrl(url)).toThrow(ProxyConfigError);
  });

  it("never repeats credentials in its errors", () => {
    const password = randomSecret();
    for (const url of [`ftp://user:${password}@host.test`, `http://user:${password}@host.test:80/x`, `http://user:${password}@host.test:99999`, `socks5://user:${password}@h.test:1`]) {
      expect(() => parseProxyUrl(url)).toThrow(ProxyConfigError);
      expect(() => parseProxyUrl(url)).not.toThrow(new RegExp(password));
    }
  });

  it("formats IPv6 hosts with brackets", () => {
    expect(formatProxyServer({ protocol: "http", host: "::1", port: 80 })).toBe("http://[::1]:80");
  });
});

describe("fail-closed resolution", () => {
  it("binds once and then always returns the same proxy", async () => {
    const { store, manager, addProxy, refresh } = setup();
    await addProxy("a.test");
    await addProxy("b.test");
    const profile = await store.createProfile();
    const first = await manager.resolveForProfile(profile);
    expect(first).toMatchObject({ server: "http://a.test:80" });
    for (let count = 0; count < 3; count += 1) {
      expect(await manager.resolveForProfile(await refresh(profile))).toEqual(first);
    }
  });

  it("fails with PROXY_UNAVAILABLE while the bound proxy is unhealthy", async () => {
    const { store, manager, addProxy, refresh, trip } = setup();
    const proxy = await addProxy("a.test");
    await addProxy("spare.test");
    const profile = await store.createProfile({ proxyId: proxy.id });
    await trip(proxy.id);

    const attempt = manager.resolveForProfile(await refresh(profile));
    await expect(attempt).rejects.toThrow(ProxyUnavailableError);
    await expect(attempt).rejects.toMatchObject({ code: "PROXY_UNAVAILABLE" });
    expect((await refresh(profile)).proxyId).toBe(proxy.id);
  });

  it("fails when the bound proxy is disabled", async () => {
    const { store, manager, addProxy } = setup();
    const proxy = await addProxy("a.test");
    const profile = await store.createProfile({ proxyId: proxy.id });
    await store.updateProxy(proxy.id, { status: "disabled" });
    await expect(manager.resolveForProfile(profile)).rejects.toThrow(/disabled/);
  });

  it("fails when the bound proxy no longer exists", async () => {
    const { store, manager, addProxy } = setup();
    const proxy = await addProxy("a.test");
    const stale = await store.createProfile({ proxyId: proxy.id });
    await store.deleteProxy(proxy.id);
    await expect(manager.resolveForProfile(stale)).rejects.toThrow(ProxyUnavailableError);
  });

  it("fails when the pool has no usable proxy", async () => {
    const { store, manager, addProxy, trip } = setup();
    await addProxy("other-pool.test", "sg");
    const down = await addProxy("down.test", "id");
    const off = await addProxy("off.test", "id");
    await trip(down.id);
    await store.updateProxy(off.id, { status: "disabled" });
    const profile = await store.createProfile({ proxyPoolTag: "id" });
    await expect(manager.resolveForProfile(profile)).rejects.toThrow(ProxyUnavailableError);
    expect((await store.getProfile(profile.id))?.proxyId).toBeNull();
  });

  it("fails when credentials cannot be decrypted instead of connecting without them", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const writer = createStore({ path });
    const proxy = await writer.createProxy({ protocol: "http", host: "a.test", port: 80, username: "u", password: "p" });
    const profile = await writer.createProfile({ proxyId: proxy.id });
    const wrongKey = createStore({ path });
    await expect(new ProxyManager({ store: wrongKey }).resolveForProfile(profile)).rejects.toMatchObject({
      code: "VAULT_DECRYPTION_FAILED",
    });
  });

  it("only allows a direct connection when requireProxy is off", async () => {
    const { store, manager, addProxy } = setup();
    const direct = await store.createProfile({ requireProxy: false });
    expect(await manager.resolveForProfile(direct)).toBeNull();

    const proxy = await addProxy("a.test");
    const optional = await store.createProfile({ requireProxy: false, proxyId: proxy.id });
    expect(await manager.resolveForProfile(optional)).toMatchObject({ proxyId: proxy.id });
    await store.updateProxy(proxy.id, { status: "disabled" });
    expect(await manager.resolveForProfile(optional)).toBeNull();
  });

  it("switches proxies only with the explicit fallback option, and still fails closed", async () => {
    const { store, manager, addProxy, refresh, trip } = setup({ allowPoolFallbackOnStickyFailure: true });
    const primary = await addProxy("a.test");
    const spare = await addProxy("b.test");
    const profile = await store.createProfile({ proxyId: primary.id });
    await trip(primary.id);

    expect(await manager.resolveForProfile(profile)).toMatchObject({ proxyId: spare.id });
    expect((await refresh(profile)).proxyId).toBe(spare.id);

    await trip(spare.id);
    await expect(manager.resolveForProfile(await refresh(profile))).rejects.toThrow(ProxyUnavailableError);
    expect((await refresh(profile)).proxyId).toBe(spare.id);
  });
});

describe("pool selection", () => {
  it("spreads profiles over the least assigned proxies", async () => {
    const { store, manager, addProxy } = setup();
    const proxies = [await addProxy("a.test"), await addProxy("b.test"), await addProxy("c.test")];
    const profiles = await Promise.all(Array.from({ length: 9 }, () => store.createProfile()));
    await Promise.all(profiles.map((profile) => manager.resolveForProfile(profile)));
    const { items } = await store.listProxies();
    expect(items.map((item) => [item.id, item.assignedProfiles])).toEqual(proxies.map((proxy) => [proxy.id, 3]));
  });

  it("prefers healthy proxies over degraded ones and ignores disabled profiles in the load", async () => {
    const { store, manager, addProxy } = setup();
    const degraded = await addProxy("a.test");
    const healthy = await addProxy("b.test");
    await manager.reportProxyFailure(degraded.id, "blip");
    for (let count = 0; count < 3; count += 1) {
      const parked = await store.createProfile({ proxyId: healthy.id });
      await store.updateProfile(parked.id, { status: "disabled" });
    }
    expect((await store.listProxies()).items.map((item) => item.assignedProfiles)).toEqual([0, 0]);
    expect(await manager.resolveForProfile(await store.createProfile())).toMatchObject({ proxyId: healthy.id });

    await store.updateProxy(healthy.id, { status: "disabled" });
    expect(await manager.resolveForProfile(await store.createProfile())).toMatchObject({ proxyId: degraded.id });
  });

  it("gives concurrent callers with a stale profile the same binding", async () => {
    const { store, manager, addProxy } = setup();
    await addProxy("a.test");
    await addProxy("b.test");
    const profile = await store.createProfile();
    const resolved = await Promise.all(Array.from({ length: 5 }, () => manager.resolveForProfile(profile)));
    expect(new Set(resolved.map((proxy) => proxy?.proxyId)).size).toBe(1);
  });
});

describe("circuit breaker", () => {
  it("degrades, trips at the threshold and backs off exponentially up to 16 times", async () => {
    const { clock, manager, addProxy } = setup({ baseCooldownSec: 60 });
    const { id } = await addProxy("a.test");
    expect(await manager.reportProxyFailure(id, "1")).toMatchObject({ status: "degraded", cooldownUntil: null });
    expect(await manager.reportProxyFailure(id, "2")).toMatchObject({ status: "degraded", consecutiveFailures: 2 });

    const cooldowns: number[] = [];
    for (let count = 0; count < 7; count += 1) {
      const proxy = await manager.reportProxyFailure(id, "again");
      expect(proxy?.status).toBe("unhealthy");
      cooldowns.push((proxy?.cooldownUntil ?? 0) - clock.seconds);
    }
    expect(cooldowns).toEqual([60, 120, 240, 480, 960, 960, 960]);
  });

  it("never cools down longer than an hour", async () => {
    const { clock, manager, addProxy } = setup({ baseCooldownSec: 1_000, failureThreshold: 1 });
    const { id } = await addProxy("a.test");
    const cooldowns: number[] = [];
    for (let count = 0; count < 4; count += 1) {
      cooldowns.push(((await manager.reportProxyFailure(id, "x"))?.cooldownUntil ?? 0) - clock.seconds);
    }
    expect(cooldowns).toEqual([1_000, 2_000, 3_600, 3_600]);
  });

  it("allows a trial after the cooldown, then recovers on success or reopens on failure", async () => {
    const { clock, store, manager, addProxy, trip } = setup({ baseCooldownSec: 60 });
    const proxy = await addProxy("a.test");
    const profile = await store.createProfile({ proxyId: proxy.id });
    await trip(proxy.id);

    clock.advance(59_000);
    await expect(manager.resolveForProfile(profile)).rejects.toThrow(/unhealthy until/);
    clock.advance(1_000);
    expect(await manager.resolveForProfile(profile)).toMatchObject({ proxyId: proxy.id });

    expect(await manager.reportProxyFailure(proxy.id, "still down")).toMatchObject({
      status: "unhealthy",
      cooldownUntil: clock.seconds + 120,
    });
    await expect(manager.resolveForProfile(profile)).rejects.toThrow(ProxyUnavailableError);

    clock.advance(120_000);
    expect(await manager.reportProxySuccess(proxy.id, 42)).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      cooldownUntil: null,
      lastLatencyMs: 42,
    });
    expect(await manager.resolveForProfile(profile)).toMatchObject({ proxyId: proxy.id });
  });

  it("counts every one of many simultaneous failures", async () => {
    const { store, manager, addProxy } = setup();
    const { id } = await addProxy("a.test");
    await Promise.all(Array.from({ length: 25 }, () => manager.reportProxyFailure(id, "outage")));
    expect(await store.getProxy(id)).toMatchObject({ consecutiveFailures: 25, status: "unhealthy" });
  });

  it("does not let late session results re-enable a disabled proxy", async () => {
    const { store, manager, addProxy } = setup();
    const { id } = await addProxy("a.test");
    await store.updateProxy(id, { status: "disabled" });
    expect(await manager.reportProxySuccess(id)).toMatchObject({ status: "disabled" });
    expect(await manager.reportProxyFailure(id, "x")).toMatchObject({ status: "disabled", cooldownUntil: null });
    expect(await manager.resetProxy(id)).toMatchObject({ status: "healthy", consecutiveFailures: 0 });
  });

  it("ignores reports for a proxy that was deleted", async () => {
    const { manager } = setup();
    expect(await manager.reportProxyFailure("gone", "x")).toBeNull();
    expect(await manager.reportProxySuccess("gone")).toBeNull();
  });
});

describe("half-open trial", () => {
  /** Two managers with a database connection each, like two worker processes. */
  function setupTwoWorkers(options: Partial<ProxyManagerOptions> = {}) {
    const clock = new ManualClock();
    const path = join(createTempDir(), "pool.sqlite");
    const vault = createVault();
    const workers = [1, 2].map(() => {
      const store = createStore({ path, vault, clock: clock.read });
      return { store, manager: new ProxyManager({ store, clock: clock.read, ...options }) };
    });
    const [first, second] = workers;
    if (first === undefined || second === undefined) throw new Error("missing workers");
    const addTrippedProxy = async (host = "a.test") => {
      const proxy = await first.store.createProxy({ protocol: "http", host, port: 80 });
      for (let count = 0; count < 3; count += 1) await first.manager.reportProxyFailure(proxy.id, "outage");
      return proxy;
    };
    return { clock, first, second, addTrippedProxy };
  }

  async function settle(attempts: Promise<ResolvedProxy | null>[]) {
    const results = await Promise.allSettled(attempts);
    return {
      won: results.flatMap((result) => (result.status === "fulfilled" && result.value !== null ? [result.value] : [])),
      lost: results.flatMap((result): unknown[] => (result.status === "rejected" ? [result.reason] : [])),
    };
  }

  it("lets one of six sessions on two connections through, and backs off one step if it fails", async () => {
    const { clock, first, second, addTrippedProxy } = setupTwoWorkers();
    const proxy = await addTrippedProxy();
    const profiles = await Promise.all(Array.from({ length: 6 }, () => first.store.createProfile({ proxyId: proxy.id })));
    clock.advance(60_000);

    const { won, lost } = await settle(
      profiles.map((profile, index) => (index % 2 === 0 ? first : second).manager.resolveForProfile(profile)),
    );
    expect(won).toHaveLength(1);
    expect(won[0]).toMatchObject({ proxyId: proxy.id, probeClaimedUntil: clock.seconds + 180 });
    expect(lost).toHaveLength(5);
    for (const reason of lost) {
      expect(reason).toBeInstanceOf(ProxyUnavailableError);
      expect(reason).toMatchObject({ retryAt: clock.seconds + 60, message: expect.stringContaining("another session") });
    }

    expect(await second.manager.reportProxyFailure(proxy.id, "still down")).toMatchObject({
      consecutiveFailures: 4,
      cooldownUntil: clock.seconds + 120,
      probeClaimedUntil: null,
    });
    await expect(first.manager.resolveForProfile(profiles[0]!)).rejects.toMatchObject({ retryAt: clock.seconds + 120 });
  });

  it("opens the proxy to everyone once the trial succeeds", async () => {
    const { clock, first, second, addTrippedProxy } = setupTwoWorkers();
    const proxy = await addTrippedProxy();
    const profile = await first.store.createProfile({ proxyId: proxy.id });
    clock.advance(60_000);
    await first.manager.resolveForProfile(profile);
    await first.manager.reportProxySuccess(proxy.id);
    const { won } = await settle(Array.from({ length: 4 }, () => second.manager.resolveForProfile(profile)));
    expect(won.map((resolved) => resolved.probeClaimedUntil)).toEqual([null, null, null, null]);
  });

  it("passes the trial on when the worker that claimed it crashed", async () => {
    const { clock, first, second, addTrippedProxy } = setupTwoWorkers({ probeClaimTtlMs: 30_000 });
    const proxy = await addTrippedProxy();
    const profile = await first.store.createProfile({ proxyId: proxy.id });
    clock.advance(60_000);
    const crashed = await first.manager.resolveForProfile(profile);

    clock.advance(29_000);
    await expect(second.manager.resolveForProfile(profile)).rejects.toMatchObject({ retryAt: clock.seconds + 1 });
    clock.advance(1_000);
    const successor = await second.manager.resolveForProfile(profile);
    expect(successor?.probeClaimedUntil).toBe(clock.seconds + 30);

    // The first worker was only slow. Giving up its old claim must not end the new one.
    await first.manager.releaseProbeClaim(crashed!);
    await expect(first.manager.resolveForProfile(profile)).rejects.toThrow(/another session is trying it/);
    await second.manager.releaseProbeClaim(successor!);
    expect(await first.manager.resolveForProfile(profile)).toMatchObject({ proxyId: proxy.id });
  });

  it("gives the claim back if the proxy's credentials cannot be read", async () => {
    const { clock, first, addTrippedProxy } = setupTwoWorkers();
    const proxy = await addTrippedProxy();
    const profile = await first.store.createProfile({ proxyId: proxy.id });
    clock.advance(60_000);
    vi.spyOn(first.store, "getProxyCredentials").mockRejectedValueOnce(new Error("bad key"));
    await expect(first.manager.resolveForProfile(profile)).rejects.toThrow("bad key");
    expect(await first.store.getProxy(proxy.id)).toMatchObject({ probeClaimedUntil: null });
  });

  it("offers a recovering proxy to a new profile as a last resort, to one profile at a time", async () => {
    const { clock, first, second, addTrippedProxy } = setupTwoWorkers();
    const proxy = await addTrippedProxy();
    const profiles = await Promise.all(Array.from({ length: 6 }, () => first.store.createProfile()));
    const resolveAll = () =>
      settle(profiles.map((profile, index) => (index % 2 === 0 ? first : second).manager.resolveForProfile(profile)));

    const early = await resolveAll();
    expect(early.won).toEqual([]);
    for (const reason of early.lost) expect(reason).toMatchObject({ retryAt: clock.seconds + 60 });

    clock.advance(60_000);
    const { won, lost } = await resolveAll();
    expect(won).toMatchObject([{ proxyId: proxy.id, probeClaimedUntil: clock.seconds + 180 }]);
    expect(lost).toHaveLength(5);
    for (const reason of lost) expect(reason).toMatchObject({ code: "PROXY_UNAVAILABLE", retryAt: clock.seconds + 60 });
    // The others are not tied to a proxy that may never recover.
    expect((await first.store.listProxies()).items[0]?.assignedProfiles).toBe(1);

    const healthy = await first.store.createProxy({ protocol: "http", host: "b.test", port: 80 });
    expect(await first.manager.resolveForProfile(await first.store.createProfile())).toMatchObject({
      proxyId: healthy.id,
      probeClaimedUntil: null,
    });
  });

  it("does not promise a recovery that needs an operator", async () => {
    const { store, manager, addProxy } = setup();
    await expect(manager.resolveForProfile(await store.createProfile())).rejects.not.toHaveProperty("retryAt", expect.any(Number));
    const proxy = await addProxy("a.test");
    await store.updateProxy(proxy.id, { status: "disabled" });
    const bound = await store.createProfile({ proxyId: proxy.id });
    await expect(manager.resolveForProfile(bound)).rejects.not.toHaveProperty("retryAt", expect.any(Number));
  });
});

describe("health probe through real sockets", () => {
  it("records exit IP and latency through an authenticating HTTP proxy", async () => {
    const credentials = { username: randomSecret("user"), password: randomSecret("p@ss:w/rd") };
    const proxyServer = await startHttpProxy(credentials);
    const site = await startSite((request, response) => {
      const viaProxy = request.headers["x-via-proxy"] === "1" && request.headers["proxy-authorization"] === undefined;
      response.end(JSON.stringify({ ip: viaProxy ? "203.0.113.7" : "198.51.100.1" }));
    });
    const { store, manager } = setup({ probeUrl: `${site.url}/ip` });
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port, ...credentials });
    await manager.reportProxyFailure(proxy.id, "earlier");

    const result = await manager.probeProxy(proxy.id);
    expect(result).toMatchObject({ ok: true, exitIp: "203.0.113.7", error: null });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(await store.getProxy(proxy.id)).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      lastExitIp: "203.0.113.7",
      lastCheckedAt: expect.any(Number),
    });
    expect(proxyServer.forwarded).toEqual([`GET ${site.url}/ip`]);
  });

  it("tunnels https targets with CONNECT", async () => {
    const proxyServer = await startHttpProxy();
    const { store, manager } = setup();
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port });
    const port = await unusedPort();
    expect(await manager.probeProxy(proxy.id, `https://127.0.0.1:${port}/`)).toMatchObject({ ok: false });
    expect(proxyServer.forwarded).toEqual([`CONNECT 127.0.0.1:${port}`]);
  });

  it("works through SOCKS5", async () => {
    const socks = await startSocks5Proxy();
    const site = await startSite((_request, response) => response.end("203.0.113.9\n"));
    const { store, manager } = setup();
    const proxy = await store.createProxy({ protocol: "socks5", host: "127.0.0.1", port: socks.port });
    expect(await manager.probeProxy(proxy.id, site.url)).toMatchObject({ ok: true, exitIp: "203.0.113.9" });
    expect(socks.targets).toEqual([`127.0.0.1:${site.port}`]);
  });

  it("counts rejected credentials as a failure without leaking them", async () => {
    const proxyServer = await startHttpProxy({ username: "right", password: randomSecret() });
    const site = await startSite((_request, response) => response.end("ok"));
    const lines: string[] = [];
    const { store, manager } = setup({ logger: createLogger({ level: "debug", write: (line) => lines.push(line) }) });
    const password = randomSecret("wrong");
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port, username: "right", password });

    const result = await manager.probeProxy(proxy.id, site.url);
    expect(result).toMatchObject({ ok: false, exitIp: null, proxy: { status: "degraded", consecutiveFailures: 1 } });
    expect(result.error).toContain("407");
    expect(lines.join("\n")).toContain(proxy.id);
    expect(JSON.stringify(result) + lines.join("\n")).not.toContain(password);
  });

  it.each([
    ["http", "http://site.test/"],
    ["http", "https://site.test/"],
    ["https", "https://site.test/"],
    ["socks5", "http://site.test/"],
    ["socks5", "https://site.test/"],
  ] as const)("gives up on an unresponsive %s proxy when probing %s, and hangs up", async (protocol, url) => {
    const silent = await startSilentServer();
    const { store, manager } = setup({ probeTimeoutMs: 150 });
    const proxy = await store.createProxy({ protocol, host: "127.0.0.1", port: silent.port });
    const startedAt = performance.now();
    const probe = manager.probeProxy(proxy.id, url);
    await vi.waitFor(() => expect(silent.sockets.size).toBe(1));
    expect(await probe).toMatchObject({ ok: false, error: expect.stringMatching(/timed out|timeout/i) });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    await vi.waitFor(() => expect(silent.sockets.size).toBe(0));
  });

  it("trips the breaker of a dead proxy and never contacts the target directly", async () => {
    let hits = 0;
    const site = await startSite((_request, response) => {
      hits += 1;
      response.end("ok");
    });
    const { store, manager } = setup();
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: await unusedPort() });
    for (let count = 0; count < 3; count += 1) await manager.probeProxy(proxy.id, site.url);
    expect(await store.getProxy(proxy.id)).toMatchObject({ status: "unhealthy" });
    expect(hits).toBe(0);
    await expect(manager.probeProxy("missing")).rejects.toThrow(ProxyNotFoundError);
  });

  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ['{"ip":"203.0.113.7"}', "203.0.113.7"],
    ['{"origin": "203.0.113.7, 10.0.0.1"}', "203.0.113.7"],
    ['{"ip":"2001:db8::1"}', "2001:db8::1"],
    ['{"ip":"::1"}', "::1"],
    ["<html>version 1.2.3</html>", null],
    ["", null],
  ])("finds the address in %j", (body, expected) => {
    expect(findIpAddress(body)).toBe(expected);
  });
});

it("stores no plaintext proxy password on disk", async () => {
  const dir = createTempDir();
  const store = createStore({ path: join(dir, "pool.sqlite") });
  const password = randomSecret();
  await store.createProxy({ protocol: "http", host: "a.test", port: 80, username: "user", password });
  const files = readdirSync(dir).map((file) => readFileSync(join(dir, file)));
  expect(files.length).toBeGreaterThan(0);
  expect(files.some((bytes) => bytes.includes(password))).toBe(false);
});
