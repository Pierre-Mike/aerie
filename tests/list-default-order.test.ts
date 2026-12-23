// The order `list` uses when no `orderBy` is given: newest first on entities
// with timestamps, by id on the others. Also run on bun:sqlite and local D1.

import { describe, it, expect } from "vitest";
import { sql } from "kysely";
import { seed, testStore, testToken } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { buildApp } from "../src/engine/build.ts";
import type { Result, Store } from "../src/engine/store.ts";
import type { Policy } from "../src/engine/types.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

const config = (read: Policy = "public") =>
  defineConfig({
    jwt: { secret: SECRET },
    entities: [
      defineEntity("notes", {
        fields: { ok: "bool" },
        timestamps: true,
        policies: { ...policies, read },
      }),
      defineEntity("plain", { fields: { ok: "bool" }, policies }),
    ],
  });

type Row = { id: string; ok: boolean; createdAt: string };
type DB = { notes: Row; plain: Row };

const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};

/** 23 rows on three timestamps, so almost every row ties with another. */
const ROWS = Array.from({ length: 23 }, (_, i) => ({
  id: `n${String((i * 7) % 23).padStart(2, "0")}`,
  ok: i % 4 === 0 ? 0 : 1,
  createdAt: `2024-01-0${1 + (i % 3)}T00:00:00.000Z`,
}));

async function filled(read?: Policy) {
  const made = await testStore(config(read));
  const db = made.platform.db as any;
  for (const row of ROWS) {
    await db.insertInto("notes").values({ ...row, updatedAt: row.createdAt }).execute();
    await db.insertInto("plain").values({ id: row.id, ok: row.ok }).execute();
  }
  return { ...made, store: made.store as unknown as Store<DB> };
}

const newestFirst = [...ROWS]
  .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  .map((r) => r.id);
const byId = ROWS.map((r) => r.id).sort();

async function every(store: Store<DB>, name: keyof DB, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { rows: Row[]; nextCursor: string | null } = must(
      await store[name].list({ auth: null, limit, cursor }),
    );
    ids.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor && ids.length <= ROWS.length);
  return ids;
}

describe("list without orderBy", () => {
  it("is newest first with timestamps, ties by id, with no gap or repeat across pages", async () => {
    const { store } = await filled();
    for (const limit of [1, 3, 50]) expect(await every(store, "notes", limit)).toEqual(newestFirst);
  });

  it("is by id without timestamps", async () => {
    const { store } = await filled();
    expect(await every(store, "plain", 4)).toEqual(byId);
  });

  it("is the same when the row rule is checked in memory", async () => {
    const { store } = await filled({ rule: "!(row.ok != true)" });
    const allowed = new Set(ROWS.filter((r) => r.ok === 1).map((r) => r.id));
    expect(await every(store, "notes", 3)).toEqual(newestFirst.filter((id) => allowed.has(id)));
  });

  it("lists a row created later first", async () => {
    const { store } = await testStore(config());
    const { notes } = await seed(store, { notes: [{ ok: true }] });
    await new Promise((r) => setTimeout(r, 5));
    const later = must(await store.notes.create({ ok: false }, { auth: null }));
    const page = must(await store.notes.list({ auth: null }));
    expect(page.rows.map((r) => r.id)).toEqual([later.id, notes[0]!.id]);
  });

  it("is the same over HTTP", async () => {
    const { platform } = await filled();
    const app = buildApp(config(), platform);
    const headers = { Authorization: `Bearer ${await testToken({ sub: "a" }, SECRET)}` };
    const res = await app.request("/api/notes?limit=5", { headers });
    const body = (await res.json()) as { rows: Row[]; nextCursor: string };
    expect(body.rows.map((r) => r.id)).toEqual(newestFirst.slice(0, 5));
    const next = await app.request(`/api/notes?limit=5&cursor=${body.nextCursor}`, { headers });
    expect(((await next.json()) as { rows: Row[] }).rows.map((r) => r.id)).toEqual(newestFirst.slice(5, 10));
    const other = await app.request(`/api/notes?orderBy=id&cursor=${body.nextCursor}`, { headers });
    expect(other.status).toBe(400);
  });

  it("a cursor of one order is invalid in another", async () => {
    const { store } = await filled();
    const cursorOf = async (orderBy?: "id" | "createdAt" | "-createdAt") =>
      must(await store.notes.list({ auth: null, limit: 2, orderBy })).nextCursor;
    const bad = async (orderBy: "id" | "createdAt" | undefined, cursor: string | null) => {
      const res = await store.notes.list({ auth: null, orderBy, cursor });
      return res.ok ? "ok" : res.error.kind;
    };
    expect(await bad(undefined, await cursorOf("id"))).toBe("invalid");
    expect(await bad(undefined, await cursorOf("createdAt"))).toBe("invalid");
    expect(await bad("id", await cursorOf())).toBe("invalid");
    // `-createdAt` is the default, so its cursor is the same one.
    expect(await cursorOf("-createdAt")).toBe(await cursorOf());
  });

  it("testStore indexes (createdAt, id), and the default list reads in that order from it", async () => {
    const { platform } = await filled();
    const db = platform.db as any;
    const index = await sql<{ name: string }>`select name from pragma_index_info('notes_createdAt_id')`.execute(db);
    expect(index.rows.map((r) => r.name)).toEqual(["createdAt", "id"]);
    const plan = await sql<{ detail: string }>`explain query plan
      select * from notes order by createdAt desc, id desc limit 51`.execute(db);
    const detail = plan.rows.map((r) => r.detail).join("; ");
    expect(detail).toContain("notes_createdAt_id");
    expect(detail).not.toContain("TEMP B-TREE");
  });
});
