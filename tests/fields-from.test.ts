// `fieldsFrom(table)` is typed: a config built from manifests gives the row
// types hand-written fields give, with no `DB` type written by hand. The
// `Equal` checks and `@ts-expect-error` lines are type tests: `tsc --noEmit`
// fails if they stop holding. Each one sits beside the run-time value it
// describes, so the types say what the code does.

import { describe, it, expect } from "vitest";
import { sql as drizzleSql, type Table } from "drizzle-orm";
import { blob, customType, integer, numeric, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore, type Store } from "../src/engine/store.ts";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import { fieldsFrom } from "../src/engine/drizzle.ts";
import { createClient } from "../src/client.ts";
import { seed, testStore } from "../src/testing.ts";
import type { DbOf, FieldDef, InputOf } from "../src/engine/types.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const holds = <T extends true>() => {};
/** The keys a caller may leave out. */
type Optional<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];

const jwt = { secret: "at-least-32-bytes-of-secret-for-hs256!!" };
const system = { auth: "system" } as const;
const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

// The two manifests of llms.txt, a little wider.
const usersTable = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
});
const users = defineEntity("users", {
  fields: fieldsFrom(usersTable),
  policies,
  relations: { orders: { kind: "hasMany", target: "orders", fk: "buyerId" } },
});

const ordersTable = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  quantity: integer("quantity").notNull(),
  paid: integer("paid", { mode: "boolean" }).notNull().default(false),
  note: text("note"),
  dueAt: text("dueAt"),
  receipt: text("receipt"),
  buyerId: text("buyerId").notNull(),
  createdAt: text("createdAt").notNull(),
  updatedAt: text("updatedAt").notNull(),
});
const orders = defineEntity("orders", {
  fields: {
    ...fieldsFrom(ordersTable),
    dueAt: { type: "datetime", required: false }, // overrides the column's "string"
    receipt: { type: "file", required: false },
    gift: { type: "bool", default: false }, // added beside the spread
  },
  timestamps: true,
  policies,
  relations: { buyer: { kind: "belongsTo", target: "users", fk: "buyerId" } },
  uses: [users],
  hooks: {
    // The hook's store is typed from the table too.
    beforeCreate: async (row, ctx) => {
      const _typed = async () => {
        const buyer = await ctx.store.users.get("x", system);
        if (buyer.ok) holds<Equal<typeof buyer.value.name, string>>();
        // @ts-expect-error: quantity is a number
        await ctx.store.orders.update("x", { quantity: "2" }, system);
      };
      return row;
    },
  },
});

const cfg = defineConfig({ jwt, entities: [users, orders] });
type DB = DbOf<typeof cfg>;
type Order = DB["orders"];

describe("fieldsFrom: row types of a config built from manifests", () => {
  it("the row type, for both entities of one config", () => {
    holds<Equal<keyof DB, "users" | "orders">>();
    holds<Equal<DB["users"], { id: string; name: string }>>();
    holds<Equal<Order["id"], string>>();
    holds<Equal<Order["item"], string>>();
    holds<Equal<Order["quantity"], number>>();
    holds<Equal<Order["paid"], boolean>>();
    holds<Equal<Order["note"], string | null | undefined>>();
    holds<Equal<Order["buyerId"], string>>();
    // Timestamps hold for the second entity of the list as for the first.
    holds<Equal<Order["createdAt"], string>>();
    holds<Equal<Order["updatedAt"], string>>();
    const swapped = defineConfig({ jwt, entities: [orders, users] });
    holds<Equal<DbOf<typeof swapped>["orders"], Order>>();
    holds<Equal<DbOf<typeof swapped>["users"], DB["users"]>>();
  });

  it("a field beside the spread overrides the column or adds to it", () => {
    holds<Equal<(typeof orders)["fields"]["dueAt"], { type: "datetime"; required: false }>>();
    holds<Equal<(typeof orders)["fields"]["receipt"], { type: "file"; required: false }>>();
    holds<Equal<Order["dueAt"], string | null | undefined>>();
    holds<Equal<Order["gift"], boolean>>();
    expect(orders.fields.dueAt).toEqual({ type: "datetime", required: false });
    // The override made `dueAt` a datetime, so a Date may be sent for it and not for `note`.
    holds<Equal<InputOf<Order>["dueAt"], string | Date | null | undefined>>();
    holds<Equal<InputOf<Order>["note"], string | null | undefined>>();
  });

  it("create asks for the required columns only; id and timestamps are filled", () => {
    type Input = InputOf<Order>;
    holds<
      Equal<keyof Input, "item" | "quantity" | "paid" | "note" | "dueAt" | "receipt" | "buyerId" | "gift">
    >();
    // Nullable columns and columns with a default may be left out.
    holds<Equal<Optional<Input>, "paid" | "note" | "dueAt" | "receipt" | "gift">>();
    holds<Equal<keyof InputOf<DB["users"]>, "name">>();
    holds<Equal<InputOf<DB["users"]>["name"], string>>();
  });

  it("the store, the test kit and the client take and give those types", async () => {
    const { store, platform } = await testStore(cfg);
    holds<Equal<typeof store, Store<DB>>>();
    const ann = (await seed(store, { users: [{ name: "ann" }] })).users[0]!;
    const made = await seed(store, { orders: [{ item: "tea", quantity: 2, buyerId: ann.id }] });
    holds<Equal<(typeof made)["orders"], Order[]>>();

    // No cast, no `DB` passed: the types come from `cfg`.
    const direct = createStore(cfg, platform);
    const res = await direct.orders.create({ item: "tea", quantity: 1, buyerId: ann.id }, system);
    if (!res.ok) throw new Error(res.error.message);
    const quantity: number = res.value.quantity;
    const paid: boolean = res.value.paid;
    const createdAt: string = res.value.createdAt;
    expect([quantity, paid, typeof createdAt]).toEqual([1, false, "string"]);

    const updated = await store.orders.update(res.value.id, { paid: true, note: null }, system);
    expect(updated).toMatchObject({ ok: true, value: { paid: true, note: null } });

    const page = await store.orders.list({
      ...system,
      where: { paid: true, quantity: { gte: 1 }, item: { in: ["tea"] }, note: { null: true } },
      orderBy: "-createdAt",
      include: ["buyer"],
    });
    expect(page.ok && page.value.rows.map((row) => row.id)).toEqual([res.value.id]);
    expect(page.ok && page.value.rows[0]).toMatchObject({ buyer: { name: "ann" } });

    const scoped = store.only("orders");
    holds<Equal<keyof typeof scoped, "orders" | "only" | "transaction">>();
    expect((await scoped.orders.get(res.value.id, system)).ok).toBe(true);

    await store.transaction(async (tx) => {
      const again = await tx.orders.create({ item: "milk", quantity: 1, buyerId: ann.id }, system);
      if (again.ok) holds<Equal<typeof again.value, Order>>();
      return again;
    });

    // Type-checked only: never called.
    const _types = async () => {
      // @ts-expect-error: quantity is required
      await store.orders.create({ item: "tea", buyerId: "u" }, system);
      // @ts-expect-error: quantity is a number
      await store.orders.create({ item: "tea", quantity: "2", buyerId: "u" }, system);
      // @ts-expect-error: no such field
      await store.orders.create({ item: "tea", quantity: 2, buyerId: "u", colour: "red" }, system);
      // @ts-expect-error: timestamps are filled by the store
      await store.orders.create({ item: "tea", quantity: 2, buyerId: "u", createdAt: "2024-01-01" }, system);
      // @ts-expect-error: item is not nullable
      await store.orders.update("1", { item: null }, system);
      // @ts-expect-error: paid is a boolean
      await store.orders.update("1", { paid: 1 }, system);
      // @ts-expect-error: no such field
      await store.orders.update("1", { colour: "red" }, system);
      // @ts-expect-error: no such field
      await store.orders.list({ ...system, where: { colour: "red" } });
      // @ts-expect-error: quantity is a number
      await store.orders.list({ ...system, where: { quantity: "2" } });
      // @ts-expect-error: no range on a boolean
      await store.orders.list({ ...system, where: { paid: { gt: false } } });
      // @ts-expect-error: no such field
      await store.orders.list({ ...system, orderBy: "-colour" });
      // @ts-expect-error: include takes a list of relation names
      await store.orders.get("1", { ...system, include: "buyer" });
      // @ts-expect-error: no such entity
      store.only("invoices");
      // @ts-expect-error: `scoped` holds orders only
      scoped.users;
      // @ts-expect-error: note may be absent
      res.value.note.length;
      // @ts-expect-error: no such column
      res.value.colour;

      const client = createClient<DB>("http://x");
      const row = await client.orders.create({ item: "tea", quantity: 1, buyerId: "u" });
      holds<Equal<typeof row, Order>>();
      await client.orders.update("1", { paid: true, dueAt: new Date() });
      const list = await client.orders.list({ where: { buyerId: "u" }, orderBy: "quantity", include: ["buyer"] });
      holds<Equal<typeof list.rows, Order[]>>();
      // @ts-expect-error: buyerId is required
      await client.orders.create({ item: "tea", quantity: 1 });
      // @ts-expect-error: quantity is a number
      await client.orders.update("1", { quantity: "1" });
      // @ts-expect-error: no such field
      await client.orders.list({ where: { colour: "red" } });
      // @ts-expect-error: no such entity
      client.invoices;
    };
  });
});

describe("fieldsFrom: each field type says what the run-time value is", () => {
  const kinds = sqliteTable("kinds", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    nick: text("nick"),
    size: text("size", { enum: ["s", "m"] }).notNull(),
    brand: text("brand").$type<"acme">().notNull(),
    count: integer("count").notNull(),
    ratio: real("ratio").notNull(),
    price: numeric("price", { mode: "number" }),
    live: integer("live", { mode: "boolean" }).notNull(),
    seen: integer("seen", { mode: "timestamp" }),
    seenMs: integer("seenMs", { mode: "timestamp_ms" }).notNull(),
    status: text("status").notNull().default("new"),
    rank: integer("rank").default(1),
    since: integer("since", { mode: "timestamp" }).notNull().default(new Date("2024-01-01T00:00:00Z")),
    at: text("at").default(drizzleSql`CURRENT_TIMESTAMP`),
    slug: text("slug").notNull().$defaultFn(() => "x"),
    code: text("code").notNull().unique(),
    alias: text("alias").unique(),
    twice: integer("twice").generatedAlwaysAs(drizzleSql`count * 2`),
  });
  const fields = fieldsFrom(kinds);
  type F = typeof fields;
  const kind = defineEntity("kinds", { fields, policies });
  type Row = DbOf<{ jwt: typeof jwt; entities: { kinds: typeof kind } }>["kinds"];

  it("has every column but id", () => {
    holds<Equal<"id" extends keyof F ? true : false, false>>();
    // Not `twice` either: the database computes a generated column, and no caller sends it.
    holds<Equal<Exclude<keyof typeof kinds.$inferSelect, "id" | "twice">, keyof F>>();
    expect(Object.keys(fields)).toHaveLength(17);
    expect("twice" in fields).toBe(false);
    expect("id" in fields).toBe(false);
    holds<Equal<Row["id"], string>>();
  });

  it("required columns: a type name, or an object when unique", () => {
    holds<Equal<F["name"], "string" | { type: "string"; unique: true }>>();
    expect([fields.name, fields.size, fields.brand]).toEqual(["string", "string", "string"]);
    expect(fields.code).toEqual({ type: "string", unique: true });
    // `enum` and `$type` are Drizzle's: the store checks neither, so the row holds a string.
    holds<Equal<Row["size"], string>>();
    holds<Equal<Row["brand"], string>>();
    holds<Equal<Row["code"], string>>();
  });

  it("number columns are int, boolean mode is bool, timestamp modes are datetime", () => {
    holds<Equal<F["count"], "int" | { type: "int"; unique: true }>>();
    holds<Equal<F["ratio"], F["count"]>>();
    holds<Equal<F["live"], "bool" | { type: "bool"; unique: true }>>();
    holds<Equal<F["seenMs"], "datetime" | { type: "datetime"; unique: true }>>();
    expect([fields.count, fields.ratio, fields.live, fields.seenMs]).toEqual(["int", "int", "bool", "datetime"]);
    expect(fields.price).toEqual({ type: "int", required: false });
    expect(fields.seen).toEqual({ type: "datetime", required: false });
    holds<Equal<Row["ratio"], number>>();
    holds<Equal<Row["price"], number | null | undefined>>();
    holds<Equal<Row["live"], boolean>>();
    holds<Equal<Row["seen"], string | null | undefined>>(); // stored as ISO 8601, not a Date
    holds<Equal<InputOf<Row>["seenMs"], string | Date>>();
  });

  it("nullable columns are not required", () => {
    holds<Equal<F["nick"], { type: "string"; required: false; default?: unknown; unique?: true }>>();
    expect(fields.nick).toEqual({ type: "string", required: false });
    expect(fields.alias).toEqual({ type: "string", required: false, unique: true });
    expect(fields.rank).toEqual({ type: "int", required: false, default: 1 });
    holds<Equal<Row["nick"], string | null | undefined>>();
    holds<Equal<Row["rank"], number | null | undefined>>();
  });

  it("a default makes the column optional on create and leaves it set in the row", () => {
    holds<Equal<F["status"], { type: "string"; required: true; default: {}; unique?: true }>>();
    expect(fields.status).toEqual({ type: "string", required: true, default: "new" });
    expect(fields.since).toEqual({ type: "datetime", required: true, default: "2024-01-01T00:00:00.000Z" });
    holds<Equal<Row["status"], string>>();
    holds<Equal<Row["since"], string>>();
    // An SQL default on a nullable column is left to the database: the row may lack it.
    holds<Equal<F["at"], F["nick"]>>();
    expect(fields.at).toEqual({ type: "string", required: false });
    holds<Equal<Row["at"], string | null | undefined>>();
  });

  it("`$defaultFn` is not a default here: the column stays required", () => {
    // Drizzle types it as defaulted; the store does not run it.
    holds<Equal<F["slug"], F["name"]>>();
    expect(fields.slug).toBe("string");
  });

  it("create leaves out exactly the nullable and defaulted columns", () => {
    holds<
      Equal<
        Optional<InputOf<Row>>,
        "nick" | "price" | "seen" | "status" | "rank" | "since" | "at" | "alias"
      >
    >();
    holds<
      Equal<
        Exclude<keyof InputOf<Row>, Optional<InputOf<Row>>>,
        "name" | "size" | "brand" | "count" | "ratio" | "live" | "seenMs" | "slug" | "code"
      >
    >();
  });

  it("the store accepts what the types accept", async () => {
    const { store } = await testStore(defineConfig({ jwt, entities: [kind] }));
    const res = await store.kinds.create(
      { name: "n", size: "s", brand: "acme", count: 1, ratio: 2, live: true, seenMs: new Date(0), slug: "s", code: "c" },
      system,
    );
    expect(res).toMatchObject({
      ok: true,
      value: { status: "new", rank: 1, since: "2024-01-01T00:00:00.000Z", live: true, seenMs: "1970-01-01T00:00:00.000Z" },
    });
    // A fraction passes the type (number) and not the store (int).
    const half = await store.kinds.update(res.ok ? res.value.id : "", { ratio: 0.5 }, system);
    expect(half).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it("json, bigint, blob, numeric text and custom columns do not compile, and throw", () => {
    const bad = {
      json: sqliteTable("j", { id: text("id").primaryKey(), meta: text("meta", { mode: "json" }) }),
      big: sqliteTable("b", { id: text("id").primaryKey(), n: blob("n", { mode: "bigint" }) }),
      buffer: sqliteTable("f", { id: text("id").primaryKey(), raw: blob("raw") }),
      custom: sqliteTable("c", { id: text("id").primaryKey(), x: customType<{ data: string }>({ dataType: () => "text" })("x") }),
      numeric: sqliteTable("m", { id: text("id").primaryKey(), exact: numeric("exact").notNull() }),
    };
    // @ts-expect-error: a json column
    expect(() => fieldsFrom(bad.json)).toThrow(/unsupported Drizzle dataType "json" on column "meta"/);
    // @ts-expect-error: a bigint column
    expect(() => fieldsFrom(bad.big)).toThrow(/"bigint" on column "n"/);
    // @ts-expect-error: a buffer column
    expect(() => fieldsFrom(bad.buffer)).toThrow(/"buffer" on column "raw"/);
    // @ts-expect-error: a custom column
    expect(() => fieldsFrom(bad.custom)).toThrow(/"custom" on column "x"/);
    // @ts-expect-error: numeric in text mode, which SQLite reads back as a number
    expect(() => fieldsFrom(bad.numeric)).toThrow(/"numeric" on column "exact"/);
    // The compile error names the column.
    type Param<T extends Table> = Parameters<typeof fieldsFrom<T>>[0];
    holds<
      Equal<
        keyof Param<typeof bad.numeric> & `fieldsFrom${string}`,
        "fieldsFrom: column 'exact' has an unsupported type (json, bigint, blob, numeric text or custom)"
      >
    >();
  });

  it("a table typed as plain Table gives untyped fields, as before", () => {
    const loose: Table = usersTable;
    const untyped = fieldsFrom(loose);
    holds<Equal<typeof untyped, Record<string, FieldDef>>>();
    expect(untyped).toEqual({ name: { type: "string", unique: true } });
  });
});

// What `fieldsFrom` cannot type truthfully it refuses, at compile time where
// Drizzle's types can tell and with a throw at load where they cannot.
describe("fieldsFrom: a table the store could not serve as typed is refused", () => {
  const id = () => text("id").primaryKey();
  /** The reason in the compile error of `fieldsFrom(table)`. */
  type Reason<T extends Table> = keyof Parameters<typeof fieldsFrom<T>>[0] & `fieldsFrom${string}`;

  it("a notNull column with an SQL default throws: `create` could not return its value", () => {
    // Nothing is written before the commit of a batch transaction (D1), so the
    // store cannot read the value back there, and the types cannot tell an SQL
    // default from `.default(value)`.
    const table = sqliteTable("stamped", { id: id(), at: text("at").notNull().default(drizzleSql`CURRENT_TIMESTAMP`) });
    expect(() => fieldsFrom(table)).toThrow(
      /column "at" of table "stamped" is notNull with an SQL default, which aerie can neither fill nor return/,
    );
  });

  it("`$onUpdate` throws: the store does not run it", () => {
    const table = sqliteTable("touched", { id: id(), at: text("at").notNull().$onUpdate(() => "now") });
    expect(() => fieldsFrom(table)).toThrow(/column "at" of table "touched" has \$onUpdate, which aerie does not run/);
    const loose = sqliteTable("touched", { id: id(), at: text("at").$onUpdate(() => "now") });
    expect(() => fieldsFrom(loose)).toThrow(/has \$onUpdate/);
  });

  it("an integer primary key not named id is required, in the types as in the store", async () => {
    const counted = sqliteTable("counted", {
      id: text("id").notNull(),
      seq: integer("seq").primaryKey({ autoIncrement: true }),
      name: text("name").notNull(),
    });
    const fields = fieldsFrom(counted);
    // Drizzle types `seq` as defaulted; the store does not fill it.
    holds<Equal<(typeof fields)["seq"], "int" | { type: "int"; unique: true }>>();
    expect(fields).toEqual({ seq: "int", name: "string" });
    const entity = defineEntity("counted", { fields, policies });
    type Input = InputOf<DbOf<{ jwt: typeof jwt; entities: { counted: typeof entity } }>["counted"]>;
    holds<Equal<Optional<Input>, never>>();
    const { store } = await testStore(defineConfig({ jwt, entities: [entity] }));
    // @ts-expect-error: seq is required
    const missing = await store.counted.create({ name: "n" }, system);
    expect(missing).toMatchObject({ ok: false, error: { kind: "invalid", message: "missing field: seq" } });
    expect(await store.counted.create({ name: "n", seq: 1 }, system)).toMatchObject({ ok: true, value: { seq: 1 } });
  });

  it("an id that is not text, or no id, does not compile, and throws", () => {
    const numbered = sqliteTable("numbered", { id: integer("id").primaryKey({ autoIncrement: true }), name: text("name") });
    holds<Equal<Reason<typeof numbered>, "fieldsFrom: 'id' must be a text column, aerie fills it with a UUID">>();
    // @ts-expect-error: an integer id
    expect(() => fieldsFrom(numbered)).toThrow(/column "id" of table "numbered" must be a text column/);
    const keyless = sqliteTable("keyless", { name: text("name") });
    holds<Equal<Reason<typeof keyless>, "fieldsFrom: the table needs id: text('id').primaryKey()">>();
    // @ts-expect-error: no id
    expect(() => fieldsFrom(keyless)).toThrow(/table "keyless" needs id: text\("id"\)\.primaryKey\(\)/);
  });

  it("a key that is not the column name does not compile, and throws", () => {
    const renamed = sqliteTable("renamed", { id: id(), buyerId: text("buyer_id").notNull() });
    holds<Equal<Reason<typeof renamed>, "fieldsFrom: key 'buyerId' must be the column name, as in buyerId: text('buyerId')">>();
    // @ts-expect-error: the store would write to a column "buyerId"
    expect(() => fieldsFrom(renamed)).toThrow(
      /column "buyerId" of table "renamed" is "buyer_id" in the database: the key must be the column name/,
    );
    // A column with no name takes its key.
    const unnamed = sqliteTable("unnamed", { id: text().primaryKey(), buyerId: text().notNull() });
    expect(fieldsFrom(unnamed)).toEqual({ buyerId: "string" });
  });
});

// The table as `drizzle-kit` writes it, not as `testStore` builds it: column
// affinities, SQL defaults and generated columns are the database's here.
describe("fieldsFrom: rows of a real table hold what their type says", () => {
  const table = sqliteTable("stock", {
    id: text("id").primaryKey(),
    size: text("size", { enum: ["s", "m"] }).notNull(),
    count: integer("count").notNull(),
    ratio: real("ratio").notNull(),
    price: numeric("price", { mode: "number" }).notNull(),
    live: integer("live", { mode: "boolean" }).notNull().default(true),
    seen: integer("seen", { mode: "timestamp" }).notNull(),
    status: text("status").notNull().default("new"),
    at: text("at").default(drizzleSql`CURRENT_TIMESTAMP`),
    twice: integer("twice").generatedAlwaysAs(drizzleSql`count * 2`),
    ownerId: text("ownerId").references(() => usersTable.id),
  });
  const stock = defineEntity("stock", { fields: fieldsFrom(table), policies });
  const stockCfg = defineConfig({ jwt, entities: [stock] });
  type Row = DbOf<typeof stockCfg>["stock"];
  const ddl = `create table stock (id text primary key not null, size text not null, count integer not null,
    ratio real not null, price numeric not null, live integer default true not null, seen integer not null,
    status text default 'new' not null, at text default CURRENT_TIMESTAMP,
    twice integer generated always as (count * 2) virtual, ownerId text)`;
  const open = () => {
    const { platform, raw } = nodeSqlitePlatform<DbOf<typeof stockCfg>>();
    raw.exec(ddl);
    return createStore(stockCfg, platform);
  };
  const input = { size: "s", count: 2, ratio: 3, price: 4, seen: new Date(0) };

  it("create returns every column its type has, and get the same values", async () => {
    const store = open();
    const made = await store.stock.create(input, system);
    if (!made.ok) throw new Error(made.error.message);
    holds<Equal<Row["size"], string>>(); // an enum is not checked by the store
    holds<Equal<Row["price"], number>>();
    holds<Equal<Row["seen"], string>>();
    holds<Equal<Row["at"], string | null | undefined>>();
    holds<Equal<"twice" extends keyof Row ? true : false, false>>();
    expect(made.value).toEqual({
      id: made.value.id, size: "s", count: 2, ratio: 3, price: 4, live: true, seen: "1970-01-01T00:00:00.000Z", status: "new",
    });
    const read = await store.stock.get(made.value.id, system);
    // The database filled `at` and `twice`; every value `create` returned reads back the same.
    expect(read).toMatchObject({ ok: true, value: { ...made.value, at: expect.any(String), twice: 4, ownerId: null } });
  });

  it("an enum takes any string, as its type says", async () => {
    const store = open();
    expect(await store.stock.create({ ...input, size: "xl" }, system)).toMatchObject({ ok: true, value: { size: "xl" } });
  });

  it("a generated column is not a field: a value sent for it is dropped", async () => {
    const store = open();
    // @ts-expect-error: twice is not a field
    const made = await store.stock.create({ ...input, twice: 9 }, system);
    expect(made).toMatchObject({ ok: true });
    // @ts-expect-error: nor in where
    expect(await store.stock.list({ ...system, where: { twice: 4 } })).toMatchObject({ ok: false });
  });
});

describe("fieldsFrom: fields beside or in place of the spread", () => {
  const table = sqliteTable("notes", {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    dueAt: text("dueAt"),
    secret: text("secret"),
    rank: integer("rank").notNull(),
  });
  const { secret: _dropped, ...kept } = fieldsFrom(table);
  const notes = defineEntity("notes", {
    // `dueAt` re-typed, `rank` given a default, `secret` removed.
    fields: { ...kept, dueAt: { type: "datetime", required: false }, rank: { type: "int", default: 3 } },
    policies,
  });
  const notesCfg = defineConfig({ jwt, entities: [notes] });
  type Note = DbOf<typeof notesCfg>["notes"];

  it("the override and the removal hold in the types and in the store", async () => {
    holds<Equal<keyof Note & string, "id" | "title" | "dueAt" | "rank">>();
    holds<Equal<Optional<InputOf<Note>>, "dueAt" | "rank">>();
    holds<Equal<InputOf<Note>["dueAt"], string | Date | null | undefined>>();
    expect(notes.fields).toEqual({ title: "string", dueAt: { type: "datetime", required: false }, rank: { type: "int", default: 3 } });
    const { store } = await testStore(notesCfg);
    const made = await store.notes.create({ title: "t", dueAt: new Date(0) }, system);
    expect(made).toMatchObject({ ok: true, value: { title: "t", dueAt: "1970-01-01T00:00:00.000Z", rank: 3 } });
    // @ts-expect-error: secret was removed
    const sent = await store.notes.create({ title: "t", secret: "s" }, system);
    expect(sent.ok && "secret" in sent.value).toBe(false);
    // @ts-expect-error: dueAt is a datetime now, not any string
    const bad = await store.notes.update(made.ok ? made.value.id : "", { dueAt: 5 }, system);
    expect(bad).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await store.notes.update(made.ok ? made.value.id : "", { dueAt: "tomorrow" }, system)).toMatchObject({
      ok: false, error: { kind: "invalid" },
    });
  });

  it("createdAt and updatedAt columns: managed with `timestamps: true`, plain fields without", async () => {
    const dated = sqliteTable("dated", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      createdAt: text("createdAt").notNull(),
      updatedAt: text("updatedAt").notNull(),
    });
    const managed = defineEntity("dated", { fields: fieldsFrom(dated), policies, timestamps: true });
    const plain = defineEntity("dated", { fields: fieldsFrom(dated), policies });
    type Managed = InputOf<DbOf<{ jwt: typeof jwt; entities: { dated: typeof managed } }>["dated"]>;
    type Plain = InputOf<DbOf<{ jwt: typeof jwt; entities: { dated: typeof plain } }>["dated"]>;
    holds<Equal<keyof Managed, "name">>();
    holds<Equal<keyof Plain, "name" | "createdAt" | "updatedAt">>();
    holds<Equal<Optional<Plain>, never>>();
    const filled = await (await testStore(defineConfig({ jwt, entities: [managed] }))).store.dated.create({ name: "n" }, system);
    expect(filled).toMatchObject({ ok: true, value: { createdAt: expect.any(String), updatedAt: expect.any(String) } });
    const { store } = await testStore(defineConfig({ jwt, entities: [plain] }));
    // @ts-expect-error: without `timestamps: true` they are required fields like any other
    const missing = await store.dated.create({ name: "n" }, system);
    expect(missing).toMatchObject({ ok: false, error: { kind: "invalid", message: "missing field: createdAt" } });
    expect(await store.dated.create({ name: "n", createdAt: "a", updatedAt: "b" }, system)).toMatchObject({
      ok: true, value: { createdAt: "a", updatedAt: "b" },
    });
  });
});
