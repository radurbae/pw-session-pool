import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CryptoVault, DEFAULT_CHROME_MAJOR, loadCoreConfig } from "../src/index.js";

const VAULT_MASTER_KEY = randomBytes(32).toString("hex");
const REQUIRED = { DATABASE_PATH: "/var/lib/pwsp/pool.sqlite", VAULT_MASTER_KEY };

describe("loadCoreConfig", () => {
  it("needs only a database path and a key", () => {
    expect(loadCoreConfig(REQUIRED)).toEqual({
      databasePath: "/var/lib/pwsp/pool.sqlite",
      logLevel: "info",
      vault: { masterKey: VAULT_MASTER_KEY, keyId: "v1", previousKeys: {} },
      proxy: {
        failureThreshold: 3,
        baseCooldownSec: 60,
        probeClaimTtlMs: 180_000,
        allowPoolFallbackOnStickyFailure: false,
        probeUrl: "https://api.ipify.org?format=json",
        probeTimeoutMs: 8_000,
      },
      browser: {
        headless: true,
        maxConcurrentContexts: 6,
        maxJobsPerBrowser: 50,
        maxBrowserAgeMs: 1_800_000,
        jobTimeoutMs: 120_000,
      },
    });
  });

  it("reads every override and treats empty values as unset", () => {
    const config = loadCoreConfig({
      ...REQUIRED,
      VAULT_KEY_ID: "v3",
      VAULT_PREVIOUS_KEYS: `v2:${"a".repeat(64)}, v1:${"b".repeat(64)}`,
      PROXY_FAILURE_THRESHOLD: "5",
      PROXY_ALLOW_POOL_FALLBACK: "true",
      HEADLESS: "no",
      MAX_JOBS_PER_BROWSER: "",
      MAX_CONCURRENT_CONTEXTS: "12",
      JOB_TIMEOUT_MS: "600000",
      LOG_LEVEL: "debug",
      UNRELATED: "ignored",
    });
    expect(config).toMatchObject({
      logLevel: "debug",
      vault: { keyId: "v3", previousKeys: { v2: "a".repeat(64), v1: "b".repeat(64) } },
      proxy: { failureThreshold: 5, allowPoolFallbackOnStickyFailure: true, probeClaimTtlMs: 660_000 },
      browser: { headless: false, maxConcurrentContexts: 12, maxJobsPerBrowser: 50, jobTimeoutMs: 600_000 },
    });
    expect(() => new CryptoVault(config.vault)).not.toThrow();
  });

  it("lists every problem by name and never prints a value", () => {
    const secret = "hunter22-master-key";
    const load = () =>
      loadCoreConfig({
        DATABASE_PATH: "relative/pool.sqlite",
        HEADLESS: "maybe",
        MAX_CONCURRENT_CONTEXTS: "0",
        PROXY_PROBE_URL: "ftp://probe",
        JOB_TIMEOUT_MS: "99999999999",
        VAULT_PREVIOUS_KEYS: secret,
      });
    for (const name of [
      "DATABASE_PATH must be an absolute path",
      "VAULT_MASTER_KEY is required",
      "HEADLESS",
      "MAX_CONCURRENT_CONTEXTS",
      "PROXY_PROBE_URL",
      "JOB_TIMEOUT_MS",
    ]) {
      expect(load).toThrow(name);
    }
    expect(load).not.toThrow(secret);
    expect(() => loadCoreConfig({ ...REQUIRED, VAULT_PREVIOUS_KEYS: secret })).toThrow("must look like v1:<key>");
    expect(() => loadCoreConfig({ ...REQUIRED, VAULT_PREVIOUS_KEYS: secret })).not.toThrow(secret);
  });
});

describe("DEFAULT_CHROME_MAJOR", () => {
  it("matches the Chromium of the installed Playwright, so the user agent tells the truth", () => {
    // playwright-core does not export this file, so it is read next to the package's entry point.
    const playwright = createRequire(import.meta.resolve("playwright"));
    const coreRoot = dirname(playwright.resolve("playwright-core/package.json"));
    const { browsers } = JSON.parse(readFileSync(join(coreRoot, "browsers.json"), "utf8"));
    const chromium = browsers.find((browser: { name: string }) => browser.name === "chromium");
    expect(chromium.browserVersion).toMatch(new RegExp(`^${DEFAULT_CHROME_MAJOR}\\.`));
  });
});
