// `list`: filters, sort, limit, cursor, row rules compiled to SQL, and include.

import { describe, it, expect } from "vitest";
import { SqliteQueryCompiler, type KyselyPlugin } from "kysely";
import { SECRET, seededPlatform, token, bearer, onD1 } from "./helpers.ts";
import { createStore, type Result, type Store } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { createClient, ClientError } from "../src/client.ts";
import { columnsOf } from "../src/engine/columns.ts";
import { compileRule } from "../src/engine/rule-sql.ts";
import { evaluate } from "../src/engine/policy.ts";
import type { Auth, Cfg, EntityDef, Policy } from "../src/engine/types.ts";
import type { Platform } from "../src/engine/platform.ts";

type Item = {
  id: string;
  name: string;
  n?: number | null;
  done?: boolean | null;
  owner?: string | null;
};
type User = { id: string; name: string; email: string };
type DB = { users: User; items: Item };

const items: EntityDef = {
  fields: {
    name: "string",
    n: { type: "int", required: false },
    done: { type: "bool", required: false },
    owner: { type: "string", required: false },
  },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
  relations: { by: { kind: "belongsTo", target: "users", fk: "owner" } },
};

const users: EntityDef = {
  fields: { name: "string", email: "string" },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
  relations: { items: { kind: "hasMany", target: "items", fk: "owner" } },
};

const config = (read: Policy = "public"): Cfg => ({
  jwt: { secret: SECRET },
  entities: { users, items: { ...items, policies: { ...items.policies, read } } },
});

/** Ties, nulls, zero, negatives, and strings that sort differently by language. */
const ROWS = Array.from({ length: 60 }, (_, i) => ({
  id: `i${String(i).padStart(2, "0")}`,
  name: ["apple", "Banana", "5", "", "0", "zed", "é", "\uFFFF", "😀", "o'brien; --"][i % 10]!,
  n: [null, 0, 1, -3, 5, 5, 100][i % 7]!,
  done: [null, 0, 1][i % 3]!,
  owner: [null, "alice", "bob"][(i >> 1) % 3]!,
}));

async function itemsPlatform() {
  const platform = seededPlatform<DB>();
  const { schema } = platform.db;
  await schema
    .createTable("items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("n", "integer")
    .addColumn("done", "integer")
    .addColumn("owner", "text")
    .execute();
  // D1 takes at most 100 bound parameters per statement.
  for (let i = 0; i < ROWS.length; i += 20) {
    await platform.db.insertInto("items").values(ROWS.slice(i, i + 20) as never).execute();
  }
  return platform;
}

/** The same platform, noting the SQL of every query it runs. */
function watched(platform: Platform<DB>) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const plugin: KyselyPlugin = {
    transformQuery: ({ node }) => {
      queries.push(new SqliteQueryCompiler().compileQuery(node as never));
      return node;
    },
    transformResult: async ({ result }) => result,
  };
  const reads = (table: string) => queries.filter((q) => q.sql.includes(`from "${table}"`));
  return { platform: { ...platform, db: platform.db.withPlugin(plugin) }, queries, reads };
}

const open = async (read?: Policy) => createStore<DB>(config(read), await itemsPlatform());

const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};

const problem = (res: Result<unknown>) => (res.ok ? null : [res.error.kind, res.error.fields?.[0]?.name]);

const as = (userId: string, role?: string): Auth => ({ userId, role, raw: {} });
const system = { auth: "system" as const };

type ListOpts = Parameters<Store<DB>["items"]["list"]>[0];

/** Follow the cursor to the end and return every id, in order. */
async function every(store: Store<DB>, opts: ListOpts): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { rows: Item[]; nextCursor: string | null } = must(
      await store.items.list({ ...opts, cursor }),
    );
    ids.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
    // A page is only short when it is the last one.
    if (cursor) expect(page.rows).toHaveLength(opts.limit ?? 50);
  } while (cursor && ids.length <= ROWS.length);
  return ids;
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const matching = (test: (row: (typeof ROWS)[number]) => boolean) => ids(ROWS.filter(test));

describe("list: where", () => {
  it("filters by equality, in and ranges, all joined with AND", async () => {
    const store = await open();
    const find = async (where: ListOpts["where"]) => every(store, { auth: null, where, limit: 7 });

    expect(await find({ name: "apple" })).toEqual(matching((r) => r.name === "apple"));
    expect(await find({ name: "o'brien; --" })).toEqual(matching((r) => r.name === "o'brien; --"));
    expect(await find({ done: true })).toEqual(matching((r) => r.done === 1));
    expect(await find({ done: { in: [false] } })).toEqual(matching((r) => r.done === 0));
    expect(await find({ owner: null })).toEqual(matching((r) => r.owner === null));
    expect(await find({ n: { in: [0, 100] } })).toEqual(matching((r) => r.n === 0 || r.n === 100));
    expect(await find({ n: { in: [] } })).toEqual([]);
    expect(await find({ n: { gt: 0, lte: 5 }, owner: "alice" })).toEqual(
      matching((r) => r.n !== null && r.n > 0 && r.n <= 5 && r.owner === "alice"),
    );
    expect(await find({ n: { gte: 5, lt: 100 } })).toEqual(matching((r) => r.n === 5));
    expect(await find({ name: undefined as never, n: { gt: undefined as never } })).toEqual(ids(ROWS));
  });

  it("`{ null: false }` finds set values, and `{ null: true }` unset ones", async () => {
    const store = await open();
    const find = async (where: ListOpts["where"]) => every(store, { auth: null, where, limit: 7 });

    expect(await find({ owner: { null: false } })).toEqual(matching((r) => r.owner !== null));
    expect(await find({ owner: { null: true } })).toEqual(matching((r) => r.owner === null));
    expect(await find({ owner: { null: false, in: ["bob"] } })).toEqual(matching((r) => r.owner === "bob"));
    expect(await find({ done: { null: false } })).toEqual(matching((r) => r.done !== null));
    for (const where of [{ owner: { null: "false" } }, { name: { null: true } }]) {
      expect(problem(await store.items.list({ auth: null, where: where as never }))?.[0]).toBe("invalid");
    }
  });

  it("takes an `in` list longer than D1's 100 parameters", async () => {
    const store = await open();
    const wanted = [...Array.from({ length: 500 }, (_, i) => `x${i}`), "i03"];
    const page = must(await store.items.list({ auth: null, where: { id: { in: wanted } } }));
    expect(ids(page.rows)).toEqual(["i03"]);
  });

  it("an unknown field or a wrong type is invalid and names it", async () => {
    const store = await open();
    const check = async (query: object) => problem(await store.items.list({ auth: null, ...query }));

    expect(await check({ where: { nope: 1 } })).toEqual(["invalid", "nope"]);
    expect(await check({ where: { constructor: 1 } })).toEqual(["invalid", "constructor"]);
    expect(await check({ orderBy: "nope" })).toEqual(["invalid", "nope"]);
    expect(await check({ orderBy: "-" })).toEqual(["invalid", ""]);
    expect(await check({ where: { n: "5" } })).toEqual(["invalid", "n"]);
    expect(await check({ where: { n: { gt: null } } })).toEqual(["invalid", "n"]);
    expect(await check({ where: { n: { in: 5 } } })).toEqual(["invalid", "n"]);
    expect(await check({ where: { n: { like: 5 } } })).toEqual(["invalid", "n"]);
    expect(await check({ where: { done: { gt: true } } })).toEqual(["invalid", "done"]);
    // `name` is required, so it can never be null.
    expect(await check({ where: { name: null } })).toEqual(["invalid", "name"]);
    expect(await check({ where: "n" })).toEqual(["invalid", "where"]);

    const both = await store.items.list({ auth: null, where: { nope: 1, n: "x" } as never });
    expect(both.ok ? [] : both.error.fields?.map((f) => f.name)).toEqual(["nope", "n"]);
    expect(both.ok ? "" : both.error.message).toBe("unknown field: nope");
  });

  it("checks the policy before the query", async () => {
    const store = await open("authenticated");
    const res = await store.items.list({ auth: null, orderBy: "nope" as never });
    expect(res.ok ? null : res.error.kind).toBe("denied");
  });

  it("is typed per entity", async () => {
    const store = await open();
    // Never run: these are checked by `tsc`.
    void (() => {
      // @ts-expect-error: not a field
      store.items.list({ ...system, where: { nope: 1 } });
      // @ts-expect-error: n is a number
      store.items.list({ ...system, where: { n: { gt: "1" } } });
      // @ts-expect-error: bools have no ranges
      store.items.list({ ...system, where: { done: { gt: true } } });
      // @ts-expect-error: not a field
      store.items.list({ ...system, orderBy: "-nope" });
      store.items.list({ ...system, orderBy: "-n", where: { owner: null, n: { in: [1] } } });
    });
  });
});

describe("list: order, limit and cursor", () => {
  /** SQLite order: NULL first, then by value, then by id. */
  function sorted(field: "id" | "n" | "name", desc: boolean): string[] {
    const bytes = new TextEncoder();
    const key = (v: unknown) =>
      v === null ? "" : typeof v === "number" ? `1${String(v + 1000).padStart(8, "0")}` : `1${Array.from(bytes.encode(v as string), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    const out = [...ROWS].sort((a, b) => {
      const [x, y] = [key(a[field]), key(b[field])];
      return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : 1;
    });
    return ids(desc ? out.reverse() : out);
  }

  it("pages every row exactly once, with ties and nulls, both ways", async () => {
    const store = await open();
    for (const field of ["id", "n", "name"] as const) {
      for (const desc of [false, true]) {
        for (const limit of [1, 4, 60]) {
          const orderBy = desc ? (`-${field}` as const) : field;
          expect(await every(store, { auth: null, orderBy, limit })).toEqual(sorted(field, desc));
        }
      }
    }
  });

  it("defaults to 50 rows by id; 200 is the most", async () => {
    const store = await open();
    const page = must(await store.items.list({ auth: null }));
    expect(ids(page.rows)).toEqual(ids(ROWS).slice(0, 50));
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(must(await store.items.list({ auth: null, limit: 200 })).rows).toHaveLength(60);
    expect(must(await store.items.list({ auth: null, limit: 60 })).nextCursor).toBeNull();
    for (const limit of [0, -1, 1.5, 201, NaN]) {
      expect(problem(await store.items.list({ auth: null, limit }))).toEqual(["invalid", "limit"]);
    }
  });

  it("a malformed cursor, or one from another sort, is invalid", async () => {
    const store = await open();
    const { nextCursor } = must(await store.items.list({ auth: null, limit: 2, orderBy: "n" }));
    for (const opts of [
      { cursor: "!!!" },
      { cursor: "" },
      { cursor: btoa('{"a":1}') },
      { cursor: btoa('["id",false,{},"i00"]') },
      { cursor: 7 as never },
      { cursor: nextCursor, orderBy: "-n" as const },
      { cursor: nextCursor },
    ]) {
      expect(problem(await store.items.list({ auth: null, ...opts }))).toEqual(["invalid", "cursor"]);
    }
  });

  it("sorts and pages on timestamps", async () => {
    const platform = seededPlatform();
    await platform.db.schema.createTable("notes").addColumn("id", "text")
      .addColumn("createdAt", "text").addColumn("updatedAt", "text").execute();
    const notes: EntityDef = { fields: {}, policies: items.policies, timestamps: true };
    const store = createStore<{ notes: { id: string; createdAt: string } }>(
      { jwt: { secret: SECRET }, entities: { notes } },
      platform as never,
    );
    for (let i = 0; i < 3; i++) must(await store.notes.create({} as never, system));
    const page = must(await store.notes.list({ ...system, orderBy: "-createdAt", limit: 2 }));
    const rest = must(await store.notes.list({ ...system, orderBy: "-createdAt", cursor: page.nextCursor }));
    expect(new Set(ids([...page.rows, ...rest.rows])).size).toBe(3);
  });
});

const CALLERS: (Auth | null)[] = [
  null,
  as("alice", "user"),
  as("bob", "admin"),
  { userId: "5", raw: { n: 5, s: "5", done: true, none: null, list: ["alice"], obj: {} } },
];

const FIELDS = ["id", "name", "n", "done", "owner", "nope"];
const VALUES = [
  "auth.userId", "auth.role", "auth.raw.n", "auth.raw.s", "auth.raw.done", "auth.raw.none",
  "auth.raw.list", "auth.raw.obj", "auth.raw.missing.deeper",
  "null", "true", "false", "0", "1", "5", "-3", "2.5", "1e999",
  "''", "'5'", "'0'", "'apple'", "'é'", "'\uFFFF'", "'😀'", "'i30'",
];
const OPERATORS = ["==", "!=", "===", "!==", "<", "<=", ">", ">="];

const SINGLE = FIELDS.flatMap((f) =>
  VALUES.flatMap((v) => OPERATORS.flatMap((op) => [`row.${f} ${op} ${v}`, `${v} ${op} row.${f}`])),
);
/** Pairs and triples picked across the singles, so `&&` and `||` mix. */
const pick = (i: number) => SINGLE[(i * 7919) % SINGLE.length]!;
const COMBINED = Array.from({ length: 1500 }, (_, i) =>
  i % 2 ? `${pick(i)} && ${pick(i + 1)} || ${pick(i + 2)}` : `(${pick(i)} || ${pick(i + 3)}) && ${pick(i + 5)}`,
).concat(
  "auth.role == 'admin' || row.owner == auth.userId",
  "row.n == 5 && auth",
  "row.done == true || !auth.userId",
);

// All of these take minutes on D1, so it takes every 7th rule: 7 shares no factor
// with the 16 operator forms of each value in SINGLE, so every form still runs.
const EVERY = onD1 ? 7 : 1;
const EXHAUSTIVE = [...SINGLE, ...COMBINED].filter((_, i) => i % EVERY === 0);

describe("row rules compiled to SQL", () => {
  it("select exactly the rows the in-memory evaluator allows", async () => {
    const platform = await itemsPlatform();
    const columns = columnsOf(items);
    // Stored values read back as the store hands them to the rule.
    const rows = ROWS.map((r) => ({ ...r, done: r.done === null ? null : r.done === 1 }));
    let compiled = 0;
    const wrong: string[] = [];
    for (const rule of EXHAUSTIVE) {
      for (const auth of CALLERS) {
        const filter = compileRule(rule, { auth: auth ?? {} }, columns);
        if (!filter) continue;
        compiled++;
        const decision = evaluate({ rule }, auth);
        if (decision.effect !== "rule") throw new Error(`no predicate for ${rule}`);
        const inSql = await platform.db
          .selectFrom("items").select("id").where((eb) => filter(eb)).orderBy("id").execute();
        const inMemory = ids(rows.filter(decision.predicate));
        if (ids(inSql).join() !== inMemory.join()) wrong.push(`${rule} [${auth?.userId}]`);
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
    expect(compiled).toBeGreaterThan(4_000 / EVERY);
  }, onD1 ? 90_000 : 30_000);

  it("compiles the documented shapes and leaves the rest to memory", () => {
    const compiles = (rule: string) =>
      compileRule(rule, { auth: as("alice", "user") }, columnsOf(items)) !== null;
    for (const rule of [
      "row.owner == auth.userId",
      "auth.userId == row.owner",
      "row.n >= 5 && row.done != true",
      "row.owner == auth.userId || (row.n == null && auth.role == 'admin')",
    ]) expect(compiles(rule), rule).toBe(true);
    for (const rule of [
      "!(row.done == true)",
      "row.done",
      "row.owner == row.name",
      "row.nope == 1",
      "row['owner'] == auth.userId",
      "row.owner.length == 1",
      "row.done == 1",
      "row.n == '5'",
      "row.name < '😀'",
      "row.n == 1 || row.n + 1 == 2",
      "row.owner ==",
    ]) expect(compiles(rule), rule).toBe(false);
  });

  it("the list query carries the rule and the limit, with values bound", async () => {
    const seen = watched(await itemsPlatform());
    const store = createStore<DB>(config({ rule: "row.owner == auth.userId" }), seen.platform);
    const page = must(await store.items.list({ auth: as("alice"), limit: 3 }));

    expect(page.rows.map((r) => r.owner)).toEqual(["alice", "alice", "alice"]);
    expect(seen.queries.map(({ sql, parameters }) => ({ sql, parameters }))).toEqual([
      { sql: 'select * from "items" where "owner" = ? order by "id" asc limit ?', parameters: ["alice", 4] },
    ]);
  });

  it("pages a compiled rule to the end", async () => {
    const store = await open({ rule: "row.owner == auth.userId || row.n == null" });
    expect(await every(store, { auth: as("bob"), limit: 4 })).toEqual(
      matching((r) => r.owner === "bob" || r.n === null),
    );
  });

  it("carries where, sort and cursor beside the rule", async () => {
    const seen = watched(await itemsPlatform());
    const store = createStore<DB>(config({ rule: "row.owner != auth.userId" }), seen.platform);
    const opts = { auth: as("alice"), limit: 2, orderBy: "-n" as const, where: { n: { gt: 0 } } };
    const first = must(await store.items.list(opts));
    must(await store.items.list({ ...opts, cursor: first.nextCursor }));

    expect(seen.queries[1]!.sql).toBe(
      'select * from "items" where ("owner" != ? or "owner" is null) and "n" > ?' +
        ' and ("n" < ? or ("n" = ? and "id" < ?) or "n" is null)' +
        ' order by "n" desc, "id" desc limit ?',
    );
    const last = first.rows[1]!;
    expect(seen.queries[1]!.parameters).toEqual(["alice", 0, last.n, last.n, last.id, 3]);
  });
});

describe("list with a rule that stays in memory", () => {
  it("pages every allowed row exactly once, across many batches", async () => {
    const platform = await itemsPlatform();
    const many = Array.from({ length: 450 }, (_, i) => ({
      id: `j${String(i).padStart(3, "0")}`,
      name: i % 97 === 0 ? "rare" : "common",
      n: i % 4,
      done: null,
      owner: null,
    }));
    for (let i = 0; i < many.length; i += 20) {
      await platform.db.insertInto("items").values(many.slice(i, i + 20)).execute();
    }
    const seen = watched(platform);
    const store = createStore<DB>(config({ rule: "!(row.name != 'rare')" }), seen.platform);

    for (const limit of [1, 2, 3, 200]) {
      for (const orderBy of ["id", "-n"] as const) {
        const got: string[] = [];
        let cursor: string | null = null;
        do {
          const page: { rows: Item[]; nextCursor: string | null } = must(
            await store.items.list({ auth: null, limit, orderBy, cursor }),
          );
          got.push(...ids(page.rows));
          cursor = page.nextCursor;
        } while (cursor && got.length <= 10);
        expect([...got].sort()).toEqual(["j000", "j097", "j194", "j291", "j388"]);
      }
    }
    expect(seen.queries.every((q) => q.sql.includes("limit ?") && !q.sql.includes('"name"'))).toBe(true);
  });
});

describe("include on a list", () => {
  it("issues one query per relation", async () => {
    const seen = watched(await itemsPlatform());
    const store = createStore<DB>(config(), seen.platform);

    const page = must(await store.items.list({ auth: null, include: ["by", "by"] }));
    expect(page.rows).toHaveLength(50);
    expect([seen.reads("items").length, seen.reads("users").length]).toEqual([1, 1]);
    for (const row of page.rows as (Item & { by: User | null })[]) {
      expect(row.by?.id ?? null).toBe(row.owner);
    }

    seen.queries.length = 0;
    const all = must(await store.users.list({ auth: null, include: ["items"], limit: 200 }));
    expect([seen.reads("users").length, seen.reads("items").length]).toEqual([1, 1]);
    for (const user of all.rows as (User & { items: Item[] })[]) {
      expect(ids(user.items).sort()).toEqual(matching((r) => r.owner === user.id));
    }
  });

  it("returns nothing, and reads nothing, for a relation the caller cannot read", async () => {
    const seen = watched(await itemsPlatform());
    const store = createStore<DB>(config({ roles: ["admin"] }), seen.platform);

    const all = must(await store.users.list({ auth: null, include: ["items"] }));
    expect((all.rows as (User & { items: Item[] })[]).flatMap((u) => u.items)).toEqual([]);
    expect(seen.reads("items")).toEqual([]);
  });
});

describe("list over HTTP", () => {
  async function serve(read?: Policy) {
    const app = buildApp(config(read), await itemsPlatform());
    const get = async (query: string) => {
      const res = await app.request(`/api/items${query}`);
      return { status: res.status, body: (await res.json()) as any };
    };
    return { app, get };
  }

  it("answers { rows, nextCursor } and reads where, orderBy, limit and cursor", async () => {
    const { get } = await serve();
    const query = "?where[n][gte]=1&where[n][lt]=100&where[done]=true&orderBy=-n&limit=2&other=x";
    const first = await get(query);
    expect(first.status).toBe(200);
    expect(first.body.rows).toHaveLength(2);
    expect(first.body.rows[0]).toMatchObject({ n: 5, done: true });

    const next = await get(`${query}&cursor=${first.body.nextCursor}`);
    expect(next.body.rows[0].id).not.toBe(first.body.rows[1].id);

    const some = await get("?where[id][in]=i01&where[id][in][]=i02");
    expect(ids(some.body.rows)).toEqual(["i01", "i02"]);
    expect(some.body.nextCursor).toBeNull();
    expect((await get("?where[id][none]=true")).body.rows).toEqual([]);
    expect(ids((await get("?where[owner][null]=true")).body.rows)).toEqual(matching((r) => r.owner === null));
    const set = await get("?where[owner][null]=false&limit=200");
    expect(ids(set.body.rows)).toEqual(matching((r) => r.owner !== null));
    const bad = await get("?where[owner][null]=no");
    expect([bad.status, bad.body.error]).toEqual([400, "field owner expected true or false for 'null'"]);
    // Text stays text, even when it looks like a number.
    expect(ids((await get("?where[name]=5")).body.rows)).toEqual(matching((r) => r.name === "5"));
  });

  it("answers 400 with the field for what it cannot use", async () => {
    const { get } = await serve();
    const cases: [string, string][] = [
      ["where[nope]=1", "nope"],
      ["where[__proto__]=1", "__proto__"],
      ["where[n]=abc", "n"],
      ["where[n]=1&where[n]=2", "n"],
      ["where[n]=1&where[n][gt]=0", "n"],
      ["where[n][like]=1", "n"],
      ["where[n][gt]=1&where[n][gt]=2", "n"],
      ["where[done]=1", "done"],
      ["where[n][gt][x]=1", "where[n][gt][x]"],
      ["where=1", "where"],
      ["orderBy=nope", "nope"],
      ["limit=201", "limit"],
      ["limit=ten", "limit"],
      ["cursor=nope", "cursor"],
    ];
    for (const [query, field] of cases) {
      const { status, body } = await get(`?${query}`);
      expect([query, status, body.fields?.[0]?.name]).toEqual([query, 400, field]);
    }
    expect((await get("?wheres=1&[]=2&where_x=3")).status).toBe(200);
  });

  it("a denied caller gets 403 whatever the query", async () => {
    const { get } = await serve("authenticated");
    expect((await get("?where[nope]=1&limit=999")).status).toBe(403);
  });

  it("the typed client sends the same options", async () => {
    const { app } = await serve();
    const t = await token({ sub: "alice", role: "user" });
    const c = createClient<DB>("http://localhost", {
      fetch: (input, init) => Promise.resolve(app.request(String(input), { ...init, headers: bearer(t) })),
    });
    const store = await open();
    const queries: ListOpts[] = [
      { auth: null, where: { n: { gt: 0, lte: 100 }, done: false }, orderBy: "-name", limit: 3 },
      { auth: null, where: { owner: null, id: { in: ["i00", "i01", "i07"] } } },
      { auth: null, where: { id: { in: [] } } },
      { auth: null, where: { owner: { null: false } } },
      { auth: null, where: { name: "o'brien; --", n: undefined as never } },
    ];
    for (const { auth, ...query } of queries) {
      expect(await c.items.list(query)).toEqual(must(await store.items.list({ auth, ...query })));
    }
    const first = await c.items.list({ limit: 1, include: ["by"] });
    const second = await c.items.list({ limit: 1, cursor: first.nextCursor });
    expect(ids(second.rows)).toEqual(["i01"]);
    await expect(c.items.list({ where: { nope: 1 } as never })).rejects.toBeInstanceOf(ClientError);
    await expect(c.items.list({ where: { n: { in: [null as never] } } })).rejects.toThrow(TypeError);
  });
});
