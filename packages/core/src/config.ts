import { isAbsolute } from "node:path";
import { z } from "zod";
import { MAX_TIMER_MS } from "./async.js";
import type { CryptoVaultOptions } from "./crypto/vault.js";
import { ConfigError } from "./errors.js";
import { LOG_LEVELS, type LogLevel } from "./logger.js";

const positiveInt = z.coerce.number().int().positive().max(MAX_TIMER_MS);
const booleanFlag = z.stringbool({ truthy: ["true", "1", "yes", "on"], falsy: ["false", "0", "no", "off"] });

const envSchema = z.object({
  DATABASE_PATH: z
    .string()
    .refine(isAbsolute, "must be an absolute path, so the API and every worker open the same file"),
  VAULT_MASTER_KEY: z.string(),
  VAULT_KEY_ID: z.string().default("v1"),
  VAULT_PREVIOUS_KEYS: z.string().default(""),
  PROXY_FAILURE_THRESHOLD: positiveInt.default(3),
  PROXY_BASE_COOLDOWN_SEC: positiveInt.default(60),
  PROXY_ALLOW_POOL_FALLBACK: booleanFlag.default(false),
  PROXY_PROBE_URL: z.url({ protocol: /^https?$/ }).default("https://api.ipify.org?format=json"),
  PROXY_PROBE_TIMEOUT_MS: positiveInt.default(8_000),
  HEADLESS: booleanFlag.default(true),
  MAX_CONCURRENT_CONTEXTS: positiveInt.default(6),
  MAX_JOBS_PER_BROWSER: positiveInt.default(50),
  MAX_BROWSER_AGE_MS: positiveInt.default(30 * 60 * 1_000),
  JOB_TIMEOUT_MS: positiveInt.default(120_000),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
});

/** Settings shared by the API and workers, grouped so each part can be passed on as options. */
export interface CoreConfig {
  databasePath: string;
  logLevel: LogLevel;
  vault: CryptoVaultOptions;
  /** Spread into `new ProxyManager({ store, ...config.proxy })`. */
  proxy: {
    failureThreshold: number;
    baseCooldownSec: number;
    probeClaimTtlMs: number;
    allowPoolFallbackOnStickyFailure: boolean;
    probeUrl: string;
    probeTimeoutMs: number;
  };
  /** Spread into `new BrowserPool({ store, proxyManager, ...config.browser })`. */
  browser: {
    headless: boolean;
    maxConcurrentContexts: number;
    maxJobsPerBrowser: number;
    maxBrowserAgeMs: number;
    jobTimeoutMs: number;
  };
}

export function loadCoreConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const values = parseEnv(envSchema, env);
  return {
    databasePath: values.DATABASE_PATH,
    logLevel: values.LOG_LEVEL,
    vault: {
      masterKey: values.VAULT_MASTER_KEY,
      keyId: values.VAULT_KEY_ID,
      previousKeys: parsePreviousKeys(values.VAULT_PREVIOUS_KEYS),
    },
    proxy: {
      failureThreshold: values.PROXY_FAILURE_THRESHOLD,
      baseCooldownSec: values.PROXY_BASE_COOLDOWN_SEC,
      // A session takes up to a minute besides its handler, to start the browser and to save.
      probeClaimTtlMs: values.JOB_TIMEOUT_MS + 60_000,
      allowPoolFallbackOnStickyFailure: values.PROXY_ALLOW_POOL_FALLBACK,
      probeUrl: values.PROXY_PROBE_URL,
      probeTimeoutMs: values.PROXY_PROBE_TIMEOUT_MS,
    },
    browser: {
      headless: values.HEADLESS,
      maxConcurrentContexts: values.MAX_CONCURRENT_CONTEXTS,
      maxJobsPerBrowser: values.MAX_JOBS_PER_BROWSER,
      maxBrowserAgeMs: values.MAX_BROWSER_AGE_MS,
      jobTimeoutMs: values.JOB_TIMEOUT_MS,
    },
  };
}

/** Validates environment variables. Errors name the variable and never print its value. */
export function parseEnv<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.output<T> {
  // `KEY=` in a .env file means "not set", not "set to an empty string".
  const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ""));
  const result = schema.safeParse(defined);
  if (result.success) return result.data;
  // No colon after the name: redactSecrets would take the text behind "API_KEY:" for a key.
  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join(".");
    return `${name} ${name in defined ? issue.message : "is required"}`;
  });
  throw new ConfigError(`Invalid environment: ${problems.join("; ")}`);
}

/** Parses `v1:<key>,v0:<key>`. */
function parsePreviousKeys(text: string): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const entry of text.split(",").map((part) => part.trim())) {
    if (entry === "") continue;
    const separator = entry.indexOf(":");
    if (separator < 1) throw new ConfigError("Invalid environment: VAULT_PREVIOUS_KEYS must look like v1:<key>,v0:<key>");
    keys[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return keys;
}
