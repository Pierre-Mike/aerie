// The `migrations` option of the SQLite adapters: runs the files `drizzle-kit
// generate` wrote that the database has not run yet, with Drizzle's own
// migrator. Drizzle keeps count in the `__drizzle_migrations` table.
//
// Node and Bun only. Needs @types/node installed (@types/bun brings it).
/// <reference types="node" />
import { createRequire } from "node:module";

/** As much of a `bun:sqlite` or better-sqlite3 database as is called here. */
type SqliteHandle = { prepare(sql: string): { all(): unknown[] } };

// drizzle-orm is an optional peer: loaded only when the option is set, and by a
// name in a variable, so a type check or a bundler does not follow it.
const load = createRequire(import.meta.url);

export function applyMigrations(
  raw: SqliteHandle,
  driver: "bun-sqlite" | "better-sqlite3",
  { file, folder }: { file: string; folder: string },
): void {
  const tables = (
    raw.prepare(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).all() as {
      name: string;
    }[]
  ).map((t) => t.name);
  if (tables.length > 0 && !tables.includes("__drizzle_migrations")) {
    throw new Error(
      `migrations: '${file}' already has tables (${tables.join(", ")}) that no migration made: it has no ` +
        `__drizzle_migrations table. Nothing in '${folder}' was run. Open a new file, or leave out the ` +
        `migrations option and change this one yourself.`,
    );
  }
  const path = `drizzle-orm/${driver}`;
  const { drizzle } = load(path) as { drizzle(client: unknown): unknown };
  const { migrate } = load(`${path}/migrator`) as {
    migrate(db: unknown, config: { migrationsFolder: string }): void;
  };
  migrate(drizzle(raw), { migrationsFolder: folder });
}
