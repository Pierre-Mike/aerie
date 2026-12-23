// store.transaction, and the transaction around each single write, in both ways
// a platform can run one (tests/batch-platform.ts). Also run on bun:sqlite by
// tests/bun/store.spec.ts, and on a local D1 by tests/d1/store.spec.ts.

import { describe, it, expect } from "vitest";
import { sql, type Kysely } from "kysely";
import { SECRET, token, bearer } from "./helpers.ts";
import { MODES, inMode, type Mode } from "./batch-platform.ts";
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
  fields: { ref: "string", buyerId: "string", paid: { type: "bool", default: false } },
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
    CREATE TABLE orders (id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, buyerId TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE lines (id TEXT PRIMARY KEY, orderId TEXT NOT NULL REFERENCES orders(id), sku TEXT NOT NULL);
  `);
  return platform;
}

function setup(hooks?: Hooks<any>, over: Partial<Platform<DB>> = {}, mode: Mode = "interactive") {
  const platform = { ...inMode(database(), mode), ...over };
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

/** The rejections nobody handled while `run` ran, which would stop a Node process. */
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listen = (reason: unknown) => void seen.push(reason);
  process.on("unhandledRejection", listen);
  try {
    await run();
    // Node reports them after the microtasks of the turn.
    await new Promise((done) => setTimeout(done, 20));
  } finally {
    process.off("unhandledRejection", listen);
  }
  return seen;
}

for (const mode of MODES) {
  const interactive = mode === "interactive";
  const fresh = () => inMode(database(), mode);
  const start = (hooks?: Hooks<any>) => setup(hooks, {}, mode);

  // Not `it.runIf`: bun:test has none.
  const inInteractive = interactive ? it : it.skip;
  const inBatch = interactive ? it.skip : it;

  describe(`${mode} transactions`, () => {
    describe("store.transaction", () => {
      it("commits both rows and returns what the block returns", async () => {
        const { store, rows } = start();
        const line = await place(store, "tea");
        expect(line).toMatchObject({ ok: true, value: { sku: "tea" } });
        expect(await rows()).toEqual({ orders: 1, lines: 1, logs: 0 });
        expect(await store.transaction(() => 42)).toBe(42);
      });

      it("two creates where the second fails leave no row, and passes the Result through", async () => {
        const { store, rows } = start();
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
        const { store, rows } = start();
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
        const { store, rows } = start({ afterCreate: fail });
        const res = store.transaction(async (tx) => {
          await tx.orders.create(order(), mine).catch(() => {});
          return "carried on";
        });
        await expect(res).rejects.toThrow("boom");
        expect(await rows()).toEqual(NONE);
      });

      it("rolls back and rejects when a failed write is ignored", async () => {
        const { store, rows } = start();
        const ignored = [
          (tx: TxStore<DB>) => tx.orders.create(order(), mine), // conflict with the first
          (tx: TxStore<DB>) => tx.orders.create({ ref: 5 } as never, mine), // invalid
          (tx: TxStore<DB>) => tx.orders.create(order("b"), { auth: null }), // denied
          (tx: TxStore<DB>) => tx.lines.create({ orderId: "nope", sku: "tea" }, mine), // relation-not-found
          (tx: TxStore<DB>) => tx.orders.update("nope", { ref: "c" }, mine), // not-found
          (tx: TxStore<DB>) => tx.orders.delete("nope", mine), // not-found
        ];
        for (const write of ignored) {
          const res = store.transaction(async (tx) => {
            await tx.orders.create(order(), mine);
            await write(tx);
            await tx.logs.create({ text: "carried on" }, mine);
            return "done";
          });
          await expect(res).rejects.toThrow(TransactionError);
          await expect(res).rejects.toThrow("failed inside a transaction");
          expect(await rows()).toEqual(NONE);
        }
        const named = await store
          .transaction(async (tx) => void (await tx.lines.create({ orderId: "nope", sku: "tea" }, mine)))
          .catch((error: Error) => error);
        expect(named).toMatchObject({ cause: { kind: "relation-not-found" } });
        expect((named as Error).message).toContain("lines.create");
      });

      it("a failed read does not stop the commit", async () => {
        const { store, rows } = start();
        const res = await store.transaction(async (tx) => {
          const found = await tx.orders.get("nope", mine);
          expect(found).toMatchObject({ ok: false, error: { kind: "not-found" } });
          return tx.orders.create(order(), mine);
        });
        expect(res.ok).toBe(true);
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
      });

      inInteractive("reads inside tx see its writes, with include, paging and bools as outside", async () => {
        const { store, rows } = start();
        await store.transaction(async (tx) => {
          const made = await tx.orders.create({ ...order(), paid: true }, mine);
          if (!made.ok) throw new Error("setup");
          expect(made.value.paid).toBe(true);
          for (const sku of ["a", "b", "c"]) await tx.lines.create({ orderId: made.value.id, sku }, mine);

          expect(await tx.orders.get(made.value.id, mine)).toMatchObject({ value: { paid: true } });
          const paid = await tx.orders.list({ ...mine, where: { paid: true } });
          expect(paid).toMatchObject({ ok: true, value: { rows: [{ id: made.value.id, paid: true }] } });

          const first = await tx.lines.list({ ...mine, limit: 2, orderBy: "sku", include: ["order"] });
          if (!first.ok) throw new Error("list");
          expect(first.value.rows.map((r) => r.sku)).toEqual(["a", "b"]);
          expect(first.value.rows[0]).toMatchObject({ order: { id: made.value.id, paid: true } });
          const next = await tx.lines.list({ ...mine, limit: 2, orderBy: "sku", cursor: first.value.nextCursor! });
          expect(next).toMatchObject({ ok: true, value: { rows: [{ sku: "c" }] } });
          throw new Error("undo");
        }).catch(() => {});
        expect(await rows()).toEqual(NONE);
      });

      inBatch("reads by id see the block's writes; list and include refuse to miss them", async () => {
        const { store, rows } = start();
        const seeded = await store.orders.create({ ...order("old"), paid: true }, mine);
        if (!seeded.ok) throw new Error("setup");
        await store.transaction(async (tx) => {
          // Before the block writes to a table, a query on it works as outside.
          const before = await tx.orders.list({ ...mine, where: { paid: true } });
          expect(before).toMatchObject({ value: { rows: [{ id: seeded.value.id, paid: true }] } });
          const made = await tx.orders.create({ ...order(), paid: true }, mine);
          if (!made.ok) throw new Error("setup");
          expect(await tx.orders.get(made.value.id, mine)).toEqual(made);
          const line = await tx.lines.create({ orderId: made.value.id, sku: "a" }, mine);
          if (!line.ok) throw new Error("setup");

          for (const query of [
            () => tx.orders.list(mine),
            () => tx.lines.list(mine),
            () => tx.lines.get(line.value.id, { ...mine, include: ["order"] }),
          ]) {
            const missed = query();
            await expect(missed).rejects.toThrow(TransactionError);
            await expect(missed).rejects.toThrow("would not see the writes waiting");
          }
          throw new Error("undo");
        }).catch(() => {});
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
      });

      it("many writes at once on tx all land", async () => {
        const { store, rows } = start();
        const all = await store.transaction((tx) =>
          Promise.all(Array.from({ length: 30 }, (_, i) => tx.orders.create(order(`p${i}`), mine))),
        );
        expect(all.every((res) => res.ok)).toBe(true);
        expect(await rows()).toEqual({ orders: 30, lines: 0, logs: 0 });
      });

      it("keeps the policies and row rules of the store", async () => {
        const { store, rows } = start();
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
        const { store } = start();
        await store.only("orders", "lines").transaction(async (tx) => {
          expect(Object.keys(tx).sort()).toEqual(["lines", "orders"]);
          expect(() => (tx as unknown as TxStore<DB>).only("logs")).toThrow("no entity 'logs'");
          // @ts-expect-error not in the scope
          tx.logs;
        });
      });

      it("does not nest", async () => {
        const { store, rows } = start();
        const res = store.transaction(async (tx) => {
          await tx.orders.create(order(), mine);
          // @ts-expect-error tx has no transaction
          await tx.transaction(() => 1);
        });
        await expect(res).rejects.toThrow("transactions do not nest");
        await expect(store.transaction(() => store.transaction(() => 1))).rejects.toThrow(TransactionError);
        expect(await rows()).toEqual(NONE);
      });

      it("throws, not hangs, on the outer store or db inside the block", { timeout: 2000 }, async () => {
        const { store, platform, rows } = start();
        for (const outside of [
          () => store.orders.create(order("out"), mine),
          () => store.orders.list(system),
          () => store.orders.delete("x", system),
          () => store.orders.get("x", system),
          () => store.orders.update("x", { ref: "y" }, system),
          // Only an interactive adapter sees a query on the outer db.
          ...(interactive ? [() => platform.db.selectFrom("orders").selectAll().execute()] : []),
        ]) {
          const res = store.transaction(async (tx) => {
            await tx.orders.create(order(), mine);
            await outside();
          });
          await expect(res).rejects.toThrow("use `tx`");
        }
        expect(await rows()).toEqual(NONE);
      });

      it("fails the block, with no unhandled rejection, for an outer store call nobody awaits", { timeout: 2000 }, async () => {
        const { store, rows } = start();
        const unhandled = await unhandledDuring(async () => {
          for (const outside of [
            () => store.orders.create(order("out"), mine),
            () => store.orders.list(system),
            () => store.orders.get("x", system),
            () => store.orders.update("x", { ref: "y" }, system),
            () => store.orders.delete("x", system),
            () => store.only("logs").logs.create({ text: "out" }, system),
            () => store.transaction(() => 1),
          ]) {
            const res = store.transaction(async (tx) => {
              await tx.orders.create(order(), mine);
              void outside();
            });
            await expect(res).rejects.toThrow(TransactionError);
            await expect(res).rejects.toThrow("use `tx`");
          }
        });
        expect(unhandled).toEqual([]);
        expect(await rows()).toEqual(NONE);
      });

      it("fails the block for an outer store call whose error the code swallows", { timeout: 2000 }, async () => {
        const { store, rows } = start();
        const res = store.transaction(async (tx) => {
          await tx.orders.create(order(), mine);
          await store.logs.create({ text: "out" }, system).catch(() => {});
        });
        await expect(res).rejects.toThrow("use `tx`");
        expect(await rows()).toEqual(NONE);
      });

      it("fails a single write whose hook does not await an outer store call", { timeout: 2000 }, async () => {
        const platform = fresh();
        const store: Store<DB> = createStore<DB>(
          config({ beforeCreate: (row) => (void store.logs.create({ text: "outer" }, system), row) }),
          platform,
        );
        const unhandled = await unhandledDuring(async () => {
          await expect(store.orders.create(order(), mine)).rejects.toThrow("use `tx`");
        });
        expect(unhandled).toEqual([]);
        expect(await platform.db.selectFrom("logs").selectAll().execute()).toEqual([]);
        expect(await platform.db.selectFrom("orders").selectAll().execute()).toEqual([]);
      });

      it("takes a block of one database for that database only", { timeout: 2000 }, async () => {
        const [a, b] = [start(), start()];
        // The store of another database is not the outer store of this block.
        const inner = await a.store.transaction(async (tx) => {
          await tx.logs.create({ text: "a" }, system);
          expect(await b.store.logs.create({ text: "b" }, system)).toMatchObject({ ok: true });
          expect(await b.store.logs.list(system)).toMatchObject({ ok: true });
          return b.store.transaction(async (other) => {
            await other.logs.create({ text: "b, in a block" }, system);
            await tx.logs.create({ text: "a, inside b's block" }, system);
            return "both";
          });
        });
        expect(inner).toBe("both");
        expect([(await a.rows()).logs, (await b.rows()).logs]).toEqual([2, 2]);

        // This block's own outer store is still refused through the other block.
        const res = a.store.transaction(async (tx) => {
          await tx.logs.create({ text: "lost" }, system);
          await b.store.transaction(async (other) => {
            await other.logs.create({ text: "b, kept" }, system);
            await a.store.logs.list(system).catch(() => {});
          });
        });
        await expect(res).rejects.toThrow("use `tx`");
        expect([(await a.rows()).logs, (await b.rows()).logs]).toEqual([2, 3]);
      });

      inBatch("lets the outer db read inside a block, seeing nothing of it", async () => {
        const { store, platform } = start();
        await store.transaction(async (tx) => {
          await tx.orders.create(order(), mine);
          expect(await platform.db.selectFrom("orders").selectAll().execute()).toEqual([]);
        });
      });

      inBatch("lets other callers write while a block is open, and keeps their rows", async () => {
        const { store, rows } = start();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const failed = store.transaction(async (tx) => {
          await tx.orders.create(order(), mine);
          await gate;
          throw new Error("boom");
        });
        expect((await store.orders.create(order("other"), mine)).ok).toBe(true); // did not wait
        release();
        await expect(failed).rejects.toThrow("boom");
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
      });

      inInteractive("makes other callers wait, and does not roll their writes back", async () => {
        const { store, rows } = start();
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
        const { store, rows } = start();
        const res = store.transaction(async (tx) => {
          void tx.orders.create(order(), mine);
        });
        await expect(res).rejects.toThrow("await every call");
        expect(await rows()).toEqual(NONE);
      });

      it("waits for the other calls of a failed Promise.all before rolling back", async () => {
        const { store, rows } = start();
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
        const { store, rows } = start();
        let kept!: TxStore<DB>;
        await store.transaction((tx) => void (kept = tx));
        await expect(kept.orders.create(order(), mine)).rejects.toThrow("has ended");
        expect(await rows()).toEqual(NONE);
      });

      it("reserves the name: no entity can be called 'transaction', in either config shape", () => {
        const cfg = { jwt: { secret: SECRET }, entities: { transaction: logs } };
        expect(() => createStore(cfg, fresh())).toThrow("'transaction' is a store method");
        const files = defineConfig({
          jwt: { secret: SECRET },
          entities: [defineEntity("transaction", { fields: { text: "string" }, policies: open })],
        });
        expect(() => createStore(files, fresh())).toThrow("'transaction' is a store method");
        expect(() => buildApp(files, fresh())).toThrow("'transaction' is a store method");
      });

      it("is one call from a custom route", async () => {
        const route = defineRoute({
          method: "POST",
          path: "/orders-with-line",
          uses: [orders, lines],
          handler: ({ store }) => place(store as unknown as Store<DB>, "tea"),
        });
        const app = buildApp({ ...config(), routes: [route] }, fresh());
        const res = await app.request("/orders-with-line", {
          method: "POST",
          headers: bearer(await token({ sub: "alice" })),
        });
        expect(await res.json()).toMatchObject({ ok: true, value: { sku: "tea" } });
      });
    });

    describe("single writes are atomic", () => {
      it("a throwing afterCreate leaves no row, nor what the hook wrote", async () => {
        const { store, rows } = start({
          afterCreate: async (_row, ctx) => {
            await log(ctx);
            fail();
          },
        });
        await expect(store.orders.create(order(), mine)).rejects.toThrow("boom");
        expect(await rows()).toEqual(NONE);
      });

      it("a throwing afterUpdate or afterDelete changes nothing", async () => {
        const { store, rows } = start({ afterUpdate: fail, afterDelete: fail });
        const made = await store.orders.create(order(), mine);
        if (!made.ok) throw new Error("setup");
        await expect(store.orders.update(made.value.id, { ref: "b" }, mine)).rejects.toThrow("boom");
        await expect(store.orders.delete(made.value.id, mine)).rejects.toThrow("boom");
        expect(await store.orders.get(made.value.id, mine)).toEqual(made);
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });
      });

      it("a failed Result rolls back what a before hook wrote", async () => {
        const { store, rows } = start({
          beforeCreate: async (row, ctx) => {
            await log(ctx);
            return row;
          },
        });
        await store.orders.create(order(), mine);
        expect(await store.orders.create(order(), mine)).toMatchObject({ error: { kind: "conflict" } });
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 1 });
      });

      inBatch("hooks write through ctx.store; a raw write on ctx.platform.db is refused", async () => {
        let raw = false;
        const { store, rows } = start({
          afterCreate: async (_row, ctx) => {
            const db = ctx.platform.db as Kysely<DB>;
            await log(ctx);
            // Reads go through, and see what is committed: not the rows of this write.
            expect(await db.selectFrom("orders").selectAll().execute()).toEqual([]);
            expect((await sql`select id from logs`.execute(db)).rows).toEqual([]);
            if (!raw) return;
            await sql`insert into logs values ('raw', 'raw')`.execute(db);
          },
        });
        await store.orders.create(order(), mine);
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 1 });

        const writes = [
          (db: Kysely<DB>) => sql`insert into logs values ('raw', 'raw')`.execute(db),
          (db: Kysely<DB>) => db.insertInto("logs").values({ id: "r", text: "raw" }).execute(),
          (db: Kysely<DB>) => db.updateTable("logs").set({ text: "raw" }).execute(),
          (db: Kysely<DB>) => db.deleteFrom("logs").execute(),
        ];
        for (const write of writes) {
          const other = start({ afterCreate: async (_row, ctx) => void (await write(ctx.platform.db as Kysely<DB>)) });
          const res = other.store.orders.create(order(), mine);
          await expect(res).rejects.toThrow("only reads can go through ctx.platform.db");
          await expect(res).rejects.toThrow(TransactionError);
          expect(await other.rows()).toEqual(NONE);
        }
      });

      inInteractive("hooks get the transaction's db and store", async () => {
        const { store, rows } = start({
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

      inInteractive("a hook on the outer db throws and the row is not kept", async () => {
        const platform = fresh();
        const store = createStore<DB>(
          config({ afterCreate: async () => void (await platform.db.selectFrom("logs").selectAll().execute()) }),
          platform,
        );
        await expect(store.orders.create(order(), mine)).rejects.toThrow("use `tx`");
        expect(await platform.db.selectFrom("orders").selectAll().execute()).toEqual([]);
      });

      it("a throwing before hook undoes what it wrote", async () => {
        const boom = async (_: unknown, ctx: { store: unknown }) => {
          await log(ctx);
          return fail();
        };
        const hooks = { beforeUpdate: (_p: unknown, _e: unknown, ctx: { store: unknown }) => boom(_p, ctx), beforeDelete: boom };
        const { store, rows } = start(hooks as Hooks<any>);
        const made = await store.orders.create(order(), mine);
        if (!made.ok) throw new Error("setup");
        await expect(store.orders.update(made.value.id, { ref: "b" }, mine)).rejects.toThrow("boom");
        await expect(store.orders.delete(made.value.id, mine)).rejects.toThrow("boom");
        expect(await rows()).toEqual({ orders: 1, lines: 0, logs: 0 });

        const creating = start({ beforeCreate: boom } as Hooks<any>);
        await expect(creating.store.orders.create(order(), mine)).rejects.toThrow("boom");
        expect(await creating.rows()).toEqual(NONE);
      });

      it("a hook that ignores a failed write of its own fails the whole write", async () => {
        const { store, rows } = start({
          afterCreate: async (_row, ctx) => {
            await (ctx.store as TxStore<DB>).logs.create({ text: 5 } as never, system);
          },
        });
        const res = store.orders.create(order(), mine);
        await expect(res).rejects.toThrow(TransactionError);
        await expect(res).rejects.toThrow("logs.create failed inside a transaction (invalid");
        expect(await rows()).toEqual(NONE);
      });

      it("a hook on the outer store throws inside a block too", { timeout: 2000 }, async () => {
        const platform = fresh();
        const store: Store<DB> = createStore<DB>(
          config({ beforeCreate: async (row) => (await store.logs.create({ text: "outer" }, system), row) }),
          platform,
        );
        await expect(store.transaction((tx) => tx.orders.create(order(), mine))).rejects.toThrow("use `tx`");
        await expect(store.orders.create(order(), mine)).rejects.toThrow("use `tx`");
        expect(await platform.db.selectFrom("logs").selectAll().execute()).toEqual([]);
        expect(await platform.db.selectFrom("orders").selectAll().execute()).toEqual([]);
      });

      it("reads lazy input before the transaction starts", async () => {
        const { store } = start();
        const res = await store.orders.create(async () => {
          await store.orders.list(system);
          return order();
        }, mine);
        expect(res.ok).toBe(true);
      });
    });

    describe("many callers at once, no transaction of their own", () => {
      const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

      it("parallel creates, updates, deletes, gets and lists all succeed", { timeout: 10_000 }, async () => {
        const { store, rows } = start();
        const made = await Promise.all(Array.from({ length: 60 }, (_, i) => store.orders.create(order(`r${i}`), mine)));
        const ids = made.map((res) => {
          if (!res.ok) throw new Error(res.error.message);
          return res.value.id;
        });
        const jobs: Promise<{ ok: boolean }>[] = [];
        for (let i = 0; i < 60; i++) {
          jobs.push(i < 40 ? store.orders.update(ids[i]!, { paid: true }, mine) : store.orders.delete(ids[i]!, mine));
          jobs.push(store.orders.list({ ...mine, limit: 10 }));
          jobs.push(store.orders.get(ids[(i * 7) % 40]!, mine));
          jobs.push(store.orders.create(order(`s${i}`), mine));
          jobs.push(store.lines.create({ orderId: ids[i % 40]!, sku: `k${i}` }, mine));
        }
        const done = await Promise.all(jobs);
        expect(done.filter((res) => !res.ok)).toEqual([]);
        expect(await rows()).toEqual({ orders: 100, lines: 60, logs: 0 });
        const paid = await store.orders.list({ ...mine, where: { paid: true }, limit: 100 });
        expect(paid.ok && paid.value.rows.length).toBe(40);
      });

      it("wait for open blocks and slow hooks, and none fails", { timeout: 10_000 }, async () => {
        const { store, rows } = start({ afterCreate: () => pause(2) });
        const blocks = Array.from({ length: 6 }, (_, i) =>
          store.transaction(async (tx) => {
            // A batch platform cannot list a table it has written to, so it lists first.
            const list = () => tx.orders.list({ ...mine, limit: 100 });
            const early = interactive ? null : await list();
            const made = await tx.orders.create(order(`t${i}`), mine);
            await pause(3);
            const seen = early ?? (await list());
            if (i % 2) throw new Error("undo");
            return made.ok && seen.ok;
          }).catch((error: Error) => error.message),
        );
        const others = Array.from({ length: 30 }, (_, i) =>
          i % 3 === 0
            ? store.orders.list({ ...mine, limit: 5 })
            : i % 3 === 1
              ? store.orders.create(order(`o${i}`), mine)
              : store.logs.create({ text: `l${i}` }, mine),
        );
        expect(await Promise.all(blocks)).toEqual([true, "undo", true, "undo", true, "undo"]);
        expect((await Promise.all(others)).filter((res) => !res.ok)).toEqual([]);
        expect(await rows()).toEqual({ orders: 13, lines: 0, logs: 10 });
      });
    });
  });
}

describe("a platform with no transactions", () => {
  it("rejects store.transaction without running the block", async () => {
    for (const transactions of ["none", undefined] as const) {
      const { store, rows } = setup(undefined, { transactions: transactions! });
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

});

describe("batch platforms", () => {
  it("the Cloudflare adapter is one: it binds a D1 batch, and still cannot begin", async () => {
    const sent: unknown[] = [];
    // Just enough of D1Database: prepare(sql).bind(...) and batch.
    const d1 = {
      prepare: (text: string) => ({ bind: (...params: unknown[]) => ({ text, params }) }),
      batch: async (statements: unknown[]) => void sent.push(...statements),
    };
    const platform = cloudflarePlatform<DB>(d1 as never, undefined, { probe: false, probeLimit: 3 });
    expect(platform.transactions).toBe("batch");
    expect(platform.probe).toBe(false);
    expect(platform.probeLimit).toBe(3);
    await platform.batch!([{ sql: "select ?", parameters: [1] }]);
    expect(sent).toEqual([{ text: "select ?", params: [1] }]);
    await expect(platform.db.transaction().execute(async () => {})).rejects.toThrow(
      "Transactions are not supported yet.",
    );
  });

  it("needs `batch` from a platform that says its transactions are one", () => {
    const platform = { ...database(), transactions: "batch" as const, batch: undefined as never };
    expect(() => createStore(config(), platform)).toThrow("needs a `batch` function");
  });
});
