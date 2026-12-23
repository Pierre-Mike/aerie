// Bridge: derive aerie's `fields` map from a Drizzle table so the schema is
// defined once (in Drizzle) and aerie just reads its column metadata.

import { getTableColumns, is, SQL, type Column, type Table } from "drizzle-orm";
import type { FieldDef, FieldType } from "./types.ts";

const DATA_TYPE: Record<string, FieldType> = {
  string: "string",
  number: "int",
  boolean: "bool",
  date: "datetime",
};

export function fieldsFrom(table: Table): Record<string, FieldDef> {
  const out: Record<string, FieldDef> = {};
  for (const [name, col] of Object.entries(getTableColumns(table))) {
    if (name === "id") continue;
    const type = DATA_TYPE[col.dataType];
    if (!type) {
      throw new Error(
        `fieldsFrom: unsupported Drizzle dataType "${col.dataType}" on column "${name}"`,
      );
    }
    const field = fieldFor(type, col);
    // `.unique()` on the column; an index declared on the table is not read.
    out[name] = !col.isUnique ? field : { ...(typeof field === "string" ? { type: field } : field), unique: true };
  }
  return out;
}

/** Carry `notNull` and defaults across. A plain type string means required. */
function fieldFor(type: FieldType, col: Column): FieldDef {
  // An SQL default is filled in by the database, so callers may leave it out.
  if (is(col.default, SQL)) return { type, required: false };
  // `$defaultFn` runs only in Drizzle's own inserts, so it is not carried over.
  if (col.default === undefined) return col.notNull ? type : { type, required: false };
  const value = col.default instanceof Date ? col.default.toISOString() : col.default;
  return { type, required: col.notNull, default: value };
}
