// `unique: true` on a field: `testStore` makes the index, a duplicate is a
// `conflict`, and a table without the index refuses writes. Also run on
// bun:sqlite and local D1.

import { describe, it, expect } from "vitest";
import { sql, type KyselyPlugin } from "kysely";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { testStore, testToken } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore, type Result, type TxStore } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { fieldsFrom } from "../src/engine/drizzle.ts";
import { uniqueConflict } from "../src/engine/conflict.ts";
import { inMode, MODES, type Mode } from "./batch-platform.ts";
import { seededPlatform } from "./helpers.ts";
import type { DbOf } from "../src/engine/types.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

const cfg = defineConfig({
  jwt: { secret: SECRET },
  entities: [
    defineEntity("users", {
      fields: {
        name: "string",
        email: { type: "string", unique: true },
        nick: { type: "string", required: false, unique: true },
      },
      policies,
    }),
  ],
});
type DB = DbOf<typeof cfg>;

const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};
const anon = { auth: null };
const ann = { name: "ann", email: "ann@example.com" };
const bob = { name: "bob", email: "bob@example.com" };
const taken = (field: string) => ({
  ok: false,
  error: { kind: "conflict", message: `already taken: ${field}`, fields: [{ name: field, problem: "already taken" }] },
});

/** A transaction per write, its probe on and off where writes go as one batch. */
const WAYS: [string, Mode, boolean][] = MODES.flatMap((mode): [string, Mode, boolean][] =>
  mode === "batch"
    ? [["batch, probe on", mode, true], ["batch, probe off", mode, false]]
    : [["interactive", mode, true]],
);

describe.each(WAYS)("a unique field, %s", (_, mode, probe) => {
  async function open() {
    const made = await testStore(cfg);
    const platform = { ...inMode(made.platform, mode), probe };
    const store = createStore<DB>(cfg, platform);
    const count = async () => must(await store.users.list(anon)).rows.length;
    return { store, platform, count };
  }

  it("a duplicate on create or update is a conflict that names the field", async () => {
    const { store, count } = await open();
    must(await store.users.create({ ...ann, nick: "a" }, anon));
    const second = must(await store.users.create(bob, anon));
    expect(await store.users.create({ ...bob, email: ann.email }, anon)).toEqual(taken("email"));
    expect(await store.users.create({ ...bob, email: "c@example.com", nick: "a" }, anon)).toEqual(taken("nick"));
    expect(await store.users.update(second.id, { email: ann.email }, anon)).toEqual(taken("email"));
    expect(await store.users.update(second.id, { nick: "a" }, anon)).toEqual(taken("nick"));
    // A row may keep its own value.
    must(await store.users.update(second.id, { email: bob.email }, anon));
    expect(await count()).toBe(2);
  });

  it("lets several rows leave an optional unique field null", async () => {
    const { store, count } = await open();
    must(await store.users.create(ann, anon));
    must(await store.users.create({ ...bob, nick: null }, anon));
    must(await store.users.create({ name: "c", email: "c@example.com", nick: null }, anon));
    expect(await count()).toBe(3);
  });

  it("rolls a transaction back, for a row already there and for two in the block", async () => {
    const { store, count } = await open();
    must(await store.users.create(ann, anon));
    for (const [first, second] of [
      [bob, ann],
      [bob, { ...bob, name: "again" }],
    ] as const) {
      const block = store.transaction(async (tx: TxStore<DB>) => {
        must(await tx.users.create(first, anon));
        return tx.users.create(second, anon);
      });
      // With no probe a batch learns of it at the commit, and the block rejects.
      if (mode === "batch" && !probe) await expect(block).rejects.toMatchObject({ cause: { kind: "conflict" } });
      else expect(await block).toEqual(taken("email"));
      expect(await count()).toBe(1);
    }
  });

  it("is a 409 over HTTP", async () => {
    const { platform } = await open();
    const app = buildApp(cfg, platform);
    const headers = { Authorization: `Bearer ${await testToken({ sub: "a" }, SECRET)}` };
    const post = () => app.request("/api/users", { method: "POST", headers, body: JSON.stringify(ann) });
    expect((await post()).status).toBe(201);
    const again = await post();
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "already taken: email", fields: taken("email").error.fields });
  });
});

it("reads D1's production wording of a unique failure", () => {
  const error = new Error(
    "D1_ERROR: UNIQUE constraint failed: users.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
  );
  expect(uniqueConflict(error)).toEqual({
    message: "already taken: email",
    fields: [{ name: "email", problem: "already taken" }],
  });
});

describe.each(WAYS)("a unique field with no index in the table, %s", (_, mode, probe) => {
  /** The users table as `columns` declares it, and a count of the index checks. */
  async function open(columns: string, ...indexes: string[]) {
    const platform = seededPlatform<DB>(false);
    const db = platform.db as any;
    await sql`drop table posts`.execute(db);
    await sql`drop table users`.execute(db);
    await sql.raw(`create table users (id text primary key, name text not null, ${columns})`).execute(db);
    for (const index of indexes) await sql.raw(index).execute(db);
    let checks = 0;
    const counting: KyselyPlugin = {
      transformQuery: ({ node }) => {
        if (JSON.stringify(node).includes("pragma_index_list")) checks++;
        return node;
      },
      transformResult: async ({ result }) => result,
    };
    const watched = { ...inMode(platform, mode), probe, db: db.withPlugin(counting) };
    return { db, store: createStore<DB>(cfg, watched), platform: watched, checks: () => checks };
  }

  const rows = async (db: any) => (await sql`select id from users`.execute(db)).rows.length;

  it("refuses writes, naming the SQL to run, until the index is there", async () => {
    const { db, store, checks } = await open("email text not null, nick text unique");
    const message =
      'users.email is declared unique, but the table has no unique index on it, so nothing was written. Run: CREATE UNIQUE INDEX "users_email_unique" ON "users" ("email");';
    await expect(store.users.create(ann, anon)).rejects.toThrow(message);
    await expect(store.transaction((tx: TxStore<DB>) => tx.users.create(ann, anon))).rejects.toThrow(message);
    expect(await rows(db)).toBe(0);
    // Reads are not held back.
    expect((await store.users.list(anon)).ok).toBe(true);
    await sql`insert into users values ('u', 'u', 'u@example.com', null)`.execute(db);
    await expect(store.users.update("u", { name: "x" }, anon)).rejects.toThrow(message);
    await sql.raw('CREATE UNIQUE INDEX "users_email_unique" ON "users" ("email");').execute(db);
    must(await store.users.create(ann, anon));
    expect(checks()).toBeGreaterThan(0);
  });

  it("does not take a compound or a partial index for it", async () => {
    for (const index of [
      "create unique index i on users (email, name)",
      "create unique index i on users (email) where name != ''",
      "create index i on users (email)",
    ]) {
      const { store } = await open("email text not null, nick text unique", index);
      await expect(store.users.create(ann, anon), index).rejects.toThrow(/users\.email is declared unique/);
    }
  });

  it("checks once for a database, however many stores and writes", async () => {
    const { store, platform, checks } = await open("email text not null unique, nick text unique");
    const first = must(await store.users.create(ann, anon));
    must(await store.users.update(first.id, { name: "x" }, anon));
    must(await createStore<DB>(cfg, platform).users.create(bob, anon));
    expect(checks()).toBe(1);
  });
});

describe("fieldsFrom", () => {
  it("picks up a column's .unique()", () => {
    const table = sqliteTable("t", {
      id: text("id").primaryKey(),
      email: text("email").notNull().unique(),
      nick: text("nick").unique(),
      name: text("name").notNull(),
    });
    expect(fieldsFrom(table)).toEqual({
      email: { type: "string", unique: true },
      nick: { type: "string", required: false, unique: true },
      name: "string",
    });
  });
});
