// The test kit: tables made from the config, seeding, and the runtime's own
// SQLite. Also run on bun:sqlite by tests/bun/store.spec.ts.

import { describe, it, expect } from "vitest";
import { sql } from "kysely";
import { seed, testAuth, testStore } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import type { Platform } from "../src/engine/platform.ts";

const open = { create: "authenticated", read: "public", update: "public", delete: "public" } as const;

const owners = defineEntity("owners", { fields: { name: "string" }, policies: open });
const items = defineEntity("items", {
  fields: {
    title: "string",
    count: "int",
    done: { type: "bool", default: false },
    due: { type: "datetime", required: false },
    cover: { type: "file", required: false },
    ownerId: "string",
    order: { type: "string", required: false }, // an SQL keyword as a name
  },
  policies: open,
  relations: { owner: { kind: "belongsTo", target: "owners", fk: "ownerId" } },
  timestamps: true,
});
const cfg = defineConfig({ jwt: { secret: "s" }, entities: [owners, items] });
const system = { auth: "system" } as const;

const columns = async (platform: Platform<any>, table: string) =>
  (await sql<{ name: string; type: string; notnull: number; pk: number }>`
    select name, type, "notnull", pk from pragma_table_info(${table})
  `.execute(platform.db)).rows.map((c) => [c.name, c.type.toLowerCase(), c.notnull, c.pk]);

describe("testStore", () => {
  it("creates a column for each field, id and the timestamps", async () => {
    const { platform } = await testStore(cfg);
    expect(await columns(platform, "items")).toEqual([
      ["id", "text", 1, 1],
      ["title", "text", 1, 0],
      ["count", "integer", 1, 0],
      ["done", "integer", 1, 0], // required, with a default: never null
      ["due", "text", 0, 0],
      ["cover", "text", 0, 0],
      ["ownerId", "text", 1, 0],
      ["order", "text", 0, 0],
      ["createdAt", "text", 1, 0],
      ["updatedAt", "text", 1, 0],
    ]);
  });

  it("reads back what it wrote, bools as true and false", async () => {
    const { store } = await testStore(cfg);
    const { owners: [ann] } = await seed(store, { owners: [{ name: "ann" }] });
    const input = { title: "a", count: 2, ownerId: ann!.id, due: "2026-01-02T00:00:00.000Z", cover: "k" };
    const { items: [row] } = await seed(store, { items: [input] });
    const res = await store.items.get(row!.id, system);
    expect(res).toEqual({ ok: true, value: { ...row, order: null } });
    expect(row).toMatchObject({ ...input, done: false });
  });

  it("gives an empty database each time", async () => {
    const first = await testStore(cfg);
    await seed(first.store, { owners: [{ name: "ann" }] });
    const second = await testStore(cfg);
    const res = await second.store.owners.list(system);
    expect(res.ok && res.value.rows).toEqual([]);
  });

  it("leaves the policies on for callers", async () => {
    const { store } = await testStore(cfg);
    const anonymous = await store.owners.create({ name: "x" }, { auth: null });
    expect(anonymous.ok ? null : anonymous.error.kind).toBe("denied");
    expect((await store.owners.create({ name: "x" }, { auth: testAuth({ userId: "u" }) })).ok).toBe(true);
  });
});

describe("seed", () => {
  it("returns the rows under their keys, in order", async () => {
    const { store } = await testStore(cfg);
    const rows = await seed(store, { owners: [{ name: "ann" }, { name: "ben" }] });
    expect(rows.owners.map((o) => o.name)).toEqual(["ann", "ben"]);
  });

  it("throws at the first bad row, naming it, and keeps the earlier ones", async () => {
    const { store } = await testStore(cfg);
    await expect(
      seed(store, { owners: [{ name: "ann" }, { name: 1 as unknown as string }, { name: "cat" }] }),
    ).rejects.toThrow("seed: owners[1]: invalid: field name expected string, got number");
    const res = await store.owners.list(system);
    expect(res.ok && res.value.rows.map((o) => o.name)).toEqual(["ann"]);
  });

  it("checks belongsTo targets", async () => {
    const { store } = await testStore(cfg);
    await expect(seed(store, { items: [{ title: "a", count: 1, ownerId: "nobody" }] })).rejects.toThrow(
      "seed: items[0]: relation-not-found",
    );
  });

  it("names an entity the store does not have", async () => {
    const { store } = await testStore(cfg);
    await expect(seed(store, { nope: [] } as never)).rejects.toThrow("seed: no entity 'nope'");
  });
});
