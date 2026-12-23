// The unit of work (src/engine/unit.ts): a transaction that is one batch. Its
// guards, its probe and what a block can see. The rules it shares with an
// interactive transaction are in transaction.test.ts. Runs on SQLite behind
// `batch` (Node, and Bun by tests/bun/store.spec.ts) and on a local D1.

import { describe, it, expect } from "vitest";
import { sql, type Kysely } from "kysely";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import { createStore, TransactionError, type TxStore } from "../src/engine/store.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import type { Platform } from "../src/engine/platform.ts";
import type { DbOf, Hooks } from "../src/engine/types.ts";
import { inMode } from "./batch-platform.ts";

const system = { auth: "system" } as const;
const open = { create: "public", read: "public", update: "public", delete: "public" } as const;

const logs = defineEntity("logs", { fields: { text: "string" }, policies: open });
const orders = defineEntity("orders", {
  fields: {
    ref: "string",
    paid: { type: "bool", default: false },
    note: { type: "string", required: false },
  },
  policies: open,
});
const lines = defineEntity("lines", {
  fields: { orderId: "string", sku: "string" },
  policies: open,
  relations: { order: { kind: "belongsTo", target: "orders", fk: "orderId" } },
});
const drafts = defineEntity("drafts", {
  fields: { text: "string", ownerId: { type: "string", required: false } },
  policies: { ...open, update: { rule: "row.ownerId == auth.userId" } },
});

const config = (hooks: Hooks<any> = {}) =>
  defineConfig({
    jwt: { secret: "unused" },
    entities: [logs, { ...orders, uses: [logs], hooks }, lines, drafts],
  });
type DB = DbOf<ReturnType<typeof config>>;

/** A batch platform on an empty database, and the size of every batch it was sent. */
function database(probe?: boolean) {
  const { platform, raw } = nodeSqlitePlatform<DB>();
  raw.exec(`
    CREATE TABLE logs (id TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE orders (id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, paid INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE TABLE lines (id TEXT PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(id), sku TEXT NOT NULL);
    CREATE TABLE drafts (id TEXT PRIMARY KEY, text TEXT NOT NULL, ownerId TEXT);
  `);
  const inner = inMode(platform, "batch");
  const batches: number[] = [];
  const counted: Platform<DB> = {
    ...inner,
    probe,
    batch: (statements) => {
      batches.push(statements.length);
      return inner.batch!(statements);
    },
  };
  return { platform: counted, batches };
}

function setup(hooks?: Hooks<any>, probe?: boolean) {
  const { platform, batches } = database(probe);
  const store = createStore<DB>(config(hooks), platform);
  const all = (table: keyof DB) => platform.db.selectFrom(table).selectAll().execute() as Promise<any[]>;
  const rows = async () => ({
    orders: (await all("orders")).length,
    lines: (await all("lines")).length,
    logs: (await all("logs")).length,
  });
  /** An order that is already in the database. */
  const seeded = async (ref = "seed") => {
    const res = await store.orders.create({ ref }, system);
    if (!res.ok) throw new Error(res.error.message);
    batches.length = 0;
    return res.value.id;
  };
  return { platform, store, rows, all, batches, seeded };
}

const NONE = { orders: 0, lines: 0, logs: 0 };
const caught = (p: Promise<unknown>) => p.then(() => undefined, (error) => error);
const log = (ctx: { store: unknown }, text = "hook") =>
  (ctx.store as TxStore<DB>).logs.create({ text }, system);
const changed = (id: string) => ({ kind: "conflict", message: `orders '${id}' was changed by another request` });

describe("unit of work: guards", () => {
  it("two interleaved transactions on one row: one commits, the other gets a conflict and writes nothing", async () => {
    const { store, rows, all, seeded } = setup();
    const id = await seeded();
    let arrived = 0;
    let both!: () => void;
    const meet = new Promise<void>((done) => (both = done));
    const pay = (who: string) =>
      store.transaction(async (tx) => {
        const order = await tx.orders.get(id, system);
        expect(order.ok && order.value.paid).toBe(false);
        await tx.orders.update(id, { paid: true, note: who }, system);
        await tx.logs.create({ text: who }, system);
        if (++arrived === 2) both();
        await meet; // both have decided before either commits
        return who;
      });
    const done = await Promise.allSettled([pay("first"), pay("second")]);
    const won = done.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const lost = done.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect([won.length, lost.length]).toEqual([1, 1]);
    expect(lost[0]).toBeInstanceOf(TransactionError);
    expect(lost[0].cause).toEqual(changed(id));
    expect(await all("orders")).toMatchObject([{ paid: 1, note: won[0] }]);
    expect(await all("logs")).toMatchObject([{ text: won[0] }]);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 1 });
  });

  it("a row the block only read, changed meanwhile, stops its writes", async () => {
    const { store, platform, rows, seeded } = setup();
    const id = await seeded();
    const res = store.transaction(async (tx) => {
      await tx.orders.get(id, system);
      await tx.logs.create({ text: "based on what was read" }, system);
      await platform.db.updateTable("orders").set({ note: "someone else" }).execute();
    });
    expect((await caught(res)).cause).toEqual(changed(id));
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("a relation target deleted between the check and the commit stops the block", async () => {
    const { store, platform, rows, seeded } = setup();
    const id = await seeded();
    const res = store.transaction(async (tx) => {
      await tx.logs.create({ text: "first" }, system);
      expect((await tx.lines.create({ orderId: id, sku: "tea" }, system)).ok).toBe(true);
      await platform.db.deleteFrom("orders").execute();
    });
    const error = await caught(res);
    expect(error).toBeInstanceOf(TransactionError);
    expect(error.message).toContain("could not commit");
    expect(error.cause).toEqual({ kind: "relation-not-found", message: `orders with id '${id}' not found` });
    expect(await rows()).toEqual(NONE);
  });

  it("a single write returns the failed guard as its Result", async () => {
    // The hooks change the database behind the write's back, before its commit.
    let meanwhile = async () => {};
    const hook = async () => meanwhile();
    const { store, platform, all, seeded } = setup({ afterUpdate: hook, afterDelete: hook });
    const id = await seeded();
    let n = 0;
    meanwhile = async () => void (await platform.db.updateTable("orders").set({ note: `other ${++n}` }).execute());

    expect(await store.orders.update(id, { paid: true }, system)).toEqual({ ok: false, error: changed(id) });
    expect(await store.orders.delete(id, system)).toEqual({ ok: false, error: changed(id) });
    expect(await all("orders")).toMatchObject([{ paid: 0, note: "other 2" }]);
  });

  it("a single create returns relation-not-found when its target goes before the commit", async () => {
    const { platform, batches } = database();
    const cfg = defineConfig({
      jwt: { secret: "unused" },
      entities: [
        orders,
        { ...lines, hooks: { afterCreate: async () => void (await platform.db.deleteFrom("orders").execute()) } },
      ],
    });
    const store = createStore<DB>(cfg, platform);
    const order = await store.orders.create({ ref: "a" }, system);
    if (!order.ok) throw new Error("setup");
    batches.length = 0;
    expect(await store.lines.create({ orderId: order.value.id, sku: "tea" }, system)).toMatchObject({
      ok: false,
      error: { kind: "relation-not-found" },
    });
    expect(await platform.db.selectFrom("lines").selectAll().execute()).toEqual([]);
  });

  it("a row deleted by someone else before the commit is a conflict", async () => {
    const { store, platform, rows, seeded } = setup();
    const id = await seeded();
    const res = store.transaction(async (tx) => {
      await tx.orders.update(id, { paid: true }, system);
      await platform.db.deleteFrom("orders").execute();
    });
    expect((await caught(res)).cause).toEqual(changed(id));
    expect(await rows()).toEqual(NONE);
  });

  it("guards a row of more than 40 columns in parts, under D1's 100 parameters", async () => {
    const names = Array.from({ length: 95 }, (_, i) => `c${i}`);
    const wide = defineEntity("wide", {
      fields: Object.fromEntries(names.map((n) => [n, { type: "int", required: false }] as const)),
      policies: open,
    });
    const { platform, batches } = database();
    let schema = (platform.db as any).schema.createTable("wide").addColumn("id", "text", (c: any) => c.primaryKey());
    for (const name of names) schema = schema.addColumn(name, "integer");
    await schema.execute();
    const store = createStore<any>(defineConfig({ jwt: { secret: "unused" }, entities: [wide] }), platform);
    const made = await store["wide"]!.create({ c0: 1, c94: 2 }, system);
    if (!made.ok) throw new Error(made.error.message);
    const db = platform.db as any;

    batches.length = 0;
    expect((await store["wide"]!.update(made.value.id, { c1: 5 }, system)).ok).toBe(true);
    expect(batches).toEqual([4]); // 95 columns: three guards, and the update

    const res = store.transaction(async (tx) => {
      await tx["wide"]!.update(made.value.id, { c1: 6 }, system);
      await db.updateTable("wide").set({ c94: 3 }).execute(); // in the last part
    });
    expect((await caught(res)).cause).toMatchObject({ kind: "conflict" });
    expect(await db.selectFrom("wide").select(["c1", "c94"]).execute()).toEqual([{ c1: 5, c94: 3 }]);
  });

  it("stops if `batch` does not undo a failing statement", async () => {
    const { platform } = database();
    const store = createStore<DB>(config(), { ...platform, batch: async () => {} });
    const res = store.transaction((tx) => tx.logs.create({ text: "x" }, system));
    await expect(res).rejects.toThrow("cannot run transactions as batches");
  });
});

describe("unit of work: what a block sees", () => {
  it("a later write builds on an earlier one, and a delete is seen", async () => {
    const { store, all, seeded } = setup();
    const id = await seeded("a");
    const other = await seeded("b");
    await store.transaction(async (tx) => {
      const made = await tx.orders.create({ ref: "c" }, system);
      if (!made.ok) throw new Error("setup");
      expect(await tx.orders.update(made.value.id, { paid: true }, system)).toMatchObject({
        value: { ref: "c", paid: true, note: null },
      });
      await tx.orders.update(id, { paid: true }, system);
      expect(await tx.orders.update(id, { note: "twice" }, system)).toMatchObject({
        value: { paid: true, note: "twice" },
      });
      expect((await tx.orders.delete(other, system)).ok).toBe(true);
      expect(await tx.orders.get(other, system)).toMatchObject({ error: { kind: "not-found" } });
      expect(await all("orders")).toHaveLength(2); // nothing is written yet
    });
    const after = await all("orders");
    expect(after.map((r) => [r.ref, r.paid, r.note]).sort()).toEqual([["a", 1, "twice"], ["c", 1, null]]);
  });

  it("refuses a line for an order the block deleted", async () => {
    const { store, rows, seeded } = setup();
    const id = await seeded();
    const res = await store.transaction(async (tx) => {
      await tx.orders.delete(id, system);
      return tx.lines.create({ orderId: id, sku: "tea" }, system);
    });
    expect(res).toMatchObject({ ok: false, error: { kind: "relation-not-found" } });
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("a column left out of a new row is null to a rule, not missing", async () => {
    const { store } = setup();
    const res = await store.transaction(async (tx) => {
      const made = await tx.drafts.create({ text: "x" }, system);
      if (!made.ok) throw new Error("setup");
      // A missing owner would equal the missing user id of an anonymous caller.
      return tx.drafts.update(made.value.id, { text: "mine now" }, { auth: null });
    });
    expect(res).toMatchObject({ ok: false, error: { kind: "forbidden" } });
  });

  it("a hook cannot list what its own write has not yet written", async () => {
    const { store, rows } = setup({
      afterCreate: async (_row, ctx) => void (await (ctx.store as TxStore<DB>).orders.list(system)),
    });
    await expect(store.orders.create({ ref: "a" }, system)).rejects.toThrow("would not see the writes waiting");
    expect(await rows()).toEqual(NONE);
  });

  it("another store on the same database refuses to be used inside a block too", async () => {
    const { store, platform } = setup();
    const second = createStore<DB>(config(), platform);
    await expect(store.transaction(() => second.logs.create({ text: "x" }, system))).rejects.toThrow("use `tx`");
    await expect(store.transaction(() => second.transaction(() => 1))).rejects.toThrow("use `tx`");
    expect((await second.logs.create({ text: "after" }, system)).ok).toBe(true);
  });
});

describe("unit of work: hooks in a single write", () => {
  it("what a hook writes through ctx.store lands with the write, in one batch", async () => {
    const { store, rows, batches } = setup({ afterCreate: async (_row, ctx) => void (await log(ctx)) });
    expect((await store.orders.create({ ref: "a" }, system)).ok).toBe(true);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 1 });
    expect(batches).toEqual([2, 3, 2]); // a probe for each write, then the commit of both
  });

  it("a throwing after hook leaves neither the row nor what the hook wrote", async () => {
    const { store, rows } = setup({
      afterCreate: async (_row, ctx) => {
        await log(ctx);
        throw new Error("boom");
      },
    });
    await expect(store.orders.create({ ref: "a" }, system)).rejects.toThrow("boom");
    expect(await rows()).toEqual(NONE);
  });
});

describe("unit of work: the probe", () => {
  const taken = {
    kind: "conflict",
    message: "already taken: ref",
    fields: [{ name: "ref", problem: "already taken" }],
  };

  it("on: a duplicate fails at the write, before the after hook", async () => {
    let after = 0;
    const { store, rows, seeded } = setup({ afterCreate: () => void after++ });
    await seeded("taken");
    after = 0;
    let atWrite: unknown;
    const res = await store.transaction(async (tx) => {
      await tx.logs.create({ text: "first" }, system);
      return (atWrite = await tx.orders.create({ ref: "taken" }, system)) as any;
    });
    expect(atWrite).toEqual({ ok: false, error: taken });
    expect(res).toBe(atWrite);
    expect(await store.orders.create({ ref: "taken" }, system)).toEqual({ ok: false, error: taken });
    expect(after).toBe(0);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("off: the same duplicate is refused at the commit", async () => {
    let after = 0;
    const { store, rows, seeded } = setup({ afterCreate: () => void after++ }, false);
    await seeded("taken");
    after = 0;
    let atWrite: unknown;
    const res = store.transaction(async (tx) => {
      await tx.logs.create({ text: "first" }, system);
      atWrite = await tx.orders.create({ ref: "taken" }, system);
    });
    const error = await caught(res);
    expect(atWrite).toMatchObject({ ok: true });
    expect(error).toBeInstanceOf(TransactionError);
    expect(error.cause).toEqual(taken);
    expect(await store.orders.create({ ref: "taken" }, system)).toEqual({ ok: false, error: taken });
    expect(after).toBe(2);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("off: a NOT NULL refusal at the commit is invalid and names the field", async () => {
    const { store } = setup({ beforeCreate: (row) => ({ ...row, ref: null }) }, false);
    expect(await store.orders.create({ ref: "a" }, system)).toMatchObject({
      ok: false,
      error: { kind: "invalid", fields: [{ name: "ref" }] },
    });
  });

  it("sees the writes before it, also the ones made at the same time", async () => {
    const { store, rows } = setup();
    let results: { ok: boolean }[] = [];
    await caught(
      store.transaction(async (tx) => {
        results = await Promise.all([
          tx.orders.create({ ref: "same" }, system),
          tx.orders.create({ ref: "same" }, system),
        ]);
      }),
    );
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(await rows()).toEqual(NONE);
  });

  it("costs a batch a write; the last write of a single call needs none", async () => {
    const counts = async (probe: boolean) => {
      const { store, batches, seeded } = setup(undefined, probe);
      const id = await seeded();
      const sent: number[] = [];
      const count = async (run: () => Promise<unknown>) => {
        batches.length = 0;
        await run();
        sent.push(batches.length);
      };
      await count(() => store.orders.create({ ref: "a" }, system));
      await count(() => store.orders.update(id, { paid: true }, system));
      await count(() => store.lines.create({ orderId: id, sku: "tea" }, system));
      await count(() => store.orders.get(id, system));
      await count(() => store.transaction((tx) => tx.orders.get(id, system)));
      await count(() =>
        store.transaction(async (tx) => {
          for (const text of ["a", "b", "c"]) await tx.logs.create({ text }, system);
        }),
      );
      return sent;
    };
    expect(await counts(true)).toEqual([1, 1, 1, 0, 0, 4]);
    expect(await counts(false)).toEqual([1, 1, 1, 0, 0, 1]);
  });
});

describe("unit of work: ctx.platform.db takes one read at a time", () => {
  /** Run `query` on the hook's db, and give the rows of logs and orders after. */
  async function inHook(query: (db: Kysely<DB>) => Promise<unknown>) {
    let outcome: unknown;
    const { store, rows, platform } = setup({
      afterCreate: async (_row, ctx) => {
        outcome = await caught(query(ctx.platform.db as Kysely<DB>));
      },
    });
    await platform.db.insertInto("logs").values({ id: "kept", text: "kept" }).execute();
    expect((await store.orders.create({ ref: "a" }, system)).ok).toBe(true);
    return { outcome, rows: await rows() };
  }
  const untouched = { orders: 1, lines: 0, logs: 1 };

  it("refuses a second statement, and a WITH that does not end in a SELECT", async () => {
    for (const query of [
      (db: Kysely<DB>) => sql`select 1; delete from logs`.execute(db),
      (db: Kysely<DB>) => sql`select 1 ; -- then
        delete from logs`.execute(db),
      (db: Kysely<DB>) => sql`select ';' as a; delete from logs`.execute(db),
      (db: Kysely<DB>) => sql`with x as (select 1) delete from logs`.execute(db),
      (db: Kysely<DB>) => sql`with x as (select 1) insert into logs select 'r', 'r'`.execute(db),
      (db: Kysely<DB>) => sql`with x as (delete from logs returning *) select * from x`.execute(db),
      (db: Kysely<DB>) => sql`/* select */ delete from logs`.execute(db),
      // A raw part of a built query is checked with the rest of it.
      (db: Kysely<DB>) => db.selectFrom("logs").selectAll().where(sql<boolean>`1; delete from logs`).execute(),
    ]) {
      const { outcome, rows } = await inHook(query);
      expect(outcome).toBeInstanceOf(TransactionError);
      expect((outcome as Error).message).toContain("only reads can go through ctx.platform.db");
      expect(rows).toEqual(untouched);
    }
  });

  it("lets through one SELECT, with or without WITH, whatever its text holds", async () => {
    for (const query of [
      (db: Kysely<DB>) => sql`select 'a; delete from logs' as "x;y"`.execute(db),
      (db: Kysely<DB>) => sql`  -- one; comment
        select 1;`.execute(db),
      (db: Kysely<DB>) => sql`with x(v) as (select replace(text, 'k', 'K') from logs) select v from x`.execute(db),
      (db: Kysely<DB>) => db.with("x", (q) => q.selectFrom("logs").select("text")).selectFrom("x").selectAll().execute(),
      (db: Kysely<DB>) => db.selectFrom("logs").selectAll().where("text", "=", "; delete").execute(),
    ]) {
      const { outcome, rows } = await inHook(query);
      expect(outcome).toBeUndefined();
      expect(rows).toEqual(untouched);
    }
  });
});

describe("unit of work: two databases", () => {
  it("a commit refused on another database is not reported as this write's result", async () => {
    const other = setup();
    const id = await other.seeded();
    const { store, rows } = setup({
      afterCreate: async () =>
        void (await other.store.transaction(async (tx) => {
          await tx.orders.update(id, { paid: true }, system);
          await other.platform.db.updateTable("orders").set({ note: "meanwhile" }).execute();
        })),
    });
    // On the first database the hook's error is just an error thrown by a hook.
    await expect(store.orders.create({ ref: "a" }, system)).rejects.toThrow("could not commit");
    expect(await rows()).toEqual(NONE);
  });
});
