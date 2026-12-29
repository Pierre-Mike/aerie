// Test kit: a store on an in-memory database, rows to start from, and tokens.
//
// Example:
//   const { store } = await testStore(cfg);                  // tables come from cfg
//   createTables(raw, [orders]);                             // the same tables, in a database you opened
//   await seed(store, { posts: [{ title: "a", authorId: "alice" }] });
//   await store.posts.list({ auth: testAuth({ userId: "alice", role: "user" }) });
//
//   // Over HTTP, with a signed token:
//   const { platform } = await testStore(cfg);
//   const app = buildApp(cfg, platform);
//   const t = await testToken({ sub: "alice", role: "user" }, SECRET);
//   await app.request("/api/posts", { headers: { Authorization: `Bearer ${t}` } });

import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from "kysely";
import { SignJWT } from "jose";
import { createStore, type Result, type Store } from "./engine/store.ts";
import { spec } from "./engine/validate.ts";
import { uniqueFields } from "./engine/unique.ts";
import type { Platform } from "./engine/platform.ts";
import type { Entity } from "./engine/entity.ts";
import type { Auth, Cfg, DbOf, EntityDef, FieldType, InputOf } from "./engine/types.ts";

// Only the part of `process` read here, so a project without Node's types can
// check this file. Declares nothing at run time.
declare const process: { versions: { bun?: string | undefined } };

const SQLITE_TYPE: Record<FieldType, "text" | "integer"> = {
  string: "text",
  int: "integer",
  bool: "integer", // the store writes 1 and 0
  datetime: "text",
  file: "text",
};

/** Writes SQL and never runs it: the builder of the statements below. */
const builder = new Kysely<any>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

type Column = { name: string; type: string; notNull: boolean; primaryKey: boolean };

/** `id`, the declared fields, and the timestamp columns when the entity has them. */
function columnsOf(entity: EntityDef): Column[] {
  const columns = [{ name: "id", type: "text", notNull: true, primaryKey: true }];
  const managed = entity.timestamps ? ["createdAt", "updatedAt"] : [];
  for (const [field, def] of Object.entries(entity.fields)) {
    if (field === "id" || managed.includes(field)) continue;
    const { type, required } = spec(def);
    columns.push({ name: field, type: SQLITE_TYPE[type], notNull: required, primaryKey: false });
  }
  for (const field of managed) columns.push({ name: field, type: "text", notNull: true, primaryKey: false });
  return columns;
}

/** How a column reads in an error. */
const told = (c: Column) => `${c.type}${c.primaryKey ? " primary key" : ""}${c.notNull ? " not null" : ""}`;

/**
 * Make the table of each entity and its indexes. `existing` gives the columns
 * of a table that is already there: with the same columns it is kept, with
 * others nothing is run and the error names the table.
 */
function makeTables(
  run: (sql: string) => unknown,
  existing: (table: string) => Column[] | undefined,
  entities: readonly (readonly [string, EntityDef])[],
): void {
  const statements: string[] = [];
  for (const [name, entity] of entities) {
    const columns = columnsOf(entity);
    const found = existing(name);
    if (found) {
      // SQLite's column names ignore case.
      const there = new Map(found.map((c) => [c.name.toLowerCase(), told(c)]));
      const differ = columns
        .filter((c) => there.get(c.name.toLowerCase()) !== told(c))
        .map((c) => `${c.name} is ${there.get(c.name.toLowerCase()) ?? "missing"}, the entity wants ${told(c)}`);
      const known = new Set(columns.map((c) => c.name.toLowerCase()));
      differ.push(...found.filter((c) => !known.has(c.name.toLowerCase())).map((c) => `${c.name} is not a field`));
      if (differ.length) {
        throw new Error(
          `createTables: the table '${name}' is already in the database and is not the one the entity describes ` +
            `(${differ.join("; ")}). Nothing was changed. Change the table with a migration, or use an empty database.`,
        );
      }
    } else {
      let table = builder.schema.createTable(name);
      for (const c of columns) {
        table = table.addColumn(c.name, c.type as "text" | "integer", (col) => {
          const keyed = c.primaryKey ? col.primaryKey() : col;
          return c.notNull ? keyed.notNull() : keyed;
        });
      }
      statements.push(table.compile().sql);
    }
    for (const field of uniqueFields(entity)) {
      const index = builder.schema.createIndex(`${name}_${field}_unique`).ifNotExists().unique();
      statements.push(index.on(name).column(field).compile().sql);
    }
    // What the default list order reads.
    if (entity.timestamps) {
      const index = builder.schema.createIndex(`${name}_createdAt_id`).ifNotExists();
      statements.push(index.on(name).columns(["createdAt", "id"]).compile().sql);
    }
  }
  for (const statement of statements) run(statement);
}

/** As much of a `bun:sqlite` or better-sqlite3 database as `createTables` calls. */
type SqliteHandle = {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: any[]): unknown[] };
};

/**
 * Make the tables of `entities` in a database that is already open: `raw` from
 * `bunSqlitePlatform` or `nodeSqlitePlatform`. Synchronous. The tables are the
 * ones `testStore` makes: a unique index for each `unique` field, the
 * `(createdAt, id)` index, no foreign keys and no SQL defaults. May be called
 * again, also with other entities: a table that is there with the same columns
 * (name, type, not null, primary key) is kept with its rows. For a table with
 * other columns it throws, naming the table, and the call changes nothing.
 */
export function createTables(raw: SqliteHandle, entities: readonly Entity[]): void {
  const existing = (table: string) => {
    const rows = raw.prepare(`select name, type, "notnull", pk from pragma_table_info(?)`).all(table) as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    if (rows.length === 0) return undefined;
    return rows.map((r) => ({ name: r.name, type: r.type.toLowerCase(), notNull: r.notnull === 1, primaryKey: r.pk > 0 }));
  };
  // A savepoint, so it also works inside a transaction the caller began.
  raw.exec("SAVEPOINT aerie_create_tables");
  try {
    makeTables((sql) => raw.exec(sql), existing, entities.map((entity) => [entity.name, entity] as const));
  } catch (error) {
    raw.exec("ROLLBACK TO aerie_create_tables; RELEASE aerie_create_tables");
    throw error;
  }
  raw.exec("RELEASE aerie_create_tables");
}

/** The SQLite adapter of the runtime we are on. The other one is never loaded. */
async function memoryPlatform<DB>(): Promise<{ platform: Platform<DB>; raw: { exec(sql: string): unknown } }> {
  // Paths held in variables, so a type check of this file does not follow them
  // into `bun:sqlite` or better-sqlite3, which a project may have no types for.
  // The build rewrites the ".ts" to ".js" when the import runs.
  if (process.versions.bun) {
    const path: string = "./adapters/bun-sqlite.ts";
    const { bunSqlitePlatform } = await import(/* @vite-ignore */ path);
    return bunSqlitePlatform();
  }
  const path: string = "./adapters/node-sqlite.ts";
  const { nodeSqlitePlatform } = await import(/* @vite-ignore */ path);
  return nodeSqlitePlatform();
}

/**
 * A new, empty database in memory with a table for every entity of `config`,
 * and a store on it. Uses `bun:sqlite` on Bun and better-sqlite3 (install it)
 * on Node. The tables have a unique index for each `unique` field and no
 * foreign keys; the store checks `belongsTo` targets itself.
 */
export async function testStore<C extends Cfg>(
  config: C,
): Promise<{ store: Store<DbOf<C>>; platform: Platform<DbOf<C>> }> {
  const { platform, raw } = await memoryPlatform<DbOf<C>>();
  // A new database has no tables yet, so there is nothing to compare with.
  makeTables((sql) => raw.exec(sql), () => undefined, Object.entries(config.entities));
  return { store: createStore<DbOf<C>>(config, platform), platform };
}

/** The row type of one of a store's entities. */
type RowIn<E> = E extends { get: (...args: never[]) => Promise<Result<infer R>> } ? R : never;

/** The entity names of a store: everything but the store's own methods. */
type EntityName<S> = Exclude<keyof S & string, "only" | "transaction">;

/**
 * Create rows with system auth, so policies do not apply; validation, relation
 * checks and hooks do. Entities are written in the order given (put a
 * `belongsTo` target first) and rows one at a time. Returns the created rows
 * under the same keys. Throws at the first row that fails; earlier rows stay.
 */
export async function seed<S extends object, K extends EntityName<S>>(
  store: S,
  rows: { [P in K]: readonly InputOf<RowIn<S[P]>>[] },
): Promise<{ [P in K]: RowIn<S[P]>[] }> {
  const created: Record<string, unknown[]> = {};
  for (const [name, list] of Object.entries(rows as Record<string, readonly unknown[]>)) {
    const entity = (store as any)[name];
    if (!entity) throw new Error(`seed: no entity '${name}' in this store`);
    created[name] = [];
    for (const [i, row] of list.entries()) {
      const res = await entity.create(row, { auth: "system" });
      if (!res.ok) throw new Error(`seed: ${name}[${i}]: ${res.error.kind}: ${res.error.message}`);
      created[name].push(res.value);
    }
  }
  return created as { [P in K]: RowIn<S[P]>[] };
}

/**
 * Sign `claims` with a shared secret. Expires in one hour unless `claims.exp`
 * is set. Pass `algorithm` when the config uses HS384 or HS512.
 */
export function testToken(
  claims: Record<string, unknown>,
  secret: string,
  { algorithm = "HS256" }: { algorithm?: "HS256" | "HS384" | "HS512" } = {},
): Promise<string> {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: algorithm }).setIssuedAt();
  if (claims["exp"] === undefined) jwt.setExpirationTime("1h");
  return jwt.sign(new TextEncoder().encode(secret));
}

/** The `Auth` a verified token with `sub` and `role` claims would give. */
export function testAuth({ userId, role }: { userId: string; role?: string }): Auth {
  return { userId, role, raw: role === undefined ? { sub: userId } : { sub: userId, role } };
}
