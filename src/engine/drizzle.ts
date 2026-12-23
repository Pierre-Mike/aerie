// Bridge: derive aerie's `fields` map from a Drizzle table so the schema is
// defined once (in Drizzle) and aerie just reads its column metadata. The
// result is typed, so the entity's row types come from the table too.
//
// Example:
//   const orders = defineEntity("orders", { fields: fieldsFrom(ordersTable), policies });
//   type DB = DbOf<typeof cfg>;   // DB["orders"]["quantity"] is number

import { getTableColumns, getTableName, is, SQL, type Column, type Table } from "drizzle-orm";
import type { FieldDef, FieldType } from "./types.ts";

/** Drizzle's `dataType` to the field type. Any number column is an "int". */
const DATA_TYPE = {
  string: "string",
  number: "int",
  boolean: "bool",
  date: "datetime",
} as const satisfies Record<string, FieldType>;

type DataTypes = typeof DATA_TYPE;

/**
 * `numeric()` in its text mode: SQLite hands back a number for what was
 * written as text, so no field type describes it.
 */
const NUMERIC_TEXT = "SQLiteNumeric";

/** The part of a Drizzle column's type that `fieldsFrom` reads. */
type ColumnInfo = {
  name: string;
  dataType: string;
  columnType: string;
  notNull: boolean;
  hasDefault: boolean;
  hasRuntimeDefault: boolean;
  isPrimaryKey: boolean;
  generated: unknown;
};

/**
 * True for a column with `.default(value)`, the one default `fieldsFrom` reads.
 * Drizzle also marks `$defaultFn` and an integer primary key as defaulted, and
 * neither is filled here, so both stay required. `$onUpdate` and an SQL default
 * on a `notNull` column look like `.default(value)` to the types: `fieldsFrom`
 * throws for those two, so no table that loads is typed wrongly.
 */
type HasDefault<C extends ColumnInfo> = C["hasDefault"] extends true
  ? C["hasRuntimeDefault"] extends true
    ? false
    : [C["isPrimaryKey"], C["dataType"]] extends [true, "number"]
      ? false
      : true
  : false;

/** The field type of a column: "string", "int", "bool" or "datetime". */
type TypeOf<C extends ColumnInfo> = C["dataType"] extends keyof DataTypes ? DataTypes[C["dataType"]] : never;

/**
 * The field of one column, as the code below builds it. `unique` is not in
 * Drizzle's types, so it is optional here.
 */
type FieldOf<C extends ColumnInfo> = C["notNull"] extends true
  ? HasDefault<C> extends true
    ? { type: TypeOf<C>; required: true; default: {}; unique?: true }
    : TypeOf<C> | { type: TypeOf<C>; unique: true }
  : { type: TypeOf<C>; required: false; default?: unknown; unique?: true };

type ColumnsOf<T extends Table> = T["_"]["columns"];
type Key<T extends Table> = keyof ColumnsOf<T> & string;

/** Every column but `id` and the generated ones, which the database fills and no caller sends. */
type FieldKey<T extends Table> = {
  [K in Key<T>]: K extends "id" ? never : [ColumnsOf<T>[K]["_"]["generated"]] extends [undefined] ? K : never;
}[Key<T>];

type Unsupported<K extends string> = `fieldsFrom: column '${K}' has an unsupported type (json, bigint, blob, numeric text or custom)`;

/** Why `fieldsFrom` throws for a column, or `never` for one it takes. Same order as the code below. */
type Refusal<K extends string, C extends ColumnInfo> = string extends C["name"]
  ? never
  : C["name"] extends K
    ? K extends "id"
      ? C["dataType"] extends "string"
        ? never
        : "fieldsFrom: 'id' must be a text column, aerie fills it with a UUID"
      : [C["generated"]] extends [undefined]
        ? C["dataType"] extends keyof DataTypes
          ? C["columnType"] extends typeof NUMERIC_TEXT
            ? Unsupported<K>
            : never
          : Unsupported<K>
        : never
    : `fieldsFrom: key '${K}' must be the column name, as in ${K}: text('${K}')`;

type Refusals<T extends Table> = { [K in Key<T>]: Refusal<K, ColumnsOf<T>[K]["_"]> }[Key<T>];

/** No constraint for a table `fieldsFrom` takes; else one it cannot meet, named after the reason. */
type Supported<T extends Table> = string extends keyof ColumnsOf<T>
  ? unknown
  : [Refusals<T>] extends [never]
    ? "id" extends Key<T>
      ? unknown
      : { "fieldsFrom: the table needs id: text('id').primaryKey()": never }
    : { [M in Refusals<T>]: never };

/** The `fields` of a table. A table typed as plain `Table` gives untyped fields. */
type FieldsFrom<T extends Table> = string extends keyof ColumnsOf<T>
  ? Record<string, FieldDef>
  : { [K in FieldKey<T>]: FieldOf<ColumnsOf<T>[K]["_"]> };

/**
 * Throws for a table the store could not serve as typed: see the messages
 * below. Most of them are compile errors too.
 */
export function fieldsFrom<T extends Table>(table: T & Supported<T>): FieldsFrom<T> {
  const out: Record<string, FieldDef> = {};
  const columns = getTableColumns<Table>(table);
  const tableName = getTableName(table);
  if (!Object.hasOwn(columns, "id")) {
    throw new Error(`fieldsFrom: table "${tableName}" needs id: text("id").primaryKey(), which aerie fills with a UUID`);
  }
  for (const [name, col] of Object.entries(columns)) {
    const refuse = (why: string): never => {
      throw new Error(`fieldsFrom: column "${name}" of table "${tableName}" ${why}`);
    };
    // The store names a column by its key.
    if (col.name !== name) refuse(`is "${col.name}" in the database: the key must be the column name, as in ${name}: text("${name}")`);
    if (name === "id") {
      if (col.dataType !== "string") refuse("must be a text column: aerie fills it with a UUID");
      continue;
    }
    // The database computes it, and refuses a write to it.
    if (col.generated) continue;
    const type = (DATA_TYPE as Record<string, FieldType | undefined>)[col.dataType];
    if (!type || col.columnType === NUMERIC_TEXT) {
      const dataType = type ? "numeric" : col.dataType;
      throw new Error(`fieldsFrom: unsupported Drizzle dataType "${dataType}" on column "${name}"`);
    }
    // Drizzle's types cannot tell these two from `.default(value)`, so they are refused, not mistyped.
    if (col.onUpdateFn) {
      refuse("has $onUpdate, which aerie does not run: use `timestamps: true` for updatedAt, or a beforeUpdate hook");
    }
    if (col.notNull && is(col.default, SQL)) {
      refuse(
        "is notNull with an SQL default, which aerie can neither fill nor return from create: " +
          "use .default(value), `timestamps: true` for createdAt and updatedAt, or a beforeCreate hook",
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
  // An SQL default on a nullable column is filled in by the database, so callers may leave it out.
  if (is(col.default, SQL)) return { type, required: false };
  // `$defaultFn` runs only in Drizzle's own inserts, so it is not carried over.
  if (col.default === undefined) return col.notNull ? type : { type, required: false };
  const value = col.default instanceof Date ? col.default.toISOString() : col.default;
  return { type, required: col.notNull, default: value };
}
