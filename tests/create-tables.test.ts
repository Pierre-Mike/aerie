// `createTables`: the tables `testStore` makes, in a database the caller opened.
// Also run on bun:sqlite by tests/bun/store.spec.ts.

import { describe, it, expect } from "vitest";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import { createTables, testStore } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore } from "../src/engine/store.ts";
import type { DbOfList } from "../src/engine/entity.ts";

const open = { create: "public", read: "public", update: "public", delete: "public" } as const;
const system = { auth: "system" } as const;

const owners = defineEntity("owners", {
  fields: { name: { type: "string", unique: true }, nick: { type: "string", required: false } },
  policies: open,
});
const items = defineEntity("items", {
  fields: { title: "string", count: "int", done: { type: "bool", default: false }, ownerId: "string" },
  policies: open,
  timestamps: true,
});

type Raw = ReturnType<typeof nodeSqlitePlatform>["raw"];
const schema = (raw: Raw) =>
  raw.prepare("select type, name, sql from sqlite_master where name not like 'sqlite_%' order by type, name").all();

describe("createTables", () => {
  it("makes the tables and indexes testStore makes", async () => {
    const { platform, raw } = nodeSqlitePlatform<DbOfList<[typeof owners, typeof items]>>();
    createTables(raw, [owners, items]);

    const kit = await testStore(defineConfig({ jwt: { secret: "s" }, entities: [owners, items] }));
    const fromKit = await kit.platform.db.introspection.getTables();
    expect(await platform.db.introspection.getTables()).toEqual(fromKit);
    expect((schema(raw) as { name: string }[]).map((row) => row.name)).toEqual([
      "items_createdAt_id",
      "owners_name_unique",
      "items",
      "owners",
    ]);

    const store = createStore(defineConfig({ jwt: { secret: "s" }, entities: [owners, items] }), platform);
    expect((await store.owners.create({ name: "ann" }, system)).ok).toBe(true);
    expect(await store.owners.create({ name: "ann" }, system)).toMatchObject({ error: { kind: "conflict" } });
  });

  it("is called once per list of entities, on the same database", async () => {
    const { platform, raw } = nodeSqlitePlatform<DbOfList<[typeof owners, typeof items]>>();
    createTables(raw, [owners]);
    createTables(raw, [items]);
    const names = (await platform.db.introspection.getTables()).map((table) => table.name).sort();
    expect(names).toEqual(["items", "owners"]);
  });

  it("called again, keeps the tables and their rows", async () => {
    const { platform, raw } = nodeSqlitePlatform<DbOfList<[typeof owners, typeof items]>>();
    createTables(raw, [owners, items]);
    const store = createStore(defineConfig({ jwt: { secret: "s" }, entities: [owners, items] }), platform);
    await store.owners.create({ name: "ann" }, system);
    const before = schema(raw);

    createTables(raw, [owners, items]);
    createTables(raw, [items]);
    expect(schema(raw)).toEqual(before);
    const kept = await store.owners.list(system);
    expect(kept.ok && kept.value.rows.map((row) => row.name)).toEqual(["ann"]);
  });

  it("keeps a table a migration made with the same columns, and adds the missing index", () => {
    const { raw } = nodeSqlitePlatform();
    raw.exec("CREATE TABLE `owners` (`id` TEXT PRIMARY KEY NOT NULL, `name` TEXT NOT NULL, `nick` TEXT)");
    createTables(raw, [owners]);
    expect((schema(raw) as { name: string }[]).map((row) => row.name)).toEqual(["owners_name_unique", "owners"]);
  });

  it.each([
    ["a column of another type", "id TEXT PRIMARY KEY NOT NULL, name INTEGER NOT NULL, nick TEXT", "name is integer not null, the entity wants text not null"],
    ["a column that may be null", "id TEXT PRIMARY KEY NOT NULL, name TEXT, nick TEXT", "name is text, the entity wants text not null"],
    ["a missing column", "id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL", "nick is missing, the entity wants text"],
    ["a column that is no field", "id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, nick TEXT, age INTEGER", "age is not a field"],
  ])("throws for a table with %s, naming the table, and changes nothing", (_, columns, problem) => {
    const { raw } = nodeSqlitePlatform();
    raw.exec(`CREATE TABLE owners (${columns})`);
    raw.prepare("INSERT INTO owners (id, name) VALUES (?, ?)").run("o1", "ann");
    const before = schema(raw);

    // `items` comes first and is fine: it must not be made either.
    let message = "";
    try {
      createTables(raw, [items, owners]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("createTables: the table 'owners' is already in the database");
    expect(message).toContain(problem);
    expect(schema(raw)).toEqual(before);
    expect(raw.prepare("select id from owners").all()).toEqual([{ id: "o1" }]);
    // The savepoint is gone: the database takes a transaction of its own again.
    raw.exec("BEGIN; COMMIT");
  });

  it("works inside a transaction the caller began", () => {
    const { raw } = nodeSqlitePlatform();
    raw.exec("BEGIN");
    createTables(raw, [owners]);
    raw.exec("ROLLBACK");
    expect(schema(raw)).toEqual([]);
  });
});
