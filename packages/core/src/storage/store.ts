import type { ContextConfigOverrides } from "../browser/context-config.js";
import type { CreateProxyInput } from "../proxy/parser.js";
import type {
  Profile,
  ProfileStateMetadata,
  ProfileStatus,
  ProxyCredentials,
  ProxyRecord,
  ProxyStatus,
  ProxyWithLoad,
  SessionRun,
  SessionRunStatus,
  StorageState,
} from "../types.js";

export interface PageRequest {
  limit?: number;
  offset?: number;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface ProxyFilter extends PageRequest {
  status?: ProxyStatus;
  poolTag?: string;
}

export interface ProxyPatch {
  label?: string;
  poolTag?: string;
  /** `healthy` also clears the circuit breaker. */
  status?: "healthy" | "disabled";
}

export type ProxyHealthUpdate = Partial<
  Pick<
    ProxyRecord,
    "status" | "consecutiveFailures" | "cooldownUntil" | "lastCheckedAt" | "lastExitIp" | "lastLatencyMs"
  >
>;

export interface PoolBinding {
  proxy: ProxyRecord;
  /** True if the proxy is unhealthy and this call claimed the trial that follows its cooldown. */
  probeClaimed: boolean;
}

export interface CreateProfileInput {
  externalKey?: string | null;
  label?: string;
  proxyId?: string | null;
  proxyPoolTag?: string;
  /** Defaults to true: without a usable proxy the profile does not run at all. */
  requireProxy?: boolean;
  /** Missing fields are generated deterministically from the external key or profile id. */
  contextConfig?: ContextConfigOverrides;
}

export interface ProfileFilter extends PageRequest {
  status?: ProfileStatus;
  poolTag?: string;
}

export interface ProfilePatch {
  label?: string;
  /** `null` unbinds the profile, so its next run picks a proxy from the pool. */
  proxyId?: string | null;
  contextConfig?: ContextConfigOverrides;
  status?: "idle" | "disabled" | "cooldown";
  /** Required with `status: "cooldown"`. Unix epoch seconds. */
  cooldownUntil?: number;
}

export interface LeaseRequest {
  profileId: string;
  /** Unique per session. Every later lease operation must present the same value. */
  owner: string;
  ttlMs: number;
  /** Lets a login job run on a profile that is waiting for re-authentication. */
  allowNeedsReauth?: boolean;
}

export type LeaseResult =
  | { acquired: true; profile: Profile; previousStatus: ProfileStatus }
  | {
      acquired: false;
      reason: "not_found" | "disabled" | "needs_reauth" | "cooldown" | "locked";
      /** Unix epoch seconds after which another attempt makes sense, if known. */
      retryAt: number | null;
    };

export interface LoadedState {
  state: StorageState;
  metadata: ProfileStateMetadata;
}

export interface SaveStateResult {
  /** False if the state was identical to the stored one and nothing was written. */
  changed: boolean;
  stateVersion: number;
}

export interface StartRunInput {
  profileId: string;
  jobType: string;
  jobId?: string | null;
  proxyId?: string | null;
}

export interface FinishRunInput {
  status: Exclude<SessionRunStatus, "running">;
  durationMs: number;
  proxyId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface RunFilter {
  profileId?: string;
  jobId?: string;
  limit?: number;
}

export interface StoreStats {
  profiles: Record<ProfileStatus, number>;
  proxies: Record<ProxyStatus, number>;
}

/**
 * Persistence boundary. Implementations own encryption: callers pass plaintext secrets in,
 * and nothing but ciphertext may reach the database. Every method is async so a network
 * database such as PostgreSQL can implement the same contract.
 */
export interface ProfileStore {
  ping(): Promise<void>;
  close(): Promise<void>;

  createProxy(input: CreateProxyInput): Promise<ProxyRecord>;
  getProxy(proxyId: string): Promise<ProxyRecord | null>;
  getProxyCredentials(proxyId: string): Promise<ProxyCredentials | null>;
  listProxies(filter?: ProxyFilter): Promise<PageResult<ProxyWithLoad>>;
  updateProxy(proxyId: string, patch: ProxyPatch): Promise<ProxyRecord | null>;
  /** Returns how many profiles lost their binding, or null if the proxy does not exist. */
  deleteProxy(proxyId: string): Promise<{ unboundProfiles: number } | null>;
  /** Read-modify-write under a lock, so concurrent failure reports are all counted. */
  updateProxyHealth(
    proxyId: string,
    update: (current: ProxyRecord) => ProxyHealthUpdate,
  ): Promise<ProxyRecord | null>;
  /**
   * Claims the one trial an unhealthy proxy gets once its cooldown elapsed. Atomic across
   * processes: of any number of callers, one gets the proxy and the others get null. The claim
   * ends with the next health report, with `releaseProxyProbe`, or after `ttlMs`.
   */
  claimProxyProbe(proxyId: string, ttlMs: number): Promise<ProxyRecord | null>;
  /** Gives up a claim that led to no result. `claimedUntil` identifies it, so a newer one stays. */
  releaseProxyProbe(proxyId: string, claimedUntil: number): Promise<void>;
  /**
   * Binds the profile to the least loaded usable proxy of its pool and returns that proxy.
   * Only acts while the profile is still bound to `expectedProxyId`. If another process
   * rebound it first, that binding wins and is returned, whatever its proxy's status.
   *
   * With `probeClaimTtlMs`, an unhealthy proxy whose cooldown elapsed is the last resort. It is
   * bound and claimed for a trial in one step.
   */
  bindProxyFromPool(
    profileId: string,
    expectedProxyId: string | null,
    options?: { probeClaimTtlMs?: number },
  ): Promise<PoolBinding | null>;

  createProfile(input?: CreateProfileInput): Promise<Profile>;
  getProfile(profileId: string): Promise<Profile | null>;
  listProfiles(filter?: ProfileFilter): Promise<PageResult<Profile>>;
  updateProfile(profileId: string, patch: ProfilePatch): Promise<Profile | null>;
  deleteProfile(profileId: string): Promise<boolean>;

  acquireLease(request: LeaseRequest): Promise<LeaseResult>;
  /** Returns false once the lease belongs to someone else. */
  renewLease(profileId: string, owner: string, ttlMs: number): Promise<boolean>;
  /** A status an operator set during the session (such as `disabled`) wins over `nextStatus`. */
  releaseLease(profileId: string, owner: string, nextStatus: "idle" | "needs_reauth"): Promise<boolean>;

  loadState(profileId: string): Promise<LoadedState | null>;
  /** With `leaseOwner`, throws LeaseLostError unless that owner still holds the lease. */
  saveState(profileId: string, state: StorageState, options?: { leaseOwner?: string }): Promise<SaveStateResult>;

  /** Also closes runs of the same profile that a crashed worker left in `running`. */
  startRun(input: StartRunInput): Promise<SessionRun>;
  finishRun(runId: string, input: FinishRunInput): Promise<SessionRun | null>;
  /** Newest first. */
  listRuns(filter: RunFilter): Promise<SessionRun[]>;
  /** Deletes finished runs that started before the given time. Returns the number removed. */
  pruneRuns(startedBefore: number): Promise<number>;

  getStats(): Promise<StoreStats>;
  /**
   * Re-encrypts everything still using a previous vault key, after which that key can be dropped.
   * Rejects with a VaultDecryptionError if anything in the store cannot be decrypted at the end.
   */
  rotateEncryption(): Promise<{ proxies: number; states: number }>;
}
