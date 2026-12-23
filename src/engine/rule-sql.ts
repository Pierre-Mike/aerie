// Compiles a row rule into a SQL where-clause with bound parameters.
//
// Compiled: `row.<field> <op> <value>` (either way round), and `&&` / `||` of
// those. `<value>` is anything that does not read the row: a literal, or
// `auth.<path>`. Parts that read no row at all become constant true or false.
//
// The clause must select exactly the rows the in-memory evaluator allows. SQL
// and JavaScript disagree about nulls, mixed types and string order, so any
// case that cannot be matched returns `null` and the caller filters in memory.

import { sql, type Expression, type ExpressionBuilder, type SqlBool } from "kysely";
import type jsep from "jsep";
import { evalNode, parse, type EvalScope } from "./expr.ts";
import { stored, type ColumnSpec, type Columns } from "./columns.ts";
import { toUtc } from "./datetime.ts";

export type SqlFilter = (eb: ExpressionBuilder<any, any>) => Expression<SqlBool>;

type SqlOp = "=" | "!=" | "<" | "<=" | ">" | ">=";

const OPS: Record<string, SqlOp> = {
  "==": "=",
  "===": "=",
  "!=": "!=",
  "!==": "!=",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
};

/** `value <op> row.f` is `row.f <mirrored op> value`. */
const MIRROR: Record<SqlOp, SqlOp> = {
  "=": "=",
  "!=": "!=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/** What the in-memory evaluator answers for `left <op> right`. */
function jsCompare(op: SqlOp, left: any, right: any): boolean {
  switch (op) {
    case "=": return left === right;
    case "!=": return left !== right;
    case "<": return left < right;
    case "<=": return left <= right;
    case ">": return left > right;
    case ">=": return left >= right;
  }
}

export const constant = (value: boolean): SqlFilter => () =>
  value ? sql<SqlBool>`1 = 1` : sql<SqlBool>`1 = 0`;

/** The where-clause for `rule` and this caller, or `null` if it cannot be compiled. */
export function compileRule(rule: string, scope: EvalScope, columns: Columns): SqlFilter | null {
  try {
    return compileNode(parse(rule), scope, columns);
  } catch {
    return null;
  }
}

function compileNode(node: jsep.Expression, scope: EvalScope, columns: Columns): SqlFilter | null {
  if (!readsRow(node)) return constant(Boolean(evalNode(node, scope)));
  if (node.type !== "BinaryExpression" && node.type !== "LogicalExpression") return null;
  const { operator, left, right } = node as jsep.BinaryExpression;

  if (operator === "&&" || operator === "||") {
    const l = compileNode(left, scope, columns);
    const r = compileNode(right, scope, columns);
    if (!l || !r) return null;
    return operator === "&&" ? (eb) => eb.and([l(eb), r(eb)]) : (eb) => eb.or([l(eb), r(eb)]);
  }

  const op = Object.hasOwn(OPS, operator) ? OPS[operator] : undefined;
  if (!op) return null;
  const leftField = rowField(left);
  const field = leftField ?? rowField(right);
  const other = leftField === null ? left : right;
  if (field === null || readsRow(other)) return null;
  const column = columns.get(field);
  if (!column) return null;
  return compare(field, column, leftField === null ? MIRROR[op] : op, evalNode(other, scope));
}

function compare(field: string, column: ColumnSpec, op: SqlOp, value: unknown): SqlFilter | null {
  const col = field as never;
  // A column is never `undefined`, and nothing orders against it.
  if (value === undefined) return constant(op === "!=");
  if (value === null) {
    if (op === "=") return (eb) => eb(col, "is", null);
    if (op === "!=") return (eb) => eb(col, "is not", null);
    return null;
  }
  if (!sameType(column, op, value)) return null;
  const match: SqlFilter = (eb) => eb(col, op, stored(value) as never);
  // SQL never matches a NULL column here; JavaScript sometimes does (`null != "a"`, `null < 1`).
  if (!jsCompare(op, null, value)) return match;
  return (eb) => eb.or([match(eb), eb(col, "is", null)]);
}

/** Whether SQLite compares this column with `value` as JavaScript would. */
function sameType(column: ColumnSpec, op: SqlOp, value: unknown): boolean {
  const equality = op === "=" || op === "!=";
  if (column.type === "bool") return equality && typeof value === "boolean";
  if (column.type === "int") return typeof value === "number" && Number.isFinite(value);
  // A lone surrogate cannot be bound as it is.
  if (typeof value !== "string" || /\p{Cs}/u.test(value)) return false;
  // SQLite orders text by code point, JavaScript by UTF-16 unit. The two agree
  // when one side stays below the surrogate range.
  return equality || !/[\uD800-\uFFFF]/.test(value);
}

/** `name` for the expression `row.name`, else `null`. */
function rowField(node: jsep.Expression): string | null {
  if (node.type !== "MemberExpression") return null;
  const { object, property, computed } = node as jsep.MemberExpression;
  if (computed || object.type !== "Identifier" || (object as jsep.Identifier).name !== "row") {
    return null;
  }
  return (property as jsep.Identifier).name;
}

/** Whether `row` appears anywhere under `node`. */
function readsRow(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(readsRow);
  if (typeof node !== "object" || node === null) return false;
  const { type, name } = node as { type?: unknown; name?: unknown };
  if (type === "Identifier") return name === "row";
  // A literal's value and a plain `.name` are not reads of `row`.
  if (type === "Literal") return false;
  if (type === "MemberExpression") {
    const { object, property, computed } = node as jsep.MemberExpression;
    return readsRow(object) || (Boolean(computed) && readsRow(property));
  }
  return Object.values(node).some(readsRow);
}

/**
 * A rule compares the stored text of a datetime, in SQL and in memory alike, so
 * a literal in any other form (an offset, no milliseconds, a date alone) would
 * compare wrongly without a sign. The first such literal of `rule`, with what to
 * write in its place, or `null`. A rule that does not parse is refused elsewhere.
 */
export function datetimeLiteralProblem(rule: string, columns: Columns): string | null {
  let found: string | null = null;
  const visit = (node: unknown): void => {
    if (found || typeof node !== "object" || node === null) return;
    if (Array.isArray(node)) return node.forEach(visit);
    const { left, right } = node as { left?: jsep.Expression; right?: jsep.Expression };
    if (left && right) {
      for (const [side, other] of [[left, right], [right, left]] as const) {
        const field = rowField(side);
        const value = other.type === "Literal" ? (other as jsep.Literal).value : undefined;
        if (field === null || columns.get(field)?.type !== "datetime" || typeof value !== "string") continue;
        if (toUtc(value) === value) continue;
        found = `compares the datetime '${field}' with '${value}', and a rule compares stored text: write `;
        found += toUtc(value) ? `'${toUtc(value)}'` : "it as UTC with milliseconds, such as '2024-05-01T10:30:00.000Z'";
      }
    }
    Object.values(node).forEach(visit);
  };
  try {
    visit(parse(rule));
  } catch {
    return null;
  }
  return found;
}
