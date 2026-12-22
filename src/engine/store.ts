// In-process store. The engine's core: policies, validation, relation checks,
// hooks and queries, as plain functions. No requests, status codes or URLs in
// here — HTTP is one adapter on top (see crud.ts).
//
// Example:
//   import type { DB } from "./config.ts";
//   const store = createStore<DB>(cfg, platform);
//   const res = await store.posts.create({ title: "hi", body: "x", authorId: "alice" }, { auth });
//   if (res.ok) res.value.id;   // typed row
//   else res.error.kind;        // "denied" | "forbidden" | "not-found" | ...

import type { Kysely } from "kysely";
import type { Auth, Cfg, EntityDef, HookCtx, InputOf, Policy } from "./types.ts";
import type { Platform } from "./platform.ts";
import { evaluate, rowAllowed, type Decision } from "./policy.ts";
import { validate, type FieldProblem } from "./validate.ts";
import { notNullFailure, uniqueConflict } from "./conflict.ts";
import { columnsOf } from "./columns.ts";
import { parseList, type ListQuery, type Page } from "./list-options.ts";
import { fetchPage } from "./list.ts";
import { compileRule, type SqlFilter } from "./rule-sql.ts";
import { expandIncludes } from "./include.ts";

export type { Filter, ListQuery, OrderBy, Page, Where } from "./list-options.ts";

/**
 * Who is calling. An `Auth` or `null` (anonymous) is checked against the
 * entity's policies, exactly as the routes do. `"system"` skips policy checks,
 * for trusted in-process code that enforces its own rules.
 */
export type StoreAuth = Auth | null | "system";

export type StoreOpts = { auth: StoreAuth };
export type StoreReadOpts = StoreOpts & { include?: string[] };
export type StoreListOpts<R> = StoreReadOpts & ListQuery<R>;

export type StoreErrorKind =
  | "denied" // the policy rejects this caller outright
  | "forbidden" // a row rule rejects this caller for this row
  | "not-found"
  | "invalid" // field validation failed
  | "relation-not-found" // a belongsTo FK points at nothing
  | "conflict"; // a unique constraint rejects the write

/** `fields` names each bad field; set on "invalid" and "conflict". */
export type StoreError = { kind: StoreErrorKind; message: string; fields?: FieldProblem[] };

export type Result<T, E = StoreError> = { ok: true; value: T } | { ok: false; error: E };

/**
 * Input given as a value, or as a function the store calls only once the
 * caller has passed the policy (and row) checks. Lets an adapter put off
 * reading a request body until it is needed. If the function throws, the
 * error passes through to the caller.
 */
export type Lazy<T> = T | (() => T | Promise<T>);

const resolve = <T>(input: Lazy<T>): T | Promise<T> =>
  typeof input === "function" ? (input as () => T | Promise<T>)() : input;

export type EntityStore<R extends Record<string, unknown>> = {
  create: (data: Lazy<InputOf<R>>, opts: StoreOpts) => Promise<Result<R>>;
  get: (id: string, opts: StoreReadOpts) => Promise<Result<R>>;
  /** One page of the rows the caller may read, and the cursor for the next. */
  list: (opts: StoreListOpts<R>) => Promise<Result<Page<R>>>;
  update: (id: string, patch: Lazy<Partial<InputOf<R>>>, opts: StoreOpts) => Promise<Result<R>>;
  delete: (id: string, opts: StoreOpts) => Promise<Result<void>>;
};

type EntityStores<DB> = {
  [K in keyof DB & string]: DB[K] extends Record<string, unknown> ? EntityStore<DB[K]> : never;
};

export type Store<DB> = EntityStores<DB> & {
  /** A store holding the named entities and nothing else. */
  only<K extends keyof DB & string>(...names: K[]): Store<Pick<DB, K>>;
};

type Row = Record<string, unknown>;
/**
 * Erased form, for hooks and route handlers that don't know `DB`. Entries are
 * `any` so that `ctx.store as Store<DB>` stays a plain cast next to `only`.
 */
export interface AnyStore {
  [name: string]: any;
  only(...names: string[]): AnyStore;
}
type DynDb = Kysely<Record<string, Row>>;

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (kind: StoreErrorKind, message: string, fields?: FieldProblem[]): Result<never> => ({
  ok: false,
  error: { kind, message, ...(fields && { fields }) },
});
const NOT_FOUND = err("not-found", "not found");
const FORBIDDEN = err("forbidden", "forbidden");

export function createStore<DB>(cfg: Cfg, platform: Platform<DB>): Store<DB> {
  // The store treats every table as a Record<string, unknown>; field
  // validation handles shape. Callers keep strict types through `Store<DB>`.
  const db = platform.db as unknown as DynDb;
  const stores: Record<string, EntityStore<Row>> = {};
  const store = withOnly(stores);
  const codecs = new Map(Object.entries(cfg.entities).map(([name, e]) => [name, boolCodec(e)]));
  for (const [name, entity] of Object.entries(cfg.entities)) {
    if (name === "only") throw new Error("'only' is a store method and cannot name an entity");
    stores[name] = entityStore(name, entity, cfg.entities, db, store, codecs);
  }
  // Checked here as well as in `defineConfig`, so the single-object config
  // fails at startup too, not later inside a hook.
  for (const [name, entity] of Object.entries(cfg.entities)) {
    for (const used of entity.uses ?? []) {
      if (Object.hasOwn(stores, used.name)) continue;
      throw new Error(`entity '${name}' uses '${used.name}', which is not an entity in this config`);
    }
  }
  return store as unknown as Store<DB>;
}

/** Add `only` to a set of entity stores; non-enumerable so walks see entities alone. */
function withOnly(stores: Record<string, EntityStore<Row>>): AnyStore {
  const only = (...names: string[]): AnyStore => {
    const picked: Record<string, EntityStore<Row>> = {};
    for (const name of names) {
      if (!Object.hasOwn(stores, name)) throw new Error(`no entity '${name}' in this store`);
      picked[name] = stores[name]!;
    }
    return withOnly(picked);
  };
  return Object.defineProperty(stores, "only", { value: only }) as unknown as AnyStore;
}

type Codec = { encode: (row: Row) => Row; decode: (row: Row) => Row };

/**
 * SQLite has no boolean type, and not every driver binds `true` and `false`.
 * `bool` fields are written as 1 or 0 and read back as `true` or `false`.
 */
function boolCodec(entity: EntityDef): Codec {
  const names = Object.entries(entity.fields)
    .filter(([, def]) => (typeof def === "string" ? def : def.type) === "bool")
    .map(([name]) => name);
  const map = (row: Row, convert: (value: unknown) => unknown): Row => {
    if (names.length === 0) return row;
    const out = { ...row };
    for (const name of names) if (Object.hasOwn(out, name)) out[name] = convert(out[name]);
    return out;
  };
  return {
    encode: (row) => map(row, (v) => (typeof v === "boolean" ? Number(v) : v)),
    decode: (row) => map(row, (v) => (v === 1 ? true : v === 0 ? false : v)),
  };
}

function entityStore(
  name: string,
  entity: EntityDef,
  entities: Cfg["entities"],
  db: DynDb,
  store: AnyStore,
  codecs: Map<string, Codec>,
): EntityStore<Row> {
  const relations = entity.relations ?? {};
  const hooks = entity.hooks ?? {};
  const { encode } = codecs.get(name)!;
  // Rows of a table that is not an entity come back as the driver gives them.
  const decode = (table: string, row: Row): Row => codecs.get(table)?.decode(row) ?? row;

  const decide = (policy: Policy, auth: StoreAuth): Decision =>
    auth === "system" ? { effect: "allow" } : evaluate(policy, auth);

  // A target that is not an entity has no direct read, so only "system" sees it.
  const decideRead = (target: string, auth: StoreAuth): Decision => {
    const policy = entities[target]?.policies.read;
    if (policy) return decide(policy, auth);
    return auth === "system" ? { effect: "allow" } : { effect: "deny", reason: "not an entity" };
  };

  // Hooks see system calls as anonymous plus a flag, so `ctx.auth?.userId` keeps working.
  const hookCtx = (auth: StoreAuth): HookCtx => ({
    auth: auth === "system" ? null : auth,
    system: auth === "system",
    platform: { db },
    // Picked per call: entities named in `uses` may be built after this one.
    store: entity.uses ? store.only(name, ...entity.uses.map((u) => u.name)) : store,
  });

  const byId = async (table: string, id: unknown): Promise<Row | undefined> => {
    const row = await db
      .selectFrom(table)
      .selectAll()
      .where("id" as never, "=", id as never)
      .executeTakeFirst();
    return row && decode(table, row);
  };

  async function validateBelongsTo(row: Row): Promise<string | null> {
    for (const rel of Object.values(relations)) {
      if (rel.kind !== "belongsTo") continue;
      const fkValue = row[rel.fk];
      if (fkValue === undefined || fkValue === null) continue;
      const target = await db
        .selectFrom(rel.target)
        .select("id" as never)
        .where("id" as never, "=", fkValue as never)
        .executeTakeFirst();
      if (!target) return `${rel.target} with id '${String(fkValue)}' not found`;
    }
    return null;
  }

  /**
   * Run an insert or update. A unique-constraint failure comes back as
   * "conflict" and a NOT NULL failure on a field as "invalid"; anything else
   * is thrown.
   */
  async function write(query: { execute: () => Promise<unknown> }): Promise<Result<never> | null> {
    try {
      await query.execute();
      return null;
    } catch (error) {
      const conflict = uniqueConflict(error);
      if (conflict) return err("conflict", conflict.message, conflict.fields);
      // Only for a field the caller can send; any other column is a setup fault.
      const empty = notNullFailure(error);
      if (empty?.fields.every((f) => Object.hasOwn(entity.fields, f.name))) {
        return err("invalid", empty.message, empty.fields);
      }
      throw error;
    }
  }

  /** Related rows are held to the target's read policy, for the same caller. */
  const include = (rows: Row[], names: string[], auth: StoreAuth) =>
    expandIncludes(
      { db, relations, decode, decideRead: (target) => decideRead(target, auth) },
      rows,
      names,
    );

  const columns = columnsOf(entity);

  /** The read rule as SQL, when there is a rule and it can be compiled. */
  function sqlRule(auth: StoreAuth): SqlFilter | null {
    const policy = entity.policies.read;
    if (auth === "system" || typeof policy !== "object" || !("rule" in policy)) return null;
    return compileRule(policy.rule, { auth: auth ?? {} }, columns);
  }

  /** Shared by get/update/delete: policy, fetch, then the row rule. */
  async function loadAllowed(policy: Policy, id: string, auth: StoreAuth): Promise<Result<Row>> {
    const decision = decide(policy, auth);
    if (decision.effect === "deny") return err("denied", decision.reason);
    const row = await byId(name, id);
    if (!row) return NOT_FOUND;
    if (!rowAllowed(decision, row)) return FORBIDDEN;
    return ok(row);
  }

  return {
    async list({ auth, include: names = [], ...query }) {
      const decision = decide(entity.policies.read, auth);
      if (decision.effect === "deny") return err("denied", decision.reason);
      const parsed = parseList(columns, query);
      if (!parsed.ok) return err("invalid", parsed.message, parsed.fields);

      const rule = sqlRule(auth);
      const source = {
        db,
        table: name,
        rule,
        allowed: (row: Row) => rowAllowed(decision, row),
        scans: decision.effect === "rule" && !rule,
        decode: (row: Row) => decode(name, row),
      };
      const page = await fetchPage(source, parsed.value);
      return ok({ ...page, rows: await include(page.rows, names, auth) });
    },

    async get(id, { auth, include: names = [] }) {
      const found = await loadAllowed(entity.policies.read, id, auth);
      if (!found.ok) return found;
      const [row] = await include([found.value], names, auth);
      return ok(row!);
    },

    async create(data, { auth }) {
      const decision = decide(entity.policies.create, auth);
      if (decision.effect === "deny") return err("denied", decision.reason);

      const validated = validate(entity, await resolve(data));
      if (!validated.ok) return err("invalid", validated.message, validated.fields);

      let row: Row = { id: crypto.randomUUID(), ...validated.value };
      if (entity.timestamps) row.createdAt = row.updatedAt = new Date().toISOString();
      if (hooks.beforeCreate) row = await hooks.beforeCreate(row, hookCtx(auth));
      const fkErr = await validateBelongsTo(row);
      if (fkErr) return err("relation-not-found", fkErr);
      const failed = await write(db.insertInto(name).values(encode(row) as never));
      if (failed) return failed;
      if (hooks.afterCreate) await hooks.afterCreate(row, hookCtx(auth));
      return ok(row);
    },

    async update(id, patch, { auth }) {
      const found = await loadAllowed(entity.policies.update, id, auth);
      if (!found.ok) return found;
      const existing = found.value;

      const validated = validate(entity, await resolve(patch), "update");
      if (!validated.ok) return err("invalid", validated.message, validated.fields);
      let filtered: Row = validated.value;
      delete filtered.id;
      if (hooks.beforeUpdate) filtered = await hooks.beforeUpdate(filtered, existing, hookCtx(auth));
      // Nothing left to write: hand back the row as it is.
      if (Object.keys(filtered).length === 0) return ok(existing);

      const fkErr = await validateBelongsTo(filtered);
      if (fkErr) return err("relation-not-found", fkErr);
      if (entity.timestamps) filtered = { ...filtered, updatedAt: new Date().toISOString() };
      const failed = await write(
        db.updateTable(name).set(encode(filtered) as never).where("id" as never, "=", id as never),
      );
      if (failed) return failed;
      const updated = await byId(name, id);
      // Gone between the write and the re-read (a concurrent delete).
      if (!updated) return NOT_FOUND;
      if (hooks.afterUpdate) await hooks.afterUpdate(updated, existing, hookCtx(auth));
      return ok(updated);
    },

    async delete(id, { auth }) {
      const found = await loadAllowed(entity.policies.delete, id, auth);
      if (!found.ok) return found;
      const existing = found.value;

      if (hooks.beforeDelete) await hooks.beforeDelete(existing, hookCtx(auth));
      await db.deleteFrom(name).where("id" as never, "=", id as never).execute();
      if (hooks.afterDelete) await hooks.afterDelete(existing, hookCtx(auth));
      return ok(undefined);
    },
  };
}
