// Node/Bun adapter using better-sqlite3. Used by tests and local dev outside Workers.

import Database from "better-sqlite3";
import { Kysely } from "kysely";
import type { Platform, Storage } from "../engine/platform.ts";
import { memoryStorage } from "../storage/memory.ts";
import { guardedSqlite } from "./sqlite-guard.ts";

export function nodeSqlitePlatform<DB>(
  file: string | ":memory:" = ":memory:",
  storage: Storage = memoryStorage(),
): {
  platform: Platform<DB>;
  raw: Database.Database;
} {
  const raw = new Database(file === ":memory:" ? ":memory:" : file);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  const { dialect, isolate } = guardedSqlite({ database: raw });
  const db = new Kysely<DB>({ dialect });
  return { platform: { db, storage, transactions: "interactive", isolate }, raw };
}
