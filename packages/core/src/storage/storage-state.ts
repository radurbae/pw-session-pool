import { createHash } from "node:crypto";
import type { StorageState } from "../types.js";

/**
 * Serializes a state with stable ordering. Browsers return cookies and origins in no
 * particular order, which would otherwise make an unchanged session look modified.
 */
export function serializeState(state: StorageState): string {
  return JSON.stringify({
    ...state,
    cookies: sortBy(state.cookies, (cookie) => [cookie.domain, cookie.path, cookie.name, JSON.stringify(cookie)]),
    origins: sortBy(state.origins, (origin) => [origin.origin]).map((origin) => ({
      ...origin,
      localStorage: sortBy(origin.localStorage, (item) => [item.name]),
      ...sortedDatabases(origin),
    })),
  });
}

/** Playwright saves and restores `indexedDB`, but its type declarations leave the field out. */
function sortedDatabases(origin: object): { indexedDB?: unknown[] } {
  if (!("indexedDB" in origin) || !Array.isArray(origin.indexedDB)) return {};
  const databases: { name?: unknown }[] = origin.indexedDB;
  return { indexedDB: sortBy(databases, (database) => [String(database.name)]) };
}

export function parseState(json: string): StorageState {
  const value: unknown = JSON.parse(json);
  if (!isStorageState(value)) {
    throw new TypeError("Stored session state does not contain cookies and origins");
  }
  return value;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isStorageState(value: unknown): value is StorageState {
  return (
    typeof value === "object" &&
    value !== null &&
    "cookies" in value &&
    Array.isArray(value.cookies) &&
    "origins" in value &&
    Array.isArray(value.origins)
  );
}

function sortBy<T>(items: readonly T[], key: (item: T) => readonly string[]): T[] {
  return items
    .map((item) => ({ item, key: key(item) }))
    .sort((a, b) => compareKeys(a.key, b.key))
    .map(({ item }) => item);
}

function compareKeys(a: readonly string[], b: readonly string[]): number {
  for (const [index, left] of a.entries()) {
    const right = b[index] ?? "";
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}
