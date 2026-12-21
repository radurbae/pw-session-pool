// Real headless Chromium against local servers. Set SKIP_BROWSER_TESTS=1 where it is not installed.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BrowserPool,
  type BrowserPoolOptions,
  CryptoVault,
  FAIL_CLOSED_CHROMIUM_ARGS,
  PlaywrightAdapter,
  type ProfileStore,
  ProxyConnectionError,
  ProxyManager,
  type SessionHandler,
} from "../src/index.js";
import { createStore, createTempDir, randomSecret } from "./helpers/core.js";
import { startHttpProxy, startSite, unusedPort } from "./helpers/network.js";

const skipBrowserTests = process.env.SKIP_BROWSER_TESTS === "1";

function createPool(store: ProfileStore, options: Partial<BrowserPoolOptions> = {}): BrowserPool {
  const pool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }), ...options });
  onTestFinished(() => pool.close({ drainTimeoutMs: 1 }));
  return pool;
}

/** Visits counter backed by a session cookie and localStorage, like a minimal logged-in site. */
async function startStatefulSite() {
  const requests: { path: string; cookie: string }[] = [];
  const cookieValue = randomSecret("cookie");
  const site = await startSite((request, response) => {
    const cookie = request.headers.cookie ?? "";
    requests.push({ path: request.url ?? "", cookie });
    if (request.url === "/login" || request.url === "/finish") {
      response.setHeader("set-cookie", `sid=${cookieValue}; Path=/; HttpOnly; Max-Age=3600`);
    }
    response.setHeader("content-type", "text/html");
    response.end(`<title>${cookie.includes(cookieValue) ? "member" : "guest"}</title>`);
  });
  return { ...site, requests, cookieValue };
}

describe.skipIf(skipBrowserTests)("BrowserPool with real Chromium", { timeout: 30_000 }, () => {
  it("keeps cookies and localStorage across contexts, browsers and restarts, encrypted on disk", async () => {
    const dir = createTempDir();
    const path = join(dir, "pool.sqlite");
    const vault = new CryptoVault({ masterKey: randomBytes(32) });
    const site = await startStatefulSite();
    const storageValue = randomSecret("local");

    const firstStore = createStore({ path, vault });
    const profile = await firstStore.createProfile({
      requireProxy: false,
      contextConfig: { locale: "id-ID", timezoneId: "Asia/Jakarta", userAgent: "pwsp-test/1.0", viewport: { width: 900, height: 600 } },
    });
    const firstPool = createPool(firstStore);
    const login = await firstPool.withProfileSession(profile.id, async ({ page }) => {
      await page.goto(`${site.url}/login`);
      await page.evaluate(`localStorage.setItem("token", ${JSON.stringify(storageValue)})`);
    });
    expect(login.savedState).toEqual({ changed: true, stateVersion: 1 });
    await firstPool.close();
    await firstStore.close();

    const bytes = Buffer.concat(readdirSync(dir).map((file) => readFileSync(join(dir, file))));
    expect(bytes.includes(site.cookieValue)).toBe(false);
    expect(bytes.includes(storageValue)).toBe(false);

    const secondStore = createStore({ path, vault });
    const visit = await createPool(secondStore).withProfileSession(profile.id, async ({ page }) => {
      await page.goto(`${site.url}/dashboard`);
      return {
        title: await page.title(),
        token: await page.evaluate(`localStorage.getItem("token")`),
        environment: await page.evaluate(
          `[navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.userAgent, innerWidth]`,
        ),
      };
    });
    expect(visit.result).toEqual({
      title: "member",
      token: storageValue,
      environment: ["id-ID", "Asia/Jakarta", "pwsp-test/1.0", 900],
    });
    expect(site.requests.at(-1)?.cookie).toContain(site.cookieValue);
  });

  it("sends page and API traffic through the proxy, and nothing at all once it is down", async () => {
    const credentials = { username: randomSecret("user"), password: randomSecret("p:a@s/s") };
    const proxyServer = await startHttpProxy(credentials);
    const site = await startStatefulSite();
    const store = createStore();
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port, ...credentials });
    const profile = await store.createProfile({ proxyId: proxy.id });
    const pool = createPool(store);
    const visit = async ({ page }: { page: Page }) => {
      await page.goto(`${site.url}/page`);
      return (await page.request.get(`${site.url}/api`)).status();
    };

    expect((await pool.withProfileSession(profile.id, visit)).result).toBe(200);
    // Pages use a forwarded request for plain http, while `page.request` always tunnels.
    expect(site.requests.map((request) => request.path)).toEqual(["/page", "/api"]);
    expect(proxyServer.forwarded).toEqual([`GET ${site.url}/page`, `CONNECT 127.0.0.1:${site.port}`]);

    await proxyServer.stop();
    site.requests.length = 0;
    await expect(pool.withProfileSession(profile.id, visit)).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
    const viaApi = pool.withProfileSession(profile.id, ({ page }) => page.request.get(`${site.url}/api`));
    await expect(viaApi).rejects.toThrow(ProxyConnectionError);
    expect(site.requests).toEqual([]);
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 2, status: "degraded" });
  });

  it("restores IndexedDB in the next session unless told not to", async () => {
    const site = await startStatefulSite();
    const store = createStore();
    const write = `new Promise((resolve, reject) => {
      const request = indexedDB.open("auth", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("users", { keyPath: "id" });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const change = request.result.transaction("users", "readwrite");
        change.objectStore("users").put({ id: 1, token: "kept", since: new Date(0) });
        change.oncomplete = () => resolve(null);
      };
    })`;
    const read = `(async () => {
      if (!(await indexedDB.databases()).some(({ name }) => name === "auth")) return null;
      return new Promise((resolve, reject) => {
        const request = indexedDB.open("auth");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const all = request.result.transaction("users").objectStore("users").getAll();
          all.onsuccess = () => resolve(all.result);
        };
      });
    })()`;
    for (const includeIndexedDB of [true, false]) {
      const profile = await store.createProfile({ requireProxy: false });
      const pool = createPool(store, { includeIndexedDB });
      const visit = (script: string) =>
        pool.withProfileSession(profile.id, async ({ page }) => {
          await page.goto(`${site.url}/page`);
          return page.evaluate(script);
        });
      await visit(write);
      const { result, savedState } = await visit(read);
      expect(result).toEqual(includeIndexedDB ? [{ id: 1, token: "kept", since: new Date(0) }] : null);
      if (includeIndexedDB) expect(savedState).toEqual({ changed: false, stateVersion: 1 });
    }
  });

  it("credits the proxy only for answers that came through it", async () => {
    const proxyServer = await startHttpProxy();
    const site = await startStatefulSite();
    const store = createStore();
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port });
    const profile = await store.createProfile({ proxyId: proxy.id });
    const pool = createPool(store);
    const degrade = () => store.updateProxyHealth(proxy.id, () => ({ status: "degraded", consecutiveFailures: 1 }));
    const statusAfter = async (handler: SessionHandler<unknown>) => {
      await degrade();
      await pool.withProfileSession(profile.id, handler);
      return (await store.getProxy(proxy.id))?.status;
    };

    expect(
      await statusAfter(async ({ page }) => {
        await page.goto(`${site.url}/page`);
        await page.evaluate(`localStorage.setItem("a", "b")`);
      }),
    ).toBe("healthy");
    // Playwright now loads placeholder pages for the saved origin. Those prove nothing.
    expect(await statusAfter(() => undefined)).toBe("degraded");
    expect(await statusAfter(({ page }) => page.goto("data:text/html,hello").then(() => undefined))).toBe("degraded");
    expect(await statusAfter(({ page }) => page.request.get(`${site.url}/api`).then(() => undefined))).toBe("healthy");
    expect(await statusAfter(({ context }) => context.request.post(`${site.url}/api`).then(() => undefined))).toBe("healthy");
  });

  it("recognises rejected proxy credentials on http and https", async () => {
    const proxyServer = await startHttpProxy({ username: "user", password: randomSecret() });
    const store = createStore();
    const password = randomSecret("stale");
    const proxy = await store.createProxy({ protocol: "http", host: "127.0.0.1", port: proxyServer.port, username: "user", password });
    const pool = createPool(store);
    const attempt = async (url: string) => {
      const profile = await store.createProfile({ proxyId: proxy.id });
      return pool.withProfileSession(profile.id, async ({ page }) => {
        await page.goto(url, { timeout: 2_000 });
        await page.click("#dashboard", { timeout: 200 });
      });
    };
    const results = await Promise.allSettled([attempt("http://site.test/"), attempt("https://site.test/")]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: "PROXY_CONNECTION_FAILED" } });
      expect(JSON.stringify(result) + String(result.status === "rejected" && result.reason.stack)).not.toContain(password);
    }
    expect(await store.getProxy(proxy.id)).toMatchObject({ consecutiveFailures: 2 });
    expect(proxyServer.forwarded).toEqual([]);
  });

  it("does not let WebRTC reveal the server's address around the proxy", async (test) => {
    const hosts = Object.values(networkInterfaces())
      .flat()
      .filter((address) => address?.family === "IPv4")
      .map((address) => address?.address);
    const countStunPackets = async (gather: (urls: string[]) => Promise<unknown>) => {
      let packets = 0;
      const socket = dgram.createSocket("udp4").on("message", () => (packets += 1));
      socket.bind(0, "0.0.0.0");
      await once(socket, "listening");
      await gather(hosts.map((host) => `stun:${host}:${socket.address().port}`));
      socket.close();
      return packets;
    };
    const gatherCandidates = (page: Page, urls: string[]) =>
      page.evaluate(`(async () => {
        const connection = new RTCPeerConnection({ iceServers: ${JSON.stringify(urls.map((url) => ({ urls: url })))} });
        connection.createDataChannel("probe");
        await connection.setLocalDescription(await connection.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 1000));
        connection.close();
      })()`);

    const deadProxy = { protocol: "http", host: "127.0.0.1", port: await unusedPort() } as const;
    const unprotected = countStunPackets(async (urls) => {
      const browser = await chromium.launch();
      const context = await browser.newContext({ proxy: { server: `http://${deadProxy.host}:${deadProxy.port}` } });
      await gatherCandidates(await context.newPage(), urls);
      await browser.close();
    });
    const store = createStore();
    const proxy = await store.createProxy(deadProxy);
    const profile = await store.createProfile({ proxyId: proxy.id });
    // A caller trying to weaken the policy must not succeed either.
    const pool = createPool(store, { launchArgs: ["--force-webrtc-ip-handling-policy=default"] });
    const protectedByPool = countStunPackets((urls) =>
      pool.withProfileSession(profile.id, ({ page }) => gatherCandidates(page, urls)),
    );

    const [leaked, blocked] = await Promise.all([unprotected, protectedByPool]);
    test.skip(leaked === 0, "this machine has no interface WebRTC would use, so the check proves nothing");
    expect(blocked).toBe(0);
  });

  it.each(["SIGTERM", "SIGINT"] as const)("finishes and saves a running session after %s, leaving no process behind", async (signal) => {
    const path = join(createTempDir(), "pool.sqlite");
    const masterKey = randomBytes(32).toString("hex");
    const store = createStore({ path, vault: new CryptoVault({ masterKey }) });
    const profile = await store.createProfile({ requireProxy: false });
    const site = await startStatefulSite();

    const fixture = fileURLToPath(new URL("./fixtures/signal-session.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", fixture, path, masterKey, profile.id, site.url], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    onTestFinished(() => void child.kill("SIGKILL"));
    const events: { event: string; browserPids?: number[] }[] = [];
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line);
      events.push(event);
      if (event.event === "ready") child.kill(signal);
    }
    const exitCode = child.exitCode ?? (await once(child, "exit"))[0];

    expect(events.map(({ event }) => event)).toEqual(["ready", "signal", "session-finished"]);
    expect(exitCode).toBe(0);
    expect((await store.loadState(profile.id))?.state.cookies).toMatchObject([{ name: "sid", value: site.cookieValue }]);
    expect(await store.getProfile(profile.id)).toMatchObject({ status: "idle", leasedBy: null });

    const browserPids = events[0]?.browserPids ?? [];
    expect(browserPids.length).toBeGreaterThan(0);
    await vi.waitFor(() => {
      for (const pid of browserPids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    });
  });

  it("ends a session quickly when Chromium itself dies", async () => {
    const store = createStore();
    const profile = await store.createProfile({ requireProxy: false });
    const pool = createPool(store);
    const startedAt = performance.now();
    const crashed = pool.withProfileSession(profile.id, async ({ context }) => {
      const session = await context.browser()?.newBrowserCDPSession();
      session?.send("Browser.crash").catch((error: Error) => expect(error.message).toMatch(/closed/));
      return new Promise<never>(() => undefined);
    });
    await expect(crashed).rejects.toMatchObject({ code: "BROWSER_CRASHED" });
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect((await pool.withProfileSession(profile.id, ({ page }) => page.title())).result).toBe("");
  });
});

describe("PlaywrightAdapter", () => {
  it("applies the safeguards to any Playwright-compatible engine", async () => {
    const launch = vi.fn().mockResolvedValue({});
    const adapter = new PlaywrightAdapter({
      name: "patchright",
      browserType: { launch },
      launchOptions: { channel: "chrome" },
    });
    await adapter.launch({ headless: false, args: ["--lang=id"] });
    expect(adapter.name).toBe("patchright");
    expect(launch).toHaveBeenCalledWith({
      channel: "chrome",
      headless: false,
      args: ["--lang=id", ...FAIL_CLOSED_CHROMIUM_ARGS],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    expect(FAIL_CLOSED_CHROMIUM_ARGS).toEqual([
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ]);
  });
});
