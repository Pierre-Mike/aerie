// `include`: related rows, one query per relation, under the target's read policy.

import type { Kysely } from "kysely";
import type { RelationDef } from "./types.ts";
import { rowAllowed, type Decision } from "./policy.ts";
import { inList } from "./list.ts";

type Row = Record<string, unknown>;

export type IncludeSource = {
  db: Kysely<Record<string, Row>>;
  relations: Record<string, RelationDef>;
  /** The caller's read decision on a target table. */
  decideRead: (target: string) => Decision;
  decode: (table: string, row: Row) => Row;
};

const isSet = (value: unknown) => value !== undefined && value !== null;

export async function expandIncludes(
  source: IncludeSource,
  rows: Row[],
  includes: string[],
): Promise<Row[]> {
  if (includes.length === 0 || rows.length === 0) return rows;
  const results = rows.map((row) => ({ ...row }));
  for (const name of new Set(includes)) {
    if (!Object.hasOwn(source.relations, name)) continue;
    const rel = source.relations[name]!;
    const belongsTo = rel.kind === "belongsTo";
    const keys = rows.map((row) => row[belongsTo ? rel.fk : "id"]);
    const related = await readRelated(source, rel.target, belongsTo ? "id" : rel.fk, keys);
    const groups = groupBy(related, belongsTo ? "id" : rel.fk);
    results.forEach((result, i) => {
      const matches = (isSet(keys[i]) && groups.get(String(keys[i]))) || [];
      // Copied, so rows that share a relation do not share an object.
      const copies = matches.map((match) => ({ ...match }));
      result[name] = belongsTo ? (copies[0] ?? null) : copies;
    });
  }
  return results;
}

/** The rows of `target` the caller may read whose `column` is one of `keys`. */
async function readRelated(
  { db, decideRead, decode }: IncludeSource,
  target: string,
  column: string,
  keys: unknown[],
): Promise<Row[]> {
  const decision = decideRead(target);
  const wanted = [...new Set(keys.filter(isSet))];
  if (decision.effect === "deny" || wanted.length === 0) return [];
  const found = await db
    .selectFrom(target)
    .selectAll()
    .where(() => inList(column, wanted))
    .execute();
  return found.map((row) => decode(target, row)).filter((row) => rowAllowed(decision, row));
}

function groupBy(rows: Row[], column: string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = String(row[column]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}
