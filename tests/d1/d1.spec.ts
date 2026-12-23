// What only a real D1 can show: its error messages, its column values and what
// it refuses.

import { afterAll, describe, expect, it } from "vitest";
import { disposeLocalD1, localD1Platform } from "./local-d1.ts";
import { defineConfig, defineEntity } from "../../src/engine/entity.ts";
import { createStore, TransactionError } from "../../src/engine/store.ts";
import type { DbOf } from "../../src/engine/types.ts";

afterAll(disposeLocalD1);

const system = { auth: "system" } as const;

const users = defineEntity("users", {
  fields: {
    email: "string",
    nick: { type: "string", required: false },
    admin: { type: "bool", default: false },
    age: { type: "int", required: false },
  },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
});
const config = defineConfig({ jwt: { secret: "unused" }, entities: [users] });

function setup() {
  const { platform, raw } = localD1Platform<DbOf<typeof config>>();
  // `nick` is optional in the config and NOT NULL in the table.
  raw.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, nick TEXT NOT NULL DEFAULT '',
    admin INTEGER NOT NULL, age INTEGER)`);
  return { platform, store: createStore<DbOf<typeof config>>(config, platform) };
}

describe("on local D1", () => {
  it("a duplicate unique value is a conflict naming the column, on create and update", async () => {
    const { store } = setup();
    const taken = { kind: "conflict", message: "already taken: email", fields: [{ name: "email", problem: "already taken" }] };
    await store.users.create({ email: "a@x.io" }, system);
    expect(await store.users.create({ email: "a@x.io" }, system)).toEqual({ ok: false, error: taken });

    const other = await store.users.create({ email: "b@x.io" }, system);
    if (!other.ok) throw new Error(other.error.message);
    expect(await store.users.update(other.value.id, { email: "a@x.io" }, system)).toEqual({ ok: false, error: taken });
  });

  it("a NOT NULL refusal is invalid and names the field", async () => {
    const { store } = setup();
    expect(await store.users.create({ email: "a@x.io", nick: null }, system)).toEqual({
      ok: false,
      error: {
        kind: "invalid",
        message: "field nick must not be null",
        fields: [{ name: "nick", problem: "must not be null" }],
      },
    });
  });

  it("booleans come back as true and false", async () => {
    const { store } = setup();
    for (const admin of [true, false]) {
      const made = await store.users.create({ email: `${admin}@x.io`, admin }, system);
      if (!made.ok) throw new Error(made.error.message);
      expect(made.value.admin).toBe(admin);
      const read = await store.users.get(made.value.id, system);
      expect(read.ok && read.value.admin).toBe(admin);
    }
    const admins = await store.users.list({ ...system, where: { admin: true } });
    expect(admins.ok && admins.value.rows.map((r) => [r.email, r.admin])).toEqual([["true@x.io", true]]);
  });

  it("lists with `where ... in`, one page after another", async () => {
    const { store } = setup();
    for (let age = 1; age <= 7; age++) await store.users.create({ email: `${age}@x.io`, age }, system);
    const pages: (number | null | undefined)[][] = [];
    let cursor: string | null = null;
    do {
      const res: Awaited<ReturnType<typeof store.users.list>> = await store.users.list({
        ...system,
        where: { age: { in: [1, 3, 4, 6, 7] } },
        orderBy: "-age",
        limit: 2,
        cursor,
      });
      if (!res.ok) throw new Error(res.error.message);
      pages.push(res.value.rows.map((r) => r.age));
      cursor = res.value.nextCursor;
    } while (cursor);
    expect(pages).toEqual([[7, 6], [4, 3], [1]]);
  });

  // D1 has no interactive transactions: a transaction is one batch, with guards
  // that read D1's "bad JSON path" message (src/engine/unit.ts).
  it("runs store.transaction as a batch: all rows or none", async () => {
    const { platform, store } = setup();
    expect(platform.transactions).toBe("batch");
    const both = await store.transaction(async (tx) => {
      await tx.users.create({ email: "a@x.io" }, system);
      return tx.users.create({ email: "b@x.io" }, system);
    });
    expect(both.ok).toBe(true);
    const neither = await store.transaction(async (tx) => {
      await tx.users.create({ email: "c@x.io" }, system);
      return tx.users.create({ email: "a@x.io" }, system);
    });
    expect(neither).toMatchObject({ ok: false, error: { kind: "conflict" } });
    const emails = await platform.db.selectFrom("users").select("email").orderBy("email").execute();
    expect(emails).toEqual([{ email: "a@x.io" }, { email: "b@x.io" }]);
  });

  it("names a failed guard from D1's error", async () => {
    const { platform, store } = setup();
    const made = await store.users.create({ email: "a@x.io" }, system);
    if (!made.ok) throw new Error(made.error.message);
    const res = store.transaction(async (tx) => {
      await tx.users.update(made.value.id, { age: 1 }, system);
      await platform.db.updateTable("users").set({ age: 2 }).execute();
    });
    await expect(res).rejects.toThrow(TransactionError);
    await expect(res).rejects.toMatchObject({
      cause: { kind: "conflict", message: `users '${made.value.id}' was changed by another request` },
    });
  });

  it("leaves no row when a single write's after hook throws", async () => {
    const { platform } = setup();
    const failing = defineConfig({
      jwt: { secret: "unused" },
      entities: [{ ...users, hooks: { afterCreate: () => Promise.reject(new Error("boom")) } }],
    });
    const store = createStore<DbOf<typeof config>>(failing, platform);
    await expect(store.users.create({ email: "a@x.io" }, system)).rejects.toThrow("boom");
    expect(await platform.db.selectFrom("users").selectAll().execute()).toEqual([]);
  });
});
