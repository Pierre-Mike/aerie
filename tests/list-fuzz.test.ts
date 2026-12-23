// A second, random check of `list`: generated rules, rows and callers, with the
// in-memory evaluator as the reference. A compiled rule must select the same
// rows, and paging must hand out every allowed row exactly once, in order,
// whether the rule runs in SQL or in memory.

import { describe, it, expect } from "vitest";
import { seededPlatform, onD1 } from "./helpers.ts";
import { createStore, type Store } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { columnsOf } from "../src/engine/columns.ts";
import { compileRule } from "../src/engine/rule-sql.ts";
import { evaluate } from "../src/engine/policy.ts";
import type { Auth, Cfg, EntityDef } from "../src/engine/types.ts";

type Thing = {
  id: string;
  req: string;
  s?: string | null;
  n?: number | null;
  b?: boolean | null;
  t?: string | null;
  createdAt: string;
  updatedAt: string;
};
type DB = { things: Thing };

const things: EntityDef = {
  fields: {
    req: "string",
    s: { type: "string", required: false },
    n: { type: "int", required: false },
    b: { type: "bool", required: false },
    t: { type: "datetime", required: false },
  },
  timestamps: true,
  policies: { create: "public", read: "public", update: "public", delete: "public" },
};

/** A small seeded generator, so a failure can be run again. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number) => Math.floor(next() * below);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  return { next, int, pick };
}

// Strings that SQL and JavaScript could read differently: numbers as text,
// case, spaces, quotes, LIKE wildcards, composed and decomposed accents, and
// characters on both sides of the surrogate range.
const STRINGS = [
  "", " ", "0", "5", "05", "5.0", " 5", "-3", "1e3", "0x10", "NaN", "Infinity", "null", "true",
  "1", "a", "A", "a ", "ab", "alice", "Alice", "bob", "é", "e\u0301", "\uD7FF", "\uE000",
  "\uFFFF", "😀", "o'brien\"; --", "%", "_", "x' OR '1'='1",
];
const NUMBERS = [0, 1, -1, 5, -3, 100, 2 ** 31, -(2 ** 31) - 1, 2 ** 53 - 1, -(2 ** 53 - 1)];
const TIMES = ["2024-05-01", "2024-05-01T10:30:00.000Z", "2023-12-31T23:59:59Z", "2024-05-01T10:30:00+02:00"];
const STAMPS = ["2024-01-01T00:00:00.000Z", "2024-01-02T00:00:00.000Z", "2024-01-03T00:00:00.000Z"];

function makeRows(seed: number, count: number): Thing[] {
  const { pick, next } = random(seed);
  const maybe = <T>(list: readonly T[]): T | null => (next() < 0.25 ? null : pick(list));
  return Array.from({ length: count }, (_, i) => ({
    // Not in insertion order, like real UUIDs.
    id: `${pick(["k", "a", "z", "M", "0"])}${String((i * 7919) % 1000).padStart(3, "0")}-${i}`,
    req: pick(STRINGS),
    s: maybe(STRINGS),
    n: maybe(NUMBERS),
    b: maybe([true, false]),
    t: maybe(TIMES),
    createdAt: pick(STAMPS),
    updatedAt: pick(STAMPS),
  }));
}

async function platformWith(rows: Thing[]) {
  const platform = seededPlatform<DB>(false);
  await platform.db.schema
    .createTable("things")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("req", "text", (c) => c.notNull())
    .addColumn("s", "text")
    .addColumn("n", "integer")
    .addColumn("b", "integer")
    .addColumn("t", "text")
    .addColumn("createdAt", "text", (c) => c.notNull())
    .addColumn("updatedAt", "text", (c) => c.notNull())
    .execute();
  const encoded = rows.map((r) => ({ ...r, b: r.b === null ? null : Number(r.b) }));
  // 12 rows of 8 columns: D1 takes at most 100 bound parameters per statement.
  for (let i = 0; i < encoded.length; i += 12) {
    await platform.db.insertInto("things").values(encoded.slice(i, i + 12) as never).execute();
  }
  return platform;
}

const caller = (userId: string, role: string | undefined, raw: Record<string, unknown>): Auth => ({
  userId,
  role,
  raw,
});

/** Callers whose claims hold every type a token can carry. */
const CALLERS: (Auth | null)[] = [
  null,
  caller("alice", "user", {}),
  caller("5", "admin", { n: 5, s: "5", b: true, f: false, none: null, list: ["alice"], obj: { a: 1 } }),
  caller("", undefined, { n: 0, s: "", b: false, neg: -3, half: 2.5, big: 1e999, zero: -0 }),
  caller("😀", "admin", { n: -1, s: "\uFFFF", neg: -(2 ** 53 - 1), half: -0.5, t: "2024-05-01" }),
  caller("a", "user", { n: "5", s: 5, b: 1, f: 0, t: "2024-05-01T10:30:00.000Z" }),
];

const ROW_FIELDS = ["id", "req", "s", "n", "b", "t", "createdAt", "nope", "constructor", "__proto__"];
const VALUES = [
  "auth.userId", "auth.role", "auth.raw.n", "auth.raw.s", "auth.raw.b", "auth.raw.f", "auth.raw.none",
  "auth.raw.neg", "auth.raw.half", "auth.raw.big", "auth.raw.zero", "auth.raw.t", "auth.raw.list",
  "auth.raw.obj", "auth.raw.missing", "auth.raw.missing.deeper", "auth.nope.x.y", "auth",
  "-1", "-3", "-5.0", "-2.5", "-100", "-0", "-2147483649", "-9007199254740991", "-1e999",
  "null", "true", "false", "0", "1", "5", "5.0", "2.5", "100", "1e999", "9007199254740993",
  "''", "' '", "'5'", "'05'", "'0'", "'a'", "'A'", "'alice'", "'é'", "'\uD7FF'", "'\uE000'", "'😀'",
  "'2024-05-01'", "'2024-01-02T00:00:00.000Z'", "'x\\' OR \\'1\\'=\\'1'",
];
const OPERATORS = ["==", "!=", "===", "!==", "<", "<=", ">", ">="];
/** Parts that never read the row, and parts the compiler has to refuse. */
const OTHER = [
  "auth.role == 'admin'", "auth.userId", "auth", "true", "false", "null", "auth.raw.n > 1",
  "auth.raw.neg < -1", "row.n > -row.n", "!auth.userId", "row.b", "!row.b", "row.s == row.req", "row.n + 1 == 2", "row['s'] == 'a'",
];

function makeRule(seed: number): string {
  const { pick, next, int } = random(seed);
  const leaf = (): string => {
    if (next() < 0.12) return pick(OTHER);
    const [field, op, value] = [`row.${pick(ROW_FIELDS)}`, pick(OPERATORS), pick(VALUES)];
    return next() < 0.5 ? `${field} ${op} ${value}` : `${value} ${op} ${field}`;
  };
  const build = (depth: number): string => {
    if (depth === 0 || next() < 0.3) return leaf();
    const joined = `${build(depth - 1)} ${pick(["&&", "||"])} ${build(depth - 1)}`;
    return next() < 0.5 ? `(${joined})` : joined;
  };
  return build(int(4));
}

/** SQLite's order for one column: NULL first, then numbers, or text by code point. */
function compareStored(a: unknown, b: unknown): number {
  if (a === null || b === null) return Number(a !== null) - Number(b !== null);
  if (typeof a === "string") return Buffer.compare(Buffer.from(a), Buffer.from(b as string));
  return Number(a) - Number(b);
}

function sorted(rows: Thing[], field: keyof Thing, desc: boolean): string[] {
  const order = (a: Thing, b: Thing) =>
    compareStored(a[field] ?? null, b[field] ?? null) || compareStored(a.id, b.id);
  const list = [...rows].sort(order).map((r) => r.id);
  return desc ? list.reverse() : list;
}

type ListOpts = Parameters<Store<DB>["things"]["list"]>[0];

/** Follow the cursor to the end; `between` runs after each page. */
async function every(store: Store<DB>, opts: ListOpts, between?: (page: number) => Promise<void>) {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 500; page++) {
    const res = await store.things.list({ ...opts, cursor });
    if (!res.ok) throw new Error(JSON.stringify(res.error));
    ids.push(...res.value.rows.map((r) => r.id));
    cursor = res.value.nextCursor;
    if (!cursor) return ids;
    expect(res.value.rows).toHaveLength(opts.limit ?? 50);
    await between?.(page);
  }
  throw new Error("paging did not end");
}

const config = (rule?: string): Cfg => ({
  jwt: { secret: "x".repeat(40) },
  entities: {
    things: rule ? { ...things, policies: { ...things.policies, read: { rule } } } : things,
  },
});

const SORTS = ["id", "req", "s", "n", "b", "t", "createdAt"] as const;

/** D1 takes one seed in five: a query there takes milliseconds. */
const EVERY = onD1 ? 5 : 1;

/**
 * A store for a random rule, or `null` for one the store refuses at startup: a
 * datetime compared with a literal that is not in the stored form. The compiler
 * itself is still checked on those, in the first test below.
 */
function storeFor(rule: string, platform: Parameters<typeof createStore<DB>>[1]): Store<DB> | null {
  try {
    return createStore<DB>(config(rule), platform);
  } catch (error) {
    if (/compares the datetime/.test(String(error))) return null;
    throw error;
  }
}

describe("list, checked against the in-memory evaluator on random input", () => {
  it("a compiled rule selects exactly the rows the evaluator allows", async () => {
    const rows = makeRows(1, 150);
    const platform = await platformWith(rows);
    const columns = columnsOf(things);
    const leaks: string[] = [];
    const hidden: string[] = [];
    let compiled = 0;
    for (let seed = 0; seed < 3000; seed += EVERY) {
      const rule = makeRule(seed);
      for (const auth of CALLERS) {
        const filter = compileRule(rule, { auth: auth ?? {} }, columns);
        if (!filter) continue;
        compiled++;
        const decision = evaluate({ rule }, auth);
        if (decision.effect !== "rule") throw new Error(`no predicate for ${rule}`);
        const found = await platform.db
          .selectFrom("things").select("id").where((eb) => filter(eb)).execute();
        const inSql = new Set(found.map((r) => r.id));
        const allowed = new Set(rows.filter(decision.predicate).map((r) => r.id));
        const label = `${rule} [${CALLERS.indexOf(auth)}]`;
        if ([...inSql].some((id) => !allowed.has(id))) leaks.push(label);
        if ([...allowed].some((id) => !inSql.has(id))) hidden.push(label);
      }
    }
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(hidden.slice(0, 5)).toEqual([]);
    expect(compiled).toBeGreaterThan(3_000 / EVERY);
  }, 60_000);

  it("compiles a negative number, and selects the rows the evaluator allows", async () => {
    const rows = makeRows(13, 80);
    const platform = await platformWith(rows);
    for (const rule of ["row.n > -1", "row.n <= -3", "-3 == row.n", "row.n != -1"]) {
      const filter = compileRule(rule, { auth: {} }, columnsOf(things));
      const decision = evaluate({ rule }, null);
      if (!filter || decision.effect !== "rule") throw new Error(`not compiled: ${rule}`);
      const found = await platform.db.selectFrom("things").select("id").where((eb) => filter(eb)).execute();
      const allowed = rows.filter(decision.predicate).map((r) => r.id);
      expect(allowed.length, rule).toBeGreaterThan(0);
      expect(found.map((r) => r.id).sort(), rule).toEqual(allowed.sort());
    }
  });

  it("pages every allowed row exactly once, in order, for any rule and sort", async () => {
    const rows = makeRows(2, 130);
    const platform = await platformWith(rows);
    const { pick, int } = random(3);
    const wrong: string[] = [];
    let inSqlCount = 0;
    let inMemoryCount = 0;
    // 350 rules that the store takes (70 on D1), whatever number it refuses on the way.
    for (let seed = 5000, left = 350 / EVERY; left > 0; seed += EVERY) {
      const rule = makeRule(seed);
      const store = storeFor(rule, platform);
      if (store) left--;
      const auth = pick(CALLERS);
      const [sortField, sortDesc] = [pick(SORTS), int(2) === 1];
      // Every seventh list names no orderBy: newest first, as these rows have timestamps.
      // Chosen by the seed, so the random picks stay the same.
      const byDefault = seed % 7 === 0;
      const field = byDefault ? "createdAt" : sortField;
      const desc = byDefault || sortDesc;
      const limit = pick([1, 3, 7, 50, 200]);
      if (!store) continue;
      const decision = evaluate({ rule }, auth);
      if (decision.effect !== "rule") continue;
      if (compileRule(rule, { auth: auth ?? {} }, columnsOf(things))) inSqlCount++;
      else inMemoryCount++;
      const expected = sorted(rows.filter(decision.predicate), field, desc);
      const orderBy = byDefault ? undefined : (`${desc ? "-" : ""}${field}` as const);
      const got = await every(store, { auth, orderBy, limit });
      if (got.join() !== expected.join()) wrong.push(`${rule} [${CALLERS.indexOf(auth)}] ${field}`);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(inSqlCount).toBeGreaterThan(50 / EVERY);
    expect(inMemoryCount).toBeGreaterThan(50 / EVERY);
  }, 60_000);

  it("pages the default order with no gap or repeat when many rows share a timestamp", async () => {
    // 130 rows on 3 timestamps, then on 1.
    for (const stamps of [3, 1]) {
      const rows = makeRows(14, 130).map((r) => (stamps === 1 ? { ...r, createdAt: STAMPS[0]! } : r));
      const platform = await platformWith(rows);
      for (const rule of [undefined, "row.b == true || row.n >= 5", "!(row.b != true)"]) {
        const store = createStore<DB>(config(rule), platform);
        const decision = evaluate(rule ? { rule } : "public", null);
        const allowed = rows.filter((r) => decision.effect === "allow" || (decision.effect === "rule" && decision.predicate(r)));
        for (const limit of [1, 7, 50]) {
          const got = await every(store, { auth: null, limit });
          expect(got, `${stamps} ${rule} ${limit}`).toEqual(sorted(allowed, "createdAt", true));
        }
      }
    }
  }, 60_000);

  it("a caller's where can only narrow what the rule allows", async () => {
    const rows = makeRows(4, 120);
    const platform = await platformWith(rows);
    const { pick } = random(5);
    for (let seed = 9000, left = 150 / EVERY; left > 0; seed += EVERY) {
      const rule = makeRule(seed);
      const store = storeFor(rule, platform);
      if (store) left--;
      const auth = pick(CALLERS);
      const decision = evaluate({ rule }, auth);
      if (decision.effect !== "rule") continue;
      const allowed = rows.filter(decision.predicate);
      const s = pick(STRINGS);
      const n = pick(NUMBERS);
      if (!store) continue;
      const wheres: [ListOpts["where"], (row: Thing) => boolean][] = [
        [{ s }, (r) => r.s === s],
        [{ s: null }, (r) => r.s === null],
        [{ n: { gte: n } }, (r) => r.n !== null && r.n! >= n],
        [{ n: { in: [n, 0] }, b: true }, (r) => (r.n === n || r.n === 0) && r.b === true],
        [{ req: { in: [] } }, () => false],
        [{ b: false, s: { in: [s, "a", "😀"] } }, (r) => r.b === false && [s, "a", "😀"].includes(r.s!)],
      ];
      for (const [where, test] of wheres) {
        const got = await every(store, { auth, where, limit: 9 });
        expect(got, `${rule} ${JSON.stringify(where)}`).toEqual(sorted(allowed.filter(test), "createdAt", true));
      }
    }
  }, 60_000);
});

describe("paging while rows change", () => {
  // The rule stays in memory, and allows about one row in four.
  const RULES = [undefined, "row.b == true || row.n >= 5", "!(row.b != true)"];

  it("never repeats a row, and shows every row that was there throughout", async () => {
    for (const rule of RULES) {
      for (const field of SORTS) {
        for (const desc of [false, true]) {
          const rows = makeRows(6, 90);
          const platform = await platformWith(rows);
          const store = createStore<DB>(config(rule), platform);
          const decision = evaluate(rule ? { rule } : "public", null);
          const allowed = (r: Thing) => decision.effect === "allow" || (decision.effect === "rule" && decision.predicate(r));
          const removed = new Set<string>();
          const added = makeRows(7, 40).map((r, i) => ({ ...r, id: `${r.id}-new${i}` }));
          const got = await every(store, { auth: null, orderBy: `${desc ? "-" : ""}${field}`, limit: 4 }, async (page) => {
            const extra = added[page];
            if (extra) await platform.db.insertInto("things").values({ ...extra, b: extra.b === null ? null : Number(extra.b) } as never).execute();
            const gone = rows[(page * 13) % rows.length]!;
            removed.add(gone.id);
            await platform.db.deleteFrom("things").where("id", "=", gone.id).execute();
          });
          const label = `${rule} ${desc ? "-" : ""}${field}`;
          expect(new Set(got).size, label).toBe(got.length);
          const stayed = rows.filter((r) => allowed(r) && !removed.has(r.id)).map((r) => r.id);
          expect(stayed.filter((id) => !got.includes(id)), label).toEqual([]);
          const known = new Set([...rows, ...added].filter(allowed).map((r) => r.id));
          expect(got.filter((id) => !known.has(id)), label).toEqual([]);
          // Still in order.
          const byId = new Map([...rows, ...added].map((r) => [r.id, r]));
          expect(got, label).toEqual(sorted(got.map((id) => byId.get(id)!), field, desc));
        }
      }
    }
  }, 60_000);
});

describe("list options from an untrusted caller", () => {
  const NAMES = [
    "nope", "", "id; drop table things", 'id"', 'id" or 1=1 --', "things.id", "id,req", "ID", " id",
    "__proto__", "constructor", "toString", "hasOwnProperty", "rowid", "*", "1",
  ];
  const forge = (parts: unknown) =>
    Buffer.from(JSON.stringify(parts)).toString("base64url");

  it("a name that is not a field never reaches the query", async () => {
    const store = createStore<DB>(config(), await platformWith(makeRows(8, 20)));
    for (const name of NAMES) {
      const where = Object.fromEntries([[name, "x"]]);
      for (const opts of [{ where }, { orderBy: name }, { orderBy: `-${name}` }]) {
        const res = await store.things.list({ auth: null, ...opts } as never);
        expect(res.ok ? "ok" : res.error.kind, JSON.stringify(opts)).toBe("invalid");
      }
    }
    // An operator has to be one of the five.
    for (const op of ["like", "__proto__", "constructor", "eq", "ne", "$gt", ""]) {
      const res = await store.things.list({ auth: null, where: { s: Object.fromEntries([[op, "a"]]) } } as never);
      expect(res.ok ? "ok" : res.error.kind, op).toBe("invalid");
    }
    const rows = await store.things.list({ auth: "system", limit: 200 });
    expect(rows.ok && rows.value.rows).toHaveLength(20);
  });

  it("a forged cursor is invalid, or pages only what the caller may read", async () => {
    const rows = makeRows(9, 60);
    const store = createStore<DB>(config("row.b == true"), await platformWith(rows));
    const allowed = new Set(rows.filter((r) => r.b === true).map((r) => r.id));
    const bad: unknown[] = [
      "", "x", "!!!", "e30", forge(null), forge({}), forge([]), forge("id"), forge(["req", false, "a", "b"]),
      forge(["id", true, "a", "b"]), forge(["id", false, {}, "b"]), forge(["id", false, "a", 5]),
      forge(["id", false, "a", null]), forge(["id", false, true, "b"]), forge(["id", false, ["a"], "b"]),
      forge(['id" or 1=1 --', false, "a", "b"]), 5, {}, [], true,
    ];
    for (const cursor of bad) {
      const res = await store.things.list({ auth: null, cursor: cursor as string });
      expect(res.ok ? "ok" : res.error.kind, String(cursor)).toBe("invalid");
    }
    // Well formed, but with values no page ever gave out: the rule still holds.
    const odd: [string, unknown][] = [
      ["id", ""], ["id", "' or 1=1 --"], ["n", "abc"], ["n", null], ["n", 1e308], ["req", 5], ["req", null],
      ["b", "true"], ["t", 0], ["createdAt", null],
    ];
    for (const [field, value] of odd) {
      for (const desc of [false, true]) {
        const res = await store.things.list({
          auth: null,
          orderBy: `${desc ? "-" : ""}${field}` as ListOpts["orderBy"],
          cursor: forge([field, desc, value, ""]),
          limit: 200,
        });
        if (!res.ok) throw new Error(JSON.stringify(res.error));
        expect(res.value.rows.filter((r) => !allowed.has(r.id)), `${field} ${value}`).toEqual([]);
      }
    }
  });

  it("limit takes whole numbers from 1 to 200 and nothing else", async () => {
    const store = createStore<DB>(config(), await platformWith(makeRows(10, 5)));
    for (const limit of [0, -1, 201, 1.5, NaN, Infinity, "10", null, true, [], {}]) {
      const res = await store.things.list({ auth: null, limit: limit as number });
      expect(res.ok ? "ok" : res.error.kind, String(limit)).toBe("invalid");
    }
    for (const limit of [1, 200]) {
      expect((await store.things.list({ auth: null, limit })).ok).toBe(true);
    }
  });
});

describe("a rule checked in memory on a large table", () => {
  it("fills a page in a few queries when almost no row is allowed", async () => {
    const rows = makeRows(11, 5000).map((r, i) => ({ ...r, id: `r${String(i).padStart(5, "0")}`, b: i >= 4998 }));
    const filled = await platformWith(rows);
    let queries = 0;
    const counting = filled.db.withPlugin({
      transformQuery: ({ node }) => (queries++, node),
      transformResult: async ({ result }) => result,
    });
    const store = createStore<DB>(config("!(row.b != true)"), { ...filled, db: counting });
    const first = await store.things.list({ auth: null, limit: 1 });
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.rows.map((r) => r.id)).toEqual(["r04998"]);
    // 100, 200, 400 ... rows a query: 6 reach row 4998, where 50 would at 100 each.
    expect(queries).toBeLessThanOrEqual(8);
    const second = await store.things.list({ auth: null, limit: 1, cursor: first.value.nextCursor });
    expect(second.ok && second.value).toMatchObject({ rows: [{ id: "r04999" }], nextCursor: null });
  });
});

describe("where[f][none] over HTTP", () => {
  it("is an empty `in` only as `true` and on its own", async () => {
    const app = buildApp(config(), await platformWith(makeRows(12, 10)));
    const get = async (query: string) => {
      const res = await app.request(`/api/things?${query}`);
      return [res.status, ((await res.json()) as { rows?: unknown[] }).rows?.length];
    };
    expect(await get("where[s][none]=true")).toEqual([200, 0]);
    for (const query of [
      "where[s][none]=false",
      "where[s][none]=",
      "where[s][none]=true&where[s][none]=true",
      "where[s][in]=a&where[s][none]=true",
      "where[s][none]=true&where[s][in]=a",
    ]) expect(await get(query), query).toEqual([400, undefined]);
  });
});
