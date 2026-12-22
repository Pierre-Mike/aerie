// Tells a unique-constraint failure apart from other driver errors. All three
// SQLite drivers (better-sqlite3, bun:sqlite, D1) carry SQLite's own text;
// the first two also set an error code.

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
