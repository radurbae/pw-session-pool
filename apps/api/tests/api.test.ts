import {
  createId,
  createLogger,
  ProxyManager,
  type ProxyProbe,
  SessionPoolError,
  type StorageState,
} from "@pw-session-pool/core";
import { enqueueInputSchema, type SessionJobStatus, type SessionQueue, type WorkerStats } from "@pw-session-pool/queue";
import { describe, expect, it, vi } from "vitest";
import { createState, createStore, ManualClock, randomSecret } from "../../../packages/core/tests/helpers/core.js";
import { type AppDependencies, createApp } from "../src/app.js";

/** Remembers jobs like BullMQ would. Stands in for Redis, which unit tests must not need. */
function createFakeQueue() {
  const jobs = new Map<string, SessionJobStatus>();
  const enqueue = vi.fn<SessionQueue["enqueue"]>(async (input) => {
    const { profileId, jobType, priority = 0, attempts = 3 } = enqueueInputSchema.parse(input);
    const id = createId();
    jobs.set(id, {
      id,
      profileId,
      jobType,
      state: "waiting",
      priority,
      attemptsMade: 0,
      maxAttempts: attempts,
      error: null,
      result: null,
      createdAt: 1_800_000_000,
      scheduledAt: null,
      startedAt: null,
      finishedAt: null,
    });
    return { id };
  });
  return {
    jobs,
    enqueue,
    getJob: vi.fn<SessionQueue["getJob"]>(async (id) => jobs.get(id) ?? null),
    getCounts: vi.fn<SessionQueue["getCounts"]>(async () => ({
      waiting: jobs.size,
      prioritized: 0,
      delayed: 0,
      active: 0,
      completed: 0,
      failed: 0,
    })),
  };
}

const WORKER: WorkerStats = {
  workerId: "vps:1:abc",
  engine: "playwright",
  activeContexts: 2,
  waitingSessions: 0,
  maxConcurrentContexts: 6,
  activeBrowsers: 1,
  drainingBrowsers: 0,
  browsersLaunched: 4,
  rssMb: 110.5,
  reportedAt: 1_800_000_000,
};

function setup(overrides: Partial<AppDependencies> = {}) {
  const clock = new ManualClock();
  const store = createStore({ clock: clock.read });
  const probe = vi.fn<ProxyProbe>(async () => ({ exitIp: "203.0.113.7", latencyMs: 42 }));
  const queue = createFakeQueue();
  const apiKey = randomSecret("key");
  const logs: string[] = [];
  const app = createApp({
    apiKey,
    store,
    proxyManager: new ProxyManager({ store, probe, clock: clock.read }),
    queue,
    pingRedis: async () => "PONG",
    readWorkerStats: async () => [WORKER, { ...WORKER, workerId: "vps:2:def", activeContexts: 3 }],
    clock: clock.read,
    logger: createLogger({ level: "debug", write: (line) => logs.push(line) }),
    ...overrides,
  });
  const transcript: string[] = [];

  /** Sends an authenticated request and keeps the raw response for the leak checks. */
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    transcript.push(text);
    return { status: response.status, headers: response.headers, body: JSON.parse(text) };
  };
  return { app, apiKey, store, queue, probe, clock, logs, send, transcript };
}

describe("authentication", () => {
  it("accepts the key as a bearer token or in X-API-Key, and nothing else", async () => {
    const { app, apiKey } = setup();
    const statusWith = async (headers: Record<string, string>) =>
      (await app.request("/v1/profiles", { headers })).status;

    expect(await statusWith({ authorization: `Bearer ${apiKey}` })).toBe(200);
    expect(await statusWith({ authorization: `bearer ${apiKey}` })).toBe(200);
    expect(await statusWith({ "x-api-key": apiKey })).toBe(200);

    const refused: Record<string, string>[] = [
      {},
      { authorization: apiKey },
      { authorization: `Basic ${apiKey}` },
      { authorization: "Bearer " },
      { authorization: `Bearer ${apiKey}x` },
      { authorization: `Bearer ${apiKey.slice(0, -1)}` },
      { authorization: `Bearer ${apiKey.toUpperCase()}` },
      { "x-api-key": "" },
      { "x-api-key": `${apiKey} ${apiKey}` },
    ];
    for (const headers of refused) {
      expect(await statusWith(headers), JSON.stringify(headers)).toBe(401);
    }
    expect(await (await app.request(`/v1/profiles?api_key=${apiKey}`)).json()).toEqual({
      error: { code: "UNAUTHORIZED", message: "A valid API key is required" },
    });
  });

  it("protects every endpoint except health", async () => {
    const { app } = setup();
    const endpoints = app.routes.filter(({ method }) => method !== "ALL");
    expect(endpoints.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      "DELETE /v1/profiles/:id",
      "DELETE /v1/proxies/:id",
      "GET /v1/health",
      "GET /v1/jobs/:id",
      "GET /v1/metrics",
      "GET /v1/profiles",
      "GET /v1/profiles/:id",
      "GET /v1/proxies",
      "PATCH /v1/profiles/:id",
      "PATCH /v1/proxies/:id",
      "POST /v1/jobs",
      "POST /v1/profiles",
      "POST /v1/proxies",
      "POST /v1/proxies/:id/probe",
      "POST /v1/proxies/:id/reset",
    ]);
    for (const { method, path } of endpoints) {
      const response = await app.request(path.replace(":id", "some-id"), { method });
      expect(response.status, `${method} ${path}`).toBe(path === "/v1/health" ? 200 : 401);
    }
    // Unknown paths answer the same, so the API does not reveal which ones exist.
    expect((await app.request("/v1/nope")).status).toBe(401);
    expect((await app.request("/")).status).toBe(401);
  });

  it("refuses to start without a key", () => {
    expect(() => setup({ apiKey: "" })).toThrow("must not be empty");
  });
});

describe("GET /v1/health", () => {
  it("reports each dependency, without saying why one is down", async () => {
    const secret = randomSecret();
    const fail = async () => Promise.reject(new Error(`connect failed for redis://:${secret}@10.0.0.1`));
    const healthy = setup();
    expect(await healthy.send("GET", "/v1/health")).toMatchObject({
      status: 200,
      body: { status: "ok", checks: { database: "up", redis: "up" } },
    });

    const noRedis = setup({ pingRedis: fail });
    expect(await noRedis.send("GET", "/v1/health")).toMatchObject({
      status: 503,
      body: { status: "unavailable", checks: { database: "up", redis: "down" } },
    });
    expect(noRedis.transcript.join()).not.toContain("connect failed");
    expect(noRedis.logs.join("\n")).toContain("connect failed");
    expect(noRedis.logs.join("\n")).not.toContain(secret);

    const noDatabase = setup();
    await noDatabase.store.close();
    expect((await noDatabase.send("GET", "/v1/health")).body.checks).toEqual({ database: "down", redis: "up" });
  });

  it("does not wait forever for a Redis that never answers", async () => {
    const { send } = setup({ pingRedis: () => new Promise(() => undefined) });
    const startedAt = performance.now();
    expect((await send("GET", "/v1/health")).status).toBe(503);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });
});

describe("GET /v1/metrics", () => {
  it("adds up the workers and counts profiles, proxies and jobs", async () => {
    const { store, send } = setup();
    const proxy = await store.createProxy({ protocol: "http", host: "10.0.0.1", port: 8080 });
    await store.createProxy({ protocol: "http", host: "10.0.0.2", port: 8080 });
    await store.updateProxy(proxy.id, { status: "disabled" });
    const profile = await store.createProfile();
    await store.createProfile();
    await store.updateProfile(profile.id, { status: "disabled" });
    await send("POST", "/v1/jobs", { profileId: profile.id, jobType: "visit" });

    const { status, body } = await send("GET", "/v1/metrics");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      activeContexts: 5,
      maxConcurrentContexts: 12,
      waitingSessions: 0,
      activeBrowsers: 2,
      memory: { workersRssMb: 221 },
      profiles: { total: 2, idle: 1, leased: 0, cooldown: 0, needs_reauth: 0, disabled: 1 },
      proxies: { total: 2, healthy: 1, degraded: 0, unhealthy: 0, disabled: 1 },
      queue: { waiting: 1, active: 0, delayed: 0, failed: 0 },
    });
    expect(body.memory.apiRssMb).toBeGreaterThan(10);
    expect(body.workers).toHaveLength(2);
  });

  it("does not wait forever for a Redis that never answers", async () => {
    const { send } = setup({ readWorkerStats: () => new Promise(() => undefined) });
    const startedAt = performance.now();
    expect(await send("GET", "/v1/metrics")).toMatchObject({ status: 200, body: { workers: null } });
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });

  it("still reports the database when Redis is down", async () => {
    const down = async () => Promise.reject(new SessionPoolError("QUEUE_UNAVAILABLE", "down"));
    const { queue, send } = setup({ readWorkerStats: down });
    queue.getCounts.mockImplementation(down);
    expect(await send("GET", "/v1/metrics")).toMatchObject({
      status: 200,
      body: { activeContexts: null, queue: null, workers: null, memory: { workersRssMb: null }, profiles: { total: 0 } },
    });
  });
});

describe("proxies", () => {
  it("creates proxies from a URL or from fields, encrypts them, and never returns credentials", async () => {
    const { store, send, transcript, logs } = setup();
    const [username, password] = [randomSecret("user"), `${randomSecret()}@/:`];
    const fromUrl = await send("POST", "/v1/proxies", {
      url: `http://${username}:${encodeURIComponent(password)}@proxy.test:8000`,
      label: "Jakarta 1",
      poolTag: "id-residential",
    });
    expect(fromUrl.status).toBe(201);
    expect(fromUrl.body).toEqual({
      id: expect.any(String),
      label: "Jakarta 1",
      protocol: "http",
      host: "proxy.test",
      port: 8000,
      hasCredentials: true,
      poolTag: "id-residential",
      status: "healthy",
      consecutiveFailures: 0,
      lastCheckedAt: null,
      lastExitIp: null,
      lastLatencyMs: null,
      cooldownUntil: null,
      probeClaimedUntil: null,
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    });
    expect(await store.getProxyCredentials(fromUrl.body.id)).toEqual({ username, password });

    const fromFields = await send("POST", "/v1/proxies", {
      protocol: "https",
      host: "10.0.0.9",
      port: 443,
      username,
      password,
    });
    expect(fromFields).toMatchObject({ status: 201, body: { poolTag: "default", hasCredentials: true } });
    await send("GET", "/v1/proxies");
    await send("POST", `/v1/proxies/${fromUrl.body.id}/probe`);
    await send("POST", `/v1/proxies/${fromUrl.body.id}/reset`);
    await send("PATCH", `/v1/proxies/${fromUrl.body.id}`, { label: "renamed" });
    for (const text of [...transcript, ...logs]) {
      expect(text).not.toContain(username);
      expect(text).not.toContain(password);
      expect(text).not.toMatch(/"(?:username|password)(?:_enc)?"/);
    }
  });

  it("rejects bad proxies without repeating what was sent", async () => {
    const { send, transcript, logs } = setup();
    const password = randomSecret();
    const rejected = [
      { url: `http://agent:${password}@` },
      { url: `ftp://agent:${password}@10.0.0.1:21` },
      { url: `http://agent:${password}@10.0.0.1:8080/path` },
      { url: `socks5://agent:${password}@10.0.0.1:1080` },
      { url: `http://agent:${password}@10.0.0.1:8080`, host: "10.0.0.1" },
      { url: 42 },
      { protocol: "http", host: "bad host", port: 8080, username: "agent", password },
      { protocol: "http", host: "10.0.0.1", port: 70_000, username: "agent", password },
      { protocol: "http", host: "10.0.0.1", port: 8080, password },
      { protocol: "http", host: "10.0.0.1", port: 8080, pasword: password },
      {},
      [],
      "text",
      null,
    ];
    for (const body of rejected) {
      const response = await send("POST", "/v1/proxies", body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toMatch(/^(?:VALIDATION_FAILED|PROXY_INVALID)$/);
    }
    expect([...transcript, ...logs].join("\n")).not.toContain(password);
    expect((await send("GET", "/v1/proxies")).body.total).toBe(0);
  });

  it("lists proxies with their breaker state, exit IP and load", async () => {
    const { send } = setup();
    const create = async (port: number, poolTag: string) =>
      (await send("POST", "/v1/proxies", { url: `http://10.0.0.1:${port}`, poolTag })).body;
    const [a, b] = [await create(1001, "id"), await create(1002, "id")];
    await create(1003, "sg");
    await send("POST", "/v1/profiles", { proxyId: a.id });
    await send("POST", `/v1/proxies/${a.id}/probe`);

    const { body } = await send("GET", "/v1/proxies?pool_tag=id");
    expect(body).toMatchObject({ total: 2, limit: 50, offset: 0 });
    expect(body.items).toMatchObject([
      { id: a.id, status: "healthy", lastExitIp: "203.0.113.7", lastLatencyMs: 42, assignedProfiles: 1 },
      { id: b.id, lastExitIp: null, assignedProfiles: 0 },
    ]);
    expect((await send("GET", "/v1/proxies?limit=1&offset=2")).body).toMatchObject({ total: 3, items: [{ port: 1003 }] });
    expect((await send("GET", "/v1/proxies?status=unhealthy")).body.items).toEqual([]);
  });

  it("probes, trips, resets, disables and deletes", async () => {
    const { send, probe, clock } = setup();
    const { id } = (await send("POST", "/v1/proxies", { url: "http://10.0.0.1:8080" })).body;
    const profile = (await send("POST", "/v1/profiles", { proxyId: id })).body;
    expect((await send("POST", `/v1/proxies/${id}/probe`)).body).toMatchObject({
      ok: true,
      exitIp: "203.0.113.7",
      latencyMs: 42,
      error: null,
      proxy: { status: "healthy", lastCheckedAt: clock.seconds },
    });

    probe.mockRejectedValue(new Error("connect ECONNREFUSED"));
    await send("POST", `/v1/proxies/${id}/probe`);
    await send("POST", `/v1/proxies/${id}/probe`);
    const third = await send("POST", `/v1/proxies/${id}/probe`);
    expect(third).toMatchObject({
      status: 200,
      body: {
        ok: false,
        error: "connect ECONNREFUSED",
        proxy: { status: "unhealthy", consecutiveFailures: 3, cooldownUntil: clock.seconds + 60 },
      },
    });

    expect((await send("POST", `/v1/proxies/${id}/reset`)).body).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      cooldownUntil: null,
    });
    expect((await send("PATCH", `/v1/proxies/${id}`, { status: "disabled" })).body.status).toBe("disabled");
    expect(await send("DELETE", `/v1/proxies/${id}`)).toMatchObject({
      status: 200,
      body: { id, deleted: true, unboundProfiles: 1 },
    });
    expect((await send("GET", `/v1/profiles/${profile.id}`)).body.proxyId).toBeNull();
    for (const [method, path, body] of [
      ["DELETE", `/v1/proxies/${id}`, undefined],
      ["POST", `/v1/proxies/${id}/probe`, undefined],
      ["POST", `/v1/proxies/${id}/reset`, undefined],
      ["PATCH", `/v1/proxies/${id}`, { label: "x" }],
    ] as const) {
      expect(await send(method, path, body)).toMatchObject({ status: 404, body: { error: { code: "PROXY_NOT_FOUND" } } });
    }
    for (const body of [{}, { status: "unhealthy" }, { label: 1 }, { password: "x" }]) {
      expect((await send("PATCH", `/v1/proxies/${id}`, body)).status).toBe(400);
    }
  });
});

describe("profiles", () => {
  it("creates a profile with a deterministic environment and safe defaults", async () => {
    const { send } = setup();
    const created = await send("POST", "/v1/profiles", {});
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      externalKey: null,
      label: "",
      proxyId: null,
      proxyPoolTag: "default",
      requireProxy: true,
      status: "idle",
      state: null,
      contextConfig: { locale: "en-US", timezoneId: "UTC", colorScheme: "light" },
    });

    const [first, second] = [setup(), setup()];
    const body = { externalKey: "customer-17", contextConfig: { locale: "id-ID", timezoneId: "Asia/Jakarta" } };
    const a = (await first.send("POST", "/v1/profiles", body)).body;
    const b = (await second.send("POST", "/v1/profiles", body)).body;
    expect(a.id).not.toBe(b.id);
    expect(a.contextConfig).toEqual(b.contextConfig);
    expect(a.contextConfig).toMatchObject(body.contextConfig);
    expect(await first.send("POST", "/v1/profiles", body)).toMatchObject({
      status: 409,
      body: { error: { code: "PROFILE_CONFLICT" } },
    });
    expect(await first.send("POST", "/v1/profiles", { proxyId: "no-such-proxy" })).toMatchObject({
      status: 404,
      body: { error: { code: "PROXY_NOT_FOUND" } },
    });
    // Ignoring an unknown field would hide a typo in an option that matters.
    const typo = await first.send("POST", "/v1/profiles", { proxy_id: "p1" });
    expect(typo).toMatchObject({ status: 400, body: { error: { code: "VALIDATION_FAILED" } } });
  });

  it("shows metadata about the saved session but never its content", async () => {
    const { store, send, transcript } = setup();
    const cookie = randomSecret("cookie");
    const state: StorageState = createState(cookie);
    const { id } = (await send("POST", "/v1/profiles", { label: "main" })).body;
    await store.saveState(id, state);

    const expected = { stateVersion: 1, cookiesCount: 1, originsCount: 1, updatedAt: expect.any(Number) };
    expect((await send("GET", `/v1/profiles/${id}`)).body.state).toEqual(expected);
    expect((await send("GET", "/v1/profiles")).body.items[0].state).toEqual(expected);
    expect((await send("PATCH", `/v1/profiles/${id}`, { label: "renamed" })).body.state).toEqual(expected);
    for (const text of transcript) {
      expect(text).not.toContain(cookie);
      expect(text).not.toContain("state_enc");
      expect(text).not.toMatch(/v1:[A-Za-z0-9+/=]{8,}:/);
      expect(text).not.toContain('"cookies"');
    }
  });

  it("filters and pages the list", async () => {
    const { send } = setup();
    for (let index = 0; index < 5; index += 1) {
      await send("POST", "/v1/profiles", { label: `p${index}`, proxyPoolTag: index < 2 ? "id" : "sg" });
    }
    const labels = async (query: string) => {
      const { body } = await send("GET", `/v1/profiles${query}`);
      return [body.total, body.items.map((profile: { label: string }) => profile.label)];
    };
    expect(await labels("")).toEqual([5, ["p0", "p1", "p2", "p3", "p4"]]);
    expect(await labels("?limit=2&offset=1")).toEqual([5, ["p1", "p2"]]);
    expect(await labels("?pool_tag=id")).toEqual([2, ["p0", "p1"]]);
    expect(await labels("?status=idle&pool_tag=sg&limit=1")).toEqual([3, ["p2"]]);
    expect(await labels("?status=disabled")).toEqual([0, []]);
    // A typo in a filter must not silently return everything.
    for (const query of ["?status=sleeping", "?poolTag=id", "?limit=0", "?limit=201", "?limit=ten", "?offset=-1"]) {
      expect((await send("GET", `/v1/profiles${query}`)).status, query).toBe(400);
    }
  });

  it("changes status, label and proxy", async () => {
    const { send, clock } = setup();
    const proxy = (await send("POST", "/v1/proxies", { url: "http://10.0.0.1:8080" })).body;
    const { id } = (await send("POST", "/v1/profiles", {})).body;
    const patch = (body: object) => send("PATCH", `/v1/profiles/${id}`, body);

    expect((await patch({ label: " shop ", proxyId: proxy.id })).body).toMatchObject({ label: "shop", proxyId: proxy.id });
    expect((await patch({ proxyId: null })).body).toMatchObject({ label: "shop", proxyId: null });
    expect((await patch({ status: "disabled" })).body.status).toBe("disabled");
    expect((await patch({ status: "cooldown" })).body).toMatchObject({
      status: "cooldown",
      cooldownUntil: clock.seconds + 900,
    });
    expect((await patch({ status: "cooldown", cooldownSec: 60 })).body.cooldownUntil).toBe(clock.seconds + 60);
    clock.advance(60_000);
    expect((await send("GET", `/v1/profiles/${id}`)).body.status).toBe("idle");
    expect((await patch({ contextConfig: { locale: "id-ID" } })).body.contextConfig).toMatchObject({
      locale: "id-ID",
      timezoneId: "UTC",
    });

    for (const body of [
      {},
      { status: "leased" },
      { status: "needs_reauth" },
      { cooldownSec: 60 },
      { status: "idle", cooldownSec: 60 },
      { requireProxy: false },
      { label: "x", requireProxy: false },
      { contextConfig: { timezoneId: "Mars/Olympus" } },
    ]) {
      expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await patch({ proxyId: "no-such-proxy" })).status).toBe(404);
    expect((await send("PATCH", "/v1/profiles/no-such-profile", { label: "x" })).status).toBe(404);
  });

  it("brings a profile back from needs_reauth", async () => {
    const { store, send } = setup();
    const { id } = (await send("POST", "/v1/profiles", {})).body;
    await store.acquireLease({ profileId: id, owner: "worker", ttlMs: 60_000 });
    await store.releaseLease(id, "worker", "needs_reauth");
    expect((await send("GET", "/v1/profiles?status=needs_reauth")).body.total).toBe(1);
    expect((await send("PATCH", `/v1/profiles/${id}`, { status: "idle" })).body.status).toBe("idle");
  });

  it("protects a profile that is running", async () => {
    const { store, send } = setup();
    const { id } = (await send("POST", "/v1/profiles", {})).body;
    await store.acquireLease({ profileId: id, owner: "worker", ttlMs: 60_000 });
    for (const response of [
      await send("DELETE", `/v1/profiles/${id}`),
      await send("PATCH", `/v1/profiles/${id}`, { status: "idle" }),
    ]) {
      expect(response).toMatchObject({ status: 409, body: { error: { code: "PROFILE_LOCKED" } } });
    }
    expect((await send("PATCH", `/v1/profiles/${id}`, { status: "disabled" })).body.status).toBe("disabled");
    await store.releaseLease(id, "worker", "idle");
    expect((await send("GET", `/v1/profiles/${id}`)).body.status).toBe("disabled");
  });

  it("deletes a profile together with its session", async () => {
    const { store, send } = setup();
    const { id } = (await send("POST", "/v1/profiles", {})).body;
    await store.saveState(id, createState("value"));
    expect(await send("DELETE", `/v1/profiles/${id}`)).toMatchObject({ status: 200, body: { id, deleted: true } });
    expect(await store.loadState(id)).toBeNull();
    expect((await send("GET", `/v1/profiles/${id}`)).status).toBe(404);
    expect((await send("DELETE", `/v1/profiles/${id}`)).status).toBe(404);
  });
});

describe("jobs", () => {
  it("enqueues a job and passes every option on, without echoing the payload", async () => {
    const { send, queue, transcript, logs } = setup();
    const { id: profileId } = (await send("POST", "/v1/profiles", {})).body;
    const note = randomSecret("note");
    const input = {
      profileId,
      jobType: "check-in",
      payload: { note },
      priority: 5,
      delayMs: 1_000,
      attempts: 2,
      saveStateOnSuccess: false,
    };
    const created = await send("POST", "/v1/jobs", input);
    expect(created).toMatchObject({ status: 202, body: { profileId, jobType: "check-in" } });
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(input);

    const fetched = await send("GET", `/v1/jobs/${created.body.id}`);
    expect(fetched).toMatchObject({ status: 200, body: { id: created.body.id, job: { state: "waiting", maxAttempts: 2 }, runs: [] } });
    expect([...transcript, ...logs].join("\n")).not.toContain(note);
  });

  it("returns the run history, also after Redis has forgotten the job", async () => {
    const { store, send, queue } = setup();
    const profile = await store.createProfile();
    const { id } = (await send("POST", "/v1/jobs", { profileId: profile.id, jobType: "visit" })).body;
    const first = await store.startRun({ profileId: profile.id, jobType: "visit", jobId: id });
    await store.finishRun(first.id, { status: "proxy_error", durationMs: 12, errorCode: "PROXY_UNAVAILABLE" });
    const second = await store.startRun({ profileId: profile.id, jobType: "visit", jobId: id });
    await store.finishRun(second.id, { status: "succeeded", durationMs: 800 });

    const runs = [
      { id: second.id, status: "succeeded", durationMs: 800, errorCode: null },
      { id: first.id, status: "proxy_error", durationMs: 12, errorCode: "PROXY_UNAVAILABLE" },
    ];
    expect((await send("GET", `/v1/jobs/${id}`)).body).toMatchObject({ job: { id }, runs });
    queue.jobs.delete(id);
    expect((await send("GET", `/v1/jobs/${id}`)).body).toMatchObject({ job: null, runs });
    expect(await send("GET", "/v1/jobs/unknown")).toMatchObject({ status: 404, body: { error: { code: "JOB_NOT_FOUND" } } });
  });

  it("rejects invalid jobs and unknown profiles before they reach the queue", async () => {
    const { store, send, queue } = setup();
    const { id: profileId } = await store.createProfile();
    for (const body of [
      { jobType: "visit" },
      { profileId },
      { profileId, jobType: "not valid" },
      { profileId, jobType: "visit", priority: -1 },
      { profileId, jobType: "visit", delayMs: "soon" },
      { profileId, jobType: "visit", unknown: 1 },
    ]) {
      const response = await send("POST", "/v1/jobs", body);
      expect(response, JSON.stringify(body)).toMatchObject({ status: 400, body: { error: { code: "VALIDATION_FAILED" } } });
      expect(response.body.error.details.length).toBeGreaterThan(0);
    }
    expect(await send("POST", "/v1/jobs", { profileId: "nobody", jobType: "visit" })).toMatchObject({
      status: 404,
      body: { error: { code: "PROFILE_NOT_FOUND" } },
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("answers 503 while the queue is unreachable", async () => {
    const { store, send, queue } = setup();
    const { id: profileId } = await store.createProfile();
    const down = async () => Promise.reject(new SessionPoolError("QUEUE_UNAVAILABLE", "The job queue is unreachable"));
    queue.enqueue.mockImplementation(down);
    queue.getJob.mockImplementation(down);
    const expected = { status: 503, body: { error: { code: "QUEUE_UNAVAILABLE" } } };
    expect(await send("POST", "/v1/jobs", { profileId, jobType: "visit" })).toMatchObject(expected);
    expect(await send("GET", "/v1/jobs/some-id")).toMatchObject(expected);
  });
});

describe("requests in general", () => {
  it("explains what is wrong with a request by field", async () => {
    const { send } = setup();
    const { status, body } = await send("POST", "/v1/profiles", { contextConfig: { viewport: { width: "wide" } } });
    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: "VALIDATION_FAILED", message: "The request is invalid" });
    expect(body.error.details.map((detail: { path: string }) => detail.path)).toEqual([
      "contextConfig.viewport.width",
      "contextConfig.viewport.height",
    ]);
  });

  it("handles malformed JSON, oversized bodies and unknown paths", async () => {
    const { app, apiKey, send } = setup();
    const post = async (body: string) => {
      const response = await app.request("/v1/profiles", { method: "POST", headers: { "x-api-key": apiKey }, body });
      return { status: response.status, body: await response.json() };
    };
    for (const body of ["{", "", "undefined"]) {
      expect(await post(body)).toMatchObject({ status: 400, body: { error: { code: "MALFORMED_JSON" } } });
    }
    const oversized = JSON.stringify({ label: "x".repeat(1024 * 1024) });
    expect(await post(oversized)).toMatchObject({ status: 413, body: { error: { code: "BODY_TOO_LARGE" } } });
    expect(await send("GET", "/v1/nope")).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
    expect((await send("GET", `/v1/profiles/${"x".repeat(200)}`)).status).toBe(400);
  });

  it("hides the cause of an unexpected error from the client and redacts it in the log", async () => {
    const { store, send, logs, transcript } = setup();
    const password = randomSecret();
    vi.spyOn(store, "listProfiles").mockRejectedValue(new Error(`SQLITE_IOERR near http://agent:${password}@10.0.0.1`));
    expect(await send("GET", "/v1/profiles")).toMatchObject({ status: 500, body: { error: { code: "INTERNAL_ERROR" } } });
    expect(transcript.join()).not.toContain("SQLITE");
    expect(logs.join("\n")).toContain("SQLITE_IOERR");
    expect(logs.join("\n")).not.toContain(password);
  });

  it("logs each request without its key or query, and forbids caching", async () => {
    const { send, logs, apiKey } = setup();
    const { headers } = await send("GET", "/v1/profiles?limit=7");
    expect(headers.get("cache-control")).toBe("no-store");
    const entry = JSON.parse(logs.at(-1) ?? "");
    expect(entry).toMatchObject({ msg: "Request", method: "GET", path: "/v1/profiles", status: 200 });
    expect(logs.join("\n")).not.toContain(apiKey);
    expect(logs.join("\n")).not.toContain("limit=7");
  });
});
