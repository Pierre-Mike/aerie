// Node/Bun adapter using better-sqlite3. Used by tests and local dev outside Workers.

import Database from "better-sqlite3";
import { Kysely } from "kysely";
import type { Platform, Storage } from "../engine/platform.ts";
import { memoryStorage } from "../storage/memory.ts";
import { guardedSqlite } from "./sqlite-guard.ts";
import { applyMigrations } from "./sqlite-migrations.ts";

/**
 * `migrations` is the folder `drizzle-kit generate` wrote: the files in it that
 * the database has not run yet are run before this returns. Needs `drizzle-orm`.
 * Throws, and runs nothing, on a database that has tables but no record of migrations.
 */
export function nodeSqlitePlatform<DB>(
  file: string | ":memory:" = ":memory:",
  storage: Storage = memoryStorage(),
  { migrations }: { migrations?: string | undefined } = {},
): {
  platform: Platform<DB>;
  raw: Database.Database;
} {
  const raw = new Database(file === ":memory:" ? ":memory:" : file);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  if (migrations !== undefined) {
    try {
      applyMigrations(raw, "better-sqlite3", { file, folder: migrations });
    } catch (error) {
      raw.close();
      throw error;
    }
  }
  const { dialect, isolate } = guardedSqlite({ database: raw });
  const db = new Kysely<DB>({ dialect });
  return { platform: { db, storage, transactions: "interactive", isolate }, raw };
}
