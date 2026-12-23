// `include`: related rows under the target's read policy, with one query per
// relation however many rows there are. A `hasMany` list is the first page of
// `list` on the target: at most 200 rows a parent, in its default order, and
// `<name>NextCursor` to read on with when there are more.

import { sql, type Kysely } from "kysely";
import type { RelationDef } from "./types.ts";
import { rowAllowed, type Decision } from "./policy.ts";
import { inList, listQuery, SCAN_BATCH, SCAN_MAX } from "./list.ts";
import { encodeCursor, MAX_LIMIT, type Page, type Position, type Sort } from "./list-options.ts";
import type { SqlFilter } from "./rule-sql.ts";

type Row = Record<string, unknown>;

export type IncludeSource = {
  db: Kysely<Record<string, Row>>;
  relations: Record<string, RelationDef>;
  /** The caller's read decision on a target table. */
  decideRead: (target: string) => Decision;
  decode: (table: string, row: Row) => Row;
  /** The default order of a target, and its read rule as SQL where it compiles. */
  planOf: (target: string) => { sort: Sort; rule: SqlFilter | null };
};

/** What `hasMany` adds beside the list itself. */
export const cursorKey = (relation: string) => `${relation}NextCursor`;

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
    if (rel.kind === "hasMany") {
      const pages = await readChildren(source, rel.target, rel.fk, rows.map((row) => String(row["id"])));
      for (const result of results) {
        const page = pages.get(String(result["id"]));
        result[name] = page?.rows ?? [];
        result[cursorKey(name)] = page?.nextCursor ?? null;
      }
      continue;
    }
    const keys = rows.map((row) => row[rel.fk]);
    const targets = await readTargets(source, rel.target, keys);
    results.forEach((result, i) => {
      const match = isSet(keys[i]) ? targets.get(String(keys[i])) : undefined;
      // Copied, so rows that share a relation do not share an object.
      result[name] = match ? { ...match } : null;
    });
  }
  return results;
}

/** The rows of `target` the caller may read whose id is one of `keys`, by id. */
async function readTargets(
  { db, decideRead, decode }: IncludeSource,
  target: string,
  keys: unknown[],
): Promise<Map<string, Row>> {
  const decision = decideRead(target);
  const wanted = [...new Set(keys.filter(isSet))];
  if (decision.effect === "deny" || wanted.length === 0) return new Map();
  const found = await db
    .selectFrom(target)
    .selectAll()
    .where(() => inList("id", wanted))
    .execute();
  const rows = found.map((row) => decode(target, row)).filter((row) => rowAllowed(decision, row));
  return new Map(rows.map((row) => [String(row["id"]), row]));
}

/** Names for the parent ids and the target in the query below. Not tables. */
const PARENT = "aerie_parent";
const CHILD = "aerie_child";

/** For each parent, the first page of the rows of `target` the caller may read. */
async function readChildren(
  { db, decideRead, decode, planOf }: IncludeSource,
  target: string,
  fk: string,
  parents: string[],
): Promise<Map<string, Page<Row>>> {
  const decision = decideRead(target);
  if (decision.effect === "deny") return new Map();
  const { sort, rule } = planOf(target);
  // One row past the page is kept, to know whether there are more.
  const found = new Map<string, { row: Row; position: Position }[]>();
  const add = (raw: Row, position: Position) => {
    const row = decode(target, raw);
    // Run on every row, so SQL can never widen a rule.
    if (!rowAllowed(decision, row)) return;
    const parent = String(raw[fk]);
    const group = found.get(parent);
    if (!group) found.set(parent, [{ row, position }]);
    else if (group.length <= MAX_LIMIT) group.push({ row, position });
  };
  const positionOf = (raw: Row): Position => ({ value: raw[sort.field] as Position["value"], id: raw["id"] as string });

  if (decision.effect === "allow" || rule) {
    // SQL applies the whole rule, so one query takes each parent's first rows:
    // for every parent id, the ids of its first rows, then those rows. With an
    // index on (fk, sort field, id) it reads that many rows a parent and no more.
    const direction = sort.desc ? "desc" : "asc";
    const columns = sort.field === "id" ? ["id"] : [sort.field, "id"];
    const rows: Row[] = await db
      .selectFrom(sql<{ value: string }>`json_each(${JSON.stringify(parents)})`.as(PARENT))
      .innerJoin(`${target} as ${CHILD}`, (join) =>
        join.on(`${CHILD}.id` as never, "in", (eb: any) => {
          // Unqualified names in here are the target's: the nearest table wins.
          let first = eb.selectFrom(target).select("id").whereRef(fk, "=", `${PARENT}.value`);
          if (rule) first = first.where((inner: any) => rule(inner));
          for (const column of columns) first = first.orderBy(column, direction);
          return first.limit(MAX_LIMIT + 1);
        }),
      )
      .selectAll(CHILD as never)
      .$call((query) => columns.reduce((q, column) => q.orderBy(`${CHILD}.${column}` as never, direction), query))
      .execute();
    for (const raw of rows) add(raw, positionOf(raw));
  } else {
    // A rule checked here: read on, as `list` does, for the parents not yet full.
    let pending = parents;
    let after: Position | null = null;
    let take = Math.max(MAX_LIMIT + 1, SCAN_BATCH);
    while (pending.length > 0) {
      const conditions = [{ field: fk, op: "in" as const, value: pending }];
      const batch: Row[] = await listQuery(db, target, { rule: null, conditions, sort, after, take }).execute();
      for (const raw of batch) add(raw, (after = positionOf(raw)));
      if (batch.length < take) break;
      pending = pending.filter((parent) => (found.get(parent)?.length ?? 0) <= MAX_LIMIT);
      take = Math.min(take * 2, SCAN_MAX);
    }
  }

  return new Map(
    [...found].map(([parent, all]) => {
      const page = all.slice(0, MAX_LIMIT);
      const nextCursor = all.length > MAX_LIMIT ? encodeCursor(sort, page[MAX_LIMIT - 1]!.position) : null;
      return [parent, { rows: page.map((each) => each.row), nextCursor }];
    }),
  );
}
