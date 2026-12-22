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
//
//   // All of the writes land, or none of them.
//   await store.transaction(async (tx) => {
//     const order = await tx.orders.create(newOrder, { auth });
//     if (!order.ok) return order;
//     return tx.lines.create({ ...newLine, orderId: order.value.id }, { auth });
//   });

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
import { runTransaction, TransactionError, type Scope } from "./transaction.ts";

export type { Filter, ListQuery, OrderBy, Page, Where } from "./list-options.ts";
export { TransactionError } from "./transaction.ts";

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
  | "forbidden" // a row rule rejects this caller for this row, stored or about to be written
  | "not-found"
  | "invalid" // field validation failed
  | "relation-not-found" // a belongsTo FK points at nothing
  | "conflict"; // a unique constraint rejects the write

/** `fields` names each bad field; set on "invalid" and "conflict". */
export type StoreError = { kind: StoreErrorKind; message: string; fields?: FieldProblem[] };

export type Result<T, E = StoreError> = { ok: true; value: T } | { ok: false; error: E };

/**
 * Input given as a value, or as a function the store calls only once the
 * caller has passed the policy and, on update, the rule for the stored row.
 * Lets an adapter put off reading a request body until it is needed. A row
 * rule on the new values (create, and update after the patch) can only be
 * checked once the input is read. If the function throws, the error passes
 * through to the caller.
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

/** What a transaction block and a hook get: the entities, with no `transaction` of their own. */
export type TxStore<DB> = EntityStores<DB> & {
  /** A store holding the named entities and nothing else. */
  only<K extends keyof DB & string>(...names: K[]): TxStore<Pick<DB, K>>;
};

export type Store<DB> = EntityStores<DB> & {
  /** A store holding the named entities and nothing else. */
  only<K extends keyof DB & string>(...names: K[]): Store<Pick<DB, K>>;
  /**
   * Run `block` as one transaction, on `tx`: the same entities and policies.
   *
   * - Every write succeeded and the block returns a value: commit, and resolve to that value.
   * - It returns a failed `Result`: roll back, and resolve to that `Result`.
   * - It throws, or a write inside it threw (caught or not): roll back, and reject.
   * - A create, update or delete came back failed and the block returned
   *   something else: roll back, and reject with `TransactionError`.
   *
   * Rejects with `TransactionError`, without running the block, on a platform
   * with no interactive transactions (D1) and when called inside a transaction.
   */
  transaction<T>(block: (tx: TxStore<DB>) => T | Promise<T>): Promise<T>;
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
  const codecs = new Map(Object.entries(cfg.entities).map(([name, e]) => [name, boolCodec(e)]));
  const interactive = platform.transactions === "interactive";

  /** The entity stores over one database handle: `db`, or a transaction's. */
  function bind(handle: DynDb, atomic: Atomic, transaction: Begin, scope?: Scope) {
    const stores: Record<string, EntityStore<Row>> = {};
    const writes: Record<string, Writes> = {};
    const store = withOnly(stores, transaction);
    for (const [name, entity] of Object.entries(cfg.entities)) {
      if (name === "only" || name === "transaction") {
        throw new Error(`'${name}' is a store method and cannot name an entity`);
      }
      const built = entityStore(name, entity, cfg.entities, handle, store, codecs, (write) =>
        atomic(name, writes, write),
      );
      writes[name] = built.writes;
      stores[name] = scope ? tracked(name, built.api, scope) : built.api;
    }
    return { store, writes };
  }

  /** A store inside a transaction: writes join it, and it cannot start another. */
  const bindTx = (trx: DynDb, scope: Scope) =>
    bind(
      trx,
      (name, writes, write) =>
        write(writes[name]!, false).catch((error) => {
          scope.doom(error);
          throw error;
        }),
      () => async () => {
        throw new TransactionError("transactions do not nest: use the store you were given");
      },
      scope,
    );

  const begin = <T>(block: (trx: DynDb, scope: Scope) => T | Promise<T>): Promise<T> =>
    runTransaction(db, platform.isolate, block);

  const { store } = bind(
    db,
    // A single write and its hooks get a transaction of their own, where there is one.
    (name, writes, write) =>
      interactive
        ? begin((trx, scope) => write(bindTx(trx, scope).writes[name]!, true))
        : write(writes[name]!, false),
    (names) => async (block) => {
      if (!interactive) {
        throw new TransactionError(
          "transactions are not supported on this adapter (D1 has none): nothing ran. " +
            "Make the writes one by one and undo the earlier ones yourself if a later one fails",
        );
      }
      return begin((trx, scope) => block(bindTx(trx, scope).store.only(...names)));
    },
  );
  // Checked here as well as in `defineConfig`, so the single-object config
  // fails at startup too, not later inside a hook.
  for (const [name, entity] of Object.entries(cfg.entities)) {
    for (const used of entity.uses ?? []) {
      if (Object.hasOwn(store, used.name)) continue;
      throw new Error(`entity '${name}' uses '${used.name}', which is not an entity in this config`);
    }
  }
  return store as unknown as Store<DB>;
}

/**
 * Make the transaction wait for every call made on this entity store, and
 * note each write that fails: the transaction then cannot commit.
 */
function tracked(name: string, api: EntityStore<Row>, scope: Scope): EntityStore<Row> {
  const write = <T>(op: string, call: Promise<Result<T>>) =>
    scope.track(
      call.then((res) => {
        if (!res.ok) scope.failed(`${name}.${op}`, res.error);
        return res;
      }),
    );
  return {
    create: (data, opts) => write("create", api.create(data, opts)),
    get: (id, opts) => scope.track(api.get(id, opts)),
    list: (opts) => scope.track(api.list(opts)),
    update: (id, patch, opts) => write("update", api.update(id, patch, opts)),
    delete: (id, opts) => write("delete", api.delete(id, opts)),
  };
}

/** `transaction` for a store holding the named entities. */
type Begin = (names: string[]) => (block: (tx: any) => any) => Promise<any>;

/** Add the store methods to entity stores; non-enumerable so walks see entities alone. */
function withOnly(stores: Record<string, EntityStore<Row>>, transaction: Begin): AnyStore {
  const only = (...names: string[]): AnyStore => {
    const picked: Record<string, EntityStore<Row>> = {};
    for (const name of names) {
      if (!Object.hasOwn(stores, name)) throw new Error(`no entity '${name}' in this store`);
      picked[name] = stores[name]!;
    }
    return withOnly(picked, transaction);
  };
  return Object.defineProperties(stores, {
    only: { value: only },
    transaction: { value: (block: (tx: any) => any) => transaction(Object.keys(stores))(block) },
  }) as unknown as AnyStore;
}

/** The writing half of create, update and delete: what runs inside the transaction. */
type Writes = {
  create: (values: Row, auth: StoreAuth) => Promise<Result<Row>>;
  /** `loaded` is the allowed row, or null to read and check it again. */
  update: (id: string, patch: Row, auth: StoreAuth, loaded: Row | null) => Promise<Result<Row>>;
  delete: (id: string, auth: StoreAuth) => Promise<Result<void>>;
};

/** Runs one write and its hooks. `opened`: a transaction was started just for it. */
type Atomic = <T>(
  name: string,
  writes: Record<string, Writes>,
  write: (writes: Writes, opened: boolean) => Promise<Result<T>>,
) => Promise<Result<T>>;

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
  atomic: <T>(write: (writes: Writes, opened: boolean) => Promise<Result<T>>) => Promise<Result<T>>,
): { api: EntityStore<Row>; writes: Writes } {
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

  /**
   * Whether a row about to be written passes a row rule. A field left out is
   * read back as null, so the rule sees it as null: otherwise a missing owner
   * would equal the missing user id of an anonymous caller.
   */
  function writeAllowed(policy: Policy, auth: StoreAuth, row: Row): boolean {
    const decision = decide(policy, auth);
    if (decision.effect !== "rule") return decision.effect === "allow";
    const stored = { ...row };
    for (const field of Object.keys(entity.fields)) stored[field] ??= null;
    return decision.predicate(stored);
  }

  const writes: Writes = {
    async create(values, auth) {
      let row: Row = { id: crypto.randomUUID(), ...values };
      if (entity.timestamps) row.createdAt = row.updatedAt = new Date().toISOString();
      if (hooks.beforeCreate) row = await hooks.beforeCreate(row, hookCtx(auth));
      // A create rule is about the row that will be written, hook changes included.
      if (!writeAllowed(entity.policies.create, auth, row)) return FORBIDDEN;
      const fkErr = await validateBelongsTo(row);
      if (fkErr) return err("relation-not-found", fkErr);
      const failed = await write(db.insertInto(name).values(encode(row) as never));
      if (failed) return failed;
      if (hooks.afterCreate) await hooks.afterCreate(row, hookCtx(auth));
      return ok(row);
    },

    async update(id, patch, auth, loaded) {
      let existing = loaded;
      if (!existing) {
        const found = await loadAllowed(entity.policies.update, id, auth);
        if (!found.ok) return found;
        existing = found.value;
      }
      let filtered = patch;
      if (hooks.beforeUpdate) filtered = await hooks.beforeUpdate(filtered, existing, hookCtx(auth));
      // Nothing left to write: hand back the row as it is.
      if (Object.keys(filtered).length === 0) return ok(existing);
      // The update rule held for the row as it was; it must hold for the row as
      // it will be, or a caller could hand a row to someone else.
      if (!writeAllowed(entity.policies.update, auth, { ...existing, ...filtered })) return FORBIDDEN;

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

    async delete(id, auth) {
      const found = await loadAllowed(entity.policies.delete, id, auth);
      if (!found.ok) return found;
      const existing = found.value;

      if (hooks.beforeDelete) await hooks.beforeDelete(existing, hookCtx(auth));
      await db.deleteFrom(name).where("id" as never, "=", id as never).execute();
      if (hooks.afterDelete) await hooks.afterDelete(existing, hookCtx(auth));
      return ok(undefined);
    },
  };

  // Policy checks and reading the input come first, outside the transaction, so
  // a slow request body never holds it open.
  const api: EntityStore<Row> = {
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
      return atomic((w) => w.create(validated.value, auth));
    },

    async update(id, patch, { auth }) {
      const found = await loadAllowed(entity.policies.update, id, auth);
      if (!found.ok) return found;

      const validated = validate(entity, await resolve(patch), "update");
      if (!validated.ok) return err("invalid", validated.message, validated.fields);
      const values: Row = validated.value;
      delete values.id;
      // A new transaction reads the row again, so the row rule holds for what is written.
      return atomic((w, opened) => w.update(id, values, auth, opened ? null : found.value));
    },

    async delete(id, { auth }) {
      return atomic((w) => w.delete(id, auth));
    },
  };
  return { api, writes };
}
