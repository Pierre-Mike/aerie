// Bridge: derive aerie's `fields` map from a Drizzle table so the schema is
// defined once (in Drizzle) and aerie just reads its column metadata. The
// result is typed, so the entity's row types come from the table too.
//
// Example:
//   const orders = defineEntity("orders", { fields: fieldsFrom(ordersTable), policies });
//   type DB = DbOf<typeof cfg>;   // DB["orders"]["quantity"] is number

import { getTableColumns, is, SQL, type Column, type Table } from "drizzle-orm";
import type { FieldDef, FieldType } from "./types.ts";

/** Drizzle's `dataType` to the field type. Any number column is an "int". */
const DATA_TYPE = {
  string: "string",
  number: "int",
  boolean: "bool",
  date: "datetime",
} as const satisfies Record<string, FieldType>;

type DataTypes = typeof DATA_TYPE;

/** The part of a Drizzle column's type that `fieldsFrom` reads. */
type ColumnInfo = {
  dataType: string;
  notNull: boolean;
  hasDefault: boolean;
  hasRuntimeDefault: boolean;
  generated: unknown;
};

/**
 * True for a column with `.default(...)`, the one default `fieldsFrom` reads.
 * `$defaultFn` and generated columns have a default in Drizzle's types only.
 * So do `$onUpdate` and an integer primary key not named `id`, which the types
 * cannot tell from `.default(...)`: those two are required at run time.
 */
type HasDefault<C extends ColumnInfo> = C["hasDefault"] extends true
  ? C["hasRuntimeDefault"] extends true
    ? false
    : [C["generated"]] extends [undefined]
      ? true
      : false
  : false;

/**
 * The field of one column, as the code below builds it. `unique` is not in
 * Drizzle's types, so it is optional here.
 */
type FieldOf<C extends ColumnInfo, T extends FieldType = DataTypes[C["dataType"] & keyof DataTypes]> =
  C["notNull"] extends true
    ? HasDefault<C> extends true
      ? // An SQL default gives `required: false` and no `default`; the types cannot tell it from a value.
        { type: T; required: boolean; default: {}; unique?: true }
      : T | { type: T; unique: true }
    : { type: T; required: false; default?: unknown; unique?: true };

type ColumnsOf<T extends Table> = T["_"]["columns"];
type FieldKey<T extends Table> = Exclude<keyof ColumnsOf<T> & string, "id">;

/** The columns `fieldsFrom` throws for: json, bigint, blob and custom types. */
type Unsupported<T extends Table> = {
  [K in FieldKey<T>]: ColumnsOf<T>[K]["_"]["dataType"] extends keyof DataTypes ? never : K;
}[FieldKey<T>];

/** No constraint for a supported table; one the table cannot meet otherwise. */
type Supported<T extends Table> = string extends keyof ColumnsOf<T>
  ? unknown
  : [Unsupported<T>] extends [never]
    ? unknown
    : { "fieldsFrom: unsupported column type (json, bigint, blob or custom)": Unsupported<T> };

/** The `fields` of a table: every column but `id`. A table typed as plain `Table` gives untyped fields. */
type FieldsFrom<T extends Table> = string extends keyof ColumnsOf<T>
  ? Record<string, FieldDef>
  : { [K in FieldKey<T>]: FieldOf<ColumnsOf<T>[K]["_"]> };

export function fieldsFrom<T extends Table>(table: T & Supported<T>): FieldsFrom<T> {
  const out: Record<string, FieldDef> = {};
  for (const [name, col] of Object.entries(getTableColumns<Table>(table))) {
    if (name === "id") continue;
    const type = (DATA_TYPE as Record<string, FieldType | undefined>)[col.dataType];
    if (!type) {
      throw new Error(
        `fieldsFrom: unsupported Drizzle dataType "${col.dataType}" on column "${name}"`,
      );
    }
    const field = fieldFor(type, col);
    // `.unique()` on the column; an index declared on the table is not read.
    out[name] = !col.isUnique ? field : { ...(typeof field === "string" ? { type: field } : field), unique: true };
  }
  return out as FieldsFrom<T>;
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
