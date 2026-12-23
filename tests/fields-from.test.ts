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
    exact: numeric("exact").notNull(),
    live: integer("live", { mode: "boolean" }).notNull(),
    seen: integer("seen", { mode: "timestamp" }),
    seenMs: integer("seenMs", { mode: "timestamp_ms" }).notNull(),
    status: text("status").notNull().default("new"),
    rank: integer("rank").default(1),
    since: integer("since", { mode: "timestamp" }).notNull().default(new Date("2024-01-01T00:00:00Z")),
    at: text("at").notNull().default(drizzleSql`CURRENT_TIMESTAMP`),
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
    holds<Equal<Exclude<keyof typeof kinds.$inferSelect, "id">, keyof F>>();
    expect(Object.keys(fields)).toHaveLength(19);
    expect("id" in fields).toBe(false);
    holds<Equal<Row["id"], string>>();
  });

  it("required columns: a type name, or an object when unique", () => {
    holds<Equal<F["name"], "string" | { type: "string"; unique: true }>>();
    expect([fields.name, fields.size, fields.brand, fields.exact]).toEqual(["string", "string", "string", "string"]);
    expect(fields.code).toEqual({ type: "string", unique: true });
    // `enum` and `$type` are Drizzle's: the store checks neither, so the row holds a string.
    holds<Equal<Row["size"], string>>();
    holds<Equal<Row["brand"], string>>();
    holds<Equal<Row["exact"], string>>();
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
    holds<Equal<F["status"], { type: "string"; required: boolean; default: {}; unique?: true }>>();
    expect(fields.status).toEqual({ type: "string", required: true, default: "new" });
    expect(fields.since).toEqual({ type: "datetime", required: true, default: "2024-01-01T00:00:00.000Z" });
    // An SQL default has the same type and is left to the database.
    holds<Equal<F["at"], F["status"]>>();
    expect(fields.at).toEqual({ type: "string", required: false });
    holds<Equal<Row["status"], string>>();
    holds<Equal<Row["since"], string>>();
    holds<Equal<Row["at"], string>>();
  });

  it("defaults only Drizzle runs are not defaults here", () => {
    // `$defaultFn` and a generated column: Drizzle types them as defaulted, the store does not fill them.
    holds<Equal<F["slug"], F["name"]>>();
    holds<Equal<F["twice"], { type: "int"; required: false; default?: unknown; unique?: true }>>();
    expect(fields.slug).toBe("string");
    expect(fields.twice).toEqual({ type: "int", required: false });
  });

  it("known gap: `$onUpdate` and an integer key not named id are typed as defaulted", () => {
    const counted = sqliteTable("counted", {
      seq: integer("seq").primaryKey({ autoIncrement: true }),
      touched: text("touched").notNull().$onUpdate(() => "now"),
    });
    const counts = fieldsFrom(counted);
    // Drizzle types both as a plain default, so `create` may leave them out by
    // the types. The store requires them and answers `invalid`.
    holds<Equal<(typeof counts)["seq"], { type: "int"; required: boolean; default: {}; unique?: true }>>();
    holds<Equal<(typeof counts)["touched"], { type: "string"; required: boolean; default: {}; unique?: true }>>();
    expect(counts).toEqual({ seq: "int", touched: "string" });
  });

  it("create leaves out exactly the nullable and defaulted columns", () => {
    holds<
      Equal<
        Optional<InputOf<Row>>,
        "nick" | "price" | "seen" | "status" | "rank" | "since" | "at" | "alias" | "twice"
      >
    >();
    holds<
      Equal<
        Exclude<keyof InputOf<Row>, Optional<InputOf<Row>>>,
        "name" | "size" | "brand" | "count" | "ratio" | "exact" | "live" | "seenMs" | "slug" | "code"
      >
    >();
  });

  it("the store accepts what the types accept", async () => {
    const { store } = await testStore(defineConfig({ jwt, entities: [kind] }));
    const res = await store.kinds.create(
      { name: "n", size: "s", brand: "acme", count: 1, ratio: 2, exact: "1.5", live: true, seenMs: new Date(0), slug: "s", code: "c" },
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

  it("json, bigint, blob and custom columns do not compile, and throw", () => {
    const bad = {
      json: sqliteTable("j", { id: text("id").primaryKey(), meta: text("meta", { mode: "json" }) }),
      big: sqliteTable("b", { id: text("id").primaryKey(), n: blob("n", { mode: "bigint" }) }),
      buffer: sqliteTable("f", { id: text("id").primaryKey(), raw: blob("raw") }),
      custom: sqliteTable("c", { id: text("id").primaryKey(), x: customType<{ data: string }>({ dataType: () => "text" })("x") }),
    };
    // @ts-expect-error: a json column
    expect(() => fieldsFrom(bad.json)).toThrow(/unsupported Drizzle dataType "json" on column "meta"/);
    // @ts-expect-error: a bigint column
    expect(() => fieldsFrom(bad.big)).toThrow(/"bigint" on column "n"/);
    // @ts-expect-error: a buffer column
    expect(() => fieldsFrom(bad.buffer)).toThrow(/"buffer" on column "raw"/);
    // @ts-expect-error: a custom column
    expect(() => fieldsFrom(bad.custom)).toThrow(/"custom" on column "x"/);
    // An `id` of any type is skipped, as at run time.
    const numbered = sqliteTable("n", { id: blob("id", { mode: "bigint" }).primaryKey(), name: text("name").notNull() });
    holds<Equal<keyof ReturnType<typeof fieldsFrom<typeof numbered>>, "name">>();
    expect(fieldsFrom(numbered)).toEqual({ name: "string" });
  });

  it("a table typed as plain Table gives untyped fields, as before", () => {
    const loose: Table = usersTable;
    const untyped = fieldsFrom(loose);
    holds<Equal<typeof untyped, Record<string, FieldDef>>>();
    expect(untyped).toEqual({ name: { type: "string", unique: true } });
  });
});
