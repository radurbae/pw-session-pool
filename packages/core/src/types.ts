import type { BrowserContext } from "playwright";
import type { ContextConfig } from "./browser/context-config.js";

export const PROXY_PROTOCOLS = ["http", "https", "socks5"] as const;
export type ProxyProtocol = (typeof PROXY_PROTOCOLS)[number];

export const PROXY_STATUSES = ["healthy", "degraded", "unhealthy", "disabled"] as const;
export type ProxyStatus = (typeof PROXY_STATUSES)[number];

export const PROFILE_STATUSES = ["idle", "leased", "cooldown", "needs_reauth", "disabled"] as const;
export type ProfileStatus = (typeof PROFILE_STATUSES)[number];

export const SESSION_RUN_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "expired_session",
  "proxy_error",
  "aborted",
] as const;
export type SessionRunStatus = (typeof SESSION_RUN_STATUSES)[number];

/**
 * HANDLER_ERROR stands for anything a job handler threw without a code of its own,
 * INTERNAL_ERROR for the same outside the handler, such as a browser that fails to launch.
 */
export const ERROR_CODES = [
  "BROWSER_CRASHED",
  "CONFIG_INVALID",
  "HANDLER_ERROR",
  "INTERNAL_ERROR",
  "JOB_INVALID",
  "JOB_TIMEOUT",
  "JOB_TYPE_UNKNOWN",
  "LEASE_LOST",
  "POOL_CLOSED",
  "PROFILE_CONFLICT",
  "PROFILE_COOLDOWN",
  "PROFILE_DISABLED",
  "PROFILE_LOCKED",
  "PROFILE_NEEDS_REAUTH",
  "PROFILE_NOT_FOUND",
  "PROXY_CONNECTION_FAILED",
  "PROXY_INVALID",
  "PROXY_NOT_FOUND",
  "PROXY_UNAVAILABLE",
  "QUEUE_UNAVAILABLE",
  "SESSION_ABORTED",
  "SESSION_EXPIRED",
  "SETUP_TIMEOUT",
  "STATE_PERSIST_FAILED",
  "VAULT_CONFIG_INVALID",
  "VAULT_DECRYPTION_FAILED",
] as const;
export type SessionPoolErrorCode = (typeof ERROR_CODES)[number];

/** Milliseconds since the Unix epoch. Injectable so cooldowns and leases can be tested. */
export type Clock = () => number;

/** Cookies, localStorage and IndexedDB in the exact shape the installed Playwright version produces. */
export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * A proxy as the rest of the system sees it. Credentials are deliberately absent:
 * they are only available through `ProfileStore.getProxyCredentials`.
 * All `*At` and `*Until` fields are Unix epoch seconds.
 */
export interface ProxyRecord {
  id: string;
  label: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  hasCredentials: boolean;
  poolTag: string;
  status: ProxyStatus;
  consecutiveFailures: number;
  lastCheckedAt: number | null;
  lastExitIp: string | null;
  lastLatencyMs: number | null;
  cooldownUntil: number | null;
  /** Until then, one session is trying this proxy after its cooldown. Null if none is. */
  probeClaimedUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProxyWithLoad extends ProxyRecord {
  assignedProfiles: number;
}

export interface ProxyCredentials {
  username: string | null;
  password: string | null;
}

/** A proxy with decrypted credentials, ready to hand to a browser. Keep it short-lived. */
export interface ResolvedProxy extends ProxyCredentials {
  proxyId: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /** `protocol://host:port`, never including credentials. */
  server: string;
  /** Set if this session holds the claim to try an unhealthy proxy after its cooldown. */
  probeClaimedUntil: number | null;
}

/** Everything about a saved session except its contents. */
export interface ProfileStateMetadata {
  stateVersion: number;
  cookiesCount: number;
  originsCount: number;
  updatedAt: number;
}

/** All `*At` and `*Until` fields are Unix epoch seconds. */
export interface Profile {
  id: string;
  externalKey: string | null;
  label: string;
  proxyId: string | null;
  proxyPoolTag: string;
  requireProxy: boolean;
  /** Expired leases and elapsed cooldowns are already reported as `idle`. */
  status: ProfileStatus;
  contextConfig: ContextConfig;
  leasedBy: string | null;
  leaseExpiresAt: number | null;
  cooldownUntil: number | null;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
  state: ProfileStateMetadata | null;
}

export interface SessionRun {
  id: string;
  profileId: string;
  proxyId: string | null;
  jobId: string | null;
  jobType: string;
  status: SessionRunStatus;
  errorCode: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  startedAt: number;
  finishedAt: number | null;
}
