// Reads the list options from a query string:
//
//   ?where[title]=hi            equality
//   ?where[price][gt]=10        gt, gte, lt, lte
//   ?where[id][in]=a&where[id][in]=b
//   ?where[id][none]=true       an empty `in` list: matches nothing. Only
//                               `true`, and not beside `in`; else it is invalid
//   ?where[note][null]=true     the field is not set
//   ?where[note][null]=false    the field is set
//   ?orderBy=-createdAt&limit=20&cursor=...
//
// Strings are converted by field type. Nothing is rejected here: whatever makes
// no sense is passed on, so the store can check the caller first and then name it.

import type { EntityDef, FieldType } from "./types.ts";
import type { ListQuery } from "./list-options.ts";
import { columnsOf } from "./columns.ts";

type Row = Record<string, unknown>;

const WHERE = /^where\[([^[\]]+)\](?:\[([^[\]]+)\](?:\[\])?)?$/;

export function parseListQuery(params: URLSearchParams, entity: EntityDef): ListQuery<Row> {
  const orderBy = params.get("orderBy");
  const limit = params.get("limit");
  const cursor = params.get("cursor");
  return {
    where: parseWhere(params, entity) as ListQuery<Row>["where"],
    ...(orderBy !== null && { orderBy }),
    ...(limit !== null && { limit: /^\d+$/.test(limit) ? Number(limit) : NaN }),
    ...(cursor !== null && { cursor }),
  };
}

function parseWhere(params: URLSearchParams, entity: EntityDef): Row {
  // field -> operator ("" for equality) -> the strings sent
  const sent = new Map<string, Map<string, string[]>>();
  for (const [key, value] of params) {
    if (key !== "where" && !key.startsWith("where[")) continue;
    const [, field = key, op = ""] = WHERE.exec(key) ?? [];
    const ops = sent.get(field) ?? new Map<string, string[]>();
    sent.set(field, ops.set(op, [...(ops.get(op) ?? []), value]));
  }
  const columns = columnsOf(entity);
  return Object.fromEntries(
    [...sent].map(([field, ops]) => [field, filterFor(ops, columns.get(field)?.type)]),
  );
}

function filterFor(ops: Map<string, string[]>, type: FieldType | undefined): unknown {
  const plain = ops.get("");
  // Equality stands alone. A repeat or a mix becomes a list, which the store
  // rejects as the wrong type.
  if (plain) {
    if (ops.size === 1 && plain.length === 1) return coerce(type, plain[0]!);
    return [...ops.values()].flat();
  }
  const filter = [...ops].map(([op, values]) => {
    // Anything else is passed on as `none`, which the store names as unknown.
    if (op === "none" && values.join() === "true" && !ops.has("in")) return ["in", []];
    // `null` is about the field, not a value of it, so its flag is read as a bool.
    const converted = values.map((v) => coerce(op === "null" ? "bool" : type, v));
    if (op === "in") return ["in", converted];
    return [op, converted.length === 1 ? converted[0] : converted];
  });
  return Object.fromEntries(filter);
}

function coerce(type: FieldType | undefined, value: string): unknown {
  if (type === "int" && /^-?\d+$/.test(value)) return Number(value);
  if (type === "bool" && (value === "true" || value === "false")) return value === "true";
  return value;
}
