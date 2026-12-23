// One stored form for `datetime`: UTC with milliseconds, so that the order of
// the stored text is the order in time. Also run on bun:sqlite and local D1.

import { describe, it, expect } from "vitest";
import { sql } from "kysely";
import { testStore, testToken } from "../src/testing.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { buildApp } from "../src/engine/build.ts";
import { createClient } from "../src/client.ts";
import type { Result, Store, TxStore } from "../src/engine/store.ts";
import type { Cfg, DbOf, Hooks, Policy } from "../src/engine/types.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const open = { create: "public", read: "public", update: "public", delete: "public" } as const;

const config = (read: Policy = "public", hooks?: Hooks) => {
  const events = defineEntity("events", {
    fields: {
      at: "datetime",
      end: { type: "datetime", required: false },
      seen: { type: "datetime", default: "2024-01-01T02:00:00+02:00" },
    },
    timestamps: true,
    policies: { ...open, read },
  });
  if (hooks) events.hooks = hooks;
  return defineConfig({ jwt: { secret: SECRET }, entities: [events] });
};

type DB = DbOf<ReturnType<typeof config>>;

const must = <T>(res: Result<T>): T => {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value;
};
const fields = (res: Result<unknown>) => (res.ok ? "ok" : [res.error.kind, res.error.fields]);
const anon = { auth: null };

async function store(read?: Policy, hooks?: Hooks) {
  const made = await testStore(config(read, hooks));
  return { ...made, events: made.store.events };
}

/** The same moment as it may be sent, and as it is stored. */
const FORMS: [string | Date, string][] = [
  ["2024-05-01T10:30:00.000Z", "2024-05-01T10:30:00.000Z"],
  ["2024-05-01T10:30Z", "2024-05-01T10:30:00.000Z"],
  ["2024-05-01T12:30:00+02:00", "2024-05-01T10:30:00.000Z"],
  ["2024-05-01T12:30:00+0200", "2024-05-01T10:30:00.000Z"],
  ["2024-05-01T05:00:00-05:30", "2024-05-01T10:30:00.000Z"],
  ["2024-01-01T00:30:00+01:00", "2023-12-31T23:30:00.000Z"],
  ["2024-02-29T23:59:59.9999Z", "2024-02-29T23:59:59.999Z"],
  ["2024-05-01T10:30:00.5Z", "2024-05-01T10:30:00.500Z"],
  ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.000Z"],
  [new Date(Date.UTC(2024, 4, 1, 10, 30)), "2024-05-01T10:30:00.000Z"],
];

const NO_ZONE = "has no zone: add Z or an offset, such as 2024-05-01T10:30:00+02:00";
const NO_TIME = "is a date with no time or zone: send a date and time, such as 2024-05-01T00:00:00Z";
const IMPOSSIBLE = "is not a date and time that exists, or is outside the years 0000 to 9999 in UTC";
const BAD = "expected datetime (ISO 8601 with a zone, such as 2024-05-01T10:30:00Z), got ";

const REJECTED: [unknown, string][] = [
  ["2024-05-01", NO_TIME],
  ["2024-05-01T10:30:00", NO_ZONE],
  ["2024-05-01T10:30", NO_ZONE],
  ["2024-02-30T10:30:00Z", IMPOSSIBLE],
  ["2023-02-29T00:00:00Z", IMPOSSIBLE],
  ["2024-13-01T00:00:00Z", IMPOSSIBLE],
  ["2024-05-01T24:00:00Z", IMPOSSIBLE],
  ["2024-05-01T10:60:00Z", IMPOSSIBLE],
  ["2016-12-31T23:59:60Z", IMPOSSIBLE],
  ["2024-05-01T10:30:00+24:00", IMPOSSIBLE],
  ["0000-01-01T00:00:00+01:00", IMPOSSIBLE],
  ["9999-12-31T23:00:00-02:00", IMPOSSIBLE],
  ["2024-05-01 10:30:00Z", `${BAD}string`],
  ["tomorrow", `${BAD}string`],
  [1714559400000, `${BAD}number`],
  [new Date("nope"), `${BAD}object`],
  [new Date(Date.UTC(10000, 0, 1)), `${BAD}object`],
];

describe("datetime: what is stored", () => {
  it("is UTC with milliseconds on create and update, whatever form was sent", async () => {
    const { events, platform } = await store();
    for (const [sent, kept] of FORMS) {
      const row = must(await events.create({ at: sent, end: sent }, anon));
      expect([row.at, row.end], String(sent)).toEqual([kept, kept]);
      const updated = must(await events.update(row.id, { end: sent }, anon));
      expect(updated.end).toBe(kept);
      expect(must(await events.get(row.id, anon))).toMatchObject({ at: kept, end: kept });
    }
    const raw = await sql<{ at: string }>`select at from events`.execute(platform.db as never);
    expect(raw.rows.map((r) => r.at).sort()).toEqual(FORMS.map(([, kept]) => kept).sort());
  });

  it("holds for defaults and for the timestamps", async () => {
    const { events } = await store();
    const row = must(await events.create({ at: "2024-05-01T10:30:00Z" }, anon));
    expect(row.seen).toBe("2024-01-01T00:00:00.000Z");
    for (const stamp of [row.createdAt, row.updatedAt]) expect(new Date(stamp).toISOString()).toBe(stamp);
  });

  it.each(REJECTED)("refuses %s and says what to send", async (value, problem) => {
    const { events } = await store();
    const made = await events.create({ at: value as string }, anon);
    expect(fields(made)).toEqual(["invalid", [{ name: "at", problem }]]);
    const row = must(await events.create({ at: "2024-05-01T10:30:00Z" }, anon));
    expect(fields(await events.update(row.id, { end: value as string }, anon))).toEqual([
      "invalid",
      [{ name: "end", problem }],
    ]);
    expect(fields(await events.list({ ...anon, where: { at: value as string } }))).toEqual([
      "invalid",
      [{ name: "at", problem }],
    ]);
  });

  it("holds for what a hook puts in a row", async () => {
    let next: unknown = "2024-05-01T12:00:00+02:00";
    const { events } = await store("public", {
      beforeCreate: (row) => ({ ...row, end: next }),
      beforeUpdate: (patch) => ({ ...patch, end: next }),
    });
    const row = must(await events.create({ at: "2024-05-01T10:30:00Z" }, anon));
    expect(row.end).toBe("2024-05-01T10:00:00.000Z");
    next = new Date(Date.UTC(2025, 0, 1));
    expect(must(await events.update(row.id, {}, anon)).end).toBe("2025-01-01T00:00:00.000Z");
    next = "2024-05-01";
    const problem = [{ name: "end", problem: NO_TIME }];
    expect(fields(await events.create({ at: "2024-05-01T10:30:00Z" }, anon))).toEqual(["invalid", problem]);
    expect(fields(await events.update(row.id, {}, anon))).toEqual(["invalid", problem]);
  });
});

describe("datetime: comparing", () => {
  const TIMES = ["2023-12-31T23:30:00Z", "2024-01-01T00:00:00+02:00", "2024-01-01T00:00:00Z", "2024-01-01T01:00:00+01:00"];

  async function filled(read?: Policy) {
    const made = await store(read);
    for (const at of TIMES) must(await made.events.create({ at }, { auth: "system" }));
    return made;
  }
  const ats = (res: Result<{ rows: { at: string }[] }>) => must(res).rows.map((r) => r.at);

  it("sorts in time order", async () => {
    const { events } = await filled();
    expect(ats(await events.list({ ...anon, orderBy: "at" }))).toEqual([
      "2023-12-31T22:00:00.000Z",
      "2023-12-31T23:30:00.000Z",
      "2024-01-01T00:00:00.000Z",
      "2024-01-01T00:00:00.000Z",
    ]);
  });

  it("normalises a `where` value the same way", async () => {
    const { events } = await filled();
    const count = async (at: object | string | Date) =>
      ats(await events.list({ ...anon, where: { at: at as never } })).length;
    expect(await count({ gt: "2024-01-01T00:00:00+02:00" })).toBe(3);
    expect(await count("2024-01-01T02:00:00+02:00")).toBe(2);
    expect(await count(new Date("2024-01-01T00:00:00Z"))).toBe(2);
    expect(await count({ lt: new Date("2024-01-01T00:00:00Z") })).toBe(2);
    expect(await count({ in: [new Date("2023-12-31T23:30:00Z"), "2024-01-01T00:00:00+02:00"] })).toBe(2);
    expect(await count({ gte: "2024-01-01T00:00:00Z" })).toBe(2);
    const stamped = await events.list({ ...anon, where: { createdAt: { lt: new Date(0) } } });
    expect(ats(stamped)).toEqual([]);
  });

  it("is the same over HTTP and through the typed client", async () => {
    const { platform } = await filled();
    const app = buildApp(config(), platform);
    const token = await testToken({ sub: "a" }, SECRET);
    const fetch = async (input: Request | string | URL, init?: RequestInit) => app.request(String(input), init);
    const client = createClient<DB>("http://x", { token, fetch }).events;
    const day = new Date("2024-01-01T00:00:00Z");
    // A Date has to reach the server as a value: dropped, the filter would let every row through.
    expect((await client.list({ where: { at: day } })).rows).toHaveLength(2);
    expect((await client.list({ where: { at: { lt: day } } })).rows).toHaveLength(2);
    expect((await client.list({ where: { at: { in: [day] } } })).rows).toHaveLength(2);
    expect((await client.list({ where: { at: { gt: "2024-01-01T00:00:00+02:00" } } })).rows).toHaveLength(3);
    await expect(client.list({ where: { at: new Date("nope") } })).rejects.toMatchObject({ status: 400 });
    expect((await client.create({ at: day })).at).toBe("2024-01-01T00:00:00.000Z");
    const res = await app.request("/api/events?where[at]=2024-01-01");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ fields: [{ name: "at", problem: NO_TIME }] });
  });

  it("compares the same in a rule run as SQL and in memory", async () => {
    // The second spelling cannot be compiled, so it is checked in memory.
    for (const rule of ["row.at >= auth.raw.from", "!(row.at < auth.raw.from)"]) {
      const { events } = await filled({ rule });
      const auth = { userId: "a", raw: { from: "2023-12-31T23:30:00.000Z" } };
      expect(ats(await events.list({ auth, orderBy: "at" })), rule).toEqual([
        "2023-12-31T23:30:00.000Z",
        "2024-01-01T00:00:00.000Z",
        "2024-01-01T00:00:00.000Z",
      ]);
    }
  });

  it("leaves a row it wrote unchanged for the guards of a transaction", async () => {
    const { store: whole } = await testStore(config());
    const sent = "2024-05-01T12:30:00+02:00";
    const made = must(await whole.events.create({ at: sent, end: sent }, anon));
    await (whole as Store<DB>).transaction(async (tx: TxStore<DB>) => {
      const added = must(await tx.events.create({ at: sent }, anon));
      expect(must(await tx.events.get(added.id, anon)).at).toBe("2024-05-01T10:30:00.000Z");
      must(await tx.events.get(made.id, anon));
      return tx.events.update(made.id, { end: new Date("2024-06-01T00:00:00Z") }, anon);
    });
    expect(must(await whole.events.get(made.id, anon)).end).toBe("2024-06-01T00:00:00.000Z");
    must(await whole.events.delete(made.id, anon));
  });
});

describe("datetime: rows written before", () => {
  it("are rewritten by the statement in the CHANGELOG", async () => {
    const { platform, events } = await store();
    const db = platform.db as never;
    const old = ["2024-05-01", "2024-05-01T10:30", "2024-05-01T12:30:00+02:00", "2024-05-01T10:30:00Z"];
    for (const [i, at] of old.entries()) {
      await sql`insert into events (id, at, seen, createdAt, updatedAt)
        values (${`o${i}`}, ${at}, ${at}, ${at}, ${at})`.execute(db);
    }
    await sql`update events set at = strftime('%Y-%m-%dT%H:%M:%fZ', at)`.execute(db);
    expect(must(await events.list({ ...anon, orderBy: "id" })).rows.map((r) => r.at)).toEqual([
      "2024-05-01T00:00:00.000Z",
      "2024-05-01T10:30:00.000Z",
      "2024-05-01T10:30:00.000Z",
      "2024-05-01T10:30:00.000Z",
    ]);
  });
});

// Type-checked only: a Date is taken wherever a datetime is sent, and nowhere else.
export const types = async (s: Store<DB>, cfg: Cfg) => {
  await s.events.create({ at: new Date(), end: null }, anon);
  await s.events.update("1", { at: new Date() }, anon);
  await s.events.list({ ...anon, where: { at: new Date(), end: { null: true }, createdAt: { gt: new Date() } } });
  const row = must(await s.events.get("1", anon));
  const read: string = row.at;
  // @ts-expect-error: `id` is not a datetime
  await s.events.list({ ...anon, where: { id: new Date() } });
  return [read, cfg];
};
