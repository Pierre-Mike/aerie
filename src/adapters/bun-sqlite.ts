// Bun adapter using the built-in bun:sqlite: no native build. Runs on Bun only.
//
// The dialect is Kysely's own SqliteDialect, guarded (connection mutex, transactions,
// introspection). It expects a better-sqlite3 shaped database, so all this file
// adds is that shape over bun:sqlite.

// Types only: the "bun:sqlite" declarations, without Bun's globals.
/// <reference types="bun-types/sqlite" />
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Kysely, type SqliteDatabase, type SqliteStatement } from "kysely";
import type { Platform, Storage } from "../engine/platform.ts";
import { memoryStorage } from "../storage/memory.ts";
import { guardedSqlite } from "./sqlite-guard.ts";
import { applyMigrations } from "./sqlite-migrations.ts";

/**
 * `migrations` is the folder `drizzle-kit generate` wrote: the files in it that
 * the database has not run yet are run before this returns. Needs `drizzle-orm`.
 * Throws, and runs nothing, on a database that has tables but no record of migrations.
 */
export function bunSqlitePlatform<DB>(
  file: string | ":memory:" = ":memory:",
  storage: Storage = memoryStorage(),
  { migrations }: { migrations?: string | undefined } = {},
): {
  platform: Platform<DB>;
  raw: Database;
} {
  const raw = new Database(file);
  raw.run("PRAGMA journal_mode = WAL");
  raw.run("PRAGMA foreign_keys = ON");
  if (migrations !== undefined) {
    try {
      applyMigrations(raw, "bun-sqlite", { file, folder: migrations });
    } catch (error) {
      raw.close();
      throw error;
    }
  }
  const { dialect, isolate } = guardedSqlite({ database: kyselyDatabase(raw) });
  const db = new Kysely<DB>({ dialect });
  return { platform: { db, storage, transactions: "interactive", isolate }, raw };
}

/** Kysely prepares once per query and then calls exactly one of all/run/iterate. */
function kyselyDatabase(raw: Database): SqliteDatabase {
  return {
    close: () => raw.close(),
    prepare(sql): SqliteStatement {
      const stmt = raw.prepare(sql);
      return {
        // Statements that return rows (select, pragma, returning) have columns.
        reader: stmt.columnNames.length > 0,
        all(params) {
          try {
            return stmt.all(...(params as SQLQueryBindings[]));
          } finally {
            stmt.finalize();
          }
        },
        run(params) {
          try {
            return stmt.run(...(params as SQLQueryBindings[]));
          } finally {
            stmt.finalize();
          }
        },
        *iterate(params) {
          try {
            yield* stmt.iterate(...(params as SQLQueryBindings[]));
          } finally {
            stmt.finalize();
          }
        },
      };
    },
  };
}
