import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import Database from "better-sqlite3";
import { contextConfigSchema, generateContextConfig } from "../browser/context-config.js";
import { redactSecrets } from "../crypto/redact.js";
import type { CryptoVault } from "../crypto/vault.js";
import {
  LeaseLostError,
  ProfileConflictError,
  ProfileLockedError,
  ProfileNotFoundError,
  ProxyNotFoundError,
  VaultDecryptionError,
} from "../errors.js";
import { createIdGenerator } from "../ids.js";
import { type CreateProxyInput, validateProxyInput } from "../proxy/parser.js";
import type {
  Clock,
  Profile,
  ProfileStatus,
  ProxyCredentials,
  ProxyProtocol,
  ProxyRecord,
  ProxyStatus,
  ProxyWithLoad,
  SessionRun,
  SessionRunStatus,
  StorageState,
} from "../types.js";
import { migrate } from "./migrate.js";
import { parseState, serializeState, sha256Hex } from "./storage-state.js";
import type {
  CreateProfileInput,
  FinishRunInput,
  LeaseRequest,
  LeaseResult,
  LoadedState,
  PageRequest,
  PageResult,
  PoolBinding,
  ProfileFilter,
  ProfilePatch,
  ProfileStore,
  ProxyFilter,
  ProxyHealthUpdate,
  ProxyPatch,
  RunFilter,
  SaveStateResult,
  StartRunInput,
  StoreStats,
} from "./store.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const MAX_ERROR_MESSAGE_LENGTH = 2_000;
const ROTATION_BATCH_SIZE = 100;

export interface SqliteProfileStoreOptions {
  /** Database file, created along with its directory if missing. `:memory:` works for tests. */
  path: string;
  vault: CryptoVault;
  clock?: Clock;
  /** How long a write waits for another process to finish its own. Defaults to 5000. */
  busyTimeoutMs?: number;
}

/** SQLite implementation. WAL mode lets the API and several workers share one file. */
export class SqliteProfileStore implements ProfileStore {
  readonly #db: Database.Database;
  readonly #sql: Statements;
  readonly #vault: CryptoVault;
  readonly #clock: Clock;
  readonly #createId: () => string;

  constructor(options: SqliteProfileStoreOptions) {
    this.#vault = options.vault;
    this.#clock = options.clock ?? Date.now;
    this.#createId = createIdGenerator(this.#clock);
    if (options.path !== ":memory:") {
      mkdirSync(dirname(resolve(options.path)), { recursive: true });
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    this.#db = new Database(options.path, { timeout: busyTimeoutMs });
    try {
      enableWal(this.#db, busyTimeoutMs);
      this.#db.pragma("foreign_keys = ON");
      migrate(this.#db);
      this.#sql = prepareStatements(this.#db);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  async ping(): Promise<void> {
    this.#sql.ping.get();
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  // --- Proxies ---------------------------------------------------------------------------

  async createProxy(input: CreateProxyInput): Promise<ProxyRecord> {
    const proxy = validateProxyInput(input);
    const id = this.#createId();
    const row = this.#sql.insertProxy.get({
      id,
      label: proxy.label,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      username_enc: this.#encryptCredential(id, proxy.username),
      password_enc: this.#encryptCredential(id, proxy.password),
      pool_tag: proxy.poolTag,
      now: this.#now(),
    });
    return toProxy(expectRow(row));
  }

  async getProxy(proxyId: string): Promise<ProxyRecord | null> {
    const row = this.#sql.getProxy.get({ id: proxyId });
    return row === undefined ? null : toProxy(row);
  }

  async getProxyCredentials(proxyId: string): Promise<ProxyCredentials | null> {
    const row = this.#sql.getProxy.get({ id: proxyId });
    if (row === undefined) return null;
    return {
      username: row.username_enc === null ? null : this.#vault.decrypt(row.username_enc, proxyAad(proxyId)),
      password: row.password_enc === null ? null : this.#vault.decrypt(row.password_enc, proxyAad(proxyId)),
    };
  }

  async listProxies(filter: ProxyFilter = {}): Promise<PageResult<ProxyWithLoad>> {
    const where = { status: filter.status ?? null, pool_tag: filter.poolTag ?? null };
    const page = toPage(filter);
    return {
      items: this.#sql.listProxies
        .all({ ...where, ...page })
        .map((row) => ({ ...toProxy(row), assignedProfiles: row.assigned_profiles })),
      total: expectRow(this.#sql.countProxies.get(where)).count,
      ...page,
    };
  }

  async updateProxy(proxyId: string, patch: ProxyPatch): Promise<ProxyRecord | null> {
    return this.#write(() => {
      const current = this.#sql.getProxy.get({ id: proxyId });
      if (current === undefined) return null;
      const resetsBreaker = patch.status === "healthy";
      const row = this.#sql.updateProxy.get({
        id: proxyId,
        label: patch.label ?? current.label,
        pool_tag: patch.poolTag ?? current.pool_tag,
        status: patch.status ?? current.status,
        consecutive_failures: resetsBreaker ? 0 : current.consecutive_failures,
        cooldown_until: resetsBreaker ? null : current.cooldown_until,
        now: this.#now(),
      });
      return toProxy(expectRow(row));
    });
  }

  async deleteProxy(proxyId: string): Promise<{ unboundProfiles: number } | null> {
    return this.#write(() => {
      const { count } = expectRow(this.#sql.countBoundProfiles.get({ proxy_id: proxyId }));
      const { changes } = this.#sql.deleteProxy.run({ id: proxyId });
      return changes === 0 ? null : { unboundProfiles: count };
    });
  }

  async updateProxyHealth(
    proxyId: string,
    update: (current: ProxyRecord) => ProxyHealthUpdate,
  ): Promise<ProxyRecord | null> {
    return this.#write(() => {
      const row = this.#sql.getProxy.get({ id: proxyId });
      if (row === undefined) return null;
      const current = toProxy(row);
      const next = { ...current, ...update(current) };
      const updated = this.#sql.updateProxyHealth.get({
        id: proxyId,
        status: next.status,
        consecutive_failures: next.consecutiveFailures,
        cooldown_until: next.cooldownUntil,
        last_checked_at: next.lastCheckedAt,
        last_exit_ip: next.lastExitIp,
        last_latency_ms: next.lastLatencyMs,
        now: this.#now(),
      });
      return toProxy(expectRow(updated));
    });
  }

  async claimProxyProbe(proxyId: string, ttlMs: number): Promise<ProxyRecord | null> {
    const now = this.#now();
    const row = this.#sql.claimProxyProbe.get({ id: proxyId, now, claimed_until: now + toSeconds(ttlMs) });
    return row === undefined ? null : toProxy(row);
  }

  async releaseProxyProbe(proxyId: string, claimedUntil: number): Promise<void> {
    this.#sql.releaseProxyProbe.run({ id: proxyId, claimed_until: claimedUntil });
  }

  async bindProxyFromPool(
    profileId: string,
    expectedProxyId: string | null,
    options: { probeClaimTtlMs?: number } = {},
  ): Promise<PoolBinding | null> {
    return this.#write(() => {
      const now = this.#now();
      const profile = this.#sql.getProfile.get({ id: profileId, now });
      if (profile === undefined) throw new ProfileNotFoundError(profileId);
      if (profile.proxy_id !== expectedProxyId) {
        const bound = profile.proxy_id === null ? undefined : this.#sql.getProxy.get({ id: profile.proxy_id });
        return bound === undefined ? null : { proxy: toProxy(bound), probeClaimed: false };
      }

      const pool = { pool_tag: profile.proxy_pool_tag, exclude_id: expectedProxyId };
      let candidate = this.#sql.pickProxy.get(pool);
      let probeClaimed = false;
      if (candidate === undefined && options.probeClaimTtlMs !== undefined) {
        candidate = this.#sql.claimProxyProbeFromPool.get({
          ...pool,
          now,
          claimed_until: now + toSeconds(options.probeClaimTtlMs),
        });
        probeClaimed = candidate !== undefined;
      }
      if (candidate === undefined) return null;
      this.#sql.bindProxy.run({ id: profileId, proxy_id: candidate.id, now });
      return { proxy: toProxy(candidate), probeClaimed };
    });
  }

  // --- Profiles --------------------------------------------------------------------------

  async createProfile(input: CreateProfileInput = {}): Promise<Profile> {
    const id = this.#createId();
    const externalKey = input.externalKey ?? null;
    return this.#write(() => {
      try {
        this.#sql.insertProfile.run({
          id,
          external_key: externalKey,
          label: input.label ?? "",
          proxy_id: input.proxyId ?? null,
          proxy_pool_tag: input.proxyPoolTag ?? "default",
          require_proxy: (input.requireProxy ?? true) ? 1 : 0,
          context_config_json: JSON.stringify(generateContextConfig(externalKey ?? id, input.contextConfig)),
          now: this.#now(),
        });
      } catch (error) {
        if (isSqliteError(error, "SQLITE_CONSTRAINT_UNIQUE")) {
          throw new ProfileConflictError("A profile with this externalKey already exists", { cause: error });
        }
        throw this.#translateForeignKeyError(error, input.proxyId);
      }
      return this.#expectProfile(id);
    });
  }

  async getProfile(profileId: string): Promise<Profile | null> {
    return this.#readProfile(profileId);
  }

  async listProfiles(filter: ProfileFilter = {}): Promise<PageResult<Profile>> {
    const where = { status: filter.status ?? null, pool_tag: filter.poolTag ?? null, now: this.#now() };
    const page = toPage(filter);
    return {
      items: this.#sql.listProfiles.all({ ...where, ...page }).map(toProfile),
      total: expectRow(this.#sql.countProfiles.get(where)).count,
      ...page,
    };
  }

  async updateProfile(profileId: string, patch: ProfilePatch): Promise<Profile | null> {
    return this.#write(() => {
      const current = this.#readProfile(profileId);
      if (current === null) return null;
      // Marking a running profile idle would let a second session in next to the first.
      if (patch.status === "idle" && current.leasedBy !== null) throw new ProfileLockedError(profileId);
      if (patch.status === "cooldown" && patch.cooldownUntil === undefined) {
        throw new TypeError('cooldownUntil is required with status "cooldown"');
      }

      const status = patch.status ?? current.status;
      try {
        this.#sql.updateProfile.run({
          id: profileId,
          label: patch.label ?? current.label,
          proxy_id: patch.proxyId === undefined ? current.proxyId : patch.proxyId,
          context_config_json: JSON.stringify(
            contextConfigSchema.parse({ ...current.contextConfig, ...patch.contextConfig }),
          ),
          status,
          cooldown_until: status === "cooldown" ? (patch.cooldownUntil ?? current.cooldownUntil) : null,
          // An active lease stays in place when an operator disables a running profile.
          leased_by: current.leasedBy,
          lease_expires_at: current.leaseExpiresAt,
          now: this.#now(),
        });
      } catch (error) {
        throw this.#translateForeignKeyError(error, patch.proxyId);
      }
      return this.#expectProfile(profileId);
    });
  }

  async deleteProfile(profileId: string): Promise<boolean> {
    return this.#write(() => {
      const current = this.#readProfile(profileId);
      if (current === null) return false;
      if (current.leasedBy !== null) throw new ProfileLockedError(profileId);
      return this.#sql.deleteProfile.run({ id: profileId }).changes > 0;
    });
  }

  // --- Leases ----------------------------------------------------------------------------

  async acquireLease(request: LeaseRequest): Promise<LeaseResult> {
    return this.#write((): LeaseResult => {
      const before = this.#readProfile(request.profileId);
      if (before === null) return { acquired: false, reason: "not_found", retryAt: null };

      const now = this.#now();
      const leased = this.#sql.acquireLease.get({
        id: request.profileId,
        owner: request.owner,
        now,
        expires_at: now + toSeconds(request.ttlMs),
        allow_needs_reauth: request.allowNeedsReauth === true ? 1 : 0,
      });
      if (leased !== undefined) {
        return { acquired: true, profile: this.#expectProfile(request.profileId), previousStatus: before.status };
      }

      if (before.status === "disabled") return { acquired: false, reason: "disabled", retryAt: null };
      if (before.status === "needs_reauth") return { acquired: false, reason: "needs_reauth", retryAt: null };
      if (before.status === "cooldown") {
        return { acquired: false, reason: "cooldown", retryAt: before.cooldownUntil };
      }
      return { acquired: false, reason: "locked", retryAt: before.leaseExpiresAt };
    });
  }

  async renewLease(profileId: string, owner: string, ttlMs: number): Promise<boolean> {
    const { changes } = this.#sql.renewLease.run({
      id: profileId,
      owner,
      expires_at: this.#now() + toSeconds(ttlMs),
    });
    return changes > 0;
  }

  async releaseLease(profileId: string, owner: string, nextStatus: "idle" | "needs_reauth"): Promise<boolean> {
    const { changes } = this.#sql.releaseLease.run({
      id: profileId,
      owner,
      next_status: nextStatus,
      now: this.#now(),
    });
    return changes > 0;
  }

  // --- Session state ---------------------------------------------------------------------

  async loadState(profileId: string): Promise<LoadedState | null> {
    const row = this.#sql.getState.get({ profile_id: profileId });
    if (row === undefined) return null;
    return {
      state: parseState(this.#vault.decrypt(row.state_enc, profileAad(profileId))),
      metadata: {
        stateVersion: row.state_version,
        cookiesCount: row.cookies_count,
        originsCount: row.origins_count,
        updatedAt: row.updated_at,
      },
    };
  }

  async saveState(
    profileId: string,
    state: StorageState,
    options: { leaseOwner?: string } = {},
  ): Promise<SaveStateResult> {
    const json = serializeState(state);
    const hash = sha256Hex(json);
    return this.#write(() => {
      const profile = this.#sql.getLeaseOwner.get({ id: profileId });
      if (profile === undefined) throw new ProfileNotFoundError(profileId);
      if (options.leaseOwner !== undefined && profile.leased_by !== options.leaseOwner) {
        throw new LeaseLostError(profileId);
      }

      const stored = this.#sql.getState.get({ profile_id: profileId });
      if (stored?.state_sha256 === hash) return { changed: false, stateVersion: stored.state_version };

      const saved = this.#sql.upsertState.get({
        profile_id: profileId,
        state_enc: this.#vault.encrypt(json, profileAad(profileId)),
        state_sha256: hash,
        cookies_count: state.cookies.length,
        origins_count: state.origins.length,
        now: this.#now(),
      });
      return { changed: true, stateVersion: expectRow(saved).state_version };
    });
  }

  // --- Session runs ----------------------------------------------------------------------

  async startRun(input: StartRunInput): Promise<SessionRun> {
    return this.#write(() => {
      const now = this.#now();
      // The caller holds the profile's lease, so any other open run belongs to a dead worker.
      this.#sql.abortOrphanedRuns.run({ profile_id: input.profileId, now });
      const row = this.#sql.insertRun.get({
        id: this.#createId(),
        profile_id: input.profileId,
        proxy_id: input.proxyId ?? null,
        job_id: input.jobId ?? null,
        job_type: input.jobType,
        now,
      });
      return toRun(expectRow(row));
    });
  }

  async finishRun(runId: string, input: FinishRunInput): Promise<SessionRun | null> {
    const message = input.errorMessage ?? null;
    const row = this.#sql.finishRun.get({
      id: runId,
      status: input.status,
      proxy_id: input.proxyId ?? null,
      error_code: input.errorCode ?? null,
      error_message: message === null ? null : redactSecrets(message).slice(0, MAX_ERROR_MESSAGE_LENGTH),
      duration_ms: Math.round(input.durationMs),
      now: this.#now(),
    });
    return row === undefined ? null : toRun(row);
  }

  async listRuns(filter: RunFilter): Promise<SessionRun[]> {
    return this.#sql.listRuns
      .all({
        profile_id: filter.profileId ?? null,
        job_id: filter.jobId ?? null,
        limit: clampLimit(filter.limit),
      })
      .map(toRun);
  }

  async pruneRuns(startedBefore: number): Promise<number> {
    return this.#sql.pruneRuns.run({ started_before: startedBefore }).changes;
  }

  // --- Maintenance -----------------------------------------------------------------------

  async getStats(): Promise<StoreStats> {
    const profiles: StoreStats["profiles"] = { idle: 0, leased: 0, cooldown: 0, needs_reauth: 0, disabled: 0 };
    for (const row of this.#sql.profileStats.all({ now: this.#now() })) profiles[row.status] = row.count;
    const proxies: StoreStats["proxies"] = { healthy: 0, degraded: 0, unhealthy: 0, disabled: 0 };
    for (const row of this.#sql.proxyStats.all()) proxies[row.status] = row.count;
    return { profiles, proxies };
  }

  async rotateEncryption(): Promise<{ proxies: number; states: number }> {
    const current = { key_prefix: `${this.#vault.keyId}:` };
    let proxies = 0;
    let states = 0;

    for (;;) {
      const rotated = this.#write(() => {
        const rows = this.#sql.proxiesToRotate.all({ ...current, limit: ROTATION_BATCH_SIZE });
        for (const row of rows) {
          this.#sql.replaceCredentials.run({
            id: row.id,
            username_enc: this.#reencrypt(row.username_enc, proxyAad(row.id)),
            password_enc: this.#reencrypt(row.password_enc, proxyAad(row.id)),
          });
        }
        return rows.length;
      });
      if (rotated === 0) break;
      proxies += rotated;
      await yieldToEventLoop();
    }

    for (;;) {
      const rotated = this.#write(() => {
        const rows = this.#sql.statesToRotate.all({ ...current, limit: ROTATION_BATCH_SIZE });
        for (const row of rows) {
          this.#sql.replaceState.run({
            profile_id: row.profile_id,
            state_enc: this.#reencrypt(row.state_enc, profileAad(row.profile_id)),
          });
        }
        return rows.length;
      });
      if (rotated === 0) break;
      states += rotated;
      await yieldToEventLoop();
    }

    await this.#verifyEncryption();
    return { proxies, states };
  }

  /**
   * A key that was replaced under the same id leaves nothing to rotate, yet makes older rows
   * unreadable. Rows written since then are fine, so only reading every row reveals it.
   */
  async #verifyEncryption(): Promise<void> {
    const unreadable = { proxies: 0, states: 0 };
    const canDecrypt = (payload: string | null, aad: string): boolean => {
      try {
        if (payload !== null) this.#vault.decrypt(payload, aad);
        return true;
      } catch {
        return false;
      }
    };

    for (let after = "", rows; ; after = rows.at(-1)?.id ?? after) {
      rows = this.#sql.credentialsAfter.all({ after, limit: ROTATION_BATCH_SIZE });
      if (rows.length === 0) break;
      for (const { id, username_enc, password_enc } of rows) {
        const aad = proxyAad(id);
        if (!canDecrypt(username_enc, aad) || !canDecrypt(password_enc, aad)) unreadable.proxies += 1;
      }
      await yieldToEventLoop();
    }
    for (let after = "", rows; ; after = rows.at(-1)?.profile_id ?? after) {
      rows = this.#sql.statesAfter.all({ after, limit: ROTATION_BATCH_SIZE });
      if (rows.length === 0) break;
      for (const { profile_id, state_enc } of rows) {
        if (!canDecrypt(state_enc, profileAad(profile_id))) unreadable.states += 1;
      }
      await yieldToEventLoop();
    }

    if (unreadable.proxies + unreadable.states === 0) return;
    throw new VaultDecryptionError(
      `${unreadable.proxies} proxies and ${unreadable.states} saved sessions cannot be decrypted. ` +
        `If the master key was replaced without a new key id, choose an id other than "${this.#vault.keyId}" ` +
        "for the new key and list the old key under its own id as a previous key",
    );
  }

  // --- Helpers ---------------------------------------------------------------------------

  #now(): number {
    return Math.floor(this.#clock() / 1_000);
  }

  /** Takes the write lock up front, so a read inside the callback cannot go stale before the write. */
  #write<T>(work: () => T): T {
    return this.#db.transaction(work).immediate();
  }

  #readProfile(id: string): Profile | null {
    const row = this.#sql.getProfile.get({ id, now: this.#now() });
    return row === undefined ? null : toProfile(row);
  }

  #expectProfile(id: string): Profile {
    const profile = this.#readProfile(id);
    if (profile === null) throw new ProfileNotFoundError(id);
    return profile;
  }

  #encryptCredential(proxyId: string, value: string | null): string | null {
    return value === null ? null : this.#vault.encrypt(value, proxyAad(proxyId));
  }

  #reencrypt<T extends string | null>(payload: T, aad: string): T | string {
    return payload === null ? payload : this.#vault.encrypt(this.#vault.decrypt(payload, aad), aad);
  }

  #translateForeignKeyError(error: unknown, proxyId: string | null | undefined): unknown {
    return isSqliteError(error, "SQLITE_CONSTRAINT_FOREIGNKEY") && typeof proxyId === "string"
      ? new ProxyNotFoundError(proxyId)
      : error;
  }
}

// --- Rows and statements -----------------------------------------------------------------

interface ProxyRow {
  id: string;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username_enc: string | null;
  password_enc: string | null;
  pool_tag: string;
  status: ProxyStatus;
  consecutive_failures: number;
  last_checked_at: number | null;
  last_exit_ip: string | null;
  last_latency_ms: number | null;
  cooldown_until: number | null;
  probe_claimed_until: number | null;
  created_at: number;
  updated_at: number;
}

interface ProfileRow {
  id: string;
  external_key: string | null;
  label: string;
  proxy_id: string | null;
  proxy_pool_tag: string;
  require_proxy: number;
  effective_status: ProfileStatus;
  context_config_json: string;
  active_lease_owner: string | null;
  active_lease_expires_at: number | null;
  cooldown_until: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
  state_version: number | null;
  cookies_count: number | null;
  origins_count: number | null;
  state_updated_at: number | null;
}

interface StateRow {
  profile_id: string;
  state_enc: string;
  state_sha256: string;
  state_version: number;
  cookies_count: number;
  origins_count: number;
  updated_at: number;
}

interface RunRow {
  id: string;
  profile_id: string;
  proxy_id: string | null;
  job_id: string | null;
  job_type: string;
  status: SessionRunStatus;
  error_code: string | null;
  error_message: string | null;
  duration_ms: number | null;
  started_at: number;
  finished_at: number | null;
}

type PageParams = { limit: number; offset: number };
type ProfileWhere = { status: ProfileStatus | null; pool_tag: string | null; now: number };
type ProxyWhere = { status: ProxyStatus | null; pool_tag: string | null };
type Statements = ReturnType<typeof prepareStatements>;

/** A crashed worker never resets its rows, so expired leases and cooldowns count as idle on read. */
const LEASE_ACTIVE = "(p.leased_by IS NOT NULL AND COALESCE(p.lease_expires_at, 0) > @now)";
const EFFECTIVE_STATUS = `CASE
    WHEN p.status = 'leased' AND NOT ${LEASE_ACTIVE} THEN 'idle'
    WHEN p.status = 'cooldown' AND COALESCE(p.cooldown_until, 0) <= @now THEN 'idle'
    ELSE p.status
  END`;
const SELECT_PROFILE = `SELECT p.id, p.external_key, p.label, p.proxy_id, p.proxy_pool_tag, p.require_proxy,
    p.context_config_json, p.last_run_at, p.created_at, p.updated_at,
    ${EFFECTIVE_STATUS} AS effective_status,
    CASE WHEN ${LEASE_ACTIVE} THEN p.leased_by END AS active_lease_owner,
    CASE WHEN ${LEASE_ACTIVE} THEN p.lease_expires_at END AS active_lease_expires_at,
    CASE WHEN p.status = 'cooldown' AND p.cooldown_until > @now THEN p.cooldown_until END AS cooldown_until,
    s.state_version, s.cookies_count, s.origins_count, s.updated_at AS state_updated_at
  FROM profiles p LEFT JOIN profile_states s ON s.profile_id = p.id`;
const PROFILE_WHERE = `(@status IS NULL OR ${EFFECTIVE_STATUS} = @status)
    AND (@pool_tag IS NULL OR p.proxy_pool_tag = @pool_tag)`;
const PROXY_WHERE = "(@status IS NULL OR x.status = @status) AND (@pool_tag IS NULL OR x.pool_tag = @pool_tag)";
/** The breaker is half open: the cooldown elapsed and no other session is trying the proxy. */
const PROBE_DUE = `x.status = 'unhealthy' AND x.cooldown_until <= @now
    AND (x.probe_claimed_until IS NULL OR x.probe_claimed_until <= @now)`;
const ACTIVE_LOAD = "(SELECT COUNT(*) FROM profiles b WHERE b.proxy_id = x.id AND b.status <> 'disabled')";

function prepareStatements(db: Database.Database) {
  return {
    ping: db.prepare<[], { ok: number }>("SELECT 1 AS ok"),

    insertProxy: db.prepare<
      Pick<ProxyRow, "id" | "label" | "protocol" | "host" | "port" | "username_enc" | "password_enc" | "pool_tag"> & {
        now: number;
      },
      ProxyRow
    >(`INSERT INTO proxies (id, label, protocol, host, port, username_enc, password_enc, pool_tag, created_at, updated_at)
       VALUES (@id, @label, @protocol, @host, @port, @username_enc, @password_enc, @pool_tag, @now, @now)
       RETURNING *`),
    getProxy: db.prepare<{ id: string }, ProxyRow>("SELECT * FROM proxies WHERE id = @id"),
    listProxies: db.prepare<ProxyWhere & PageParams, ProxyRow & { assigned_profiles: number }>(
      `SELECT x.*, ${ACTIVE_LOAD} AS assigned_profiles FROM proxies x
       WHERE ${PROXY_WHERE} ORDER BY x.created_at, x.id LIMIT @limit OFFSET @offset`,
    ),
    countProxies: db.prepare<ProxyWhere, { count: number }>(
      `SELECT COUNT(*) AS count FROM proxies x WHERE ${PROXY_WHERE}`,
    ),
    updateProxy: db.prepare<
      Pick<ProxyRow, "id" | "label" | "pool_tag" | "status" | "consecutive_failures" | "cooldown_until"> & {
        now: number;
      },
      ProxyRow
    >(`UPDATE proxies SET label = @label, pool_tag = @pool_tag, status = @status,
         consecutive_failures = @consecutive_failures, cooldown_until = @cooldown_until,
         probe_claimed_until = CASE WHEN @status = 'unhealthy' THEN probe_claimed_until END, updated_at = @now
       WHERE id = @id RETURNING *`),
    // Any report settles the trial: the breaker is either closed or cooling down again.
    updateProxyHealth: db.prepare<
      Pick<
        ProxyRow,
        | "id"
        | "status"
        | "consecutive_failures"
        | "cooldown_until"
        | "last_checked_at"
        | "last_exit_ip"
        | "last_latency_ms"
      > & { now: number },
      ProxyRow
    >(`UPDATE proxies SET status = @status, consecutive_failures = @consecutive_failures,
         cooldown_until = @cooldown_until, last_checked_at = @last_checked_at, last_exit_ip = @last_exit_ip,
         last_latency_ms = @last_latency_ms, probe_claimed_until = NULL, updated_at = @now
       WHERE id = @id RETURNING *`),
    deleteProxy: db.prepare<{ id: string }>("DELETE FROM proxies WHERE id = @id"),
    countBoundProfiles: db.prepare<{ proxy_id: string }, { count: number }>(
      "SELECT COUNT(*) AS count FROM profiles WHERE proxy_id = @proxy_id",
    ),
    pickProxy: db.prepare<{ pool_tag: string; exclude_id: string | null }, ProxyRow>(
      `SELECT x.* FROM proxies x
       WHERE x.pool_tag = @pool_tag AND x.status IN ('healthy', 'degraded') AND x.id IS NOT @exclude_id
       ORDER BY x.status = 'healthy' DESC, ${ACTIVE_LOAD}, x.created_at, x.id
       LIMIT 1`,
    ),
    claimProxyProbe: db.prepare<{ id: string; now: number; claimed_until: number }, ProxyRow>(
      `UPDATE proxies AS x SET probe_claimed_until = @claimed_until, updated_at = @now
       WHERE x.id = @id AND ${PROBE_DUE} RETURNING *`,
    ),
    claimProxyProbeFromPool: db.prepare<
      { pool_tag: string; exclude_id: string | null; now: number; claimed_until: number },
      ProxyRow
    >(`UPDATE proxies SET probe_claimed_until = @claimed_until, updated_at = @now
       WHERE id = (
         SELECT x.id FROM proxies x
         WHERE x.pool_tag = @pool_tag AND x.id IS NOT @exclude_id AND ${PROBE_DUE}
         ORDER BY x.consecutive_failures, ${ACTIVE_LOAD}, x.created_at, x.id
         LIMIT 1)
       RETURNING *`),
    releaseProxyProbe: db.prepare<{ id: string; claimed_until: number }>(
      "UPDATE proxies SET probe_claimed_until = NULL WHERE id = @id AND probe_claimed_until = @claimed_until",
    ),
    bindProxy: db.prepare<{ id: string; proxy_id: string; now: number }>(
      "UPDATE profiles SET proxy_id = @proxy_id, updated_at = @now WHERE id = @id",
    ),

    insertProfile: db.prepare<{
      id: string;
      external_key: string | null;
      label: string;
      proxy_id: string | null;
      proxy_pool_tag: string;
      require_proxy: number;
      context_config_json: string;
      now: number;
    }>(`INSERT INTO profiles
         (id, external_key, label, proxy_id, proxy_pool_tag, require_proxy, context_config_json, created_at, updated_at)
       VALUES
         (@id, @external_key, @label, @proxy_id, @proxy_pool_tag, @require_proxy, @context_config_json, @now, @now)`),
    getProfile: db.prepare<{ id: string; now: number }, ProfileRow>(`${SELECT_PROFILE} WHERE p.id = @id`),
    listProfiles: db.prepare<ProfileWhere & PageParams, ProfileRow>(
      `${SELECT_PROFILE} WHERE ${PROFILE_WHERE} ORDER BY p.created_at, p.id LIMIT @limit OFFSET @offset`,
    ),
    countProfiles: db.prepare<ProfileWhere, { count: number }>(
      `SELECT COUNT(*) AS count FROM profiles p WHERE ${PROFILE_WHERE}`,
    ),
    updateProfile: db.prepare<{
      id: string;
      label: string;
      proxy_id: string | null;
      context_config_json: string;
      status: ProfileStatus;
      cooldown_until: number | null;
      leased_by: string | null;
      lease_expires_at: number | null;
      now: number;
    }>(`UPDATE profiles SET label = @label, proxy_id = @proxy_id, context_config_json = @context_config_json,
         status = @status, cooldown_until = @cooldown_until, leased_by = @leased_by,
         lease_expires_at = @lease_expires_at, updated_at = @now
       WHERE id = @id`),
    deleteProfile: db.prepare<{ id: string }>("DELETE FROM profiles WHERE id = @id"),

    acquireLease: db.prepare<
      { id: string; owner: string; now: number; expires_at: number; allow_needs_reauth: number },
      { id: string }
    >(`UPDATE profiles SET status = 'leased', leased_by = @owner, lease_expires_at = @expires_at,
         cooldown_until = NULL, updated_at = @now
       WHERE id = @id
         AND (leased_by IS NULL OR COALESCE(lease_expires_at, 0) <= @now)
         AND (status IN ('idle', 'leased')
           OR (status = 'cooldown' AND COALESCE(cooldown_until, 0) <= @now)
           OR (status = 'needs_reauth' AND @allow_needs_reauth = 1))
       RETURNING *`),
    renewLease: db.prepare<{ id: string; owner: string; expires_at: number }>(
      "UPDATE profiles SET lease_expires_at = @expires_at WHERE id = @id AND leased_by = @owner",
    ),
    releaseLease: db.prepare<{ id: string; owner: string; next_status: ProfileStatus; now: number }>(
      `UPDATE profiles SET status = CASE WHEN status = 'leased' THEN @next_status ELSE status END,
         leased_by = NULL, lease_expires_at = NULL, last_run_at = @now, updated_at = @now
       WHERE id = @id AND leased_by = @owner`,
    ),
    getLeaseOwner: db.prepare<{ id: string }, { leased_by: string | null }>(
      "SELECT leased_by FROM profiles WHERE id = @id",
    ),

    getState: db.prepare<{ profile_id: string }, StateRow>(
      "SELECT * FROM profile_states WHERE profile_id = @profile_id",
    ),
    upsertState: db.prepare<
      {
        profile_id: string;
        state_enc: string;
        state_sha256: string;
        cookies_count: number;
        origins_count: number;
        now: number;
      },
      { state_version: number }
    >(`INSERT INTO profile_states
         (profile_id, state_enc, state_sha256, state_version, cookies_count, origins_count, updated_at)
       VALUES (@profile_id, @state_enc, @state_sha256, 1, @cookies_count, @origins_count, @now)
       ON CONFLICT (profile_id) DO UPDATE SET
         state_enc = excluded.state_enc, state_sha256 = excluded.state_sha256,
         state_version = profile_states.state_version + 1,
         cookies_count = excluded.cookies_count, origins_count = excluded.origins_count,
         updated_at = excluded.updated_at
       RETURNING state_version`),

    abortOrphanedRuns: db.prepare<{ profile_id: string; now: number }>(
      `UPDATE session_runs SET status = 'aborted', error_code = 'WORKER_LOST',
         error_message = 'The worker stopped before this run finished', finished_at = @now
       WHERE profile_id = @profile_id AND status = 'running'`,
    ),
    // The subqueries keep history writable when an operator deletes the proxy mid-session.
    insertRun: db.prepare<
      {
        id: string;
        profile_id: string;
        proxy_id: string | null;
        job_id: string | null;
        job_type: string;
        now: number;
      },
      RunRow
    >(`INSERT INTO session_runs (id, profile_id, proxy_id, job_id, job_type, status, started_at)
       VALUES (@id, @profile_id, (SELECT id FROM proxies WHERE id = @proxy_id), @job_id, @job_type, 'running', @now)
       RETURNING *`),
    finishRun: db.prepare<
      {
        id: string;
        status: SessionRunStatus;
        proxy_id: string | null;
        error_code: string | null;
        error_message: string | null;
        duration_ms: number;
        now: number;
      },
      RunRow
    >(`UPDATE session_runs SET status = @status,
         proxy_id = COALESCE((SELECT id FROM proxies WHERE id = @proxy_id), proxy_id),
         error_code = @error_code, error_message = @error_message, duration_ms = @duration_ms, finished_at = @now
       WHERE id = @id RETURNING *`),
    listRuns: db.prepare<{ profile_id: string | null; job_id: string | null; limit: number }, RunRow>(
      `SELECT * FROM session_runs
       WHERE (@profile_id IS NULL OR profile_id = @profile_id) AND (@job_id IS NULL OR job_id = @job_id)
       ORDER BY started_at DESC, id DESC LIMIT @limit`,
    ),
    pruneRuns: db.prepare<{ started_before: number }>(
      "DELETE FROM session_runs WHERE started_at < @started_before AND status <> 'running'",
    ),

    profileStats: db.prepare<{ now: number }, { status: ProfileStatus; count: number }>(
      `SELECT ${EFFECTIVE_STATUS} AS status, COUNT(*) AS count FROM profiles p GROUP BY 1`,
    ),
    proxyStats: db.prepare<[], { status: ProxyStatus; count: number }>(
      "SELECT status, COUNT(*) AS count FROM proxies GROUP BY status",
    ),

    proxiesToRotate: db.prepare<
      { key_prefix: string; limit: number },
      Pick<ProxyRow, "id" | "username_enc" | "password_enc">
    >(`SELECT id, username_enc, password_enc FROM proxies
       WHERE substr(username_enc, 1, length(@key_prefix)) <> @key_prefix
          OR substr(password_enc, 1, length(@key_prefix)) <> @key_prefix
       LIMIT @limit`),
    replaceCredentials: db.prepare<{ id: string; username_enc: string | null; password_enc: string | null }>(
      "UPDATE proxies SET username_enc = @username_enc, password_enc = @password_enc WHERE id = @id",
    ),
    statesToRotate: db.prepare<{ key_prefix: string; limit: number }, Pick<StateRow, "profile_id" | "state_enc">>(
      `SELECT profile_id, state_enc FROM profile_states
       WHERE substr(state_enc, 1, length(@key_prefix)) <> @key_prefix LIMIT @limit`,
    ),
    credentialsAfter: db.prepare<
      { after: string; limit: number },
      Pick<ProxyRow, "id" | "username_enc" | "password_enc">
    >("SELECT id, username_enc, password_enc FROM proxies WHERE id > @after ORDER BY id LIMIT @limit"),
    statesAfter: db.prepare<{ after: string; limit: number }, Pick<StateRow, "profile_id" | "state_enc">>(
      "SELECT profile_id, state_enc FROM profile_states WHERE profile_id > @after ORDER BY profile_id LIMIT @limit",
    ),
    replaceState: db.prepare<{ profile_id: string; state_enc: string }>(
      "UPDATE profile_states SET state_enc = @state_enc WHERE profile_id = @profile_id",
    ),
  };
}

/**
 * While another connection holds the write lock, switching to WAL ignores busy_timeout and
 * fails at once. An API and a worker that start together on a new database hit exactly that,
 * so retry here instead.
 */
function enableWal(db: Database.Database, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      db.pragma("journal_mode = WAL");
      return;
    } catch (error) {
      if (!isSqliteError(error, "SQLITE_BUSY") || Date.now() >= deadline) throw error;
      // The constructor is synchronous, so block this thread briefly rather than spin.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function toProxy(row: ProxyRow): ProxyRecord {
  return {
    id: row.id,
    label: row.label,
    protocol: row.protocol,
    host: row.host,
    port: row.port,
    hasCredentials: row.username_enc !== null,
    poolTag: row.pool_tag,
    status: row.status,
    consecutiveFailures: row.consecutive_failures,
    lastCheckedAt: row.last_checked_at,
    lastExitIp: row.last_exit_ip,
    lastLatencyMs: row.last_latency_ms,
    cooldownUntil: row.cooldown_until,
    probeClaimedUntil: row.probe_claimed_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProfile(row: ProfileRow): Profile {
  return {
    id: row.id,
    externalKey: row.external_key,
    label: row.label,
    proxyId: row.proxy_id,
    proxyPoolTag: row.proxy_pool_tag,
    requireProxy: row.require_proxy === 1,
    status: row.effective_status,
    contextConfig: contextConfigSchema.parse(JSON.parse(row.context_config_json)),
    leasedBy: row.active_lease_owner,
    leaseExpiresAt: row.active_lease_expires_at,
    cooldownUntil: row.cooldown_until,
    lastRunAt: row.last_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    state:
      row.state_version === null
        ? null
        : {
            stateVersion: row.state_version,
            cookiesCount: row.cookies_count ?? 0,
            originsCount: row.origins_count ?? 0,
            updatedAt: row.state_updated_at ?? row.updated_at,
          },
  };
}

function toRun(row: RunRow): SessionRun {
  return {
    id: row.id,
    profileId: row.profile_id,
    proxyId: row.proxy_id,
    jobId: row.job_id,
    jobType: row.job_type,
    status: row.status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    durationMs: row.duration_ms,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function proxyAad(proxyId: string): string {
  return `proxy:${proxyId}`;
}

function profileAad(profileId: string): string {
  return `profile:${profileId}`;
}

function toSeconds(durationMs: number): number {
  return Math.max(1, Math.ceil(durationMs / 1_000));
}

function toPage(request: PageRequest): PageParams {
  return { limit: clampLimit(request.limit), offset: Math.max(0, Math.trunc(request.offset ?? 0)) };
}

function clampLimit(limit: number | undefined): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(limit ?? DEFAULT_PAGE_SIZE)));
}

function expectRow<T>(row: T | undefined): T {
  if (row === undefined) throw new Error("SQLite statement did not return the expected row");
  return row;
}

function isSqliteError(error: unknown, code: string): boolean {
  return error instanceof Database.SqliteError && error.code === code;
}
