// store.transaction, and the transaction around each single write. Also run on
// bun:sqlite by tests/bun/store.spec.ts.

import { describe, it, expect } from "vitest";
import { sql, type Kysely } from "kysely";
import { SECRET, token, bearer } from "./helpers.ts";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import { cloudflarePlatform } from "../src/adapters/cloudflare.ts";
import { createStore, TransactionError } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { defineRoute } from "../src/engine/route.ts";
import type { Platform } from "../src/engine/platform.ts";
import type { DbOf, Hooks } from "../src/engine/types.ts";
import type { Store, TxStore } from "../src/engine/store.ts";

const alice = { userId: "alice", role: "user", raw: {} };
const bob = { userId: "bob", role: "user", raw: {} };
const mine = { auth: alice };
const system = { auth: "system" } as const;

const open = { create: "authenticated", read: "public", update: "public", delete: "public" } as const;

const logs = defineEntity("logs", { fields: { text: "string" }, policies: open });
const orders = defineEntity("orders", {
  fields: { ref: "string", buyerId: "string" },
  policies: { ...open, update: { rule: "row.buyerId == auth.userId" } },
});
const lines = defineEntity("lines", {
  fields: { orderId: "string", sku: "string" },
  policies: open,
  relations: { order: { kind: "belongsTo", target: "orders", fk: "orderId" } },
});

const config = (hooks: Hooks<any> = {}) =>
  defineConfig({
    jwt: { secret: SECRET },
    entities: [logs, { ...orders, uses: [logs], hooks }, lines],
  });
type DB = DbOf<ReturnType<typeof config>>;

function database(): Platform<DB> {
  const { platform, raw } = nodeSqlitePlatform<DB>();
  raw.exec(`
    CREATE TABLE logs (id TEXT PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE orders (id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, buyerId TEXT NOT NULL);
    CREATE TABLE lines (id TEXT PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(id), sku TEXT NOT NULL);
  `);
  return platform;
}

function setup(hooks?: Hooks<any>, over: Partial<Platform<DB>> = {}) {
  const platform = { ...database(), ...over };
  const store = createStore<DB>(config(hooks), platform);
  const rows = async () => ({
    orders: (await platform.db.selectFrom("orders").selectAll().execute()).length,
    lines: (await platform.db.selectFrom("lines").selectAll().execute()).length,
    logs: (await platform.db.selectFrom("logs").selectAll().execute()).length,
  });
  return { platform, store, rows };
}

const NONE = { orders: 0, lines: 0, logs: 0 };
const order = (ref = "a") => ({ ref, buyerId: "alice" });
const fail = () => {
  throw new Error("boom");
};
const log = (ctx: { store: unknown }) =>
  (ctx.store as TxStore<DB>).logs.create({ text: "hook" }, system);

/** An order and its line: the feature this is for. */
const place = (store: Store<DB>, sku: string) =>
  store.transaction(async (tx) => {
    const made = await tx.orders.create(order(), mine);
    if (!made.ok) return made;
    return tx.lines.create({ orderId: made.value.id, sku }, mine);
  });

describe("store.transaction", () => {
  it("commits both rows and returns what the block returns", async () => {
    const { store, rows } = setup();
    const line = await place(store, "tea");
    expect(line).toMatchObject({ ok: true, value: { sku: "tea" } });
    expect(await rows()).toEqual({ orders: 1, lines: 1, logs: 0 });
    expect(await store.transaction(() => 42)).toBe(42);
  });

  it("two creates where the second fails leave no row, and passes the Result through", async () => {
    const { store, rows } = setup();
    let second: unknown;
    const res = await store.transaction(async (tx) => {
      expect((await tx.orders.create(order(), mine)).ok).toBe(true);
      second = await tx.orders.create(order(), mine);
      return second as Awaited<ReturnType<typeof tx.orders.create>>;
    });
    expect(res).toBe(second);
    expect(res).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(await rows()).toEqual(NONE);
  });

  it("rolls back on a throw and rethrows it", async () => {
    const { store, rows } = setup();
    const boom = new Error("boom");
    const failed = store.transaction(async (tx) => {
      await tx.orders.create(order(), mine);
      throw boom;
    });
    await expect(failed).rejects.toBe(boom);
    expect(await rows()).toEqual(NONE);
    expect(await place(store, "tea")).toMatchObject({ ok: true });
  });

  it("a write that threw dooms the transaction even when the block catches it", async () => {
    const { store, rows } = setup({ afterCreate: fail });
    const res = store.transaction(async (tx) => {
      await tx.orders.create(order(), mine).catch(() => {});
      return "carried on";
    });
    await expect(res).rejects.toThrow("boom");
    expect(await rows()).toEqual(NONE);
  });

  it("keeps the policies and row rules of the store", async () => {
    const { store, rows } = setup();
    const made = await store.orders.create(order(), mine);
    if (!made.ok) throw new Error("setup");

    const denied = await store.transaction((tx) => tx.orders.create(order("b"), { auth: null }));
    expect(denied).toMatchObject({ ok: false, error: { kind: "denied" } });
    const forbidden = await store.transaction(async (tx) => {
      await tx.logs.create({ text: "x" }, mine);
      return tx.orders.update(made.value.id, { ref: "stolen" }, { auth: bob });
    });
    expect(forbidden).toMatchObject({ ok: false, error: { kind: "forbidden" } });
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("gives a scoped store a tx with the same entities", async () => {
    const { store } = setup();
    await store.only("orders", "lines").transaction(async (tx) => {
      expect(Object.keys(tx).sort()).toEqual(["lines", "orders"]);
      expect(() => (tx as unknown as TxStore<DB>).only("logs")).toThrow("no entity 'logs'");
      // @ts-expect-error not in the scope
      tx.logs;
    });
  });

  it("does not nest", async () => {
    const { store, rows } = setup();
    const res = store.transaction(async (tx) => {
      await tx.orders.create(order(), mine);
      // @ts-expect-error tx has no transaction
      await tx.transaction(() => 1);
    });
    await expect(res).rejects.toThrow("transactions do not nest");
    await expect(store.transaction(() => store.transaction(() => 1))).rejects.toThrow(TransactionError);
    expect(await rows()).toEqual(NONE);
  });

  it("throws, not hangs, on the outer store or db inside the block", async () => {
    const { store, platform, rows } = setup();
    for (const outside of [
      () => store.orders.create(order("out"), mine),
      () => store.orders.list(system),
      () => store.orders.delete("x", system),
      () => platform.db.selectFrom("orders").selectAll().execute(),
    ]) {
      const res = store.transaction(async (tx) => {
        await tx.orders.create(order(), mine);
        await outside();
      });
      await expect(res).rejects.toThrow("use `tx`");
    }
    expect(await rows()).toEqual(NONE);
  });

  it("makes other callers wait, and does not roll their writes back", async () => {
    const { store, rows } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const failed = store.transaction(async (tx) => {
      await tx.orders.create(order(), mine);
      await gate;
      throw new Error("boom");
    });
    const other = store.orders.create(order("other"), mine);
    release();
    await expect(failed).rejects.toThrow("boom");
    expect((await other).ok).toBe(true);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("rolls back when a call is not awaited", async () => {
    const { store, rows } = setup();
    const res = store.transaction(async (tx) => {
      void tx.orders.create(order(), mine);
    });
    await expect(res).rejects.toThrow("await every call");
    expect(await rows()).toEqual(NONE);
  });

  it("waits for the other calls of a failed Promise.all before rolling back", async () => {
    const { store, rows } = setup();
    const res = store.transaction((tx) =>
      Promise.all([
        tx.logs.create(fail, mine),
        tx.orders.create(order("a"), mine),
        tx.orders.create(order("b"), mine),
      ]),
    );
    await expect(res).rejects.toThrow("boom");
    expect(await rows()).toEqual(NONE);
  });

  it("refuses a tx used after its block ended", async () => {
    const { store, rows } = setup();
    let kept!: TxStore<DB>;
    await store.transaction((tx) => void (kept = tx));
    await expect(kept.orders.create(order(), mine)).rejects.toThrow("has ended");
    expect(await rows()).toEqual(NONE);
  });

  it("reserves the name: no entity can be called 'transaction'", () => {
    const cfg = { jwt: { secret: SECRET }, entities: { transaction: logs } };
    expect(() => createStore(cfg, database())).toThrow("'transaction' is a store method");
  });

  it("is one call from a custom route", async () => {
    const route = defineRoute({
      method: "POST",
      path: "/orders-with-line",
      uses: [orders, lines],
      handler: ({ store }) => place(store as unknown as Store<DB>, "tea"),
    });
    const app = buildApp({ ...config(), routes: [route] }, database());
    const res = await app.request("/orders-with-line", {
      method: "POST",
      headers: bearer(await token({ sub: "alice" })),
    });
    expect(await res.json()).toMatchObject({ ok: true, value: { sku: "tea" } });
  });
});

describe("single writes are atomic", () => {
  it("a throwing afterCreate leaves no row, nor what the hook wrote", async () => {
    const { store, rows } = setup({
      afterCreate: async (_row, ctx) => {
        await log(ctx);
        fail();
      },
    });
    await expect(store.orders.create(order(), mine)).rejects.toThrow("boom");
    expect(await rows()).toEqual(NONE);
  });

  it("a throwing afterUpdate or afterDelete changes nothing", async () => {
    const { store, rows } = setup({ afterUpdate: fail, afterDelete: fail });
    const made = await store.orders.create(order(), mine);
    if (!made.ok) throw new Error("setup");
    await expect(store.orders.update(made.value.id, { ref: "b" }, mine)).rejects.toThrow("boom");
    await expect(store.orders.delete(made.value.id, mine)).rejects.toThrow("boom");
    expect(await store.orders.get(made.value.id, mine)).toEqual(made);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("a failed Result rolls back what a before hook wrote", async () => {
    const { store, rows } = setup({
      beforeCreate: async (row, ctx) => {
        await log(ctx);
        return row;
      },
    });
    await store.orders.create(order(), mine);
    expect(await store.orders.create(order(), mine)).toMatchObject({ error: { kind: "conflict" } });
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 1 });
  });

  it("hooks get the transaction's db and store", async () => {
    const { store, rows } = setup({
      afterCreate: async (_row, ctx) => {
        const db = ctx.platform.db as Kysely<DB>;
        expect(db.isTransaction).toBe(true);
        await sql`insert into logs values ('raw', 'raw')`.execute(db);
        await log(ctx);
      },
    });
    const res = await store.transaction(async (tx) => {
      await tx.orders.create(order(), mine);
      return tx.orders.create(order(), mine);
    });
    expect(res.ok).toBe(false);
    expect(await rows()).toEqual(NONE);
    await store.orders.create(order(), mine);
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 2 });
  });

  it("a hook on the outer db throws and the row is not kept", async () => {
    const platform = database();
    const store = createStore<DB>(
      config({ afterCreate: async () => void (await platform.db.selectFrom("logs").selectAll().execute()) }),
      platform,
    );
    await expect(store.orders.create(order(), mine)).rejects.toThrow("use `tx`");
    expect(await platform.db.selectFrom("orders").selectAll().execute()).toEqual([]);
  });

  it("reads lazy input before the transaction starts", async () => {
    const { store } = setup();
    const res = await store.orders.create(async () => {
      await store.orders.list(system);
      return order();
    }, mine);
    expect(res.ok).toBe(true);
  });
});

describe("a platform with no transactions", () => {
  it("rejects store.transaction without running the block", async () => {
    for (const transactions of ["none", undefined] as const) {
      const { store, rows } = setup(undefined, { transactions });
      let ran = false;
      const res = store.transaction(() => void (ran = true));
      await expect(res).rejects.toThrow("not supported on this adapter");
      await expect(res).rejects.toThrow(TransactionError);
      expect(ran).toBe(false);
      expect(await rows()).toEqual(NONE);
    }
  });

  it("runs single writes unwrapped: a throwing afterCreate leaves the row", async () => {
    const { store, rows } = setup({ afterCreate: fail }, { transactions: "none" });
    await expect(store.orders.create(order(), mine)).rejects.toThrow("boom");
    expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
  });

  it("is what the Cloudflare adapter says, as kysely-d1 cannot begin one", async () => {
    const platform = cloudflarePlatform<DB>({} as never);
    expect(platform.transactions).toBe("none");
    await expect(platform.db.transaction().execute(async () => {})).rejects.toThrow(
      "Transactions are not supported yet.",
    );
  });
});
