// Test kit: a store on an in-memory database, rows to start from, and tokens.
//
// Example:
//   const { store } = await testStore(cfg);                  // tables come from cfg
//   await seed(store, { posts: [{ title: "a", authorId: "alice" }] });
//   await store.posts.list({ auth: testAuth({ userId: "alice", role: "user" }) });
//
//   // Over HTTP, with a signed token:
//   const { platform } = await testStore(cfg);
//   const app = buildApp(cfg, platform);
//   const t = await testToken({ sub: "alice", role: "user" }, SECRET);
//   await app.request("/api/posts", { headers: { Authorization: `Bearer ${t}` } });

import type { Kysely } from "kysely";
import { SignJWT } from "jose";
import { createStore, type Result, type Store } from "./engine/store.ts";
import { spec } from "./engine/validate.ts";
import { uniqueFields } from "./engine/unique.ts";
import type { Platform } from "./engine/platform.ts";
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

/** `id`, the declared fields, and the timestamp columns when the entity has them. */
async function createTable(db: Kysely<any>, name: string, entity: EntityDef): Promise<void> {
  let table = db.schema.createTable(name).addColumn("id", "text", (c) => c.primaryKey().notNull());
  const managed = entity.timestamps ? ["createdAt", "updatedAt"] : [];
  for (const [field, def] of Object.entries(entity.fields)) {
    if (field === "id" || managed.includes(field)) continue;
    const { type, required } = spec(def);
    table = table.addColumn(field, SQLITE_TYPE[type], (c) => (required ? c.notNull() : c));
  }
  for (const field of managed) table = table.addColumn(field, "text", (c) => c.notNull());
  await table.execute();
  for (const field of uniqueFields(entity)) {
    await db.schema.createIndex(`${name}_${field}_unique`).unique().on(name).column(field).execute();
  }
  // What the default list order reads.
  if (entity.timestamps) {
    await db.schema.createIndex(`${name}_createdAt_id`).on(name).columns(["createdAt", "id"]).execute();
  }
}

/** The SQLite adapter of the runtime we are on. The other one is never loaded. */
async function memoryPlatform<DB>(): Promise<Platform<DB>> {
  // Paths held in variables, so a type check of this file does not follow them
  // into `bun:sqlite` or better-sqlite3, which a project may have no types for.
  // The build rewrites the ".ts" to ".js" when the import runs.
  if (process.versions.bun) {
    const path: string = "./adapters/bun-sqlite.ts";
    const { bunSqlitePlatform } = await import(/* @vite-ignore */ path);
    return bunSqlitePlatform().platform as Platform<DB>;
  }
  const path: string = "./adapters/node-sqlite.ts";
  const { nodeSqlitePlatform } = await import(/* @vite-ignore */ path);
  return nodeSqlitePlatform().platform as Platform<DB>;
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
  const platform = await memoryPlatform<DbOf<C>>();
  for (const [name, entity] of Object.entries(config.entities)) {
    await createTable(platform.db as unknown as Kysely<any>, name, entity);
  }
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
