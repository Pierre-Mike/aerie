// Field validation for every write: types, required, defaults. Collects every
// bad field, not just the first.

import type { EntityDef, FieldDef, FieldType } from "./types.ts";
import { datetimeProblem, toUtc } from "./datetime.ts";

export type FieldProblem = { name: string; problem: string };

/** `message` describes the first bad field; `fields` lists them all. */
export type Validated =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string; fields: FieldProblem[] };

/** Columns the store fills on entities with `timestamps: true`; input for them is ignored. */
const TIMESTAMPS = ["createdAt", "updatedAt"];

/**
 * `create` applies defaults and requires every required field. `update` checks
 * only the fields present in the patch. Unknown fields are dropped.
 */
export function validate(
  entity: EntityDef,
  body: Record<string, unknown>,
  mode: "create" | "update" = "create",
): Validated {
  // Typed callers cannot get here; untyped ones (a hook, plain JavaScript) can.
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "expected an object of fields", fields: [] };
  }
  const value: Record<string, unknown> = {};
  const fields: FieldProblem[] = [];
  let message = "";
  for (const [name, def] of Object.entries(entity.fields)) {
    if (entity.timestamps && TIMESTAMPS.includes(name)) continue;
    const { type, required, fallback } = spec(def);
    let given = Object.hasOwn(body, name) ? body[name] : undefined;
    if (given === undefined && mode === "create") given = fallback;

    if (given === undefined) {
      if (!required || mode === "update") continue;
      fields.push({ name, problem: "missing" });
      message ||= `missing field: ${name}`;
      continue;
    }
    const problem = valueProblem(type, required, given);
    if (problem === null) {
      value[name] = canonical(type, given);
      continue;
    }
    fields.push({ name, problem });
    message ||= `field ${name} ${problem}`;
  }
  if (fields.length > 0) return { ok: false, message, fields };
  return { ok: true, value };
}

/** Why `value` cannot be stored in such a field, or `null` when it can. */
export function valueProblem(type: FieldType, required: boolean, value: unknown): string | null {
  // `null` clears an optional field.
  if (value === null && !required) return null;
  if (type === "datetime") return datetimeProblem(value);
  if (checkType(type, value)) return null;
  return `expected ${type}, got ${value === null ? "null" : typeof value}`;
}

/** A value that passed `valueProblem`, as it is kept: a datetime in its one stored form. */
export const canonical = (type: FieldType, value: unknown): unknown =>
  type === "datetime" && value !== null ? toUtc(value) : value;

/**
 * Put the datetimes of a row into their stored form. For what hooks hand back,
 * which `validate` never saw.
 */
export function canonicalDates(
  columns: ReadonlyMap<string, { type: FieldType; required: boolean }>,
  row: Record<string, unknown>,
): Validated {
  const value = { ...row };
  const fields: FieldProblem[] = [];
  for (const [name, { type, required }] of columns) {
    if (type !== "datetime" || value[name] === undefined) continue;
    const problem = valueProblem(type, required, value[name]);
    if (problem === null) value[name] = canonical(type, value[name]);
    else fields.push({ name, problem });
  }
  const first = fields[0];
  if (first) return { ok: false, message: `field ${first.name} ${first.problem}`, fields };
  return { ok: true, value };
}

export function spec(def: FieldDef): { type: FieldType; required: boolean; fallback: unknown; unique: boolean } {
  if (typeof def === "string") return { type: def, required: true, fallback: undefined, unique: false };
  return { type: def.type, required: def.required ?? true, fallback: def.default, unique: def.unique ?? false };
}

function checkType(type: FieldType, value: unknown): boolean {
  switch (type) {
    case "string":
    case "file": // a storage key
      return typeof value === "string";
    case "int":
      // Past this range a number loses precision, and SQLite stores it as a float.
      return typeof value === "number" && Number.isSafeInteger(value);
    case "bool":
      return typeof value === "boolean";
    default:
      return false;
  }
}
