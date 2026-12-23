// The list query: filters, sort, keyset paging, and the loop that fills a page.

import { sql, type Expression, type ExpressionBuilder, type Kysely, type SqlBool } from "kysely";
import { encodeCursor, type Condition, type Page, type ParsedList, type Position, type Sort } from "./list-options.ts";
import type { SqlFilter } from "./rule-sql.ts";

type Row = Record<string, unknown>;
type DynDb = Kysely<Record<string, Row>>;
type Eb = ExpressionBuilder<any, any>;

/**
 * Rows read at a time when a rule has to be checked in memory. Each batch that
 * does not fill the page doubles the next one, up to SCAN_MAX, so a rule that
 * allows few rows costs a handful of queries, not one per hundred rows.
 */
export const SCAN_BATCH = 100;
export const SCAN_MAX = 10_000;

/**
 * `column in (...)` with the whole list bound as one JSON parameter, so a long
 * list stays one query. D1 allows only 100 bound parameters.
 */
export const inList = (column: string, values: readonly unknown[]): Expression<SqlBool> =>
  sql<SqlBool>`${sql.ref(column)} in (select value from json_each(${JSON.stringify(values)}))`;

const RANGE = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

function condition(eb: Eb, { field, op, value }: Condition): Expression<SqlBool> {
  const col = field as never;
  if (op === "in") return inList(field, value as unknown[]);
  if (op === "null") return eb(col, value ? "is" : "is not", null);
  if (op === "eq") return eb(col, value === null ? "is" : "=", value as never);
  return eb(col, RANGE[op], value as never);
}

/** Rows that sort after `after`. SQLite puts NULLs first ascending, last descending. */
function following(eb: Eb, { field, desc }: Sort, after: Position): Expression<SqlBool> {
  const col = field as never;
  const beyond = desc ? "<" : ">";
  const laterId = eb("id" as never, beyond, after.id as never);
  if (field === "id") return laterId;
  if (after.value === null) {
    const laterNull = eb.and([eb(col, "is", null), laterId]);
    return desc ? laterNull : eb.or([laterNull, eb(col, "is not", null)]);
  }
  const later = [
    eb(col, beyond, after.value as never),
    eb.and([eb(col, "=", after.value as never), laterId]),
  ];
  return eb.or(desc ? [...later, eb(col, "is", null)] : later);
}

export type ListPlan = Pick<ParsedList, "conditions" | "sort" | "after"> & {
  /** The compiled row rule, if there is one. */
  rule: SqlFilter | null;
  take: number;
};

export function listQuery(db: DynDb, table: string, plan: ListPlan) {
  const { rule, conditions, sort, after, take } = plan;
  let query = db.selectFrom(table).selectAll();
  if (rule) query = query.where((eb) => rule(eb));
  for (const each of conditions) query = query.where((eb) => condition(eb, each));
  if (after) query = query.where((eb) => following(eb, sort, after));
  const direction = sort.desc ? "desc" : "asc";
  query = query.orderBy(sort.field as never, direction);
  if (sort.field !== "id") query = query.orderBy("id" as never, direction);
  return query.limit(take);
}

export type PageSource = {
  db: DynDb;
  table: string;
  /** The row rule as SQL, or `null` when there is none or it did not compile. */
  rule: SqlFilter | null;
  /** The in-memory check. Run on every row, so SQL can never widen a rule. */
  allowed: (row: Row) => boolean;
  /** True when SQL alone does not apply the rule. */
  scans: boolean;
  decode: (row: Row) => Row;
};

/** Read until the page is full and one more allowed row is known, or the table ends. */
export async function fetchPage(source: PageSource, list: ParsedList): Promise<Page<Row>> {
  const { db, table, rule, allowed, scans, decode } = source;
  const { sort, limit } = list;
  let take = scans ? Math.max(limit + 1, SCAN_BATCH) : limit + 1;
  const found: { row: Row; position: Position }[] = [];
  let after = list.after;

  while (found.length <= limit) {
    const batch = await listQuery(db, table, { ...list, rule, after, take }).execute();
    for (const raw of batch) {
      // The position holds stored values, as the next query compares them.
      after = { value: raw[sort.field] as Position["value"], id: raw["id"] as string };
      const row = decode(raw);
      if (allowed(row)) found.push({ row, position: after });
      if (found.length > limit) break;
    }
    if (batch.length < take) break;
    if (scans) take = Math.min(take * 2, SCAN_MAX);
  }

  const page = found.slice(0, limit);
  const more = found.length > limit;
  return {
    rows: page.map((f) => f.row),
    nextCursor: more ? encodeCursor(sort, page[limit - 1]!.position) : null,
  };
}
