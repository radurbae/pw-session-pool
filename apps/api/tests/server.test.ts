import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BrowserPool, createLogger, CryptoVault, ProxyManager } from "@pw-session-pool/core";
import { createRedisConnection, SessionWorker } from "@pw-session-pool/queue";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createState, createStore, createTempDir, randomSecret } from "../../../packages/core/tests/helpers/core.js";
import { FakeEngine, fakeOf } from "../../../packages/core/tests/helpers/fake-engine.js";
import { startSilentServer, unusedPort } from "../../../packages/core/tests/helpers/network.js";
import { loadApiConfig } from "../src/config.js";
import { startServer } from "../src/server.js";

const REDIS_URL = process.env["REDIS_URL"];

async function createEnv(overrides: Record<string, string> = {}) {
  return {
    DATABASE_PATH: join(createTempDir(), "nested", "pool.sqlite"),
    VAULT_MASTER_KEY: randomBytes(32).toString("hex"),
    API_KEY: randomBytes(32).toString("hex"),
    API_PORT: "0",
    REDIS_URL: `redis://127.0.0.1:${await unusedPort()}`,
    ...overrides,
  };
}

async function start(overrides: Record<string, string> = {}) {
  const env = await createEnv(overrides);
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", write: (line) => logs.push(line) });
  const server = await startServer(loadApiConfig(env), logger);
  let isClosed = false;
  const close = async (): Promise<void> => {
    if (isClosed) return;
    isClosed = true;
    await server.close();
  };
  onTestFinished(close);
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { "x-api-key": env.API_KEY },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: unknown = await response.json();
    return { status: response.status, body: json };
  };
  return { env, url: server.url, close, send, logs };
}

/** Runs one of the package's entry points the way its npm scripts do. */
function run(entry: string, env: Record<string, string>) {
  const child = spawn(
    process.execPath,
    ["--conditions=pwsp-source", "--import", "tsx", fileURLToPath(new URL(`../src/${entry}`, import.meta.url))],
    { env: { PATH: process.env["PATH"], ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  onTestFinished(() => void child.kill("SIGKILL"));
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  return {
    child,
    read: () => output,
    exit: once(child, "exit").then(([code]) => ({ code, output })),
  };
}

describe("loadApiConfig", () => {
  it("names every missing or bad variable and never prints a value", async () => {
    const env = await createEnv();
    expect(loadApiConfig(env)).toMatchObject({ host: "127.0.0.1", port: 0, runRetentionDays: 0 });
    expect(loadApiConfig({ ...env, API_PORT: "" }).port).toBe(8787);
    expect(() => loadApiConfig({ ...env, API_KEY: "" })).toThrow("API_KEY is required");
    expect(() => loadApiConfig({ ...env, API_KEY: "too-short-key" })).toThrow("at least 32 characters");
    expect(() => loadApiConfig({ ...env, API_KEY: "too-short-key" })).not.toThrow("too-short-key");
    expect(() => loadApiConfig({ ...env, API_PORT: "99999" })).toThrow("API_PORT");
  });
});

describe("startServer", () => {
  it("starts and stays responsive while Redis is down", async () => {
    const { send, close, env, logs } = await start();
    const startedAt = performance.now();
    expect(await send("GET", "/v1/health")).toEqual({
      status: 503,
      body: { status: "unavailable", checks: { database: "up", redis: "down" } },
    });
    expect(await send("GET", "/v1/metrics")).toMatchObject({ status: 200, body: { queue: null, profiles: { total: 0 } } });
    const profile = await send("POST", "/v1/profiles", {});
    expect(profile.status).toBe(201);
    const { id: profileId } = Object(profile.body);
    expect(await send("POST", "/v1/jobs", { profileId, jobType: "visit" })).toMatchObject({
      status: 503,
      body: { error: { code: "QUEUE_UNAVAILABLE" } },
    });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    await close();
    await expect(send("GET", "/v1/health")).rejects.toThrow();
    expect(logs.join("\n")).not.toContain(env.API_KEY);
    expect(logs.join("\n")).not.toContain(env.VAULT_MASTER_KEY);
  });

  it("finishes open requests before it closes", async () => {
    const silent = await startSilentServer();
    const { send, close } = await start({ PROXY_PROBE_TIMEOUT_MS: "400" });
    const proxy = await send("POST", "/v1/proxies", { url: `http://127.0.0.1:${silent.port}` });
    const probing = send("POST", `/v1/proxies/${Object(proxy.body).id}/probe`);
    await sleep(100);
    const closing = close();
    expect(await probing).toMatchObject({ status: 200, body: { ok: false, proxy: { consecutiveFailures: 1 } } });
    const answeredAt = performance.now();
    await closing;
    // The client keeps its connection open for reuse, which must not hold up the shutdown.
    expect(performance.now() - answeredAt).toBeLessThan(1_000);
  });

  it("cuts off requests that outlast the shutdown timeout", async () => {
    const silent = await startSilentServer();
    const { send, close } = await start({ PROXY_PROBE_TIMEOUT_MS: "2000", SHUTDOWN_TIMEOUT_MS: "1000" });
    const proxy = await send("POST", "/v1/proxies", { url: `http://127.0.0.1:${silent.port}` });
    const probing = send("POST", `/v1/proxies/${Object(proxy.body).id}/probe`);
    const outcome = expect(probing).rejects.toThrow();
    await sleep(100);
    const startedAt = performance.now();
    await close();
    expect(performance.now() - startedAt).toBeLessThan(1_500);
    await outcome;
  });

  it("reports a port that is already taken", async () => {
    const { url } = await start();
    await expect(start({ API_PORT: new URL(url).port })).rejects.toThrow("EADDRINUSE");
  });

  it("removes old runs only if a retention is configured", async () => {
    const env = await createEnv();
    const vault = new CryptoVault({ masterKey: env.VAULT_MASTER_KEY });
    const longAgo = createStore({ path: env.DATABASE_PATH, vault, clock: () => Date.now() - 40 * 86_400_000 });
    const profile = await longAgo.createProfile();
    const old = await longAgo.startRun({ profileId: profile.id, jobType: "visit" });
    await longAgo.finishRun(old.id, { status: "succeeded", durationMs: 1 });
    const countRuns = async () => (await longAgo.listRuns({ profileId: profile.id })).length;

    const keeping = await start(env);
    await keeping.close();
    expect(await countRuns()).toBe(1);
    const pruning = await start({ ...env, RUN_RETENTION_DAYS: "30" });
    await vi.waitFor(async () => expect(await countRuns()).toBe(0));
    await pruning.close();
  });
});

describe("processes", () => {
  it("explains a bad configuration and exits with an error", async () => {
    const { code, output } = await run("index.ts", { VAULT_MASTER_KEY: "not-a-key" }).exit;
    expect(code).toBe(1);
    expect(output).toContain("API_KEY is required");
    expect(output).not.toContain("not-a-key");
  });

  it("serves until it receives SIGTERM, then exits cleanly", async () => {
    const env = await createEnv();
    const api = run("index.ts", env);
    const url = await vi.waitFor(() => {
      const match = api.read().match(/"url":"([^"]+)"/);
      if (match?.[1] === undefined) throw new Error(`not listening yet: ${api.read()}`);
      return match[1];
    }, 10_000);
    expect((await fetch(`${url}/v1/profiles`, { headers: { authorization: `Bearer ${env.API_KEY}` } })).status).toBe(200);
    api.child.kill("SIGTERM");
    expect((await api.exit).code).toBe(0);
  });

  it("rotates the vault key so the old one is no longer needed", async () => {
    const env = await createEnv();
    const path = env.DATABASE_PATH;
    const oldStore = createStore({ path, vault: new CryptoVault({ masterKey: env.VAULT_MASTER_KEY }) });
    const credentials = { username: randomSecret("user"), password: randomSecret() };
    const proxy = await oldStore.createProxy({ protocol: "http", host: "10.0.0.1", port: 8080, ...credentials });
    const profile = await oldStore.createProfile();
    await oldStore.saveState(profile.id, createState("cookie-value"));

    const newKey = randomBytes(32).toString("hex");
    const rotated = { ...env, VAULT_MASTER_KEY: newKey, VAULT_KEY_ID: "v2" };
    const withoutOldKey = await run("rotate-keys.ts", rotated).exit;
    expect(withoutOldKey.code).toBe(1);
    const { code, output } = await run("rotate-keys.ts", { ...rotated, VAULT_PREVIOUS_KEYS: `v1:${env.VAULT_MASTER_KEY}` })
      .exit;
    expect(code).toBe(0);
    expect(output).toContain('"proxies":1,"states":1');
    for (const secret of [newKey, env.VAULT_MASTER_KEY, credentials.password, "cookie-value"]) {
      expect(output + withoutOldKey.output).not.toContain(secret);
    }

    const newStore = createStore({ path, vault: new CryptoVault({ masterKey: newKey, keyId: "v2" }) });
    expect(await newStore.getProxyCredentials(proxy.id)).toEqual(credentials);
    expect((await newStore.loadState(profile.id))?.state).toEqual(createState("cookie-value"));
  });
});

describe.skipIf(REDIS_URL === undefined)("API and worker together with real Redis", () => {
  it("runs a job from POST to its recorded result", async () => {
    const redisUrl = REDIS_URL ?? "";
    const keyPrefix = `pwsp-test-${randomUUID()}`;
    const { env, send } = await start({ REDIS_URL: redisUrl, REDIS_KEY_PREFIX: keyPrefix });
    const redis = createRedisConnection(redisUrl);
    onTestFinished(async () => {
      for await (const keys of redis.scanStream({ match: `${keyPrefix}:*` })) if (keys.length > 0) await redis.del(...keys);
      redis.disconnect();
    });
    const store = createStore({ path: env.DATABASE_PATH, vault: new CryptoVault({ masterKey: env.VAULT_MASTER_KEY }) });
    const browserPool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }), engine: new FakeEngine() });
    const worker = new SessionWorker({
      redis,
      store,
      browserPool,
      keyPrefix,
      handlers: {
        "check-in": ({ context, payload }) => {
          fakeOf(context).state = createState("logged in");
          return { greeting: `hello ${Object(payload).name}` };
        },
      },
    });
    onTestFinished(() => worker.shutdown());
    await worker.start();
    expect((await send("GET", "/v1/health")).status).toBe(200);

    const { id: profileId } = Object((await send("POST", "/v1/profiles", { requireProxy: false })).body);
    const job = await send("POST", "/v1/jobs", { profileId, jobType: "check-in", payload: { name: "Sari" } });
    expect(job.status).toBe(202);
    const { id } = Object(job.body);
    await vi.waitFor(async () => {
      expect((await send("GET", `/v1/jobs/${id}`)).body).toMatchObject({
        job: { state: "completed", result: { result: { greeting: "hello Sari" }, state: { version: 1, changed: true } } },
        runs: [{ status: "succeeded", jobId: id, jobType: "check-in" }],
      });
    }, 5_000);
    expect((await send("GET", `/v1/profiles/${profileId}`)).body).toMatchObject({
      status: "idle",
      state: { stateVersion: 1, cookiesCount: 1 },
    });
    expect((await send("GET", "/v1/metrics")).body).toMatchObject({
      activeContexts: 0,
      maxConcurrentContexts: 6,
      queue: { completed: 1 },
      workers: [{ workerId: worker.id, engine: "fake" }],
    });

    // Reserved names of BullMQ keys must not be mistaken for job ids.
    for (const id of ["wait", "meta", "events", "completed"]) {
      expect((await send("GET", `/v1/jobs/${id}`)).status, id).toBe(404);
    }
  });
});
