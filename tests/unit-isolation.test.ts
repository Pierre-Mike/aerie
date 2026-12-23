// Attempts to break the unit of work (src/engine/unit.ts): lost updates, partial
// commits, writes that land although what they relied on changed, guards that
// miss a change, and errors that are not recognised. Runs on SQLite behind
// `batch` (Node, and Bun by tests/bun/store.spec.ts) and on a local D1.

import { describe, it, expect } from "vitest";
import { ParseJSONResultsPlugin } from "kysely";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import { createStore, TransactionError, type TxStore } from "../src/engine/store.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import type { Platform } from "../src/engine/platform.ts";
import type { DbOf, Hooks } from "../src/engine/types.ts";
import { testAuth } from "../src/testing.ts";
import { inMode } from "./batch-platform.ts";
import { onD1 } from "./helpers.ts";

const system = { auth: "system" } as const;
const open = { create: "public", read: "public", update: "public", delete: "public" } as const;
const ann = { auth: testAuth({ userId: "ann" }) };

const counters = defineEntity("counters", {
  fields: { n: "int", ownerId: { type: "string", required: false }, live: { type: "bool", default: true } },
  policies: { ...open, update: { rule: "row.ownerId == auth.userId" } },
});
const parents = defineEntity("parents", { fields: { name: "string" }, policies: open });
const children = defineEntity("children", {
  fields: { parentId: "string", name: "string" },
  policies: open,
  relations: { parent: { kind: "belongsTo", target: "parents", fk: "parentId" } },
});
const things = defineEntity("things", { fields: { name: "string" }, policies: open });

const config = (hooks: Hooks<any> = {}) =>
  defineConfig({
    jwt: { secret: "unused" },
    entities: [{ ...counters, hooks }, parents, children, things],
  });
type DB = DbOf<ReturnType<typeof config>>;
type Sent = { sql: string; parameters: readonly unknown[] }[];

function setup(opts: { hooks?: Hooks<any>; probe?: boolean; rename?: ((message: string) => string) | undefined } = {}) {
  const { platform, raw } = nodeSqlitePlatform<DB>();
  raw.exec(`
    CREATE TABLE counters (id TEXT PRIMARY KEY, n INTEGER NOT NULL, ownerId TEXT, live INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE parents (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE children (id TEXT PRIMARY KEY, name TEXT NOT NULL,
      parentId TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE);
    CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL,
      i INTEGER, f REAL, t TEXT, b BLOB, x, c TEXT COLLATE NOCASE, r TEXT COLLATE RTRIM);
  `);
  const inner = inMode(platform, "batch");
  const batches: Sent[] = [];
  const counted: Platform<DB> = {
    ...inner,
    probe: opts.probe,
    batch: async (statements) => {
      batches.push(statements);
      try {
        return await inner.batch!(statements);
      } catch (error) {
        if (!opts.rename) throw error;
        throw new Error(opts.rename((error as Error).message));
      }
    },
  };
  const store = createStore<DB>(config(opts.hooks), counted);
  const db = counted.db as any;
  const all = (table: keyof DB): Promise<any[]> => db.selectFrom(table).selectAll().orderBy("id").execute();
  const made = async <T>(res: Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>) => {
    const done = await res;
    if (!done.ok) throw new Error(done.error.message);
    return done.value;
  };
  return { platform: counted, store, db, all, made, batches };
}

const caught = (p: Promise<unknown>) => p.then(() => undefined, (error) => error);

/** Lets `count` blocks all reach the same point before any of them goes on. */
function meeting(count: number) {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((done) => (release = done));
  return async () => {
    if (++arrived === count) release();
    await all;
  };
}

const outcomes = (done: PromiseSettledResult<unknown>[]) => ({
  won: done.filter((r) => r.status === "fulfilled").length,
  lost: done.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])),
});

describe("isolation: two blocks on one row", () => {
  it("update against update: one commits, the other is a conflict, and the row is the winner's", async () => {
    const { store, all, made } = setup();
    const { id } = await made(store.counters.create({ n: 0 }, system));
    const meet = meeting(2);
    const block = (n: number) =>
      store.transaction(async (tx) => {
        await tx.counters.get(id, system);
        await tx.counters.update(id, { n }, system);
        await tx.things.create({ name: `by ${n}` }, system);
        await meet();
        return n;
      });
    const done = await Promise.allSettled([block(1), block(2)]);
    const { won, lost } = outcomes(done);
    expect([won, lost.length]).toEqual([1, 1]);
    expect(lost[0]).toBeInstanceOf(TransactionError);
    expect(lost[0].cause).toMatchObject({ kind: "conflict" });
    const winner = (done.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<number>).value;
    expect(await all("counters")).toMatchObject([{ n: winner }]);
    expect(await all("things")).toMatchObject([{ name: `by ${winner}` }]);
  });

  it("update against delete, and delete against delete: exactly one commits, and the state is its own", async () => {
    for (const [first, second] of [["update", "delete"], ["delete", "update"], ["delete", "delete"]] as const) {
      const { store, all, made } = setup();
      const { id } = await made(store.counters.create({ n: 0 }, system));
      const meet = meeting(2);
      const block = (what: "update" | "delete") =>
        store.transaction(async (tx) => {
          const res = what === "update" ? await tx.counters.update(id, { n: 7 }, system) : await tx.counters.delete(id, system);
          expect(res.ok).toBe(true);
          await tx.things.create({ name: what }, system);
          await meet();
          return what;
        });
      const done = await Promise.allSettled([block(first), block(second)]);
      const { won, lost } = outcomes(done);
      expect([won, lost.length]).toEqual([1, 1]);
      expect(lost[0].cause).toMatchObject({ kind: "conflict" });
      // Either may win: production D1 does not commit in the order they were started.
      const winner = (done.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<string>).value;
      expect(await all("counters")).toMatchObject(winner === "update" ? [{ n: 7 }] : []);
      expect(await all("things")).toMatchObject([{ name: winner }]);
    }
  });

  it("two creates with the same id: one row, and the loser wrote nothing else", async () => {
    for (const probe of [true, false]) {
      const { store, all } = setup({ hooks: { beforeCreate: (row) => ({ ...row, id: "same" }) }, probe });
      const meet = meeting(2);
      const block = (n: number) =>
        store.transaction(async (tx) => {
          expect(await tx.counters.get("same", system)).toMatchObject({ error: { kind: "not-found" } });
          const res = await tx.counters.create({ n }, system);
          expect(res.ok).toBe(true);
          await tx.things.create({ name: `by ${n}` }, system);
          await meet();
          return n;
        });
      const done = await Promise.allSettled([block(1), block(2)]);
      const { won, lost } = outcomes(done);
      expect([won, lost.length]).toEqual([1, 1]);
      expect(lost[0].cause).toMatchObject({ kind: "conflict" });
      const winner = (done.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<number>).value;
      expect(await all("counters")).toMatchObject([{ id: "same", n: winner }]);
      expect(await all("things")).toMatchObject([{ name: `by ${winner}` }]);
    }
  });

  it("read, add one, write, from many blocks at once: the count is the number of commits", async () => {
    const blocks = onD1 ? 8 : 25;
    for (const probe of [true, false]) {
      const { store, all, made } = setup({ probe });
      const { id } = await made(store.counters.create({ n: 0 }, system));
      let committed = 0;
      // Rounds of blocks that all read before any writes, until every block has counted once.
      let waiting = blocks;
      for (let round = 0; waiting > 0 && round < blocks + 1; round++) {
        const meet = meeting(waiting);
        const done = await Promise.allSettled(
          Array.from({ length: waiting }, () =>
            store.transaction(async (tx) => {
              const read = await tx.counters.get(id, system);
              if (!read.ok) throw new Error("setup");
              await meet();
              await tx.counters.update(id, { n: read.value.n + 1 }, system);
            }),
          ),
        );
        const { won, lost } = outcomes(done);
        for (const error of lost) expect(error.cause).toMatchObject({ kind: "conflict" });
        expect(won).toBe(1); // exactly one of those that read the same value
        committed += won;
        waiting -= won;
      }
      expect(committed).toBe(blocks);
      expect(await all("counters")).toMatchObject([{ n: blocks }]);
    }
  });

  it("single updates at once with no block: each either lands or is a conflict, none is lost", async () => {
    const { store, all, made } = setup();
    const rows = await Promise.all(Array.from({ length: 5 }, () => made(store.counters.create({ n: 0 }, system))));
    const done = await Promise.all(
      rows.flatMap(({ id }) => Array.from({ length: 6 }, (_, i) => store.counters.update(id, { n: i + 1 }, system))),
    );
    for (const res of done) if (!res.ok) expect(res.error.kind).toBe("conflict");
    expect(done.filter((r) => r.ok).length).toBeGreaterThanOrEqual(5);
    const landed = new Map<string, number[]>();
    for (const res of done) if (res.ok) landed.set(res.value.id, [...(landed.get(res.value.id) ?? []), res.value.n]);
    // The stored value is one that a successful update wrote.
    for (const row of await all("counters")) expect(landed.get(row.id)).toContain(row.n);
  });
});

describe("isolation: what a write relied on", () => {
  it("a rule that held for the row as read does not let the write land once the owner changed", async () => {
    for (const probe of [true, false]) {
      // The owner changes after the rule was checked: in a block, and in a single update's after hook.
      let meanwhile = async () => {};
      const { store, db, all, made } = setup({ probe, hooks: { afterUpdate: () => meanwhile() } });
      const { id } = await made(store.counters.create({ n: 0, ownerId: "ann" }, system));
      const moved = () => db.updateTable("counters").set({ ownerId: "bob" }).execute();

      const res = store.transaction(async (tx) => {
        expect((await tx.counters.update(id, { n: 1 }, ann)).ok).toBe(true);
        await tx.things.create({ name: "with it" }, system);
        await moved();
      });
      expect((await caught(res)).cause).toMatchObject({ kind: "conflict" });
      expect(await all("counters")).toMatchObject([{ n: 0, ownerId: "bob" }]);
      expect(await all("things")).toEqual([]);

      await db.updateTable("counters").set({ ownerId: "ann" }).execute();
      meanwhile = moved;
      expect(await store.counters.update(id, { n: 2 }, ann)).toMatchObject({ ok: false, error: { kind: "conflict" } });
      expect(await all("counters")).toMatchObject([{ n: 0, ownerId: "bob" }]);
    }
  });

  it("the owner changing between the outer check and the write's own read is forbidden, not written", async () => {
    const { store, db, all, made } = setup();
    const { id } = await made(store.counters.create({ n: 0, ownerId: "ann" }, system));
    const res = await store.counters.update(
      id,
      async () => {
        await db.updateTable("counters").set({ ownerId: "bob" }).execute();
        return { n: 9 };
      },
      ann,
    );
    expect(res).toMatchObject({ ok: false, error: { kind: "forbidden" } });
    expect(await all("counters")).toMatchObject([{ n: 0, ownerId: "bob" }]);
  });

  it("a relation target deleted meanwhile: relation-not-found and nothing written, probe on or off", async () => {
    for (const probe of [true, false]) {
      const { store, db, all, made } = setup({ probe });
      const parent = await made(store.parents.create({ name: "p" }, system));
      const res = store.transaction(async (tx) => {
        await tx.things.create({ name: "first" }, system);
        expect((await tx.children.create({ parentId: parent.id, name: "c" }, system)).ok).toBe(true);
        await db.deleteFrom("parents").execute();
        await tx.things.create({ name: "last" }, system).catch(() => {});
      });
      const error = await caught(res);
      expect(error).toBeInstanceOf(TransactionError);
      expect(JSON.stringify(error.cause ?? error.message)).toContain("relation-not-found");
      expect(await all("children")).toEqual([]);
      expect(await all("things")).toEqual([]);
    }
  });

  it("a target replaced by another row with the same id still counts as there", async () => {
    const { store, db, all, made } = setup();
    const parent = await made(store.parents.create({ name: "p" }, system));
    await store.transaction(async (tx) => {
      await tx.children.create({ parentId: parent.id, name: "c" }, system);
      await db.updateTable("parents").set({ name: "renamed" }).execute();
    });
    expect(await all("children")).toHaveLength(1);
  });

  it("a row not found and then created by someone else: the create fails on its key, nothing partial", async () => {
    const { store, db, all } = setup({ hooks: { beforeCreate: (row) => ({ ...row, id: "k" }) } });
    const res = store.transaction(async (tx) => {
      expect(await tx.counters.get("k", system)).toMatchObject({ error: { kind: "not-found" } });
      await tx.things.create({ name: "with it" }, system);
      await db.insertInto("counters").values({ id: "k", n: 5 }).execute();
      await tx.counters.create({ n: 1 }, system); // the probe sees the other row
    });
    expect(await caught(res)).toBeInstanceOf(TransactionError);
    expect(await all("counters")).toMatchObject([{ id: "k", n: 5 }]);
    expect(await all("things")).toEqual([]);
  });

  it("a unique name checked by list and then taken by someone else stops the commit", async () => {
    const { store, db, all } = setup({ probe: false });
    const res = store.transaction(async (tx) => {
      const seen = await tx.parents.list({ ...system, where: { name: "p" } });
      expect(seen.ok && seen.value.rows).toEqual([]);
      await tx.things.create({ name: "with it" }, system);
      await tx.parents.create({ name: "p" }, system);
      await db.insertInto("parents").values({ id: "other", name: "p" }).execute();
    });
    expect((await caught(res)).cause).toMatchObject({ kind: "conflict", fields: [{ name: "name" }] });
    expect(await all("parents")).toMatchObject([{ id: "other" }]);
    expect(await all("things")).toEqual([]);
  });

  it("NOT guarded: a list is not; children added after the block listed none stay when the parent goes", async () => {
    // What the README says a block cannot rely on. Here the schema's cascade removes the child.
    const { store, db, all, made } = setup();
    const parent = await made(store.parents.create({ name: "p" }, system));
    await store.transaction(async (tx) => {
      const none = await tx.children.list({ ...system, where: { parentId: parent.id } });
      expect(none.ok && none.value.rows).toEqual([]);
      await db.insertInto("children").values({ id: "late", parentId: parent.id, name: "late" }).execute();
      expect((await tx.parents.delete(parent.id, system)).ok).toBe(true);
    });
    expect(await all("parents")).toEqual([]);
    expect(await all("children")).toEqual([]); // ON DELETE CASCADE; without it the child would be an orphan
  });
});

describe("isolation: guards at the start of the batch", () => {
  it("read, write, read again, write again on one row: one guard, on the row as first read", async () => {
    const { store, all, made, batches } = setup({ probe: false });
    const { id } = await made(store.counters.create({ n: 1 }, system));
    batches.length = 0;
    await store.transaction(async (tx) => {
      const first = await made(tx.counters.get(id, system));
      await tx.counters.update(id, { n: first.n + 1 }, system);
      const second = await made(tx.counters.get(id, system));
      expect(second.n).toBe(2);
      await tx.counters.update(id, { n: second.n * 10 }, system);
    });
    expect(await all("counters")).toMatchObject([{ n: 20 }]);
    expect(batches.map((b) => b.length)).toEqual([3]); // one guard and two updates
  });

  it("a row the block made, changed and removed needs no guard and raises no conflict", async () => {
    const { store, all, batches } = setup({ probe: false });
    await store.transaction(async (tx) => {
      const made = await tx.counters.create({ n: 1 }, system);
      if (!made.ok) throw new Error("setup");
      expect(await tx.counters.update(made.value.id, { n: 2 }, system)).toMatchObject({ value: { n: 2, live: true } });
      expect((await tx.counters.delete(made.value.id, system)).ok).toBe(true);
      expect(await tx.counters.get(made.value.id, system)).toMatchObject({ error: { kind: "not-found" } });
      expect(await tx.counters.update(made.value.id, { n: 3 }, system)).toMatchObject({ error: { kind: "not-found" } });
      const kept = await tx.counters.create({ n: 5 }, system);
      if (!kept.ok) throw new Error("setup");
      await tx.counters.update(kept.value.id, { n: 6 }, system);
      return "done"; // not the failed update above, which was looked at
    }).catch((error) => expect(error.message).toContain("failed inside a transaction"));
    expect(await all("counters")).toEqual([]); // the not-found update was a failed write
    expect(batches).toEqual([]);

    await store.transaction(async (tx) => {
      const made = await tx.counters.create({ n: 1 }, system);
      if (!made.ok) throw new Error("setup");
      await tx.counters.update(made.value.id, { n: 2 }, system);
      await tx.counters.delete(made.value.id, system);
      const kept = await tx.counters.create({ n: 5 }, system);
      if (!kept.ok) throw new Error("setup");
      await tx.counters.update(kept.value.id, { n: 6 }, system);
    });
    expect(await all("counters")).toMatchObject([{ n: 6 }]);
    expect(batches.map((b) => b.length)).toEqual([5]); // five writes, no guard
  });

  it("deleting a stored row and making it again in one block keeps the guard on the old row", async () => {
    const { store, db, all, made } = setup({ hooks: { beforeCreate: (row) => ({ ...row, id: "k" }) } });
    await made(store.counters.create({ n: 1 }, system));
    await store.transaction(async (tx) => {
      await tx.counters.delete("k", system);
      expect((await tx.counters.create({ n: 2 }, system)).ok).toBe(true);
    });
    expect(await all("counters")).toMatchObject([{ id: "k", n: 2 }]);

    const res = store.transaction(async (tx) => {
      await tx.counters.delete("k", system);
      await tx.counters.create({ n: 3 }, system);
      await db.updateTable("counters").set({ n: 99 }).execute();
    });
    expect((await caught(res)).cause).toMatchObject({ kind: "conflict" });
    expect(await all("counters")).toMatchObject([{ id: "k", n: 99 }]);
  });

  it("a child read after the block deleted its parent: the cascade does not make the guard fail", async () => {
    const { store, all, made } = setup();
    const parent = await made(store.parents.create({ name: "p" }, system));
    const child = await made(store.children.create({ parentId: parent.id, name: "c" }, system));
    await store.transaction(async (tx) => {
      await tx.parents.delete(parent.id, system);
      // The cascade has not run: the child is still read, as the README says.
      expect((await tx.children.get(child.id, system)).ok).toBe(true);
      // And an update of it reports success, and writes nothing.
      expect((await tx.children.update(child.id, { name: "renamed" }, system)).ok).toBe(true);
      await tx.things.create({ name: "kept" }, system);
    });
    expect(await all("parents")).toEqual([]);
    expect(await all("children")).toEqual([]);
    expect(await all("things")).toHaveLength(1);
  });
});

describe("isolation: a guard compares every column", () => {
  const long = "long ".repeat(8_000); // D1 takes a statement of up to 100 KB
  // [column, stored value as SQL, a change someone else makes]
  const cases: [string, string, string][] = [
    ["t", "NULL", "''"],
    ["t", "''", "NULL"],
    ["t", "'abc'", "'ABC'"],
    ["t", "'abc'", "'abc '"],
    ["t", "'007'", "'7'"],
    ["t", "'1e3'", "'1000'"],
    ["t", "'é'", "'e'"],
    ["t", `'${long}'`, `'${long}!'`],
    ["i", "0", "NULL"],
    ["i", "NULL", "0"],
    ["i", "1", "0"],
    ["i", "9007199254740991", "9007199254740990"],
    ["i", "-9007199254740991", "9007199254740991"],
    ["f", "0.1", "0.10000000000000002"],
    ["f", "1e300", "1.0000000000000002e300"],
    ["f", "-2.5", "2.5"],
    ["x", "'5'", "5"],
    ["x", "5", "5.5"],
    ["x", "NULL", "''"],
    ["b", "x'00ff10'", "x'00ff11'"],
    ["b", "x'00ff10'", "NULL"],
    ["b", "x''", "x'00'"],
    ["name", "'n'", "'m'"],
    // Columns that compare loosely: a change their collation calls equal is still a change.
    ["c", "'abc'", "'ABC'"],
    ["r", "'abc'", "'abc '"],
  ];

  it("a row that did not change never conflicts, whatever its values", async () => {
    const { store, db, all } = setup();
    for (const [i, [column, value]] of cases.entries()) {
      const id = `r${i}`;
      await db.executeQuery(raw(`INSERT INTO things (id, name, ${column === "name" ? "i" : column}) VALUES ('${id}', 'n', ${column === "name" ? "1" : value})`));
      expect(await store.things.update(id, { name: "again" }, system), `${column} = ${value.slice(0, 20)}`).toMatchObject({ ok: true });
    }
    expect((await all("things")).every((row) => row.name === "again")).toBe(true);
  });

  it("a change of one column by someone else is a conflict, whichever column", async () => {
    const { store, db, all } = setup();
    for (const [i, [column, value, change]] of cases.entries()) {
      const id = `r${i}`;
      const why = `${column}: ${value.slice(0, 20)} -> ${change.slice(0, 20)}`;
      await db.executeQuery(raw(`INSERT INTO things (id, name, ${column === "name" ? "i" : column}) VALUES ('${id}', 'n', ${column === "name" ? "1" : value})`));
      const res = store.transaction(async (tx) => {
        expect((await tx.things.get(id, system)).ok, why).toBe(true);
        await tx.parents.create({ name: `based on ${id}` }, system);
        await db.executeQuery(raw(`UPDATE things SET ${column} = ${change} WHERE id = '${id}'`));
      });
      expect((await caught(res))?.cause, why).toMatchObject({ kind: "conflict" });
    }
    expect(await all("parents")).toEqual([]);
  });

  it("an integer too large for a JavaScript number: writes to that row are refused, never wrongly made", async () => {
    const { store, db, all } = setup();
    await db.executeQuery(raw(`INSERT INTO things (id, name, i) VALUES ('big', 'n', 9007199254740993)`));
    const res = await store.things.update("big", { name: "again" }, system);
    expect(res).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(res.ok || res.error.message).toContain("too large");
    expect(await store.things.delete("big", system)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(await all("things")).toMatchObject([{ name: "n" }]);
    // A neighbouring value reads as the same number: it must not pass for it.
    const block = store.transaction(async (tx) => {
      await tx.things.get("big", system);
      await tx.parents.create({ name: "based on big" }, system);
    });
    expect((await caught(block))?.cause).toMatchObject({ kind: "conflict" });
    expect(await all("parents")).toEqual([]);
  });
});

describe("isolation: a value that cannot be compared", () => {
  it("stops the write: a platform whose db turns JSON text into objects", async () => {
    const { platform, db, all } = setup();
    const parsing = { ...platform, db: platform.db.withPlugin(new ParseJSONResultsPlugin()) };
    const store = createStore<DB>(config(), parsing);
    await db.executeQuery(raw(`INSERT INTO things (id, name, t) VALUES ('j', 'n', '{"a":1}')`));
    const res = store.things.update("j", { name: "again" }, system);
    await expect(res).rejects.toThrow(TransactionError);
    await expect(res).rejects.toThrow("things.t holds a value (object) that cannot be checked");
    // A block that catches the failed read gets no unguarded row to write on, the second time either.
    await store.transaction(async (tx) => {
      await expect(tx.things.get("j", system)).rejects.toThrow("cannot be checked");
      await expect(tx.things.update("j", { name: "again" }, system)).rejects.toThrow("cannot be checked");
      await expect(tx.things.delete("j", system)).rejects.toThrow("cannot be checked");
    }).catch(() => {});
    expect(await all("things")).toMatchObject([{ name: "n" }]);
  });
});

describe("isolation: the probe keeps nothing", () => {
  it("probed writes and then a rollback leave the database as it was", async () => {
    const { store, all, made, batches } = setup();
    const parent = await made(store.parents.create({ name: "p" }, system));
    const { id } = await made(store.counters.create({ n: 1 }, system));
    const before = { counters: await all("counters"), parents: await all("parents") };
    batches.length = 0;
    const res = store.transaction(async (tx) => {
      await tx.counters.update(id, { n: 2 }, system);
      await tx.counters.create({ n: 3 }, system);
      await tx.children.create({ parentId: parent.id, name: "c" }, system);
      await tx.parents.delete(parent.id, system);
      // After four probes, and before any commit:
      expect({ counters: await all("counters"), parents: await all("parents") }).toEqual(before);
      expect(await all("children")).toEqual([]);
      throw new Error("undo");
    });
    await expect(res).rejects.toThrow("undo");
    expect(batches).toHaveLength(4);
    // Every probe ends with the statement that always fails, and it has no condition.
    for (const batch of batches) {
      const last = batch.at(-1)!;
      expect(last.sql).not.toMatch(/case|where|exists/i);
      expect(last.sql).toContain("json_extract");
      expect(String(last.parameters[0])).toContain(":probe");
    }
    expect({ counters: await all("counters"), parents: await all("parents") }).toEqual(before);
    expect(await all("children")).toEqual([]);
  });

  it("a probe whose last statement did not fail is reported, and the block stops", async () => {
    // A `batch` that swallows the error of the last statement: nothing here can undo it.
    const { platform } = setup();
    const lenient: Platform<DB> = { ...platform, batch: (s) => platform.batch!(s.slice(0, -1)) };
    const store = createStore<DB>(config(), lenient);
    const res = store.transaction(async (tx) => {
      await tx.things.create({ name: "a" }, system);
      await tx.things.create({ name: "b" }, system);
    });
    await expect(res).rejects.toThrow("cannot run transactions as batches");
  });
});

describe("isolation: errors that are not recognised fail closed", () => {
  const reworded = [
    (message: string) => message.replace(/bad JSON path: '[^']*'/, "bad JSON path"),
    (message: string) => message.replace(/bad JSON path: '[^']*'/, "JSON path error near ''"),
    () => "D1_ERROR: internal error",
    () => "integer overflow",
  ];

  it("a failed guard under another wording: an error, never a success, and nothing written", async () => {
    for (const rename of reworded) {
      for (const probe of [true, false]) {
        let meanwhile = async () => {};
        const { store, db, all, made } = setup({ rename, probe, hooks: { afterUpdate: () => meanwhile() } });
        const { id } = await made(store.counters.create({ n: 0 }, system));
        meanwhile = () => db.updateTable("counters").set({ ownerId: "x" }).execute();
        // A single write: its commit is the batch that fails.
        const single = await caught(store.counters.update(id, { n: 1 }, system));
        expect(single).toBeInstanceOf(Error);
        meanwhile = async () => {};
        const block = store.transaction(async (tx) => {
          await tx.counters.get(id, system);
          await db.updateTable("counters").set({ ownerId: "y" }).execute();
          await tx.things.create({ name: "a" }, system);
          await tx.things.create({ name: "b" }, system);
        });
        expect(await caught(block)).toBeInstanceOf(Error);
        expect(await all("counters")).toMatchObject([{ n: 0, ownerId: "y" }]);
        expect(await all("things")).toEqual([]);
      }
    }
  });

  it("says so when the error looks like a guard that lost its name", async () => {
    const { store, db, made } = setup({ rename: reworded[0], probe: false });
    const { id } = await made(store.counters.create({ n: 0 }, system));
    const block = store.transaction(async (tx) => {
      await tx.counters.update(id, { n: 1 }, system);
      await db.updateTable("counters").set({ ownerId: "y" }).execute();
    });
    const error = await caught(block);
    expect(error).toBeInstanceOf(TransactionError);
    expect(error.message).toContain("not recognised");
    expect(error.message).toContain("nothing was written");
  });

  it("with the probe on and its error reworded, every probed write throws and nothing is written", async () => {
    const { store, all } = setup({ rename: reworded[0] });
    const block = store.transaction(async (tx) => {
      await tx.things.create({ name: "a" }, system);
    });
    const error = await caught(block);
    expect(error).toBeInstanceOf(TransactionError);
    expect(error.message).toContain("not recognised");
    expect(await all("things")).toEqual([]);
  });

  it("text that looks like a guard's name in user data or in another error is not taken for one", async () => {
    const { store, db, all, made } = setup();
    // In data: stored and compared like any other text.
    const thing = await made(store.things.create({ name: "bad JSON path: 'aerie:guard:0' aerie:probe" }, system));
    expect(await store.things.update(thing.id, { name: "aerie:guard:1" }, system)).toMatchObject({ ok: true });
    await made(store.parents.create({ name: "aerie:guard:0" }, system));
    expect(await store.parents.create({ name: "aerie:guard:0" }, system)).toMatchObject({
      ok: false,
      error: { kind: "conflict", message: "already taken: name" },
    });

    // In an error of the database's own: thrown as it is, not reported as a conflict of some row.
    await db.executeQuery(
      raw(`CREATE TRIGGER no_zero BEFORE INSERT ON counters WHEN NEW.n = 0
           BEGIN SELECT RAISE(ABORT, 'no: ''aerie:guard:0'' aerie:probe'); END`),
    );
    const { id } = await made(store.counters.create({ n: 1 }, system));
    const block = store.transaction(async (tx) => {
      await tx.counters.get(id, system); // guard 0 of this block
      await tx.things.create({ name: "a" }, system);
      await tx.counters.create({ n: 0 }, system);
      await tx.things.create({ name: "b" }, system);
    });
    const error = await caught(block);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TransactionError);
    expect(error.message).toContain("aerie:guard:0");
    expect(await all("things")).toMatchObject([{ id: thing.id }]);
    expect(await all("counters")).toHaveLength(1);
  });
});

describe("isolation: how many writes are probed", () => {
  it("`probeLimit` sets it, 25 when left out", async () => {
    const batchesFor = async (probeLimit: number | undefined, writes: number) => {
      const { platform, batches } = setup();
      const store = createStore<DB>(config(), { ...platform, probeLimit });
      await store.transaction(async (tx: TxStore<DB>) => {
        for (let i = 0; i < writes; i++) await tx.things.create({ name: `t${i}` }, system);
      });
      return batches.length; // the probes, and the commit
    };
    expect(await batchesFor(0, 4)).toBe(1);
    expect(await batchesFor(2, 4)).toBe(3);
    expect(await batchesFor(undefined, 27)).toBe(26);
    if (!onD1) expect(await batchesFor(40, 42)).toBe(41);
  });

  it("NaN or a negative `probeLimit` means the default, not zero", async () => {
    const batchesFor = async (probeLimit: number) => {
      const { platform, batches } = setup();
      const store = createStore<DB>(config(), { ...platform, probeLimit });
      await store.transaction(async (tx: TxStore<DB>) => {
        for (let i = 0; i < 27; i++) await tx.things.create({ name: `t${i}` }, system);
      });
      return batches.length; // 25 probes, and the commit
    };
    expect(await batchesFor(Number.NaN)).toBe(26);
    expect(await batchesFor(-1)).toBe(26);
  });
});

describe("isolation: what the probe costs", () => {
  /** Batches and statements sent by a block of `writes` creates after one read. */
  async function cost(writes: number, probe: boolean) {
    const { store, made, batches } = setup({ probe });
    const { id } = await made(store.counters.create({ n: 0 }, system));
    batches.length = 0;
    await store.transaction(async (tx: TxStore<DB>) => {
      await tx.counters.get(id, system);
      for (let i = 0; i < writes; i++) await tx.things.create({ name: `t${i}` }, system);
    });
    return [batches.length, batches.reduce((sum, b) => sum + b.length, 0)];
  }

  it("statements sent grow with the square of the writes until the probe stops, then by one a write", async () => {
    // One guard, then for write k of a probed block: the guard, k writes and the failing statement.
    expect(await cost(10, true)).toEqual([11, 86]);
    expect(await cost(10, false)).toEqual([1, 11]);
    if (onD1) return; // the larger blocks are many round trips
    expect(await cost(50, true)).toEqual([26, 426]);
    expect(await cost(50, false)).toEqual([1, 51]);
    expect(await cost(200, true)).toEqual([26, 576]);
    expect(await cost(200, false)).toEqual([1, 201]);
  });
});

function raw(sql: string) {
  return { sql, parameters: [], query: { kind: "RawNode" } } as never;
}
