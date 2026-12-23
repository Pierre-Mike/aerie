// An included `hasMany` is the first page of `list` on the target: at most 200
// rows a parent in the default order, and a cursor when there are more. Also
// run on bun:sqlite and local D1.

import { describe, it, expect } from "vitest";
import type { KyselyPlugin } from "kysely";
import { testStore, testToken } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { createStore, type Result, type Store, type TxStore } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import type { Auth, Policy } from "../src/engine/types.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

const config = (read: Policy = "public", timestamps = true) => {
  const lines = defineEntity("lines", {
    fields: { parentId: "string", ok: "bool" },
    timestamps,
    policies: { ...policies, read },
  });
  const parents = defineEntity("parents", {
    fields: { name: "string" },
    policies,
    relations: { lines: { kind: "hasMany", target: "lines", fk: "parentId" } },
  });
  return defineConfig({ jwt: { secret: SECRET }, entities: [parents, lines] });
};

type Line = { id: string; parentId: string; ok: boolean; createdAt: string };
type Parent = { id: string; name: string };
type DB = { parents: Parent; lines: Line };
type With = Parent & { lines: Line[]; linesNextCursor: string | null };

const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};
const anon = { auth: null };
const include = ["lines"];

/** How many lines each parent has. */
const COUNTS: Record<string, number> = { none: 0, few: 3, exact: 200, over: 201, many: 450 };

/** Lines on three timestamps, so ties are everywhere; `ok` on two rows in three. */
const LINES = Object.entries(COUNTS).flatMap(([parent, count]) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${parent}-${String((i * 7919) % 1000).padStart(3, "0")}`,
    parentId: parent,
    ok: i % 3 === 0 ? 0 : 1,
    createdAt: `2024-01-0${1 + (i % 3)}T00:00:00.000Z`,
  })),
);

async function filled(read?: Policy, timestamps = true) {
  const cfg = config(read, timestamps);
  const { platform } = await testStore(cfg);
  const db = platform.db as any;
  for (const id of Object.keys(COUNTS)) await db.insertInto("parents").values({ id, name: id }).execute();
  // D1 takes at most 100 bound parameters per statement.
  for (let i = 0; i < LINES.length; i += 19) {
    const rows = LINES.slice(i, i + 19).map((row) =>
      timestamps ? { ...row, updatedAt: row.createdAt } : { id: row.id, parentId: row.parentId, ok: row.ok },
    );
    await db.insertInto("lines").values(rows).execute();
  }
  let queries = 0;
  const counting: KyselyPlugin = {
    transformQuery: ({ node }) => (queries++, node),
    transformResult: async ({ result }) => result,
  };
  const watched = { ...platform, db: (platform.db as any).withPlugin(counting) };
  const store = createStore<DB>(cfg, watched);
  return { cfg, platform, store, queries: () => queries, reset: () => (queries = 0) };
}

/** The ids of a parent's lines, in the default order, that pass `test`. */
const expected = (parent: string, test: (row: (typeof LINES)[number]) => boolean = () => true, timestamps = true) =>
  LINES.filter((r) => r.parentId === parent && test(r))
    .sort((a, b) =>
      timestamps ? b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id) : a.id.localeCompare(b.id),
    )
    .map((r) => r.id);

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

/** The rest of a cut list, page by page. */
async function rest(store: Store<DB>, auth: Auth | null, parentId: string, cursor: string | null) {
  const got: string[] = [];
  while (cursor) {
    const page: { rows: Line[]; nextCursor: string | null } = must(
      await store.lines.list({ auth, where: { parentId }, cursor }),
    );
    got.push(...ids(page.rows));
    cursor = page.nextCursor;
  }
  return got;
}

/** Every parent has the first 200 allowed lines, and its cursor leads to the others. */
async function check(
  store: Store<DB>,
  parents: With[],
  auth: Auth | null,
  test?: (row: (typeof LINES)[number]) => boolean,
  timestamps = true,
) {
  for (const parent of parents) {
    const all = expected(parent.id, test, timestamps);
    expect(ids(parent.lines), parent.id).toEqual(all.slice(0, 200));
    expect(parent.linesNextCursor === null, parent.id).toBe(all.length <= 200);
    expect(await rest(store, auth, parent.id, parent.linesNextCursor), parent.id).toEqual(all.slice(200));
  }
}

const parentsOf = async (store: Store<DB>, auth: Auth | null = null) =>
  must(await store.parents.list({ auth, include })).rows as unknown as With[];

describe("an included hasMany", () => {
  it("is the first 200 rows in the default order, with a cursor only when there are more", async () => {
    const { store } = await filled();
    const parents = await parentsOf(store);
    expect(parents).toHaveLength(5);
    await check(store, parents, null);
    const one = must(await store.parents.get("over", { ...anon, include })) as unknown as With;
    await check(store, [one], null);
  });

  it("is one query for all the parents", async () => {
    const { store, queries, reset } = await filled();
    reset();
    await parentsOf(store);
    expect(queries()).toBe(2); // the parents, and their lines
  });

  it("goes by id without timestamps", async () => {
    const { store } = await filled("public", false);
    await check(store, await parentsOf(store), null, undefined, false);
  });

  it("counts only rows the caller may read, when the rule runs as SQL", async () => {
    const { store, queries, reset } = await filled({ rule: "row.ok == true" });
    reset();
    const parents = await parentsOf(store);
    expect(queries()).toBe(2);
    await check(store, parents, null, (r) => r.ok === 1);
  });

  it("counts only rows the caller may read, when the rule is checked in memory", async () => {
    const { store, queries, reset } = await filled({ rule: "!(row.ok != true)" });
    reset();
    const parents = await parentsOf(store);
    // Batches of 201, 402, 804: not a query a parent.
    expect(queries()).toBeLessThanOrEqual(4);
    await check(store, parents, null, (r) => r.ok === 1);
  });

  it("gives no cursor when the rows past the 200th may not be read", async () => {
    const newest = expected("over").slice(0, 200);
    const last = expected("over")[200]!;
    for (const rule of ["row.id != auth.raw.hidden", "!(row.id == auth.raw.hidden)"]) {
      const { store } = await filled({ rule });
      const auth = { userId: "a", raw: { hidden: last } };
      const one = must(await store.parents.get("over", { auth, include })) as unknown as With;
      expect(ids(one.lines), rule).toEqual(newest);
      expect(one.linesNextCursor, rule).toBeNull();
    }
  });

  it("is empty with a null cursor for a caller the policy refuses", async () => {
    const { store } = await filled({ roles: ["admin"] });
    const one = must(await store.parents.get("over", { ...anon, include })) as unknown as With;
    expect([one.lines, one.linesNextCursor]).toEqual([[], null]);
  });

  it("is the same over HTTP, and the cursor works there too", async () => {
    const { cfg, platform } = await filled();
    const app = buildApp(cfg, platform);
    const headers = { Authorization: `Bearer ${await testToken({ sub: "a" }, SECRET)}` };
    const get = async (path: string) => (await app.request(path, { headers })).json() as Promise<any>;
    const one: With = await get("/api/parents/over?include=lines");
    expect(ids(one.lines)).toEqual(expected("over").slice(0, 200));
    const next = await get(`/api/lines?where[parentId]=over&cursor=${one.linesNextCursor}`);
    expect(ids(next.rows)).toEqual(expected("over").slice(200));
    expect(next.nextCursor).toBeNull();
  });

  it("is the same inside a transaction", async () => {
    const { store } = await filled();
    const one = await store.transaction(async (tx: TxStore<DB>) =>
      must(await tx.parents.get("over", { ...anon, include })),
    );
    await check(store, [one as unknown as With], null);
  });

  it("refuses a field that the cursor would overwrite", async () => {
    const cfg = config();
    cfg.entities.parents.fields = { name: "string", linesNextCursor: "string" } as never;
    const { platform } = await testStore(config());
    expect(() => createStore(cfg, platform)).toThrow(/linesNextCursor/);
  });
});
