// The in-process store, called directly: no Hono app, no requests.

import { describe, it, expect, beforeEach } from "vitest";
import { SECRET, seededPlatform, token, bearer } from "./helpers.ts";
import { createStore, type Store } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { defineRoute } from "../src/engine/route.ts";
import type { Auth, Cfg, EntityDef } from "../src/engine/types.ts";
import { buildConfig, type DB } from "../samples/worker/config.ts";

const as = (userId: string, role?: string): Auth => ({ userId, role, raw: {} });
const alice = as("alice", "user");
const bob = as("bob", "user");
const admin = as("admin1", "admin");

/** Unwrap a result the test expects to succeed. */
function must<T>(res: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!res.ok) throw new Error(`expected ok, got ${JSON.stringify(res.error)}`);
  return res.value;
}

describe("store: CRUD with policies", () => {
  let store: Store<DB>;
  beforeEach(() => {
    store = createStore<DB>(buildConfig(SECRET), seededPlatform<DB>());
  });

  const newPost = (authorId = "alice") => ({ title: "hi", body: "x", authorId });

  it("create returns the typed row with a generated id", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));
    expect(post).toEqual({ id: expect.any(String), title: "hi", body: "x", authorId: "alice" });
  });

  it("get returns the row, or not-found", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));
    expect(must(await store.posts.get(post.id, { auth: null }))).toEqual(post);

    const miss = await store.posts.get("nope", { auth: null });
    expect(miss).toEqual({ ok: false, error: { kind: "not-found", message: "not found" } });
  });

  it("list returns every readable row", async () => {
    await store.posts.create({ ...newPost(), title: "A" }, { auth: alice });
    await store.posts.create({ ...newPost("bob"), title: "B" }, { auth: bob });
    const { rows } = must(await store.posts.list({ auth: null }));
    expect(rows.map((r) => r.title).sort()).toEqual(["A", "B"]);
  });

  it("update writes the patch and ignores id and unknown fields", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));
    const patch = { title: "edited", id: "hacked", nope: 1 } as { title: string };
    const updated = must(await store.posts.update(post.id, patch, { auth: alice }));
    expect(updated).toEqual({ ...post, title: "edited" });
  });

  it("update with nothing left to write returns the existing row", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));
    expect(must(await store.posts.update(post.id, {}, { auth: alice }))).toEqual(post);
  });

  it("delete removes the row", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));
    expect(await store.posts.delete(post.id, { auth: admin })).toEqual({ ok: true, value: undefined });
    expect((await store.posts.get(post.id, { auth: null })).ok).toBe(false);
  });

  it("include expands belongsTo and hasMany, on get and list", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));

    const one = must(await store.posts.get(post.id, { auth: null, include: ["author"] }));
    expect(one).toMatchObject({ id: post.id, author: { id: "alice", name: "alice" } });

    const all = must(await store.posts.list({ auth: null, include: ["author"] })).rows;
    expect(all[0]).toMatchObject({ author: { id: "alice" } });

    const user = must(await store.users.get("alice", { auth: null, include: ["posts"] }));
    expect(user).toMatchObject({ posts: [{ id: post.id }] });
  });

  it("a belongsTo miss is relation-not-found, on create and update", async () => {
    const created = await store.posts.create(newPost("ghost"), { auth: alice });
    expect(created).toEqual({
      ok: false,
      error: { kind: "relation-not-found", message: "users with id 'ghost' not found" },
    });

    const post = must(await store.posts.create(newPost(), { auth: alice }));
    const updated = await store.posts.update(post.id, { authorId: "ghost" }, { auth: "system" });
    expect(updated.ok ? null : updated.error.kind).toBe("relation-not-found");
    // The author may not hand the post to anyone else, whether they exist or not.
    const given = await store.posts.update(post.id, { authorId: "ghost" }, { auth: alice });
    expect(given.ok ? null : given.error.kind).toBe("forbidden");
  });

  it("a bad field is invalid, with the message", async () => {
    const missing = await store.posts.create({ title: "T" } as never, { auth: alice });
    expect(missing).toEqual({
      ok: false,
      error: {
        kind: "invalid",
        message: "missing field: body",
        fields: [
          { name: "body", problem: "missing" },
          { name: "authorId", problem: "missing" },
        ],
      },
    });

    const wrong = await store.posts.create({ ...newPost(), title: 7 } as never, { auth: alice });
    expect(wrong.ok ? null : wrong.error.message).toBe("field title expected string, got number");
  });

  it("a role policy denies anonymous callers and the wrong role", async () => {
    const anon = await store.posts.create(newPost(), { auth: null });
    expect(anon).toEqual({ ok: false, error: { kind: "denied", message: "unauthenticated" } });

    const guest = await store.posts.create(newPost(), { auth: as("alice", "guest") });
    expect(guest).toEqual({
      ok: false,
      error: { kind: "denied", message: "role 'guest' not in [user,admin]" },
    });

    const post = must(await store.posts.create(newPost(), { auth: alice }));
    const del = await store.posts.delete(post.id, { auth: alice });
    expect(del.ok ? null : del.error.kind).toBe("denied");
  });

  it("input given as a function is only called once the caller is allowed", async () => {
    let calls = 0;
    const data = () => { calls++; return newPost(); };

    expect((await store.posts.create(data, { auth: null })).ok).toBe(false);
    expect((await store.posts.update("nope", data, { auth: alice })).ok).toBe(false);
    expect(calls).toBe(0);

    const post = must(await store.posts.create(data, { auth: alice }));
    expect((await store.posts.update(post.id, data, { auth: bob })).ok).toBe(false);
    expect(calls).toBe(1);
    must(await store.posts.update(post.id, async () => ({ title: "lazy" }), { auth: alice }));
    expect(must(await store.posts.get(post.id, { auth: null })).title).toBe("lazy");
  });

  it("a row rule forbids other users' rows and allows the owner", async () => {
    const post = must(await store.posts.create(newPost(), { auth: alice }));

    const theirs = await store.posts.update(post.id, { title: "stolen" }, { auth: bob });
    expect(theirs).toEqual({ ok: false, error: { kind: "forbidden", message: "forbidden" } });

    expect((await store.posts.update(post.id, { title: "mine" }, { auth: alice })).ok).toBe(true);
  });

  it("auth: 'system' skips policies but still validates and checks relations", async () => {
    // Anonymous-equivalent caller: the role policy on create would deny it.
    const post = must(await store.posts.create(newPost(), { auth: "system" }));
    // Row rule (owner only) and role policy (admin only) are both skipped.
    expect((await store.posts.update(post.id, { title: "sys" }, { auth: "system" })).ok).toBe(true);
    expect((await store.posts.delete(post.id, { auth: "system" })).ok).toBe(true);

    const invalid = await store.posts.create({ title: "T" } as never, { auth: "system" });
    expect(invalid.ok ? null : invalid.error.kind).toBe("invalid");
    const ghost = await store.posts.create(newPost("ghost"), { auth: "system" });
    expect(ghost.ok ? null : ghost.error.kind).toBe("relation-not-found");
  });
});

describe("store: row rule on read", () => {
  it("list filters to the caller's rows; get forbids the rest", async () => {
    const cfg = buildConfig(SECRET);
    cfg.entities["posts"]!.policies.read = { rule: "row.authorId == auth.userId" };
    const store = createStore<DB>(cfg, seededPlatform<DB>());

    const mine = must(await store.posts.create({ title: "A", body: "x", authorId: "alice" }, { auth: alice }));
    const theirs = must(await store.posts.create({ title: "B", body: "x", authorId: "bob" }, { auth: bob }));

    expect(must(await store.posts.list({ auth: alice })).rows.map((r) => r.id)).toEqual([mine.id]);
    expect(must(await store.posts.list({ auth: null }))).toEqual({ rows: [], nextCursor: null });
    expect(must(await store.posts.list({ auth: "system" })).rows).toHaveLength(2);

    const res = await store.posts.get(theirs.id, { auth: alice });
    expect(res.ok ? null : res.error.kind).toBe("forbidden");
  });
});

describe("store: hooks", () => {
  const users: EntityDef = {
    fields: { name: "string", email: "string" },
    policies: { create: { roles: ["admin"] }, read: "public", update: "public", delete: { roles: ["admin"] } },
  };

  function withHooks(hooks: EntityDef["hooks"]): Store<DB> {
    const cfg: Cfg = {
      jwt: { secret: SECRET },
      entities: {
        users,
        posts: {
          fields: { title: "string", body: "string", authorId: { type: "string", required: false } },
          policies: { create: { roles: ["user"] }, read: "public", update: "public", delete: "public" },
          relations: { author: { kind: "belongsTo", target: "users", fk: "authorId" } },
          ...(hooks && { hooks }),
        },
      },
    };
    return createStore<DB>(cfg, seededPlatform<DB>());
  }

  it("beforeCreate can change the row; afterCreate sees what was stored", async () => {
    const events: string[] = [];
    const store = withHooks({
      beforeCreate: (row, ctx) => ({ ...row, authorId: ctx.auth?.userId }),
      afterCreate: (row) => { events.push(`created:${row["id"]}:${row["authorId"]}`); },
    });
    const post = must(await store.posts.create({ title: "T", body: "B" } as never, { auth: alice }));
    expect(post.authorId).toBe("alice");
    expect(events).toEqual([`created:${post.id}:alice`]);
  });

  it("beforeUpdate can change the patch; afterUpdate sees the new and previous rows", async () => {
    const events: string[] = [];
    const store = withHooks({
      beforeUpdate: (patch, prev) => ({ ...patch, body: `was ${prev["title"]}` }),
      afterUpdate: (row, prev) => { events.push(`${prev["title"]}->${row["title"]}`); },
    });
    const post = must(await store.posts.create({ title: "old", body: "B", authorId: "alice" }, { auth: alice }));
    const updated = must(await store.posts.update(post.id, { title: "new" }, { auth: alice }));
    expect(updated).toMatchObject({ title: "new", body: "was old" });
    expect(events).toEqual(["old->new"]);
  });

  it("beforeDelete and afterDelete fire in order with the row", async () => {
    const events: string[] = [];
    const store = withHooks({
      beforeDelete: (row) => { events.push(`before:${row["title"]}`); },
      afterDelete: (row) => { events.push(`after:${row["title"]}`); },
    });
    const post = must(await store.posts.create({ title: "doomed", body: "B", authorId: "alice" }, { auth: alice }));
    await store.posts.delete(post.id, { auth: alice });
    expect(events).toEqual(["before:doomed", "after:doomed"]);
  });

  it("hooks run for 'system' calls too, flagged as system with no auth", async () => {
    const seen: unknown[] = [];
    const store = withHooks({
      beforeCreate: (row, ctx) => { seen.push([ctx.auth, ctx.system]); return row; },
    });
    await store.posts.create({ title: "T", body: "B", authorId: "alice" }, { auth: "system" });
    await store.posts.create({ title: "T", body: "B", authorId: "alice" }, { auth: alice });
    expect(seen).toEqual([[null, true], [alice, false]]);
  });

  it("hooks get the store, so they can read other entities without queries", async () => {
    const store = withHooks({
      beforeCreate: async (row, ctx) => {
        const author = await (ctx.store as Store<DB>).users.get(String(row["authorId"]), { auth: "system" });
        return { ...row, title: `${row["title"]} by ${author.ok ? author.value.name : "?"}` };
      },
    });
    const post = must(await store.posts.create({ title: "T", body: "B", authorId: "bob" }, { auth: alice }));
    expect(post.title).toBe("T by bob");
  });
});

describe("app with CRUD routes off", () => {
  const publish = defineRoute({
    method: "POST",
    path: "/publish",
    auth: { roles: ["user"] },
    // The app's own rule lives here; the store call is trusted.
    handler: async ({ auth, store }) => {
      const res = await (store as Store<DB>).posts.create(
        { title: "from a route", body: "x", authorId: auth!.userId },
        { auth: "system" },
      );
      return res.ok ? res.value : { error: res.error.kind };
    },
  });

  it("GET /api/<entity> is 404 while the store and custom routes still work", async () => {
    const cfg: Cfg = { ...buildConfig(SECRET), routes: [publish] };
    const platform = seededPlatform<DB>();
    const app = buildApp(cfg, platform, { crud: false });
    const store = createStore<DB>(cfg, platform);

    const post = must(await store.posts.create({ title: "hi", body: "x", authorId: "alice" }, { auth: alice }));

    const t = await token({ sub: "alice", role: "user" });
    expect((await app.request("/api/posts")).status).toBe(404);
    expect((await app.request(`/api/posts/${post.id}`)).status).toBe(404);
    const write = await app.request("/api/posts", {
      method: "POST",
      body: JSON.stringify({ title: "T", body: "B", authorId: "alice" }),
      headers: bearer(t),
    });
    expect(write.status).toBe(404);

    const res = await app.request("/publish", { method: "POST", headers: bearer(t) });
    expect(res.status).toBe(200);
    const titles = must(await store.posts.list({ auth: null })).rows.map((r) => r.title).sort();
    expect(titles).toEqual(["from a route", "hi"]);
  });

  it("routes are on by default", async () => {
    const app = buildApp(buildConfig(SECRET), seededPlatform<DB>());
    expect((await app.request("/api/posts")).status).toBe(200);
  });
});
