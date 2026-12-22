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
import type { Auth, Cfg, EntityDef, HookCtx, Policy } from "./types.ts";
import type { Platform } from "./platform.ts";
import { evaluate, rowAllowed, type Decision } from "./policy.ts";
import { validate } from "./validate.ts";

/**
 * Who is calling. An `Auth` or `null` (anonymous) is checked against the
 * entity's policies, exactly as the routes do. `"system"` skips policy checks,
 * for trusted in-process code that enforces its own rules.
 */
export type StoreAuth = Auth | null | "system";

export type StoreOpts = { auth: StoreAuth };
export type StoreReadOpts = StoreOpts & { include?: string[] };

export type StoreErrorKind =
  | "denied" // the policy rejects this caller outright
  | "forbidden" // a row rule rejects this caller for this row
  | "not-found"
  | "invalid" // field validation failed
  | "relation-not-found"; // a belongsTo FK points at nothing

export type StoreError = { kind: StoreErrorKind; message: string };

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
  create: (data: Lazy<Omit<R, "id">>, opts: StoreOpts) => Promise<Result<R>>;
  get: (id: string, opts: StoreReadOpts) => Promise<Result<R>>;
  list: (opts: StoreReadOpts) => Promise<Result<R[]>>;
  update: (id: string, patch: Lazy<Partial<Omit<R, "id">>>, opts: StoreOpts) => Promise<Result<R>>;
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
const err = (kind: StoreErrorKind, message: string): Result<never> => ({
  ok: false,
  error: { kind, message },
});
const NOT_FOUND = err("not-found", "not found");
const FORBIDDEN = err("forbidden", "forbidden");

export function createStore<DB>(cfg: Cfg, platform: Platform<DB>): Store<DB> {
  // The store treats every table as a Record<string, unknown>; field
  // validation handles shape. Callers keep strict types through `Store<DB>`.
  const db = platform.db as unknown as DynDb;
  const stores: Record<string, EntityStore<Row>> = {};
  const store = withOnly(stores);
  for (const [name, entity] of Object.entries(cfg.entities)) {
    if (name === "only") throw new Error("'only' is a store method and cannot name an entity");
    stores[name] = entityStore(name, entity, cfg.entities, db, store);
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

function entityStore(
  name: string,
  entity: EntityDef,
  entities: Cfg["entities"],
  db: DynDb,
  store: AnyStore,
): EntityStore<Row> {
  const relations = entity.relations ?? {};
  const hooks = entity.hooks ?? {};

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

  const byId = (table: string, id: unknown) =>
    db.selectFrom(table).selectAll().where("id" as never, "=", id as never).executeTakeFirst();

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

  /** Related rows are held to the target's read policy, for the same caller. */
  async function expandIncludes(row: Row, includes: string[], auth: StoreAuth): Promise<Row> {
    if (includes.length === 0) return row;
    const result: Row = { ...row };
    for (const includeName of includes) {
      const rel = relations[includeName];
      if (!rel) continue;
      const decision = decideRead(rel.target, auth);
      const denied = decision.effect === "deny";
      if (rel.kind === "belongsTo") {
        const fkValue = row[rel.fk];
        const related =
          denied || fkValue === undefined || fkValue === null
            ? undefined
            : await byId(rel.target, fkValue);
        result[includeName] = related && rowAllowed(decision, related) ? related : null;
      } else if (rel.kind === "hasMany") {
        const related = denied
          ? []
          : await db
              .selectFrom(rel.target)
              .selectAll()
              .where(rel.fk as never, "=", row.id as never)
              .execute();
        result[includeName] = related.filter((r) => rowAllowed(decision, r));
      }
    }
    return result;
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
    async list({ auth, include = [] }) {
      const decision = decide(entity.policies.read, auth);
      if (decision.effect === "deny") return err("denied", decision.reason);

      const rows = await db.selectFrom(name).selectAll().execute();
      // Rule decisions filter post-fetch for now. Acceptable for the slice;
      // future work: compile common rule shapes to SQL where-clauses.
      const filtered =
        decision.effect === "rule" ? rows.filter((r) => decision.predicate(r)) : rows;
      return ok(await Promise.all(filtered.map((r) => expandIncludes(r, include, auth))));
    },

    async get(id, { auth, include = [] }) {
      const found = await loadAllowed(entity.policies.read, id, auth);
      if (!found.ok) return found;
      return ok(await expandIncludes(found.value, include, auth));
    },

    async create(data, { auth }) {
      const decision = decide(entity.policies.create, auth);
      if (decision.effect === "deny") return err("denied", decision.reason);

      const validated = validate(entity, await resolve(data));
      if (!validated.ok) return err("invalid", validated.error);

      let row: Row = { id: crypto.randomUUID(), ...validated.value };
      if (hooks.beforeCreate) row = await hooks.beforeCreate(row, hookCtx(auth));
      const fkErr = await validateBelongsTo(row);
      if (fkErr) return err("relation-not-found", fkErr);
      await db.insertInto(name).values(row as never).execute();
      if (hooks.afterCreate) await hooks.afterCreate(row, hookCtx(auth));
      return ok(row);
    },

    async update(id, patch, { auth }) {
      const found = await loadAllowed(entity.policies.update, id, auth);
      if (!found.ok) return found;
      const existing = found.value;

      let filtered: Row = {};
      for (const [k, v] of Object.entries(await resolve(patch))) {
        if (k === "id") continue;
        if (k in entity.fields) filtered[k] = v;
      }
      if (hooks.beforeUpdate) filtered = await hooks.beforeUpdate(filtered, existing, hookCtx(auth));
      // Nothing left to write: hand back the row as it is.
      if (Object.keys(filtered).length === 0) return ok(existing);

      const fkErr = await validateBelongsTo(filtered);
      if (fkErr) return err("relation-not-found", fkErr);
      await db
        .updateTable(name)
        .set(filtered as never)
        .where("id" as never, "=", id as never)
        .execute();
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
