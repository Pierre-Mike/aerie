// Minimal field validation. Type checks + required.

import type { EntityDef } from "./types.ts";

export function validate(
  entity: EntityDef,
  body: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(entity.fields)) {
    const type = typeof def === "string" ? def : def.type;
    const required = typeof def === "string" ? true : (def.required ?? true);
    const value = body[name];

    if (value === undefined) {
      if (required) return { ok: false, error: `missing field: ${name}` };
      continue;
    }
    if (!checkType(type, value)) {
      return { ok: false, error: `field ${name} expected ${type}, got ${typeof value}` };
    }
    out[name] = value;
  }
  return { ok: true, value: out };
}

function checkType(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
    case "datetime":
      return typeof value === "string";
    case "int":
      return typeof value === "number" && Number.isInteger(value);
    case "bool":
      return typeof value === "boolean";
    default:
      return false;
  }
}
