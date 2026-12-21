import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  CryptoVault,
  LeaseLostError,
  ProfileConflictError,
  ProfileLockedError,
  ProfileNotFoundError,
  ProxyConfigError,
  ProxyNotFoundError,
  SqliteProfileStore,
  VaultDecryptionError,
} from "../src/index.js";
import type { RaceResult, RacerInput } from "./fixtures/racer.js";
import { createState, createStore, createTempDir, createVault, ManualClock, randomSecret } from "./helpers/core.js";

const MINUTE = 60_000;

/** Every byte SQLite has on disk for this database, including the write-ahead log. */
function readDatabaseBytes(dir: string): Buffer {
  return Buffer.concat(readdirSync(dir).map((file) => readFileSync(join(dir, file))));
}

interface RaceOptions {
  path: string;
  mode: "open" | "lease";
  masterKey?: string;
  profileId?: string;
}

const RACERS = 6;

/** Runs the same operation from several threads, each with its own connection, at one instant. */
async function race(options: RaceOptions): Promise<{ results: RaceResult[]; owners: string[] }> {
  const startFlag = new Int32Array(new SharedArrayBuffer(4));
  const owners = Array.from({ length: RACERS }, (_, index) => `racer-${index}`);
  const racers = owners.map((owner) => {
    const worker = new Worker(new URL("./fixtures/racer.ts", import.meta.url), {
      workerData: { masterKey: randomBytes(32).toString("hex"), ...options, owner, startFlag } satisfies RacerInput,
      execArgv: ["--import", "tsx"],
    });
    const ready = once(worker, "message");
    const result = ready.then(() => once(worker, "message")).then(([message]) => message as RaceResult);
    return { ready, result, exited: once(worker, "exit") };
  });

  await Promise.all(racers.map((racer) => racer.ready));
  Atomics.store(startFlag, 0, 1);
  Atomics.notify(startFlag, 0);
  const results = await Promise.all(racers.map((racer) => racer.result));
  await Promise.all(racers.map((racer) => racer.exited));
  return { results, owners };
}

describe("schema", () => {
  it("opens in WAL mode with foreign keys on and migrates exactly once", async () => {
    const path = join(createTempDir(), "nested", "pool.sqlite");
    const vault = createVault();
    const profile = await createStore({ path, vault }).createProfile();

    const reopened = createStore({ path, vault });
    expect(await reopened.getProfile(profile.id)).toEqual(profile);

    const raw = new Database(path);
    expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(raw.pragma("user_version", { simple: true })).toBe(3);
    raw.close();
  });

  it("waits for another process instead of failing when it switches to WAL", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const holder = new Worker(new URL("./fixtures/write-lock.ts", import.meta.url), {
      workerData: { path, holdMs: 250 },
      execArgv: ["--import", "tsx"],
    });
    const released = once(holder, "exit");
    await once(holder, "message");
    const startedAt = performance.now();
    await createStore({ path }).createProfile();
    expect(performance.now() - startedAt).toBeGreaterThan(100);
    await released;
  });

  it("gives up on a lock that outlasts the busy timeout", () => {
    const path = join(createTempDir(), "pool.sqlite");
    const writer = new Database(path);
    writer.exec("BEGIN IMMEDIATE");
    expect(() => new SqliteProfileStore({ path, vault: createVault(), busyTimeoutMs: 60 })).toThrow(/locked/);
    writer.close();
  });

  it("migrates once when several processes create the same database together", async () => {
    const { results } = await race({ path: join(createTempDir(), "pool.sqlite"), mode: "open" });
    expect(results).toEqual(Array.from({ length: RACERS }, () => ({ error: null, won: true })));
  });

  it("refuses a database written by a newer release", () => {
    const path = join(createTempDir(), "pool.sqlite");
    const raw = new Database(path);
    raw.pragma("user_version = 99");
    raw.close();
    expect(() => new SqliteProfileStore({ path, vault: createVault() })).toThrow(/newer than this release/);
  });
});

describe("proxies", () => {
  it("creates, lists, filters, updates and deletes", async () => {
    const store = createStore();
    const a = await store.createProxy({ protocol: "http", host: "a.test", port: 8080, label: "A", poolTag: "id" });
    const b = await store.createProxy({ protocol: "socks5", host: "10.0.0.2", port: 1080 });
    expect(a).toMatchObject({ status: "healthy", poolTag: "id", hasCredentials: false, consecutiveFailures: 0 });

    expect((await store.listProxies()).items.map((proxy) => proxy.id)).toEqual([a.id, b.id]);
    expect(await store.listProxies({ poolTag: "id" })).toMatchObject({ total: 1, items: [{ id: a.id }] });
    expect(await store.listProxies({ status: "disabled" })).toMatchObject({ total: 0, items: [] });
    expect(await store.listProxies({ limit: 1, offset: 1 })).toMatchObject({ total: 2, limit: 1, items: [{ id: b.id }] });

    expect(await store.updateProxy(a.id, { status: "disabled", label: "A2" })).toMatchObject({
      status: "disabled",
      label: "A2",
      poolTag: "id",
    });
    expect(await store.updateProxy("missing", { label: "x" })).toBeNull();

    const profile = await store.createProfile({ proxyId: b.id });
    expect((await store.listProxies({ poolTag: "default" })).items[0]?.assignedProfiles).toBe(1);
    expect(await store.deleteProxy(b.id)).toEqual({ unboundProfiles: 1 });
    expect(await store.deleteProxy(b.id)).toBeNull();
    expect((await store.getProfile(profile.id))?.proxyId).toBeNull();
  });

  it("rejects invalid input before it reaches the database", async () => {
    const store = createStore();
    await expect(store.createProxy({ protocol: "http", host: "bad host", port: 80 })).rejects.toThrow(ProxyConfigError);
    await expect(store.createProxy({ protocol: "http", host: "a.test", port: 70_000 })).rejects.toThrow(/port/);
    await expect(
      store.createProxy({ protocol: "socks5", host: "a.test", port: 1080, username: "u", password: "p" }),
    ).rejects.toThrow(/socks5/);
    expect((await store.listProxies()).total).toBe(0);
  });

  it("never writes credentials or session values to disk in plaintext", async () => {
    const dir = createTempDir();
    const store = createStore({ path: join(dir, "pool.sqlite") });
    const username = randomSecret("user");
    const password = randomSecret("pass");
    const cookie = randomSecret("cookie");

    const proxy = await store.createProxy({ protocol: "http", host: "proxy.test", port: 8080, username, password });
    const profile = await store.createProfile({ proxyId: proxy.id });
    await store.saveState(profile.id, createState(cookie));

    const bytes = readDatabaseBytes(dir);
    expect(bytes.includes("proxy.test")).toBe(true);
    for (const secret of [username, password, cookie]) {
      expect(bytes.includes(secret)).toBe(false);
      expect(bytes.includes(Buffer.from(secret).toString("base64").replace(/=+$/, ""))).toBe(false);
    }

    expect(JSON.stringify(await store.listProxies())).not.toContain("_enc");
    expect(await store.getProxyCredentials(proxy.id)).toEqual({ username, password });
    expect((await store.loadState(profile.id))?.state.cookies[0]?.value).toBe(cookie);
  });
});

describe("profiles", () => {
  it("requires a proxy by default and generates a stable environment", async () => {
    const store = createStore();
    const first = await store.createProfile({ externalKey: "customer-1", label: "One" });
    expect(first).toMatchObject({ requireProxy: true, status: "idle", proxyPoolTag: "default", state: null });

    await store.deleteProfile(first.id);
    const second = await store.createProfile({ externalKey: "customer-1" });
    expect(second.id).not.toBe(first.id);
    expect(second.contextConfig).toEqual(first.contextConfig);
  });

  it("merges a partial environment over the generated one", async () => {
    const store = createStore();
    const profile = await store.createProfile({ contextConfig: { locale: "id-ID", timezoneId: "Asia/Jakarta" } });
    expect(profile.contextConfig).toMatchObject({ locale: "id-ID", timezoneId: "Asia/Jakarta", colorScheme: "light" });

    const updated = await store.updateProfile(profile.id, { contextConfig: { userAgent: null } });
    expect(updated?.contextConfig).toEqual({ ...profile.contextConfig, userAgent: null });

    await expect(store.createProfile({ contextConfig: { timezoneId: "Mars/Olympus" } })).rejects.toThrow(/IANA/);
    await expect(store.createProfile({ contextConfig: { timezoneId: "+07:00" } })).rejects.toThrow(/IANA/);
    await expect(store.createProfile({ contextConfig: { locale: "not a locale" } })).rejects.toThrow(/BCP 47/);
  });

  it("filters, pages and counts", async () => {
    const store = createStore();
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push((await store.createProfile({ proxyPoolTag: index < 2 ? "id" : "sg" })).id);
    }
    await store.updateProfile(ids[4] ?? "", { status: "disabled" });

    expect(await store.listProfiles({ poolTag: "id" })).toMatchObject({ total: 2 });
    expect(await store.listProfiles({ poolTag: "sg", status: "idle" })).toMatchObject({ total: 2 });
    const page = await store.listProfiles({ limit: 2, offset: 2 });
    expect(page.total).toBe(5);
    expect(page.items.map((profile) => profile.id)).toEqual(ids.slice(2, 4));
    expect((await store.getStats()).profiles).toEqual({ idle: 4, leased: 0, cooldown: 0, needs_reauth: 0, disabled: 1 });
  });

  it("reports conflicts and dangling proxy references with typed errors", async () => {
    const store = createStore();
    const profile = await store.createProfile({ externalKey: "dup" });
    await expect(store.createProfile({ externalKey: "dup" })).rejects.toThrow(ProfileConflictError);
    await expect(store.createProfile({ proxyId: "nope" })).rejects.toThrow(ProxyNotFoundError);
    await expect(store.updateProfile(profile.id, { proxyId: "nope" })).rejects.toThrow(ProxyNotFoundError);
    expect(await store.updateProfile("missing", { label: "x" })).toBeNull();
    expect(await store.deleteProfile("missing")).toBe(false);
  });

  it("deletes the encrypted state and history together with the profile", async () => {
    const store = createStore();
    const profile = await store.createProfile();
    await store.saveState(profile.id, createState("x"));
    await store.startRun({ profileId: profile.id, jobType: "demo" });
    expect(await store.deleteProfile(profile.id)).toBe(true);
    expect(await store.loadState(profile.id)).toBeNull();
    expect(await store.listRuns({ profileId: profile.id })).toEqual([]);
  });
});

describe("leases", () => {
  it("lets exactly one of many racing connections win", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const masterKey = randomBytes(32).toString("hex");
    const store = createStore({ path, vault: new CryptoVault({ masterKey }) });
    const profile = await store.createProfile();

    const { results, owners } = await race({ path, masterKey, mode: "lease", profileId: profile.id });
    expect(results.map((result) => result.error)).toEqual(Array.from({ length: RACERS }, () => null));
    const winners = owners.filter((_owner, index) => results[index]?.won);
    expect(winners).toHaveLength(1);
    expect((await store.getProfile(profile.id))?.leasedBy).toBe(winners[0]);
  });

  it("blocks others until release, then frees the profile", async () => {
    const clock = new ManualClock();
    const store = createStore({ clock: clock.read });
    const { id } = await store.createProfile();

    const first = await store.acquireLease({ profileId: id, owner: "a", ttlMs: MINUTE });
    expect(first).toMatchObject({ acquired: true, previousStatus: "idle", profile: { status: "leased", leasedBy: "a" } });
    expect(await store.acquireLease({ profileId: id, owner: "b", ttlMs: MINUTE })).toEqual({
      acquired: false,
      reason: "locked",
      retryAt: clock.seconds + 60,
    });

    expect(await store.releaseLease(id, "b", "idle")).toBe(false);
    expect(await store.releaseLease(id, "a", "idle")).toBe(true);
    expect(await store.getProfile(id)).toMatchObject({ status: "idle", leasedBy: null, lastRunAt: clock.seconds });
    expect(await store.acquireLease({ profileId: id, owner: "b", ttlMs: MINUTE })).toMatchObject({ acquired: true });
  });

  it("recovers a profile whose worker died once the lease expires", async () => {
    const clock = new ManualClock();
    const store = createStore({ clock: clock.read });
    const { id } = await store.createProfile();
    await store.acquireLease({ profileId: id, owner: "dead", ttlMs: MINUTE });

    clock.advance(MINUTE - 1_000);
    expect(await store.acquireLease({ profileId: id, owner: "b", ttlMs: MINUTE })).toMatchObject({ acquired: false });
    clock.advance(1_000);
    expect(await store.getProfile(id)).toMatchObject({ status: "idle", leasedBy: null });
    expect((await store.getStats()).profiles).toMatchObject({ idle: 1, leased: 0 });
    expect(await store.acquireLease({ profileId: id, owner: "b", ttlMs: MINUTE })).toMatchObject({ acquired: true });

    expect(await store.renewLease(id, "dead", MINUTE)).toBe(false);
    expect(await store.releaseLease(id, "dead", "idle")).toBe(false);
    expect(await store.renewLease(id, "b", 5 * MINUTE)).toBe(true);
    clock.advance(4 * MINUTE);
    expect(await store.getProfile(id)).toMatchObject({ status: "leased", leasedBy: "b" });
  });

  it("keeps a decision the operator made while the session was running", async () => {
    const store = createStore();
    const { id } = await store.createProfile();
    await store.acquireLease({ profileId: id, owner: "a", ttlMs: MINUTE });
    await store.updateProfile(id, { status: "disabled" });

    expect(await store.renewLease(id, "a", MINUTE)).toBe(true);
    await expect(store.updateProfile(id, { status: "idle" })).rejects.toThrow(ProfileLockedError);
    await expect(store.deleteProfile(id)).rejects.toThrow(ProfileLockedError);

    await store.releaseLease(id, "a", "idle");
    expect(await store.getProfile(id)).toMatchObject({ status: "disabled", leasedBy: null });
    expect(await store.acquireLease({ profileId: id, owner: "b", ttlMs: MINUTE })).toMatchObject({ reason: "disabled" });
    expect(await store.updateProfile(id, { status: "idle" })).toMatchObject({ status: "idle" });
  });

  it("only lets login jobs onto a profile that needs re-authentication", async () => {
    const store = createStore();
    const { id } = await store.createProfile();
    await store.acquireLease({ profileId: id, owner: "a", ttlMs: MINUTE });
    await store.releaseLease(id, "a", "needs_reauth");

    const request = { profileId: id, owner: "b", ttlMs: MINUTE };
    expect(await store.acquireLease(request)).toEqual({ acquired: false, reason: "needs_reauth", retryAt: null });
    expect(await store.acquireLease({ ...request, allowNeedsReauth: true })).toMatchObject({
      acquired: true,
      previousStatus: "needs_reauth",
    });
  });

  it("holds a cooldown until it elapses", async () => {
    const clock = new ManualClock();
    const store = createStore({ clock: clock.read });
    const { id } = await store.createProfile();
    const cooldownUntil = clock.seconds + 120;
    await store.updateProfile(id, { status: "cooldown", cooldownUntil });

    const request = { profileId: id, owner: "a", ttlMs: MINUTE };
    expect(await store.acquireLease(request)).toEqual({ acquired: false, reason: "cooldown", retryAt: cooldownUntil });
    expect(await store.updateProfile(id, { label: "still cooling" })).toMatchObject({ status: "cooldown", cooldownUntil });
    clock.advance(120_000);
    expect(await store.getProfile(id)).toMatchObject({ status: "idle", cooldownUntil: null });
    expect(await store.acquireLease(request)).toMatchObject({ acquired: true });
    expect(await store.acquireLease({ ...request, profileId: "missing" })).toMatchObject({ reason: "not_found" });
  });
});

describe("session state", () => {
  it("skips writes when the content is unchanged and counts versions when it is not", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const store = createStore({ path });
    const { id } = await store.createProfile();
    const raw = new Database(path, { readonly: true });
    const readCiphertext = () => raw.prepare("SELECT state_enc FROM profile_states").pluck().get();

    expect(await store.saveState(id, createState("one"))).toEqual({ changed: true, stateVersion: 1 });
    const ciphertext = readCiphertext();
    expect(await store.saveState(id, createState("one"))).toEqual({ changed: false, stateVersion: 1 });
    expect(readCiphertext()).toBe(ciphertext);

    expect(await store.saveState(id, createState("two"))).toEqual({ changed: true, stateVersion: 2 });
    expect(readCiphertext()).not.toBe(ciphertext);
    raw.close();

    expect((await store.getProfile(id))?.state).toMatchObject({ stateVersion: 2, cookiesCount: 1, originsCount: 1 });
  });

  it("treats a different cookie or origin order as the same state", async () => {
    const store = createStore();
    const { id } = await store.createProfile();
    const base = createState("x");
    const [cookie] = base.cookies;
    if (cookie === undefined) throw new Error("fixture has no cookie");
    const cookies = [cookie, { ...cookie, name: "lang" }, { ...cookie, domain: "cdn.site.test" }];
    const origins = [
      { origin: "https://b.test", localStorage: [{ name: "k2", value: "2" }, { name: "k1", value: "1" }] },
      { origin: "https://a.test", localStorage: [] },
    ];
    await store.saveState(id, { cookies, origins });
    const reordered = {
      cookies: [...cookies].reverse(),
      origins: [...origins].reverse().map((origin) => ({ ...origin, localStorage: [...origin.localStorage].reverse() })),
    };
    expect(await store.saveState(id, reordered)).toEqual({ changed: false, stateVersion: 1 });
  });

  it("keeps IndexedDB, and ignores the order in which databases are listed", async () => {
    const store = createStore();
    const profile = await store.createProfile();
    const withDatabases = (...names: string[]) =>
      createState("a", {
        origins: [
          { origin: "https://site.test", localStorage: [], ...{ indexedDB: names.map((name) => ({ name, version: 1, stores: [] })) } },
        ],
      });
    expect(await store.saveState(profile.id, withDatabases("a", "b"))).toEqual({ changed: true, stateVersion: 1 });
    expect(await store.saveState(profile.id, withDatabases("b", "a"))).toEqual({ changed: false, stateVersion: 1 });
    expect((await store.loadState(profile.id))?.state).toEqual(withDatabases("a", "b"));
    expect(await store.saveState(profile.id, withDatabases("a"))).toEqual({ changed: true, stateVersion: 2 });
  });

  it("refuses a write from a session that lost its lease", async () => {
    const clock = new ManualClock();
    const store = createStore({ clock: clock.read });
    const { id } = await store.createProfile();
    await store.acquireLease({ profileId: id, owner: "slow", ttlMs: MINUTE });
    clock.advance(2 * MINUTE);
    await store.acquireLease({ profileId: id, owner: "new", ttlMs: MINUTE });
    await store.saveState(id, createState("fresh"), { leaseOwner: "new" });

    await expect(store.saveState(id, createState("stale"), { leaseOwner: "slow" })).rejects.toThrow(LeaseLostError);
    expect((await store.loadState(id))?.state.cookies[0]?.value).toBe("fresh");
    await expect(store.saveState("missing", createState("x"))).rejects.toThrow(ProfileNotFoundError);
  });

  it("detects a state row copied from another profile", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const store = createStore({ path });
    const a = await store.createProfile();
    const b = await store.createProfile();
    await store.saveState(a.id, createState("session of A"));
    await store.saveState(b.id, createState("session of B"));

    const raw = new Database(path);
    raw
      .prepare("UPDATE profile_states SET state_enc = (SELECT state_enc FROM profile_states WHERE profile_id = ?) WHERE profile_id = ?")
      .run(a.id, b.id);
    raw.close();
    await expect(store.loadState(b.id)).rejects.toThrow(VaultDecryptionError);
  });
});

describe("session runs", () => {
  it("records outcomes with redacted, bounded error messages", async () => {
    const store = createStore();
    const { id: profileId } = await store.createProfile();
    const secret = randomSecret();
    const run = await store.startRun({ profileId, jobType: "demo", jobId: "job-1" });
    expect(run).toMatchObject({ status: "running", finishedAt: null });

    const finished = await store.finishRun(run.id, {
      status: "failed",
      durationMs: 12.6,
      errorCode: "HANDLER_ERROR",
      errorMessage: `http://user:${secret}@proxy.test:80 ${"x".repeat(5_000)}`,
    });
    expect(finished).toMatchObject({ status: "failed", durationMs: 13, errorCode: "HANDLER_ERROR" });
    expect(finished?.errorMessage).toHaveLength(2_000);
    expect(finished?.errorMessage).not.toContain(secret);
    expect(await store.listRuns({ jobId: "job-1" })).toEqual([finished]);
    expect(await store.listRuns({ jobId: "job-2" })).toEqual([]);
    expect(await store.finishRun("missing", { status: "failed", durationMs: 0 })).toBeNull();
  });

  it("closes runs a crashed worker left open", async () => {
    const store = createStore();
    const { id: profileId } = await store.createProfile();
    const orphan = await store.startRun({ profileId, jobType: "demo" });
    const current = await store.startRun({ profileId, jobType: "demo" });
    const runs = await store.listRuns({ profileId });
    expect(runs.find((run) => run.id === orphan.id)).toMatchObject({ status: "aborted", errorCode: "WORKER_LOST" });
    expect(runs.find((run) => run.id === current.id)).toMatchObject({ status: "running" });
  });

  it("stays writable when the proxy is deleted during the run", async () => {
    const store = createStore();
    const proxy = await store.createProxy({ protocol: "http", host: "a.test", port: 80 });
    const { id: profileId } = await store.createProfile({ proxyId: proxy.id });
    const run = await store.startRun({ profileId, jobType: "demo", proxyId: proxy.id });
    expect(run.proxyId).toBe(proxy.id);
    await store.deleteProxy(proxy.id);
    expect(await store.finishRun(run.id, { status: "succeeded", durationMs: 1, proxyId: proxy.id })).toMatchObject({
      status: "succeeded",
      proxyId: null,
    });
  });

  it("prunes old finished runs but never a running one", async () => {
    const clock = new ManualClock();
    const store = createStore({ clock: clock.read });
    const { id: profileId } = await store.createProfile();
    const old = await store.startRun({ profileId, jobType: "demo" });
    await store.finishRun(old.id, { status: "succeeded", durationMs: 1 });
    const { id: runningProfile } = await store.createProfile();
    const running = await store.startRun({ profileId: runningProfile, jobType: "demo" });
    clock.advance(86_400_000);

    expect(await store.pruneRuns(clock.seconds)).toBe(1);
    expect(await store.listRuns({})).toMatchObject([{ id: running.id }]);
  });
});

describe("key rotation", () => {
  it("does not report success if the key was replaced under the same id", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const before = createStore({ path });
    await before.createProxy({ protocol: "http", host: "a.test", port: 80, username: "u", password: "old" });
    const profile = await before.createProfile();
    await before.saveState(profile.id, createState("old"));

    const replaced = createStore({ path });
    // Written with the new key already, so a look at the newest rows alone would find nothing wrong.
    await replaced.createProxy({ protocol: "http", host: "b.test", port: 80, username: "u", password: "new" });
    const rotation = replaced.rotateEncryption();
    await expect(rotation).rejects.toThrow(VaultDecryptionError);
    await expect(rotation).rejects.toThrow(/1 proxies and 1 saved sessions cannot be decrypted.*other than "v1"/);
    expect((await before.loadState(profile.id))?.state).toEqual(createState("old"));
  });

  it("re-encrypts everything so the old key can be dropped", async () => {
    const path = join(createTempDir(), "pool.sqlite");
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const password = randomSecret();

    const before = createStore({ path, vault: new CryptoVault({ masterKey: oldKey }) });
    const proxy = await before.createProxy({ protocol: "http", host: "a.test", port: 80, username: "u", password });
    const open = await before.createProxy({ protocol: "http", host: "b.test", port: 80 });
    const profiles = [];
    for (let index = 0; index < 150; index += 1) {
      const profile = await before.createProfile();
      await before.saveState(profile.id, createState(`value-${index}`));
      profiles.push(profile);
    }

    const rotating = createStore({
      path,
      vault: new CryptoVault({ masterKey: newKey, keyId: "v2", previousKeys: { v1: oldKey } }),
    });
    expect(await rotating.rotateEncryption()).toEqual({ proxies: 1, states: 150 });
    expect(await rotating.rotateEncryption()).toEqual({ proxies: 0, states: 0 });

    const after = createStore({ path, vault: new CryptoVault({ masterKey: newKey, keyId: "v2" }) });
    expect(await after.getProxyCredentials(proxy.id)).toEqual({ username: "u", password });
    expect(await after.getProxyCredentials(open.id)).toEqual({ username: null, password: null });
    for (const [index, profile] of profiles.entries()) {
      const loaded = await after.loadState(profile.id);
      expect(loaded?.state.cookies[0]?.value).toBe(`value-${index}`);
      expect(loaded?.metadata.stateVersion).toBe(1);
    }
  });
});
