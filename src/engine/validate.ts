// Field validation for every write: types, required, defaults. Collects every
// bad field, not just the first.

import type { EntityDef, FieldDef, FieldType } from "./types.ts";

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
      value[name] = given;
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
  if ((value === null && !required) || checkType(type, value)) return null;
  return `expected ${describe(type)}, got ${value === null ? "null" : typeof value}`;
}

export function spec(def: FieldDef): { type: FieldType; required: boolean; fallback: unknown } {
  if (typeof def === "string") return { type: def, required: true, fallback: undefined };
  return { type: def.type, required: def.required ?? true, fallback: def.default };
}

const describe = (type: FieldType) => (type === "datetime" ? "datetime (ISO 8601)" : type);

function checkType(type: FieldType, value: unknown): boolean {
  switch (type) {
    case "string":
    case "file": // a storage key
      return typeof value === "string";
    case "datetime":
      return typeof value === "string" && isIsoDateTime(value);
    case "int":
      // Past this range a number loses precision, and SQLite stores it as a float.
      return typeof value === "number" && Number.isSafeInteger(value);
    case "bool":
      return typeof value === "boolean";
    default:
      return false;
  }
}

// A date, optionally followed by a time and a zone: 2024-05-01, 2024-05-01T10:30:00.000Z
const ISO_8601 =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

function isIsoDateTime(value: string): boolean {
  const match = ISO_8601.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // Reject days the month does not have; Date would roll them over.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
