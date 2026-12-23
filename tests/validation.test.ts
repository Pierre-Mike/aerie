// Every write is validated, and a failure names the field. Also run on
// bun:sqlite (see tests/bun). The `@ts-expect-error` lines and `Equal` checks
// are type tests: `tsc --noEmit` fails if they stop holding.

import { describe, it, expect } from "vitest";
import { sql } from "kysely";
import { sql as drizzleSql } from "drizzle-orm";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { SECRET, seededPlatform, token, bearer } from "./helpers.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { fieldsFrom } from "../src/engine/drizzle.ts";
import { uniqueConflict } from "../src/engine/conflict.ts";
import { ClientError, createClient } from "../src/client.ts";
import type { Cfg, DbOf, InputOf } from "../src/engine/types.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const holds = <T extends true>() => {};

const jwt = { secret: SECRET, userIdClaim: "sub", roleClaim: "role" };
const system = { auth: "system" } as const;
const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

const items = defineEntity("items", {
  fields: {
    sku: "string",
    qty: "int",
    status: { type: "string", default: "new" },
    note: { type: "string", required: false },
    priority: { type: "int", required: false, default: 3 },
    photo: { type: "file", required: false },
    due: { type: "datetime", required: false },
  },
  policies,
  timestamps: true,
});
const cfg = defineConfig({ jwt, entities: [items] });
type DB = DbOf<typeof cfg>;

const single = {
  jwt,
  entities: { items: { fields: items.fields, policies, timestamps: true } },
} satisfies Cfg;

async function platformWithItems<D = DB>() {
  const platform = seededPlatform<D>(false);
  await sql`CREATE TABLE items (
    id TEXT PRIMARY KEY, sku TEXT NOT NULL UNIQUE, qty INTEGER NOT NULL, status TEXT NOT NULL,
    note TEXT, priority INTEGER, photo TEXT, due TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
  )`.execute(platform.db);
  return platform;
}
const open = async () => createStore<DB>(cfg, await platformWithItems());
const item = { sku: "a-1", qty: 2 };

function must<T>(res: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!res.ok) throw new Error(`expected ok, got ${JSON.stringify(res.error)}`);
  return res.value;
}
const problems = (res: { ok: boolean; error?: { kind: string; fields?: unknown } }) =>
  res.ok ? null : [res.error!.kind, res.error!.fields];

describe("validation on create", () => {
  it("two bad fields produce two entries in `fields`", async () => {
    const res = await (await open()).items.create({ sku: 7, qty: "x" } as never, system);
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "invalid",
        message: "field sku expected string, got number",
        fields: [
          { name: "sku", problem: "expected string, got number" },
          { name: "qty", problem: "expected int, got string" },
        ],
      },
    });
  });

  it("a missing optional field with a default is stored with the default", async () => {
    const store = await open();
    const { id } = must(await store.items.create(item, system));
    expect(must(await store.items.get(id, system))).toMatchObject({
      status: "new",
      priority: 3,
      note: null,
    });
  });

  it("a file field round-trips through create and get", async () => {
    const store = await open();
    const { id } = must(await store.items.create({ ...item, photo: "alice/abc" }, system));
    expect(must(await store.items.get(id, system)).photo).toBe("alice/abc");

    const bad = await store.items.create({ ...item, photo: 1 } as never, system);
    expect(problems(bad)).toEqual(["invalid", [{ name: "photo", problem: "expected file, got number" }]]);
  });

  it.each(["2024-02-29T00:00Z", "2024-05-01T10:30Z", "2024-05-01T10:30:00.123+02:00"])(
    "datetime accepts %s",
    async (due) => {
      expect((await (await open()).items.create({ ...item, due }, system)).ok).toBe(true);
    },
  );

  it.each(["2023-02-29T00:00Z", "2024-13-01T00:00Z", "2024-05-01T25:00Z"])("datetime rejects %s, which does not exist", async (due) => {
    const res = await (await open()).items.create({ ...item, due }, system);
    const problem = "is not a date and time that exists, or is outside the years 0000 to 9999 in UTC";
    expect(problems(res)).toEqual(["invalid", [{ name: "due", problem }]]);
  });

  it.each(["tomorrow", "2024-05-01 10:30:00", "05/01/2024", "2024-05-01T10:30:00+02", "2024-05-01T10:30:00z"])(
    "datetime rejects %s",
    async (due) => {
      const res = await (await open()).items.create({ ...item, due }, system);
      expect(problems(res)).toEqual([
        "invalid",
        [{ name: "due", problem: "expected datetime (ISO 8601 with a zone, such as 2024-05-01T10:30:00Z), got string" }],
      ]);
    },
  );
});

describe("validation on update", () => {
  it("a wrong-typed value returns invalid and writes nothing", async () => {
    const store = await open();
    const row = must(await store.items.create(item, system));
    const res = await store.items.update(row.id, { sku: "b-2", qty: "many" } as never, system);
    expect(problems(res)).toEqual(["invalid", [{ name: "qty", problem: "expected int, got string" }]]);
    expect(must(await store.items.get(row.id, system))).toMatchObject({ sku: "a-1", qty: 2 });
  });

  it("does not require absent fields; null clears an optional field only", async () => {
    const store = await open();
    const row = must(await store.items.create({ ...item, note: "n" }, system));
    expect(must(await store.items.update(row.id, { note: null }, system))).toMatchObject({
      note: null,
      qty: 2,
    });
    const res = await store.items.update(row.id, { qty: null } as never, system);
    expect(problems(res)).toEqual(["invalid", [{ name: "qty", problem: "expected int, got null" }]]);
  });

  it("a patch of undefined values writes nothing", async () => {
    const store = await open();
    const row = must(await store.items.create(item, system));
    const res = must(await store.items.update(row.id, { sku: undefined as never }, system));
    expect(res.updatedAt).toBe(row.updatedAt);
  });
});

describe("conflict", () => {
  it("a duplicate unique value returns conflict on create and update", async () => {
    const store = await open();
    must(await store.items.create(item, system));
    const other = must(await store.items.create({ sku: "b-2", qty: 1 }, system));
    const conflict = {
      ok: false,
      error: {
        kind: "conflict",
        message: "already taken: sku",
        fields: [{ name: "sku", problem: "already taken" }],
      },
    };

    expect(await store.items.create(item, system)).toEqual(conflict);
    expect(await store.items.update(other.id, { sku: "a-1" }, system)).toEqual(conflict);
    expect(must(await store.items.get(other.id, system)).sku).toBe("b-2");
  });

  it("is 409 over HTTP, and invalid is 400 with `fields`", async () => {
    const app = buildApp(cfg, await platformWithItems());
    const headers = bearer(await token({ sub: "alice" }));
    const post = (body: unknown) =>
      app.request("/api/items", { method: "POST", headers, body: JSON.stringify(body) });

    expect((await post(item)).status).toBe(201);
    const taken = await post(item);
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({
      error: "already taken: sku",
      fields: [{ name: "sku", problem: "already taken" }],
    });
    const bad = await post({ sku: "c" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: "missing field: qty",
      fields: [{ name: "qty", problem: "missing" }],
    });
  });

  it("reads D1's message, and leaves other errors alone", () => {
    const d1 = new Error("D1_ERROR: UNIQUE constraint failed: t.a, t.b: SQLITE_CONSTRAINT");
    expect(uniqueConflict(d1)?.message).toBe("already taken: a, b");
    expect(uniqueConflict(new Error("UNIQUE constraint failed: index 'i'"))?.fields).toEqual([]);
    expect(uniqueConflict(new Error("NOT NULL constraint failed: t.a"))).toBeNull();
  });

  it("other driver errors still throw", async () => {
    // No table at all.
    const store = createStore<DB>(cfg, seededPlatform<DB>(false));
    await expect(store.items.create(item, system)).rejects.toThrow("no such table");
  });
});

describe("timestamps", () => {
  it("fills both on create, bumps updatedAt on update, ignores the caller's values", async () => {
    const store = await open();
    const sent = { ...item, createdAt: "1999-01-01", updatedAt: 5 };
    const row = must(await store.items.create(sent as never, system));
    expect(row.createdAt).toBe(row.updatedAt);
    expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
    expect(row.createdAt.startsWith("1999")).toBe(false);

    await new Promise((done) => setTimeout(done, 5));
    const next = must(await store.items.update(row.id, { qty: 3, createdAt: "1999-01-01" } as never, system));
    expect(next.createdAt).toBe(row.createdAt);
    expect(next.updatedAt > row.updatedAt).toBe(true);
  });
});

describe("bool fields", () => {
  const lists = defineEntity("lists", {
    fields: { name: "string", archived: { type: "bool", default: false } },
    policies,
    relations: { tasks: { kind: "hasMany", target: "tasks", fk: "listId" } },
  });
  const tasks = defineEntity("tasks", {
    fields: {
      listId: "string",
      done: "bool",
      starred: { type: "bool", required: false },
    },
    policies: { ...policies, read: { rule: "row.done == false" } },
    relations: { list: { kind: "belongsTo", target: "lists", fk: "listId" } },
  });
  const boolCfg = defineConfig({ jwt, entities: [lists, tasks] });
  type Bools = DbOf<typeof boolCfg>;

  async function openBools() {
    const platform = seededPlatform<Bools>(false);
    await sql`CREATE TABLE lists (id TEXT PRIMARY KEY, name TEXT NOT NULL, archived INTEGER NOT NULL)`.execute(
      platform.db,
    );
    await sql`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, listId TEXT NOT NULL REFERENCES lists(id), done INTEGER NOT NULL, starred INTEGER
    )`.execute(platform.db);
    return { platform, store: createStore<Bools>(boolCfg, platform) };
  }

  it("are stored as 1 or 0 and read back as true or false, on every path", async () => {
    const { platform, store } = await openBools();
    const list = must(await store.lists.create({ name: "home" }, system));
    expect(list.archived).toBe(false); // the default
    const task = must(await store.tasks.create({ listId: list.id, done: false, starred: true }, system));
    expect(task).toMatchObject({ done: false, starred: true });

    const stored = await sql<{ done: unknown; starred: unknown }>`SELECT done, starred FROM tasks`.execute(
      platform.db,
    );
    expect(stored.rows).toEqual([{ done: 0, starred: 1 }]);

    expect(must(await store.tasks.get(task.id, system))).toMatchObject({ done: false, starred: true });
    expect(must(await store.tasks.list(system)).rows[0]).toMatchObject({ done: false, starred: true });
    const withTasks = must(await store.lists.get(list.id, { ...system, include: ["tasks"] }));
    expect(withTasks).toMatchObject({ archived: false, tasks: [{ done: false, starred: true }] });
    const withList = must(await store.tasks.get(task.id, { ...system, include: ["list"] }));
    expect(withList).toMatchObject({ list: { archived: false } });

    const cleared = must(await store.tasks.update(task.id, { done: true, starred: null }, system));
    expect(cleared).toMatchObject({ done: true, starred: null });
    expect(must(await store.lists.update(list.id, { archived: true }, system)).archived).toBe(true);
  });

  it("a policy rule can compare a bool field to true or false", async () => {
    const { store } = await openBools();
    const list = must(await store.lists.create({ name: "home" }, system));
    const open = must(await store.tasks.create({ listId: list.id, done: false }, system));
    const done = must(await store.tasks.create({ listId: list.id, done: true }, system));
    const anyone = { auth: null };

    expect(must(await store.tasks.list(anyone)).rows.map((t) => t.id)).toEqual([open.id]);
    expect((await store.tasks.get(done.id, anyone)).ok).toBe(false);
    const included = must(await store.lists.get(list.id, { ...anyone, include: ["tasks"] }));
    expect((included as unknown as { tasks: { id: string }[] }).tasks.map((t) => t.id)).toEqual([open.id]);
  });

  it("still rejects 1 and 0 from a caller", async () => {
    const { store } = await openBools();
    const res = await store.lists.create({ name: "x", archived: 1 } as never, system);
    expect(problems(res)).toEqual(["invalid", [{ name: "archived", problem: "expected bool, got number" }]]);
  });
});

describe("what the table refuses", () => {
  // `level` is optional in the config (the database has a default for it), but
  // the column is NOT NULL. `owner` is a column the config does not know.
  const gauges = defineEntity("gauges", {
    fields: { name: "string", level: { type: "int", required: false } },
    policies,
  });
  const gaugeCfg = defineConfig({ jwt, entities: [gauges] });
  type Gauges = DbOf<typeof gaugeCfg>;

  async function gaugePlatform(owner = "") {
    const platform = seededPlatform<Gauges>(false);
    await sql`CREATE TABLE gauges (id TEXT PRIMARY KEY, name TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 4 ${sql.raw(owner)})`.execute(
      platform.db,
    );
    return platform;
  }
  const levelNull = [{ name: "level", problem: "must not be null" }];

  it("null for a NOT NULL column is invalid and names the field, on create and update", async () => {
    const store = createStore<Gauges>(gaugeCfg, await gaugePlatform());
    const row = must(await store.gauges.create({ name: "a" }, system));
    expect(must(await store.gauges.get(row.id, system)).level).toBe(4);

    const created = await store.gauges.create({ name: "b", level: null }, system);
    expect(created).toEqual({
      ok: false,
      error: { kind: "invalid", message: "field level must not be null", fields: levelNull },
    });
    expect(problems(await store.gauges.update(row.id, { level: null }, system))).toEqual(["invalid", levelNull]);
    expect(must(await store.gauges.list(system)).rows).toHaveLength(1);
  });

  it("is a 400 over HTTP, with no SQL in the body", async () => {
    const app = buildApp(gaugeCfg, await gaugePlatform());
    const res = await app.request("/api/gauges", {
      method: "POST",
      headers: bearer(await token({ sub: "alice" })),
      body: JSON.stringify({ name: "b", level: null }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "field level must not be null", fields: levelNull });
  });

  it("a NOT NULL column that is not a field still throws", async () => {
    const store = createStore<Gauges>(gaugeCfg, await gaugePlatform(", owner TEXT NOT NULL"));
    await expect(store.gauges.create({ name: "a" }, system)).rejects.toThrow("NOT NULL constraint failed");
  });

  it("a driver error reaches an HTTP client as a bare 500", async () => {
    const app = buildApp(gaugeCfg, seededPlatform<Gauges>(false)); // no table
    const res = await app.request("/api/gauges", {
      method: "POST",
      headers: bearer(await token({ sub: "alice" })),
      body: JSON.stringify({ name: "a" }),
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/gauges|table|sql/i);
  });
});

describe("odd input", () => {
  it("a body that is not an object is invalid", async () => {
    const store = await open();
    for (const body of [null, "x", [item]]) {
      const res = await store.items.create(body as never, system);
      expect(res).toEqual({
        ok: false,
        error: { kind: "invalid", message: "expected an object of fields", fields: [] },
      });
    }
  });

  it("int rejects fractions and numbers too large to hold exactly", async () => {
    const store = await open();
    for (const qty of [1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await store.items.create({ ...item, qty }, system);
      expect(problems(res)).toEqual(["invalid", [{ name: "qty", problem: "expected int, got number" }]]);
    }
  });
});

describe("typed client", () => {
  it("throws a ClientError carrying the status, the message and `fields`", async () => {
    const app = buildApp(cfg, await platformWithItems());
    const c = createClient<DB>("http://localhost", {
      token: await token({ sub: "alice" }),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        app.request(String(input), init)) as typeof fetch,
    });
    await c.items.create(item);

    const taken = await c.items.create(item).catch((e: unknown) => e);
    expect(taken).toBeInstanceOf(ClientError);
    expect(taken).toMatchObject({
      status: 409,
      error: "already taken: sku",
      fields: [{ name: "sku", problem: "already taken" }],
      message: "create items failed: 409 already taken: sku",
    });

    const bad = await c.items.create({ sku: "b", qty: "x" } as never).catch((e: unknown) => e);
    expect(bad).toMatchObject({
      status: 400,
      fields: [{ name: "qty", problem: "expected int, got string" }],
    });
  });
});

describe("row and input types", () => {
  type Single = DbOf<typeof single>;

  it("optional, defaulted and timestamp columns, in both config shapes", () => {
    holds<Equal<DB["items"]["note"], string | null | undefined>>();
    holds<Equal<DB["items"]["status"], string>>();
    holds<Equal<DB["items"]["photo"], string | null | undefined>>();
    holds<Equal<DB["items"]["createdAt"], string>>();
    holds<Equal<Single["items"]["note"], string | null | undefined>>();
    holds<Equal<Single["items"]["createdAt"], string>>();
    holds<
      Equal<keyof InputOf<DB["items"]>, "sku" | "qty" | "status" | "note" | "priority" | "photo" | "due">
    >();
    holds<Equal<keyof InputOf<Single["items"]>, keyof InputOf<DB["items"]>>>();
  });

  it("create may leave out optional and defaulted fields, and nothing else", async () => {
    // Type-checked only: never called.
    const _types = async () => {
      const a = await createStore<DB>(cfg, seededPlatform<DB>()).items.create(item, system);
      const b = createStore<Single>(single, seededPlatform<Single>()).items;
      await b.create(item, system);
      // @ts-expect-error: qty is required
      await b.create({ sku: "x" }, system);
      // @ts-expect-error: timestamps are filled by the store
      await b.create({ ...item, createdAt: "2024-01-01" }, system);
      const c = createClient<DB>("http://x").items;
      await c.create(item);
      // @ts-expect-error: sku is required
      await c.create({ qty: 1 });
      // @ts-expect-error: note is a string
      await c.update("1", { note: 1 });
      // @ts-expect-error: note may be absent
      if (a.ok) a.value.note.length;
    };
    expect(Object.keys(single.entities)).toEqual(["items"]);
  });

  it("no timestamps, no columns", () => {
    const plain = defineEntity("plain", { fields: { a: "string" }, policies });
    const plainCfg = defineConfig({ jwt, entities: [plain] });
    holds<Equal<keyof DbOf<typeof plainCfg>["plain"], "id" | "a">>();
  });
});

describe("fieldsFrom", () => {
  const table = sqliteTable("t", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    nick: text("nick"),
    status: text("status").notNull().default("new"),
    rank: integer("rank").default(1),
    slug: text("slug").notNull().$defaultFn(() => "x"),
    since: integer("since", { mode: "timestamp" }).default(new Date("2024-01-01T00:00:00Z")),
  });

  it("carries notNull and defaults across", () => {
    const fields = fieldsFrom(table);
    expect(fields["name"]).toBe("string");
    expect(fields["nick"]).toEqual({ type: "string", required: false });
    expect(fields["status"]).toEqual({ type: "string", required: true, default: "new" });
    expect(fields["rank"]).toEqual({ type: "int", required: false, default: 1 });
    expect(fields["slug"]).toBe("string");
    expect(fields["since"]).toEqual({
      type: "datetime",
      required: false,
      default: "2024-01-01T00:00:00.000Z",
    });
  });

  it("leaves an SQL default to the database", () => {
    // drizzle-orm's own `sql`, not Kysely's.
    const id = text("id").primaryKey();
    const at = text("at").default(drizzleSql`CURRENT_TIMESTAMP`);
    expect(fieldsFrom(sqliteTable("u", { id, at }))["at"]).toEqual({ type: "string", required: false });
    // On a notNull column the row from `create` would lack a value its type promises.
    const set = text("set").notNull().default(drizzleSql`CURRENT_TIMESTAMP`);
    expect(() => fieldsFrom(sqliteTable("v", { id, set }))).toThrow(/column "set" of table "v" is notNull with an SQL default/);
  });
});
