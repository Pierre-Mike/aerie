// Row rules on writes: a create rule is checked against the row about to be
// written, and an update rule against the row before and after the change.
// Also run on bun:sqlite by tests/bun/store.spec.ts, and on a local D1.

import { describe, it, expect } from "vitest";
import { buildApp } from "../src/engine/build.ts";
import type { DbOf } from "../src/engine/types.ts";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { seed, testAuth, testStore, testToken } from "../src/testing.ts";
import { MODES, inMode } from "./batch-platform.ts";
import { createStore, TransactionError } from "../src/engine/store.ts";

const SECRET = "test-secret-32-bytes-minimum-padding-xx";
const mine = { rule: "row.ownerId == auth.userId" } as const;

const notes = defineEntity("notes", {
  fields: { text: "string", ownerId: "string" },
  policies: { create: mine, read: "public", update: mine, delete: mine },
});
// The owner is optional here: a row without one must not match a caller without a user id.
const drafts = defineEntity("drafts", {
  fields: { text: "string", ownerId: { type: "string", required: false } },
  policies: { create: mine, read: "public", update: mine, delete: mine },
});
// A hook fills the owner in, so callers need not send it.
const stamped = defineEntity("stamped", {
  fields: { text: "string", ownerId: { type: "string", required: false } },
  policies: { create: mine, read: "public", update: mine, delete: mine },
  hooks: { beforeCreate: (row, ctx) => ({ ...row, ownerId: ctx.auth?.userId ?? null }) },
});
// The rule depends on the input alone, and on a default.
const sized = defineEntity("sized", {
  fields: { size: "int", open: { type: "bool", default: true } },
  policies: { create: { rule: "row.size < 10 && row.open == true" }, read: "public", update: "public", delete: "public" },
});
// A rule that cannot be parsed refuses everyone.
const broken = defineEntity("broken", {
  fields: { text: "string" },
  policies: { create: { rule: "row.text ==" }, read: "public", update: "public", delete: "public" },
});
const cfg = defineConfig({ jwt: { secret: SECRET }, entities: [notes, drafts, stamped, sized, broken] });

const ann = testAuth({ userId: "ann" });
const bob = testAuth({ userId: "bob" });
const system = { auth: "system" } as const;
const kind = (res: { ok: boolean; error?: { kind: string } }) => (res.ok ? "ok" : res.error!.kind);

async function count(store: { list: (o: typeof system) => Promise<any> }): Promise<number> {
  const res = await store.list(system);
  return res.value.rows.length;
}

for (const mode of MODES) {
  /** `testStore`, with transactions run the way of this mode. */
  const open = async () => {
    const { platform } = await testStore(cfg);
    const same = inMode(platform, mode);
    return { platform: same, store: createStore<DbOf<typeof cfg>>(cfg, same) };
  };

  describe(`with ${mode} transactions`, () => {
    describe("a row rule on create", () => {
      it("refuses an anonymous caller and writes nothing", async () => {
        const { store } = await open();
        const res = await store.notes.create({ text: "x", ownerId: "ann" }, { auth: null });
        expect(res).toEqual({ ok: false, error: { kind: "forbidden", message: "forbidden" } });
        expect(await count(store.notes)).toBe(0);
      });

      it("refuses a signed-in caller creating a row for someone else", async () => {
        const { store } = await open();
        expect(kind(await store.notes.create({ text: "x", ownerId: "ann" }, { auth: bob }))).toBe("forbidden");
        expect(await count(store.notes)).toBe(0);
      });

      it("lets a caller create their own row", async () => {
        const { store } = await open();
        const res = await store.notes.create({ text: "x", ownerId: "ann" }, { auth: ann });
        expect(res.ok && res.value.ownerId).toBe("ann");
      });

      it("does not match a missing field against a missing claim", async () => {
        const { store } = await open();
        expect(kind(await store.drafts.create({ text: "x" }, { auth: null }))).toBe("forbidden");
        expect(kind(await store.drafts.create({ text: "x", ownerId: null }, { auth: null }))).toBe("forbidden");
        expect(kind(await store.drafts.create({ text: "x" }, { auth: ann }))).toBe("forbidden");
        expect(await count(store.drafts)).toBe(0);
      });

      it("sees the row after beforeCreate", async () => {
        const { store } = await open();
        const res = await store.stamped.create({ text: "x" }, { auth: ann });
        expect(res.ok && res.value.ownerId).toBe("ann");
        expect(kind(await store.stamped.create({ text: "x" }, { auth: null }))).toBe("forbidden");
      });

      it("sees defaults, and passes or fails with the input", async () => {
        const { store } = await open();
        for (const size of [-3, 0, 9, 10, 11, 500]) {
          for (const open of [undefined, true, false]) {
            const res = await store.sized.create({ size, ...(open !== undefined && { open }) }, { auth: null });
            expect([size, open, kind(res)]).toEqual([size, open, size < 10 && open !== false ? "ok" : "forbidden"]);
          }
        }
        expect(await count(store.sized)).toBe(6);
      });

      it("reports a bad field before the rule", async () => {
        const { store } = await open();
        expect(kind(await store.notes.create({ text: 1 as never, ownerId: "ann" }, { auth: bob }))).toBe("invalid");
      });

      it("refuses everyone when the rule cannot be parsed", async () => {
        const { store } = await open();
        expect(kind(await store.broken.create({ text: "x" }, { auth: ann }))).toBe("denied");
      });

      it("is skipped for system auth", async () => {
        const { store } = await open();
        expect(kind(await store.notes.create({ text: "x", ownerId: "ann" }, system))).toBe("ok");
        expect(kind(await store.sized.create({ size: 99 }, system))).toBe("ok");
      });

      it("counts as a failed write inside a transaction", async () => {
        const { store } = await open();
        const returned = await store.transaction(async (tx) => {
          const first = await tx.notes.create({ text: "kept?", ownerId: "bob" }, { auth: bob });
          if (!first.ok) return first;
          return tx.notes.create({ text: "x", ownerId: "ann" }, { auth: bob });
        });
        expect(kind(returned)).toBe("forbidden");
        expect(await count(store.notes)).toBe(0);

        await expect(
          store.transaction(async (tx) => {
            await tx.notes.create({ text: "kept?", ownerId: "bob" }, { auth: bob });
            await tx.notes.create({ text: "x", ownerId: "ann" }, { auth: bob }); // refused and ignored
            return "done";
          }),
        ).rejects.toThrow(TransactionError);
        expect(await count(store.notes)).toBe(0);
      });
    });

    describe("a row rule on update", () => {
      async function one() {
        const { store } = await open();
        const { notes: [note] } = await seed(store, { notes: [{ text: "x", ownerId: "ann" }] });
        return { store, id: note!.id };
      }

      it("refuses giving the row to someone else, and leaves it as it was", async () => {
        const { store, id } = await one();
        expect(kind(await store.notes.update(id, { ownerId: "bob" }, { auth: ann }))).toBe("forbidden");
        const row = await store.notes.get(id, system);
        expect(row.ok && row.value.ownerId).toBe("ann");
      });

      it("refuses taking over someone else's row", async () => {
        const { store, id } = await one();
        expect(kind(await store.notes.update(id, { ownerId: "bob" }, { auth: bob }))).toBe("forbidden");
        expect(kind(await store.notes.update(id, { text: "y" }, { auth: null }))).toBe("forbidden");
      });

      it("lets the owner change other fields, or send the same owner", async () => {
        const { store, id } = await one();
        expect(kind(await store.notes.update(id, { text: "y" }, { auth: ann }))).toBe("ok");
        expect(kind(await store.notes.update(id, { text: "z", ownerId: "ann" }, { auth: ann }))).toBe("ok");
      });

      it("refuses clearing an optional owner", async () => {
        const { store } = await open();
        const { drafts: [draft] } = await seed(store, { drafts: [{ text: "x", ownerId: "ann" }] });
        expect(kind(await store.drafts.update(draft!.id, { ownerId: null }, { auth: ann }))).toBe("forbidden");
      });

      it("is skipped for system auth, and rolls back in a transaction", async () => {
        const { store, id } = await one();
        const res = await store.transaction(async (tx) => {
          const renamed = await tx.notes.update(id, { text: "y" }, { auth: ann });
          if (!renamed.ok) return renamed;
          return tx.notes.update(id, { ownerId: "bob" }, { auth: ann });
        });
        expect(kind(res)).toBe("forbidden");
        const row = await store.notes.get(id, system);
        expect(row.ok && row.value.text).toBe("x");
        expect(kind(await store.notes.update(id, { ownerId: "bob" }, system))).toBe("ok");
      });
    });

    describe("a row rule on delete", () => {
      it("holds for the stored row", async () => {
        const { store } = await open();
        const { notes: [note] } = await seed(store, { notes: [{ text: "x", ownerId: "ann" }] });
        expect(kind(await store.notes.delete(note!.id, { auth: null }))).toBe("forbidden");
        expect(kind(await store.notes.delete(note!.id, { auth: bob }))).toBe("forbidden");
        expect(kind(await store.notes.delete(note!.id, { auth: ann }))).toBe("ok");
      });
    });
  });
}

describe("row rules on writes over HTTP", () => {
  async function app() {
    const { store, platform } = await testStore(cfg);
    const http = buildApp(cfg, platform);
    const as = async (sub?: string): Promise<HeadersInit> => ({
      "Content-Type": "application/json",
      ...(sub && { Authorization: `Bearer ${await testToken({ sub }, SECRET)}` }),
    });
    const send = async (method: string, path: string, body: unknown, sub?: string) =>
      http.request(path, { method, headers: await as(sub), body: JSON.stringify(body) });
    return { store, send };
  }

  it("POST: 403 for an anonymous caller and for a row for someone else, 201 for your own", async () => {
    const { store, send } = await app();
    const anonymous = await send("POST", "/api/notes", { text: "x", ownerId: "ann" });
    expect(anonymous.status).toBe(403);
    expect(await anonymous.json()).toEqual({ error: "forbidden" });
    expect((await send("POST", "/api/notes", { text: "x", ownerId: "ann" }, "bob")).status).toBe(403);
    expect(await count(store.notes)).toBe(0);
    expect((await send("POST", "/api/notes", { text: "x", ownerId: "ann" }, "ann")).status).toBe(201);
    expect(await count(store.notes)).toBe(1);
  });

  it("PATCH: 403 for giving the row away, 200 for the rest", async () => {
    const { store, send } = await app();
    const { notes: [note] } = await seed(store, { notes: [{ text: "x", ownerId: "ann" }] });
    const path = `/api/notes/${note!.id}`;
    expect((await send("PATCH", path, { ownerId: "bob" }, "ann")).status).toBe(403);
    expect((await send("PATCH", path, { ownerId: "bob" }, "bob")).status).toBe(403);
    expect((await send("PATCH", path, { text: "y" }, "ann")).status).toBe(200);
    const row = await store.notes.get(note!.id, system);
    expect(row.ok && [row.value.text, row.value.ownerId]).toEqual(["y", "ann"]);
  });
});
