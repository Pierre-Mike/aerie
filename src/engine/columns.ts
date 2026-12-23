// The columns a list may filter and sort on, with the type of each.

import type { EntityDef, FieldType } from "./types.ts";
import { spec } from "./validate.ts";

export type ColumnSpec = { type: FieldType; required: boolean };
export type Columns = ReadonlyMap<string, ColumnSpec>;

/** Every declared field, `id`, and the timestamps the store manages. */
export function columnsOf(entity: EntityDef): Columns {
  const columns = new Map<string, ColumnSpec>();
  for (const [name, def] of Object.entries(entity.fields)) columns.set(name, spec(def));
  columns.set("id", { type: "string", required: true });
  if (entity.timestamps) {
    columns.set("createdAt", { type: "datetime", required: true });
    columns.set("updatedAt", { type: "datetime", required: true });
  }
  return columns;
}

/** The order of a list that names none: newest first where rows are dated, else by id. */
export const defaultSort = (entity: EntityDef): { field: string; desc: boolean } =>
  entity.timestamps ? { field: "createdAt", desc: true } : { field: "id", desc: false };

/** A value as it is stored: SQLite has no boolean, so bools are 1 or 0. */
export const stored = (value: unknown): unknown =>
  typeof value === "boolean" ? Number(value) : value;
