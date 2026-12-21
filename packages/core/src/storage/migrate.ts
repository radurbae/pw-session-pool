import { readdirSync, readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { SessionPoolError } from "../errors.js";

const MIGRATIONS_DIR = new URL("./migrations/", import.meta.url);

interface Migration {
  version: number;
  sql: string;
}

/**
 * Applies pending `NNNN_name.sql` files in order and records progress in `user_version`.
 * Safe to run from several processes at once: the version is read again under a write lock.
 */
export function migrate(db: Database.Database): void {
  const migrations = loadMigrations();
  const latest = migrations.at(-1)?.version ?? 0;
  if (readVersion(db) === latest) return;

  db.transaction(() => {
    const current = readVersion(db);
    if (current > latest) {
      throw new SessionPoolError(
        "CONFIG_INVALID",
        `Database schema version ${current} is newer than this release supports (${latest})`,
      );
    }
    for (const { version, sql } of migrations) {
      if (version <= current) continue;
      db.exec(sql);
      db.pragma(`user_version = ${version}`);
    }
  }).immediate();
}

function loadMigrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{4}_\w+\.sql$/.test(file))
    .sort()
    .map((file) => ({
      version: Number.parseInt(file.slice(0, 4), 10),
      sql: readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"),
    }));
}

function readVersion(db: Database.Database): number {
  return Number(db.pragma("user_version", { simple: true }));
}
