import { ERROR_CODES, type SessionPoolErrorCode } from "./types.js";

/** Base class. Branch on `code`, which survives serialization and duplicate installs. */
export class SessionPoolError extends Error {
  readonly code: SessionPoolErrorCode;

  constructor(code: SessionPoolErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/**
 * The profile requires a proxy and none is usable. Raised instead of connecting
 * directly, so the server's own IP address is never exposed.
 */
export class ProxyUnavailableError extends SessionPoolError {
  /** Unix epoch seconds after which a retry can succeed. Undefined if an operator has to act. */
  readonly retryAt?: number;

  constructor(message: string, options: ErrorOptions & { retryAt?: number | undefined } = {}) {
    const { retryAt, ...rest } = options;
    super("PROXY_UNAVAILABLE", message, rest);
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/** The proxy was selected but the browser could not connect or authenticate through it. */
export class ProxyConnectionError extends SessionPoolError {
  constructor(message: string, options?: ErrorOptions) {
    super("PROXY_CONNECTION_FAILED", message, options);
  }
}

export class ProxyConfigError extends SessionPoolError {
  constructor(message: string, options?: ErrorOptions) {
    super("PROXY_INVALID", message, options);
  }
}

export class ProxyNotFoundError extends SessionPoolError {
  constructor(proxyId: string) {
    super("PROXY_NOT_FOUND", `Proxy ${proxyId} does not exist`);
  }
}

/**
 * Throw this from a job handler when the site no longer accepts the saved session.
 * The profile moves to `needs_reauth` and the stored state is left untouched.
 */
export class SessionExpiredError extends SessionPoolError {
  constructor(message = "The saved session is no longer valid", options?: ErrorOptions) {
    super("SESSION_EXPIRED", message, options);
  }
}

/** Another session is using the profile right now. Safe to retry later. */
export class ProfileLockedError extends SessionPoolError {
  constructor(profileId: string) {
    super("PROFILE_LOCKED", `Profile ${profileId} is in use by another session`);
  }
}

export class ProfileNotFoundError extends SessionPoolError {
  constructor(profileId: string) {
    super("PROFILE_NOT_FOUND", `Profile ${profileId} does not exist`);
  }
}

export class ProfileConflictError extends SessionPoolError {
  constructor(message: string, options?: ErrorOptions) {
    super("PROFILE_CONFLICT", message, options);
  }
}

/** The profile's status does not allow a session to start. */
export class ProfileUnavailableError extends SessionPoolError {
  /** Unix epoch seconds after which a retry can succeed, or null if an operator has to act. */
  readonly retryAt: number | null;

  constructor(
    code: "PROFILE_DISABLED" | "PROFILE_NEEDS_REAUTH" | "PROFILE_COOLDOWN",
    message: string,
    retryAt: number | null = null,
  ) {
    super(code, message);
    this.retryAt = retryAt;
  }
}

/** This process no longer owns the profile, so it must not write its session state. */
export class LeaseLostError extends SessionPoolError {
  constructor(profileId: string, options?: ErrorOptions) {
    super("LEASE_LOST", `Lost the exclusive lease on profile ${profileId}`, options);
  }
}

export class JobTimeoutError extends SessionPoolError {
  constructor(timeoutMs: number) {
    super("JOB_TIMEOUT", `Session handler exceeded its ${timeoutMs} ms limit`);
  }
}

export class SessionAbortedError extends SessionPoolError {
  constructor(message = "Session was aborted", options?: ErrorOptions) {
    super("SESSION_ABORTED", message, options);
  }
}

export class PoolClosedError extends SessionPoolError {
  constructor() {
    super("POOL_CLOSED", "The browser pool is closed");
  }
}

export class VaultConfigError extends SessionPoolError {
  constructor(message: string) {
    super("VAULT_CONFIG_INVALID", message);
  }
}

export class VaultDecryptionError extends SessionPoolError {
  constructor(message: string, options?: ErrorOptions) {
    super("VAULT_DECRYPTION_FAILED", message, options);
  }
}

export class ConfigError extends SessionPoolError {
  constructor(message: string) {
    super("CONFIG_INVALID", message);
  }
}

const MAX_CAUSE_DEPTH = 8;

/** Yields the error and everything in its `cause` chain. */
export function* errorChain(error: unknown): Generator<Error> {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    yield current;
    current = current.cause;
  }
}

/** The outermost session pool code in the error's cause chain, or null if there is none. */
export function findErrorCode(error: unknown): SessionPoolErrorCode | null {
  for (const candidate of errorChain(error)) {
    if (!("code" in candidate)) continue;
    const known = ERROR_CODES.find((code) => code === candidate.code);
    if (known !== undefined) return known;
  }
  return null;
}

/**
 * True if the error, or anything it was caused by, carries `code`. Compares the code
 * rather than the class so it also works when a handler bundles its own copy of core.
 */
export function hasErrorCode(error: unknown, code: SessionPoolErrorCode): boolean {
  for (const candidate of errorChain(error)) {
    if ("code" in candidate && candidate.code === code) return true;
  }
  return false;
}
