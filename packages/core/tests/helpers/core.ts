import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { CryptoVault, SqliteProfileStore, type StorageState } from "../../src/index.js";

/** Secrets are generated per run, so the repository never contains one. */
export function randomSecret(prefix = "pw"): string {
  return `${prefix}-${randomBytes(9).toString("hex")}`;
}

export function createVault(): CryptoVault {
  return new CryptoVault({ masterKey: randomBytes(32) });
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** A clock that only moves when told to. Starts on a whole second. */
export class ManualClock {
  #now = 1_800_000_000_000;

  readonly read = (): number => this.#now;

  get seconds(): number {
    return Math.floor(this.#now / 1_000);
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}

export function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pwsp-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function createStore(options: { path?: string; vault?: CryptoVault; clock?: () => number } = {}) {
  const store = new SqliteProfileStore({
    path: options.path ?? ":memory:",
    vault: options.vault ?? createVault(),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  onTestFinished(() => store.close());
  return store;
}

export function createState(value: string, overrides: Partial<StorageState> = {}): StorageState {
  return {
    cookies: [
      {
        name: "sid",
        value,
        domain: "site.test",
        path: "/",
        expires: 1_900_000_000,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    origins: [{ origin: "https://site.test", localStorage: [{ name: "theme", value: "dark" }] }],
    ...overrides,
  };
}
