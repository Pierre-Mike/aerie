// What a second reader tried against the four defaults: the default order, the
// stored form of datetimes, the capped include and unique fields. Also run on
// bun:sqlite and local D1.

import { describe, it, expect } from "vitest";
import { sql, type KyselyPlugin } from "kysely";
import { testStore, testToken } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore, type Result } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { toUtc } from "../src/engine/datetime.ts";
import { inMode } from "./batch-platform.ts";
import { onD1 } from "./helpers.ts";
import type { Policy } from "../src/engine/types.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const open = { create: "public", read: "public", update: "public", delete: "public" } as const;
const anon = { auth: null };
const system = { auth: "system" as const };
const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};
const INVALID_CURSOR = {
  ok: false,
  error: { kind: "invalid", message: "invalid cursor", fields: [{ name: "cursor", problem: "not a cursor for this list" }] },
};

/** Statements a store sends, as Kysely sees them. */
function counted<P extends { db: unknown }>(platform: P) {
  const seen: string[] = [];
  const counting: KyselyPlugin = {
    transformQuery: ({ node }) => (seen.push(JSON.stringify(node)), node),
    transformResult: async ({ result }) => result,
  };
  return { platform: { ...platform, db: (platform.db as any).withPlugin(counting) } as P, seen };
}

/** D1 takes at most 100 bound parameters a statement. */
async function insert(db: any, table: string, rows: Record<string, unknown>[]) {
  const size = Math.floor(100 / Object.keys(rows[0]!).length);
  for (let i = 0; i < rows.length; i += size) await db.insertInto(table).values(rows.slice(i, i + size)).execute();
}

describe("the default order, attacked", () => {
  const config = (read: Policy = "public") =>
    defineConfig({
      jwt: { secret: SECRET },
      entities: [
        defineEntity("notes", { fields: { n: "int", owner: "string" }, timestamps: true, policies: { ...open, read } }),
        defineEntity("others", { fields: { n: "int" }, timestamps: true, policies: open }),
        defineEntity("plain", { fields: { n: "int" }, policies: open }),
      ],
    });
  const STAMP = "2024-03-01T00:00:00.000Z";
  const note = (i: number, createdAt: unknown = STAMP) => ({
    id: `n${String((i * 7919) % 100_000).padStart(5, "0")}`,
    n: i,
    owner: i % 2 ? "ann" : "bob",
    createdAt,
    updatedAt: STAMP,
  });

  async function pages(store: any, opts: Record<string, unknown>, between?: (page: number) => Promise<void>) {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      const got: any = must(await store.notes.list({ ...opts, cursor }));
      ids.push(...got.rows.map((r: any) => r.id));
      if (!(cursor = got.nextCursor)) return ids;
      await between?.(page);
    }
  }

  it("pages thousands of rows of one timestamp with no gap or repeat, while rows come and go", async () => {
    const total = onD1 ? 600 : 3000;
    const { store, platform } = await testStore(config());
    const rows = Array.from({ length: total }, (_, i) => note(i));
    await insert(platform.db, "notes", rows);
    const newestFirst = rows.map((r) => r.id).sort().reverse();
    expect(await pages(store, { ...anon, limit: 200 })).toEqual(newestFirst);

    // Between pages: a row not yet read goes, a row already read goes, and new rows arrive.
    const gone = new Set<string>();
    const got = await pages(store, { ...anon, limit: 200 }, async (page) => {
      const unread = newestFirst[(page + 1) * 200 + 50]!;
      const read = newestFirst[page * 200 + 10]!;
      for (const id of [unread, read]) await (platform.db as any).deleteFrom("notes").where("id", "=", id).execute();
      gone.add(unread);
      must(await store.notes.create({ n: -1, owner: "new" }, system)); // newer: before the cursor
      await insert(platform.db, "notes", [{ ...note(0), id: `n0-late-${page}` }]); // same stamp, a lower id: after it
    });
    expect(new Set(got).size).toBe(got.length);
    const late = got.filter((id) => id.startsWith("n0-late-"));
    expect(late).toHaveLength(Math.ceil(total / 200) - 1);
    expect(got.filter((id) => !id.startsWith("n0-late-"))).toEqual(newestFirst.filter((id) => !gone.has(id)));
  }, 120_000);

  it("gives the same pages one row at a time, whether the rule runs as SQL or in memory", async () => {
    const rows = Array.from({ length: onD1 ? 60 : 300 }, (_, i) => note(i, i % 3 ? STAMP : "2024-03-02T00:00:00.000Z"));
    const want = rows
      .filter((r) => r.owner === "ann")
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id))
      .map((r) => r.id);
    for (const rule of ["row.owner == 'ann'", "!(row.owner != 'ann')"]) {
      const { store, platform } = await testStore(config({ rule }));
      await insert(platform.db, "notes", rows);
      expect(await pages(store, { ...anon, limit: 1 }), rule).toEqual(want);
      expect(await pages(store, { ...anon, limit: 200 }), rule).toEqual(want);
    }
  }, 120_000);

  it("still reads every row once when old rows hold a null or hand-written createdAt", async () => {
    for (const rule of [undefined, "row.n >= 0", "!(row.n < 0)"]) {
      const { store, platform } = await testStore(config(rule ? { rule } : "public"));
      const db = platform.db as any;
      await sql`drop table notes`.execute(db);
      await sql`create table notes (id text primary key, n integer, owner text, "createdAt" text, "updatedAt" text)`.execute(db);
      const stamps = [null, null, null, "2024-01-01", "2024-01-01 10:00:00", STAMP, STAMP, "2024-01-01T12:00:00+02:00", ""];
      await insert(db, "notes", stamps.map((stamp, i) => note(i, stamp)));
      const all = await pages(store, { ...anon, limit: 200 });
      expect([...all].sort(), rule).toEqual(stamps.map((_, i) => note(i).id).sort());
      // Nulls come last, as SQLite orders them descending.
      expect(all.slice(-3).sort(), rule).toEqual([0, 1, 2].map((i) => note(i).id).sort());
      for (const limit of [1, 2, 4]) expect(await pages(store, { ...anon, limit }), `${rule} ${limit}`).toEqual(all);
    }
  });

  it("has createdAt in the row type when entities are declared inside defineConfig", async () => {
    const { store } = await testStore(config());
    const row = must(await store.notes.create({ n: 1, owner: "ann" }, system));
    const stamp: string = row.createdAt;
    expect(toUtc(stamp)).toBe(stamp);
    // @ts-expect-error an entity without timestamps has none
    expect(must(await store.plain.create({ n: 1 }, system)).createdAt).toBeUndefined();
    expect((await store.notes.list({ ...anon, where: { createdAt: { lte: new Date() } }, orderBy: "-updatedAt" })).ok).toBe(true);
  });

  it("refuses a cursor of another order, a cut one and a forged one, in the store and over HTTP", async () => {
    const { store, platform } = await testStore(config());
    await insert(platform.db, "notes", Array.from({ length: 9 }, (_, i) => note(i)));
    const cursor = must(await store.notes.list({ ...anon, limit: 3 })).nextCursor!;
    const forge = (parts: unknown) => btoa(JSON.stringify(parts)).replace(/=+$/, "");
    const refused: [string, () => Promise<unknown>][] = [
      ["ascending", () => store.notes.list({ ...anon, cursor, orderBy: "createdAt" })],
      ["by id", () => store.notes.list({ ...anon, cursor, orderBy: "id" })],
      ["by another field", () => store.notes.list({ ...anon, cursor, orderBy: "-n" })],
      ["an entity with no timestamps", () => store.plain.list({ ...anon, cursor })],
      ["cut short", () => store.notes.list({ ...anon, cursor: cursor.slice(0, -4) })],
      ["cut to one character", () => store.notes.list({ ...anon, cursor: cursor.slice(0, 1) })],
      ["empty", () => store.notes.list({ ...anon, cursor: "" })],
      ["not base64", () => store.notes.list({ ...anon, cursor: "!!!" })],
      ["a number", () => store.notes.list({ ...anon, cursor: 5 as never })],
      ["an object", () => store.notes.list({ ...anon, cursor: {} as never })],
      ["JSON null", () => store.notes.list({ ...anon, cursor: forge(null) })],
      ["not a list", () => store.notes.list({ ...anon, cursor: forge({ field: "createdAt" }) })],
      ["an object for the value", () => store.notes.list({ ...anon, cursor: forge(["createdAt", true, { $gt: "" }, "x"]) })],
      ["no id", () => store.notes.list({ ...anon, cursor: forge(["createdAt", true, STAMP]) })],
      ["SQL for the field", () => store.notes.list({ ...anon, cursor: forge(["id; drop table notes", true, STAMP, "x"]) })],
    ];
    for (const [what, call] of refused) expect(await call(), what).toEqual(INVALID_CURSOR);

    const app = buildApp(config(), platform);
    const headers = { Authorization: `Bearer ${await testToken({ sub: "a" }, SECRET)}` };
    for (const query of [`cursor=${cursor}&orderBy=id`, `cursor=${cursor.slice(0, -4)}`, "cursor=!!!"]) {
      const res = await app.request(`/api/notes?${query}`, { headers });
      expect([res.status, await res.json()], query).toEqual([400, { error: "invalid cursor", fields: INVALID_CURSOR.error.fields }]);
    }
    const first = await (await app.request("/api/notes?limit=1", { headers })).json() as any;
    const second = await (await app.request(`/api/notes?limit=200&cursor=${first.nextCursor}`, { headers })).json() as any;
    expect([first.rows.length, second.rows.length, second.nextCursor]).toEqual([1, 8, null]);
  });

  it("reads a cursor as a place in the order: under another filter, caller or entity it shows only what that list holds", async () => {
    const { store, platform } = await testStore(config({ rule: "row.owner == auth.userId" }));
    const rows = Array.from({ length: 40 }, (_, i) => note(i));
    await insert(platform.db, "notes", rows);
    await insert(platform.db, "others", [{ id: "o1", n: 1, createdAt: "2020-01-01T00:00:00.000Z", updatedAt: STAMP }]);
    const ann = { auth: { userId: "ann", raw: {} } };
    const bob = { auth: { userId: "bob", raw: {} } };
    const page = must(await store.notes.list({ ...ann, limit: 5 }));
    const last = page.rows[4]!.id;
    const after = (owner: string, test = (_: (typeof rows)[number]) => true) =>
      rows.filter((r) => r.owner === owner && r.id < last && test(r)).map((r) => r.id).sort().reverse();
    const ids = async (call: Promise<Result<{ rows: { id: string }[] }>>) => must(await call).rows.map((r) => r.id);

    // Another caller: bob's own rows after that place, none of ann's.
    expect(await ids(store.notes.list({ ...bob, cursor: page.nextCursor, limit: 200 }))).toEqual(after("bob"));
    // Another filter: ann's rows after that place that pass it.
    const where = { n: { gte: 20 } };
    expect(await ids(store.notes.list({ ...ann, where, cursor: page.nextCursor, limit: 200 }))).toEqual(after("ann", (r) => r.n >= 20));
    // Another entity in the same order: its own rows after that place.
    expect(await ids(store.others.list({ ...anon, cursor: page.nextCursor }))).toEqual(["o1"]);
  });
});

describe("datetime, attacked", () => {
  it.each([
    ["2024-05-01T12:30:00+02:00", "2024-05-01T10:30:00.000Z"],
    ["2024-05-01T12:30:00+0200", "2024-05-01T10:30:00.000Z"],
    ["2024-05-01T10:30:00-00:00", "2024-05-01T10:30:00.000Z"],
    ["2024-05-01T10:30:00.0Z", "2024-05-01T10:30:00.000Z"],
    ["2024-05-01T10:30:00.1Z", "2024-05-01T10:30:00.100Z"],
    // Cut, never rounded: a value does not move into the next second.
    ["2024-05-01T10:30:00.123456Z", "2024-05-01T10:30:00.123Z"],
    ["2024-05-01T10:30:59.999999999Z", "2024-05-01T10:30:59.999Z"],
    ["0000-01-01T00:00:00Z", "0000-01-01T00:00:00.000Z"],
    ["9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"],
    ["2024-05-01T12:30:00+02", null],
    ["2024-05-01T10:30:00z", null],
    ["2024-05-01t10:30:00Z", null],
    ["2024-05-01T10:30:00.Z", null],
    ["2024-05-01T10:30:00,5Z", null],
    ["2024-05-01T10:30:00Z ", null],
    ["2024-05-01T10:30:00Z\n", null],
    ["-000001-01-01T00:00:00Z", null],
    ["+010000-01-01T00:00:00Z", null],
    ["+275760-09-13T00:00:00Z", null],
    ["2024-00-10T00:00:00Z", null],
    ["2024-05-01T10:30:00+14:60", null],
    ["1714559400000", null],
    ["1714559400", null],
    [0, null],
    [new Date(8.64e15), null],
    [new Date(-62167219200001), null],
  ] as [unknown, string | null][])("%s is kept as %s", (sent, kept) => {
    expect(toUtc(sent)).toBe(kept);
  });

  const events = (policies: Partial<Record<"create" | "read" | "update" | "delete", Policy>> = {}) =>
    defineConfig({
      jwt: { secret: SECRET },
      entities: [
        defineEntity("events", {
          fields: { at: "datetime", end: { type: "datetime", required: false }, n: { type: "int", default: 0 } },
          timestamps: true,
          policies: { ...open, ...policies },
        }),
      ],
    });

  it("a rule's datetime literal must be in the stored form: createStore says what to write", async () => {
    const { platform } = await testStore(events());
    const refused: [Policy, string, string][] = [
      [{ rule: "row.at <= '2024-05-01T12:00:00+02:00'" }, "read", "write '2024-05-01T10:00:00.000Z'"],
      [{ rule: "auth.userId == 'a' || ('2024-05-01T10:00:00Z' < row.end && row.n > 1)" }, "read", "write '2024-05-01T10:00:00.000Z'"],
      [{ rule: "row.createdAt > '2024-05-01'" }, "read", "such as '2024-05-01T10:30:00.000Z'"],
      [{ rule: "!(row.updatedAt == '2024-05-01T10:00:00')" }, "read", "such as '2024-05-01T10:30:00.000Z'"],
    ];
    for (const [policy, action, fix] of refused) {
      for (const on of ["create", "read", "update", "delete"] as const) {
        const make = () => createStore(events({ [on]: policy }), platform);
        expect(make, `${on} ${JSON.stringify(policy)}`).toThrow(`entity 'events': the ${action === "read" ? on : action} rule compares the datetime`);
        expect(make).toThrow(fix);
      }
    }
    // The stored form, other fields, and what is not a string are left alone.
    for (const rule of [
      "row.at <= '2024-05-01T10:00:00.000Z'",
      "row.end == null || row.end > '2024-05-01T10:00:00.000Z'",
      "row.id == '2024-05-01'",
      "row.at <= auth.raw.now",
      "row.n > 3",
    ]) {
      expect(() => createStore(events({ read: { rule } }), platform), rule).not.toThrow();
    }
  });

  it("a rule in the stored form allows the same rows as SQL and in memory, to the millisecond", async () => {
    const moments = ["2024-05-01T09:59:59.999Z", "2024-05-01T12:00:00+02:00", "2024-05-01T10:00:00.001Z", "2024-05-01T10:00:00.0009Z"];
    for (const rule of ["row.at <= '2024-05-01T10:00:00.000Z'", "!(row.at > '2024-05-01T10:00:00.000Z')"]) {
      const { store } = await testStore(events({ read: { rule } }));
      for (const at of moments) must(await store.events.create({ at }, system));
      const seen = must(await store.events.list({ ...anon, orderBy: "at" })).rows.map((r) => r.at);
      expect(seen, rule).toEqual(["2024-05-01T09:59:59.999Z", "2024-05-01T10:00:00.000Z", "2024-05-01T10:00:00.000Z"]);
    }
  });

  it("a claim compared in a rule is compared as text, so it has to be in the stored form too", async () => {
    const { store } = await testStore(events({ read: { rule: "row.at <= auth.raw.now" } }));
    must(await store.events.create({ at: "2024-05-01T11:00:00Z" }, system));
    const at = (now: string) => ({ auth: { userId: "a", raw: { now } } });
    expect(must(await store.events.list(at("2024-05-01T11:30:00.000Z"))).rows).toHaveLength(1);
    // 13:30+02:00 is the same moment, but "13:30" sorts after "11:00" only by luck: an hour earlier it does not.
    expect(must(await store.events.list(at("2024-05-01T10:30:00.000Z"))).rows).toHaveLength(0);
    expect(must(await store.events.list(at("2024-05-01T12:30:00+02:00"))).rows).toHaveLength(1);
  });

  it("reads a row written before in another form as it is, and can still update it in a batch", async () => {
    const made = await testStore(events());
    const platform = inMode(made.platform, "batch");
    const store = createStore<any>(events(), platform) as any;
    const olds = ["2024-05-01", "2024-05-01T10:00:00", "2024-05-01T12:00:00+02:00", "2024-05-01 10:00:00", "2024-05-01T10:00:00Z"];
    await insert(platform.db, "events", olds.map((at, i) => ({ id: `old${i}`, at, end: at, n: 0, createdAt: at, updatedAt: at })));
    expect(must<any>(await store.events.list({ ...system, orderBy: "id" })).rows.map((r: any) => r.at)).toEqual(olds);
    // Only the canonical value is compared, so such rows are not found by it until they are rewritten.
    expect(must<any>(await store.events.list({ ...system, where: { at: "2024-05-01T10:00:00Z" } })).rows).toEqual([]);
    for (const [i, at] of olds.entries()) {
      // The guard of the transaction compares what was read, whatever its form.
      const updated: any = await store.transaction(async (tx: any) => {
        must(await tx.events.get(`old${i}`, system));
        return tx.events.update(`old${i}`, { n: 1 }, system);
      });
      expect(must<any>(updated), at).toMatchObject({ at, end: at, n: 1 });
      expect(must<any>(await store.events.update(`old${i}`, { end: "2024-05-01T12:00:00+02:00" }, system))).toMatchObject({
        at,
        end: "2024-05-01T10:00:00.000Z",
      });
    }
  });

  it("refuses an epoch number and a numeric string in where and over HTTP, as on create", async () => {
    const { store, platform } = await testStore(events());
    const app = buildApp(events(), platform);
    const headers = { Authorization: `Bearer ${await testToken({ sub: "a" }, SECRET)}` };
    for (const value of [1714559400000, "1714559400000"]) {
      expect((await store.events.create({ at: value as never }, anon)).ok).toBe(false);
      expect((await store.events.list({ ...anon, where: { at: { gt: value as never } } })).ok).toBe(false);
      const res = await app.request(`/api/events?where[at][gt]=${value}`, { headers });
      expect(res.status).toBe(400);
    }
    const res = await app.request("/api/events", { method: "POST", headers, body: JSON.stringify({ at: "2024-05-01T10:30:00+02" }) });
    expect([res.status, ((await res.json()) as any).fields[0].name]).toEqual([400, "at"]);
  });
});

describe("the capped include, attacked", () => {
  const config = (read: Policy = "public") =>
    defineConfig({
      jwt: { secret: SECRET },
      entities: [
        defineEntity("parents", {
          fields: { name: "string" },
          policies: open,
          relations: { lines: { kind: "hasMany", target: "lines", fk: "parentId" } },
        }),
        // A name of json_each's own columns, and one that ends like the cursor's key.
        defineEntity("lines", {
          fields: { parentId: "string", value: "int", key: { type: "string", required: false }, lastNextCursor: { type: "string", required: false } },
          timestamps: true,
          policies: { ...open, read },
        }),
      ],
    });

  it("is one statement for 200 parents, with a rule on a column named like one of json_each's", async () => {
    for (const read of ["public", { rule: "row.value >= 1 && row.key == null" }] as const) {
      const made = await testStore(config(read));
      const { platform, seen } = counted(made.platform);
      const store = createStore<any>(config(read), platform) as any;
      const parents = Array.from({ length: 200 }, (_, i) => ({ id: `p${String(i).padStart(3, "0")}`, name: "x" }));
      await insert(made.platform.db, "parents", parents);
      const stamp = "2024-01-01T00:00:00.000Z";
      await insert(
        made.platform.db,
        "lines",
        parents.flatMap((p, i) => [0, 1, 2].map((value) => ({ id: `${p.id}-${value}`, parentId: p.id, value, key: null, lastNextCursor: "mine", createdAt: stamp, updatedAt: stamp }))),
      );
      seen.length = 0;
      const page = must<any>(await store.parents.list({ ...anon, include: ["lines"], limit: 200, orderBy: "id" }));
      expect(seen).toHaveLength(2);
      expect(page.rows).toHaveLength(200);
      for (const row of page.rows) {
        expect(row.lines.map((l: any) => l.id)).toEqual((read === "public" ? [2, 1, 0] : [2, 1]).map((v) => `${row.id}-${v}`));
        expect([row.linesNextCursor, row.lines[0].lastNextCursor]).toEqual([null, "mine"]);
      }
    }
  }, 120_000);

  it("reads 201 rows a parent from an index on (fk, createdAt, id), not every child", async () => {
    const made = await testStore(config({ rule: "row.value >= 0" }));
    const db = made.platform.db as any;
    await sql`create index "lines_parentId_createdAt_id" on lines ("parentId", "createdAt", id)`.execute(db);
    const compiled: { sql: string; parameters: readonly unknown[] }[] = [];
    const watching: KyselyPlugin = {
      transformQuery: ({ node, queryId }) => (compiled.push(db.getExecutor().compileQuery(node, queryId)), node),
      transformResult: async ({ result }) => result,
    };
    const store = createStore<any>(config({ rule: "row.value >= 0" }), { ...made.platform, db: db.withPlugin(watching) }) as any;
    await insert(db, "parents", [{ id: "p", name: "x" }]);
    must(await store.parents.get("p", { ...anon, include: ["lines"] }));
    const query = compiled.find((q) => q.sql.includes("json_each"))!;
    const plan = await sql<{ detail: string }>`explain query plan ${sql.raw(query.sql.replace(/\?/g, "''"))}`.execute(db);
    const details = plan.rows.map((r) => r.detail).join("\n");
    // The rule reads a column the index does not hold, so each of those rows is fetched; no other is.
    expect(details).toContain("SEARCH lines USING INDEX lines_parentId_createdAt_id (parentId=?)");
    expect(details).not.toMatch(/SCAN (lines|aerie_child)/);
  });

  it("continues with the cursor after the 200th readable row when rows are hidden and new ones arrive", async () => {
    for (const rule of ["row.value != 3", "!(row.value == 3)"]) {
      const { store, platform } = await testStore(config({ rule }));
      await insert(platform.db, "parents", [{ id: "p", name: "x" }, { id: "q", name: "x" }]);
      const stamp = (i: number) => `2024-01-0${1 + (i % 2)}T00:00:00.000Z`;
      const lines = Array.from({ length: 460 }, (_, i) => ({
        id: `l${String((i * 7919) % 1000).padStart(3, "0")}`,
        parentId: i % 23 === 0 ? "q" : "p",
        value: i % 5,
        key: null,
        lastNextCursor: null,
        createdAt: stamp(i),
        updatedAt: stamp(i),
      }));
      await insert(platform.db, "lines", lines);
      const want = lines
        .filter((l) => l.parentId === "p" && l.value !== 3)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map((l) => l.id);
      const parent = must<any>(await (store as any).parents.get("p", { ...anon, include: ["lines"] }));
      expect(parent.lines.map((l: any) => l.id), rule).toEqual(want.slice(0, 200));
      // A newer line made now is before the cursor, so the rest is unchanged.
      must(await store.lines.create({ parentId: "p", value: 1 }, system));
      const rest: string[] = [];
      for (let cursor = parent.linesNextCursor; cursor; ) {
        const page = must(await store.lines.list({ ...anon, where: { parentId: "p" }, cursor, limit: 100 }));
        rest.push(...page.rows.map((l) => l.id));
        cursor = page.nextCursor;
      }
      expect(rest, rule).toEqual(want.slice(200));
    }
  }, 120_000);

  it("refuses a relation named like the cursor of another, and leaves other names that end so alone", () => {
    const parents = (relations: Record<string, { kind: "hasMany" | "belongsTo"; target: string; fk: string }>) =>
      defineConfig({
        jwt: { secret: SECRET },
        entities: [
          defineEntity("parents", { fields: { name: "string", otherNextCursor: { type: "string", required: false } }, policies: open, relations }),
          defineEntity("lines", { fields: { parentId: "string" }, policies: open }),
        ],
      });
    const platform = { db: {} } as never;
    const lines = { kind: "hasMany", target: "lines", fk: "parentId" } as const;
    expect(() => createStore(parents({ lines, linesNextCursor: lines }), platform)).toThrow(/'linesNextCursor' is where include puts the cursor of 'lines'/);
    expect(() => createStore(parents({ lines, linesNextCursor: { kind: "belongsTo", target: "lines", fk: "name" } }), platform)).toThrow(/linesNextCursor/);
    expect(() => createStore(parents({ lines }), platform)).not.toThrow();
  });
});

describe("unique fields, attacked", () => {
  const config = (name = "users") =>
    defineConfig({
      jwt: { secret: SECRET },
      entities: [
        defineEntity(name, {
          fields: { email: { type: "string", unique: true }, nick: { type: "string", required: false, unique: true } },
          policies: open,
        }),
      ],
    });
  const TAKEN = { ok: false, error: { kind: "conflict", message: "already taken: email", fields: [{ name: "email", problem: "already taken" }] } };

  it("compares text exactly: another case or a trailing space is another value, and an empty string is a value", async () => {
    const { store } = await testStore(config());
    const create = (email: string) => (store as any).users.create({ email }, anon);
    for (const email of ["A@x", "a@x", "A@x ", ""]) must(await create(email));
    for (const email of ["A@x", "a@x", ""]) expect(await create(email), email).toEqual(TAKEN);
  });

  it("lets one of two creates at the same moment through", async () => {
    for (const mode of ["interactive", "batch"] as const) {
      const made = await testStore(config());
      const store = createStore<any>(config(), inMode(made.platform, mode)) as any;
      const done = await Promise.all([1, 2, 3].map(() => store.users.create({ email: "same@x" }, anon)));
      expect(done.filter((r: any) => r.ok), mode).toHaveLength(1);
      for (const lost of done.filter((r: any) => !r.ok)) expect(lost).toEqual(TAKEN);
      expect(must<any>(await store.users.list(anon)).rows).toHaveLength(1);
    }
  });

  /** A table made by hand for `config(name)`, and the store's index checks counted. */
  async function handMade(name: string, ...ddl: string[]) {
    const made = await testStore(config(name));
    const db = made.platform.db as any;
    await sql.raw(`drop table "${name}"`).execute(db);
    for (const statement of ddl) await sql.raw(statement).execute(db);
    const { platform, seen } = counted(made.platform);
    const checks = () => seen.filter((node) => node.includes("pragma_index_list")).length;
    return { store: createStore<any>(config(name), platform) as any, platform, checks, raw: made.platform };
  }
  const MISSING = /is declared unique, but the table has no unique index on it/;

  it("does not take an index on an expression for it, and takes one that ignores case as the stricter it is", async () => {
    const lower = await handMade("users", "create table users (id text primary key, email text, nick text unique)", "create unique index i on users (lower(email))");
    await expect(lower.store.users.create({ email: "a@x" }, anon)).rejects.toThrow(MISSING);
    const nocase = await handMade("users", "create table users (id text primary key, email text, nick text unique)", "create unique index i on users (email collate nocase)");
    must(await nocase.store.users.create({ email: "A@x" }, anon));
    expect(await nocase.store.users.create({ email: "a@x" }, anon)).toEqual(TAKEN);
  });

  it("finds the index of a table whose name needs quoting, and quotes it in the statement to run", async () => {
    for (const name of ["my users", "order", "we'ird"]) {
      const bare = await handMade(name, `create table "${name}" (id text primary key, email text, nick text unique)`);
      const statement = `CREATE UNIQUE INDEX "${name}_email_unique" ON "${name}" ("email");`;
      await expect(bare.store[name].create({ email: "a@x" }, anon), name).rejects.toThrow(statement);
      await sql.raw(statement).execute(bare.raw.db as any);
      must(await bare.store[name].create({ email: "a@x" }, anon));
      expect(await bare.store[name].create({ email: "a@x" }, anon), name).toEqual(TAKEN);
    }
  });

  it("looks once for each database and never for a read, and looks again after a miss", async () => {
    const table = "create table users (id text primary key, email text unique, nick text unique)";
    const one = await handMade("users", table);
    const two = await handMade("users", "create table users (id text primary key, email text unique, nick text)");
    must(await one.store.users.list(anon));
    expect((await one.store.users.get("none", anon)).ok).toBe(false);
    expect((await one.store.users.delete("none", anon)).ok).toBe(false);
    expect(one.checks()).toBe(0);
    for (let i = 0; i < 3; i++) must(await (createStore<any>(config(), one.platform) as any).users.create({ email: `${i}@x` }, anon));
    await one.store.transaction(async (tx: any) => must(await tx.users.create({ email: "tx@x" }, anon)));
    expect(one.checks()).toBe(1);
    // What one database has says nothing about another.
    await expect(two.store.users.create({ email: "a@x" }, anon)).rejects.toThrow(MISSING);
    await expect(two.store.users.create({ email: "a@x" }, anon)).rejects.toThrow(MISSING);
    expect(two.checks()).toBe(2);
    await sql`create unique index n on users (nick)`.execute(two.raw.db as any);
    must(await two.store.users.create({ email: "a@x" }, anon));
    must(await two.store.users.create({ email: "b@x" }, anon));
    expect(two.checks()).toBe(3);
  });
});
