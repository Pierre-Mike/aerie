// What the store reads and writes through: a database handle (`db`, or a
// transaction's), or the unit of work of a batch platform (unit.ts). Rows here
// are as stored: bools are 1 or 0.
//
// Example:
//   const session = kyselySession(db);
//   const row = await session.get("posts", id);

import type { Kysely } from "kysely";

export type Row = Record<string, unknown>;
export type DynDb = Kysely<Record<string, Row>>;

export type Session = {
  /** For `list`, `include` and hooks' `ctx.platform.db`. */
  db: DynDb;
  get: (table: string, id: unknown) => Promise<Row | undefined>;
  /** Whether a `belongsTo` target is there. */
  exists: (table: string, id: unknown) => Promise<boolean>;
  /**
   * `seen` is the row as a later read in the same unit should give it.
   * `last`: nothing runs between this write and the commit.
   */
  insert: (table: string, values: Row, seen: Row, last: boolean) => Promise<void>;
  /** The row after the update, or `undefined` when it is gone. */
  update: (table: string, id: string, values: Row, last: boolean) => Promise<Row | undefined>;
  delete: (table: string, id: string, last: boolean) => Promise<void>;
  /** Throws when a query on one of these tables would miss a write of this unit. */
  assertQueryable: (tables: string[]) => void;
};

/** A session that runs every statement as it comes. */
export function kyselySession(db: DynDb): Session {
  const byId = (table: string, id: unknown) =>
    db.selectFrom(table).where("id" as never, "=", id as never);
  const get = (table: string, id: unknown) => byId(table, id).selectAll().executeTakeFirst();
  return {
    db,
    get,
    async exists(table, id) {
      return Boolean(await byId(table, id).select("id" as never).executeTakeFirst());
    },
    async insert(table, values) {
      await db.insertInto(table).values(values as never).execute();
    },
    async update(table, id, values) {
      await db.updateTable(table).set(values as never).where("id" as never, "=", id as never).execute();
      return get(table, id);
    },
    async delete(table, id) {
      await db.deleteFrom(table).where("id" as never, "=", id as never).execute();
    },
    assertQueryable() {},
  };
}
