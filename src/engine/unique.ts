// `unique: true` is only as good as the index in the table, and aerie does not
// make production tables. So the first write of an entity with such a field
// looks for the indexes, and throws if one is missing. What was found is
// remembered for the database, not for the store: a Worker makes a store per
// request.
//
// Example:
//   await assertUniqueIndexes(db, "users", ["email"]);

import { sql, type Kysely } from "kysely";
import type { EntityDef } from "./types.ts";
import { spec } from "./validate.ts";

/** The declared unique fields of an entity, leaving out the columns the store adds itself. */
export function uniqueFields(entity: EntityDef): string[] {
  const own = entity.timestamps ? ["id", "createdAt", "updatedAt"] : ["id"];
  return Object.entries(entity.fields)
    .filter(([name, def]) => spec(def).unique && !own.includes(name))
    .map(([name]) => name);
}

/**
 * What stands for the database behind a `db`, where an adapter makes a new
 * `db` for the same one: the D1 binding.
 */
export const databaseOf = new WeakMap<object, object>();

/** For each database, the `table.column` pairs already found to have an index. */
const indexed = new WeakMap<object, Set<string>>();

/**
 * Throw unless each field has a unique index of its own. A compound or partial
 * index does not count: it lets duplicates in.
 */
export async function assertUniqueIndexes(
  db: Kysely<any>,
  database: object,
  table: string,
  fields: string[],
): Promise<void> {
  const known = indexed.get(database) ?? new Set<string>();
  indexed.set(database, known);
  const unchecked = fields.filter((field) => !known.has(`${table}.${field}`));
  if (unchecked.length === 0) return;
  // Every column of every unique index over the whole table.
  const { rows } = await sql<{ name: string; col: string | null }>`
    select l.name as name, i.name as col from pragma_index_list(${table}) as l, pragma_index_info(l.name) as i
    where l."unique" = 1 and l.partial = 0`.execute(db);
  const width = new Map<string, number>();
  for (const { name } of rows) width.set(name, (width.get(name) ?? 0) + 1);
  // SQLite's column names ignore case.
  const alone = new Set(rows.filter((r) => width.get(r.name) === 1).map((r) => r.col?.toLowerCase()));
  for (const field of unchecked) {
    if (!alone.has(field.toLowerCase())) {
      throw new Error(
        `${table}.${field} is declared unique, but the table has no unique index on it, so nothing was written. ` +
          `Run: CREATE UNIQUE INDEX "${table}_${field}_unique" ON "${table}" ("${field}");`,
      );
    }
    known.add(`${table}.${field}`);
  }
}
