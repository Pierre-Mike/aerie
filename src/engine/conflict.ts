// Tells unique-constraint and NOT NULL failures apart from other driver errors.
// All three SQLite drivers (better-sqlite3, bun:sqlite, D1) carry SQLite's own
// text; the first two also set an error code.

import type { FieldProblem } from "./validate.ts";

const UNIQUE_TEXT = /UNIQUE constraint failed: ([^:]+)/;
const UNIQUE_CODES = ["SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY"];

export type Conflict = { message: string; fields: FieldProblem[] };

/** The conflict a failed write stands for, or `null` for any other error. */
export function uniqueConflict(error: unknown): Conflict | null {
  if (!(error instanceof Error)) return null;
  const columns = UNIQUE_TEXT.exec(error.message)?.[1];
  const code = (error as { code?: unknown }).code;
  if (columns === undefined && !UNIQUE_CODES.includes(code as string)) return null;

  // "users.email" or "t.a, t.b". An index on an expression names no column.
  const names =
    !columns || columns.startsWith("index ")
      ? []
      : columns.split(",").map((c) => c.trim().split(".").pop()!);
  return {
    message: names.length ? `already taken: ${names.join(", ")}` : "unique value already taken",
    fields: names.map((name) => ({ name, problem: "already taken" })),
  };
}

const NOT_NULL_TEXT = /NOT NULL constraint failed: ([^:]+)/;

/**
 * The column a failed write left null, or `null` for any other error. Reached
 * when the config lets a value through that the table does not: a `null` for a
 * `required: false` field whose column is NOT NULL, or a hook dropping a value.
 */
export function notNullFailure(error: unknown): Conflict | null {
  if (!(error instanceof Error)) return null;
  const column = NOT_NULL_TEXT.exec(error.message)?.[1];
  if (column === undefined) return null;
  const name = column.trim().split(".").pop()!;
  return { message: `field ${name} must not be null`, fields: [{ name, problem: "must not be null" }] };
}

/** The table a unique or NOT NULL message names ("users.email"), or `null`. */
export function failedTable(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const column = UNIQUE_TEXT.exec(error.message)?.[1] ?? NOT_NULL_TEXT.exec(error.message)?.[1];
  const [table, rest] = (column ?? "").split(",")[0]!.trim().split(".");
  return table && rest ? table : null;
}
