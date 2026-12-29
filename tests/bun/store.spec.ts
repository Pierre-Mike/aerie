// The store suites (store, validation, list, list-fuzz, transaction, testing, rule-writes, unit, unit-isolation, create-tables, migrations and the rest) and the storage ones on bun:sqlite. Run with `bun test` (bunfig.toml points it
// here). vitest does not see this file: it only includes *.test.ts.
//
// Those files run unchanged: bun maps its "vitest" import to
// bun:test, and the Node adapter that helpers.ts imports is swapped for the Bun
// one, so better-sqlite3 is never loaded.

/// <reference path="./bun-test-module.d.ts" />
import { mock } from "bun:test";
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { sql } from "kysely";
import { bunSqlitePlatform } from "../../src/adapters/bun-sqlite.ts";
import { uniqueConflict } from "../../src/engine/conflict.ts";
import { defineEntity } from "../../src/engine/entity.ts";
import { createTables } from "../../src/testing.ts";

mock.module("../../src/adapters/node-sqlite.ts", () => ({
  nodeSqlitePlatform: bunSqlitePlatform,
}));
await import("../store.test.ts");
await import("../validation.test.ts");
await import("../list.test.ts");
await import("../list-fuzz.test.ts");
await import("../transaction.test.ts");
await import("../testing.test.ts");
await import("../rule-writes.test.ts");
await import("../unit.test.ts");
await import("../unit-isolation.test.ts");
await import("../list-default-order.test.ts");
await import("../datetime.test.ts");
await import("../include-cap.test.ts");
await import("../unique.test.ts");
await import("../four-defaults-review.test.ts");
await import("../storage.test.ts");
await import("../storage-adapters.test.ts");
await import("../sigv4.test.ts");
await import("../create-tables.test.ts");
await import("../migrations.test.ts");

describe("bun:sqlite adapter", () => {
  type T = { parent: { id: string }; child: { id: string; parentId: string } };

  function tables() {
    const { platform, raw } = bunSqlitePlatform<T>();
    raw.exec(`
      CREATE TABLE parent (id TEXT PRIMARY KEY);
      CREATE TABLE child (id TEXT PRIMARY KEY, parentId TEXT NOT NULL REFERENCES parent(id));
    `);
    return { db: platform.db, raw };
  }

  it("is what the store suite above ran on", async () => {
    const { nodeSqlitePlatform } = await import("../../src/adapters/node-sqlite.ts");
    expect((nodeSqlitePlatform().raw as unknown) instanceof Database).toBe(true);
  });

  it("createTables takes its raw database, and is done when it returns", () => {
    const { raw } = bunSqlitePlatform();
    const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;
    const done: void = createTables(raw, [defineEntity("notes", { fields: { text: "string" }, policies })]);
    expect(done).toBeUndefined();
    expect(raw.query("select name from sqlite_master where type = 'table'").all()).toEqual([{ name: "notes" }]);
  });

  it("a unique failure from bun:sqlite is recognised by the store's check", async () => {
    const { db } = tables();
    await db.insertInto("parent").values({ id: "p" }).execute();
    const error = await db.insertInto("parent").values({ id: "p" }).execute().catch((e) => e);
    expect(uniqueConflict(error)).toEqual({
      message: "already taken: id",
      fields: [{ name: "id", problem: "already taken" }],
    });
  });

  it("enforces foreign keys", async () => {
    const { db } = tables();
    let message = "";
    await db.insertInto("child").values({ id: "c", parentId: "ghost" }).execute()
      .catch((e: Error) => { message = e.message; });
    expect(message).toContain("FOREIGN KEY");
  });

  it("reports affected rows and returns rows from returning", async () => {
    const { db } = tables();
    const row = await db.insertInto("parent").values({ id: "p" }).returningAll().executeTakeFirst();
    expect(row).toEqual({ id: "p" });
    const res = await db.deleteFrom("parent").where("id", "=", "p").executeTakeFirst();
    expect(res.numDeletedRows).toBe(1n);
  });

  it("rolls back a failed transaction while other queries wait their turn", async () => {
    const { db } = tables();
    const failed = db.transaction().execute(async (trx) => {
      await trx.insertInto("parent").values({ id: "gone" }).execute();
      await sql`select 1`.execute(trx);
      throw new Error("boom");
    });
    const after = db.insertInto("parent").values({ id: "kept" }).execute();
    await Promise.all([failed.catch(() => {}), after]);
    expect(await db.selectFrom("parent").selectAll().execute()).toEqual([{ id: "kept" }]);
  });

  it("streams rows and lists tables", async () => {
    const { db } = tables();
    await db.insertInto("parent").values([{ id: "a" }, { id: "b" }]).execute();
    const ids: string[] = [];
    for await (const row of db.selectFrom("parent").selectAll().orderBy("id").stream()) ids.push(row.id);
    expect(ids).toEqual(["a", "b"]);
    const names = (await db.introspection.getTables()).map((t) => t.name).sort();
    expect(names).toEqual(["child", "parent"]);
  });
});

describe("aerie/store on Bun", () => {
  it("loads no native addon", () => {
    // A fresh process, so only what aerie/store pulls in is loaded.
    const script = `await import("aerie/store"); console.log(JSON.stringify(Object.keys(require.cache)));`;
    const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(child.status).toBe(0);
    const loaded: string[] = JSON.parse(child.stdout);
    expect(loaded.some((p) => p.endsWith("/src/engine/store.ts"))).toBe(true);
    expect(loaded.filter((p) => p.endsWith(".node") || p.includes("better-sqlite3"))).toEqual([]);
  });
});
