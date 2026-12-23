// What `list` takes: the typed options, and the check that turns them into
// conditions the query builder can use.

import { stored, type ColumnSpec, type Columns } from "./columns.ts";
import { canonical, valueProblem, type FieldProblem } from "./validate.ts";
import type { Sent } from "./sent.ts";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

type Range = { gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown };

/**
 * A value means equality. Bools have no ranges. `null` finds unset optional
 * fields, and `{ null: false }` the set ones.
 */
export type Filter<V> =
  | Exclude<V, undefined>
  | ([NonNullable<V>] extends [boolean]
      ? { in?: readonly NonNullable<V>[]; null?: boolean }
      : { in?: readonly NonNullable<V>[]; null?: boolean } & { [K in keyof Range]?: NonNullable<V> });

type Column<R> = keyof R & string;

/** Conditions on several fields are all required (AND). */
export type Where<R> = { [K in Column<R>]?: Filter<Sent<R, K>> };

/** A field name, ascending, or `-name`, descending. `id` breaks ties. */
export type OrderBy<R> = Column<R> | `-${Column<R>}`;

export type ListQuery<R> = {
  where?: Where<R> | undefined;
  /** Default `"-createdAt"` on an entity with timestamps, `"id"` on one without. */
  orderBy?: OrderBy<R> | undefined;
  /** Default 50, at most 200. */
  limit?: number | undefined;
  /** `nextCursor` of the page before; `null` or nothing starts from the top. */
  cursor?: string | null | undefined;
};

/** `nextCursor` is `null` on the last page. */
export type Page<R> = { rows: R[]; nextCursor: string | null };

export type Op = "eq" | "in" | "null" | keyof Range;
/** Values are in stored form (bools are 1 or 0, datetimes UTC). */
export type Condition = { field: string; op: Op; value: unknown };
export type Sort = { field: string; desc: boolean };
/** The sort value and id of the last row already handed out. */
export type Position = { value: string | number | null; id: string };

export type ParsedList = {
  conditions: Condition[];
  sort: Sort;
  limit: number;
  after: Position | null;
};

export type Parsed =
  | { ok: true; value: ParsedList }
  | { ok: false; message: string; fields: FieldProblem[] };

type Report = (name: string, problem: string, message?: string) => void;

const OPS: readonly string[] = ["in", "null", "gt", "gte", "lt", "lte"];

/** Check the options of a `list` call, collecting every bad one. */
export function parseList(
  columns: Columns,
  query: ListQuery<Record<string, unknown>>,
  unordered: Sort,
): Parsed {
  const fields: FieldProblem[] = [];
  let message = "";
  const report: Report = (name, problem, text = `field ${name} ${problem}`) => {
    fields.push({ name, problem });
    message ||= text;
  };

  const conditions = parseWhere(columns, query.where, report);
  const sort = query.orderBy === undefined ? unordered : parseSort(columns, query.orderBy, report);
  const limit = parseLimit(query.limit, report);
  const after = sort ? parseCursor(query.cursor, sort, report) : null;

  if (fields.length > 0) return { ok: false, message, fields };
  return { ok: true, value: { conditions, sort: sort!, limit, after } };
}

function parseWhere(columns: Columns, where: unknown, report: Report): Condition[] {
  if (where === undefined) return [];
  if (!isPlainObject(where)) {
    report("where", "expected an object", "where must be an object");
    return [];
  }
  const conditions: Condition[] = [];
  for (const [field, filter] of Object.entries(where)) {
    if (filter === undefined) continue;
    const column = columns.get(field);
    if (!column) report(field, "unknown field", `unknown field: ${field}`);
    else if (!isPlainObject(filter)) addCondition(conditions, field, column, "eq", filter, report);
    else {
      for (const [op, value] of Object.entries(filter)) {
        if (value === undefined) continue;
        if (!OPS.includes(op)) report(field, `unknown operator '${op}'`);
        else addCondition(conditions, field, column, op as Op, value, report);
      }
    }
  }
  return conditions;
}

/** Check a filter value with the type rules writes use. */
function addCondition(
  into: Condition[],
  field: string,
  column: ColumnSpec,
  op: Op,
  value: unknown,
  report: Report,
): void {
  if (op === "null") {
    if (typeof value !== "boolean") return report(field, "expected true or false for 'null'");
    // Like `field: null`, looking for unset values is for optional fields.
    const problem = value ? valueProblem(column.type, column.required, null) : null;
    if (problem) return report(field, problem);
    into.push({ field, op, value });
    return;
  }
  if (column.type === "bool" && op !== "eq" && op !== "in") {
    return report(field, `has no '${op}' for bool`);
  }
  if (op === "in" && !Array.isArray(value)) return report(field, "expected a list for 'in'");
  // Only equality may look for null; a range or a list takes real values.
  const required = op === "eq" ? column.required : true;
  for (const item of op === "in" ? (value as unknown[]) : [value]) {
    const problem = valueProblem(column.type, required, item);
    if (problem) return report(field, problem);
  }
  const bind = (item: unknown) => stored(canonical(column.type, item));
  const bound = op === "in" ? (value as unknown[]).map(bind) : bind(value);
  into.push({ field, op, value: bound });
}

function parseSort(columns: Columns, orderBy: unknown, report: Report): Sort | null {
  if (typeof orderBy !== "string") {
    report("orderBy", "expected a field name", "orderBy must be a field name");
    return null;
  }
  const desc = orderBy.startsWith("-");
  const field = desc ? orderBy.slice(1) : orderBy;
  if (columns.has(field)) return { field, desc };
  report(field, "unknown field", `unknown field in orderBy: ${field}`);
  return null;
}

function parseLimit(limit: unknown, report: Report): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT) {
    return limit;
  }
  const problem = `expected a whole number from 1 to ${MAX_LIMIT}`;
  report("limit", problem, `limit: ${problem}`);
  return DEFAULT_LIMIT;
}

/** A cursor is base64url JSON: the sort it belongs to, then the last row's value and id. */
export function encodeCursor(sort: Sort, { value, id }: Position): string {
  const bytes = new TextEncoder().encode(JSON.stringify([sort.field, sort.desc, value, id]));
  const binary = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseCursor(cursor: unknown, sort: Sort, report: Report): Position | null {
  if (cursor === undefined || cursor === null) return null;
  try {
    const binary = atob((cursor as string).replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const [field, desc, value, id] = JSON.parse(new TextDecoder().decode(bytes));
    const valid = value === null || typeof value === "string" || typeof value === "number";
    if (field === sort.field && desc === sort.desc && valid && typeof id === "string") {
      return { value, id };
    }
  } catch {
    // Reported below, like a cursor that belongs to another sort.
  }
  report("cursor", "not a cursor for this list", "invalid cursor");
  return null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  // A `Date` is a value: read as an object of operators it would filter nothing.
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
