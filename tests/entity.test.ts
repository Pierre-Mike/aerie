// Entity files, `defineConfig` and `store.only`. The `@ts-expect-error` lines
// and `Equal` checks are type tests: `tsc --noEmit` fails if they stop holding.

import { describe, it, expect } from "vitest";
import { SECRET, seededPlatform, token, bearer } from "./helpers.ts";
import { defineConfig, defineEntity, type DbOfList } from "../src/engine/entity.ts";
import { createStore, type Store } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import { defineRoute } from "../src/engine/route.ts";
import type { Auth, Cfg, DbOf } from "../src/engine/types.ts";
import { users } from "../samples/worker/features/users/users.ts";
import { posts } from "../samples/worker/features/posts/posts.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const holds = <T extends true>() => {};

const jwt = { secret: SECRET, userIdClaim: "sub", roleClaim: "role" };
const alice: Auth = { userId: "alice", role: "user", raw: {} };
const system = { auth: "system" } as const;

const cfg = defineConfig({ jwt, entities: [users, posts] });
type DB = DbOf<typeof cfg>;
const open = () => createStore<DB>(cfg, seededPlatform<DB>());

const newPost = { title: "hi", body: "x", authorId: "alice" };

describe("entity files", () => {
  it("compose into one config with full row types", async () => {
    holds<Equal<keyof DB, "users" | "posts">>();
    holds<Equal<DB["users"]["email"], string>>();
    holds<Equal<keyof DB["posts"], "id" | "title" | "body" | "authorId">>();
    holds<Equal<keyof DbOfList<[typeof users]>, "users">>();

    const res = await open().posts.create(newPost, system);
    expect(res.ok && res.value.title).toBe("hi");
    // @ts-expect-error: no such column
    if (res.ok) res.value.nope;
    expect(Object.keys(cfg.entities)).toEqual(["users", "posts"]);
  });

  it("each config gets its own copy of the policies", () => {
    const other = defineConfig({ jwt, entities: [users, posts] });
    other.entities.users.policies.read = "authenticated";
    expect(users.policies.read).toBe("public");
    expect(cfg.entities.users.policies.read).toBe("public");
  });
});

describe("defineConfig startup errors", () => {
  const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;

  it("a duplicate entity name names both definitions", () => {
    const clash = defineEntity("posts", { fields: { sku: "string" }, policies });
    expect(() => defineConfig({ jwt, entities: [users, posts, clash] })).toThrow(
      "duplicate entity name 'posts': entities[1] (fields: title, body, authorId) and entities[2] (fields: sku)",
    );
  });

  it("a dangling relation target names the relation and the target", () => {
    expect(() => defineConfig({ jwt, entities: [posts] })).toThrow(
      "entity 'posts' relation 'author' targets 'users', which is not an entity in this config",
    );
  });

  it("a dangling `uses` on an entity or a route fails too", () => {
    const audit = defineEntity("audit", { fields: {}, policies, uses: [users] });
    expect(() => defineConfig({ jwt, entities: [audit] })).toThrow("entity 'audit' uses 'users'");

    const route = defineRoute({ method: "GET", path: "/n", uses: [users], handler: () => 1 });
    expect(() => defineConfig({ jwt, entities: [audit, posts], routes: [route] })).toThrow(
      "'users', which is not an entity",
    );
    expect(() => defineConfig({ jwt, entities: [], routes: [route] })).toThrow("route 'GET /n' uses 'users'");
  });

  it("an entity cannot be called 'only'", () => {
    const only = defineEntity("only", { fields: {}, policies });
    expect(() => createStore(defineConfig({ jwt, entities: [only] }), seededPlatform())).toThrow(
      "'only' is a store method",
    );
  });
});

describe("single-object config startup errors", () => {
  const policies = { create: "public", read: "public", update: "public", delete: "public" } as const;
  const single = (entities: Cfg["entities"]): Cfg => ({ jwt, entities });

  it("an entity cannot be called 'only'", () => {
    const cfg = single({ only: { fields: {}, policies } });
    expect(() => createStore(cfg, seededPlatform())).toThrow("'only' is a store method");
    expect(() => buildApp(cfg, seededPlatform())).toThrow("'only' is a store method");
  });

  it("a dangling `uses` fails when the store is built, not inside a hook", () => {
    const cfg = single({ notes: { fields: {}, policies, uses: [{ name: "ghost" }] } });
    expect(() => createStore(cfg, seededPlatform())).toThrow(
      "entity 'notes' uses 'ghost', which is not an entity in this config",
    );
  });

  it("`uses` may name an entity listed later", async () => {
    const seen: string[][] = [];
    const cfg = single({
      posts: {
        ...posts,
        uses: [{ name: "users" }],
        hooks: { beforeCreate: (row, ctx) => (seen.push(Object.keys(ctx.store)), row) },
      },
      users,
    });
    const res = await createStore<DB>(cfg, seededPlatform<DB>()).posts.create(newPost, system);
    expect(res.ok).toBe(true);
    expect(seen).toEqual([["posts", "users"]]);
  });
});

describe("store.only", () => {
  it("holds the named entities and no others, in the type and the object", async () => {
    const store = open();
    const scoped = store.only("posts");

    expect("posts" in scoped).toBe(true);
    expect("users" in scoped).toBe(false);
    expect(Object.keys(scoped)).toEqual(["posts"]);
    // @ts-expect-error: outside the scope
    expect(scoped.users).toBeUndefined();
    // @ts-expect-error: a scope cannot be widened again
    expect(() => scoped.only("users")).toThrow("no entity 'users' in this store");
    // @ts-expect-error: not an entity at all
    expect(() => store.only("nope")).toThrow("no entity 'nope' in this store");

    expect((await scoped.posts.create(newPost, system)).ok).toBe(true);
  });

  it("still checks relations to entities outside the scope", async () => {
    const scoped = open().only("posts");
    const res = await scoped.posts.create({ ...newPost, authorId: "ghost" }, { auth: alice });
    expect(res.ok ? null : res.error.kind).toBe("relation-not-found");
  });

  it("includes entities outside the scope under their read policy", async () => {
    const guarded = defineConfig({ jwt, entities: [users, posts] });
    guarded.entities.users.policies.read = { roles: ["admin"] };
    const scoped = createStore<DB>(guarded, seededPlatform<DB>()).only("posts");
    const created = await scoped.posts.create(newPost, system);
    if (!created.ok) throw new Error(created.error.message);
    const include = ["author"];

    const hidden = await scoped.posts.get(created.value.id, { auth: alice, include });
    expect(hidden.ok && hidden.value).toMatchObject({ author: null });
    const seen = await scoped.posts.get(created.value.id, { auth: "system", include });
    expect(seen.ok && seen.value).toMatchObject({ author: { id: "alice" } });
  });
});

describe("typed stores in hooks and routes", () => {
  it("hooks see their own entity and `uses`, typed, and nothing else", async () => {
    const seen: string[][] = [];
    const notes = defineEntity("notes", {
      fields: { text: "string" },
      policies: { create: "public", read: "public", update: "public", delete: "public" },
      uses: [users],
      hooks: {
        beforeCreate: async (row, ctx) => {
          seen.push(Object.keys(ctx.store));
          const author = await ctx.store.users.get("alice", system);
          const own = await ctx.store.notes.list(system);
          if (own.ok) holds<Equal<(typeof own.value.rows)[number]["text"], string>>();
          // @ts-expect-error: posts is not in `uses`
          ctx.store.posts;
          return { ...row, text: author.ok ? author.value.name : "?" };
        },
      },
    });
    const config = defineConfig({ jwt, entities: [users, posts, notes] });
    const platform = seededPlatform<DbOf<typeof config>>();
    await platform.db.schema.createTable("notes").addColumn("id", "text").addColumn("text", "text").execute();

    const res = await createStore(config, platform).notes.create({ text: "" }, system);
    expect(res.ok && res.value.text).toBe("alice");
    expect(seen).toEqual([["notes", "users"]]);
  });

  it("a route with `uses` gets those entities only, typed without a cast", async () => {
    const publish = defineRoute({
      method: "POST",
      path: "/publish",
      uses: [posts],
      handler: async ({ store }) => {
        // @ts-expect-error: users is not in `uses`
        store.users;
        const res = await store.posts.create(newPost, system);
        return { title: res.ok ? res.value.title : null, keys: Object.keys(store) };
      },
    });
    const config = defineConfig({ jwt, entities: [users, posts], routes: [publish] });
    const app = buildApp(config, seededPlatform());
    const t = await token({ sub: "alice", role: "user" });

    const res = await app.request("/publish", { method: "POST", headers: bearer(t) });
    expect(await res.json()).toEqual({ title: "hi", keys: ["posts"] });
    expect((await app.request("/api/only")).status).toBe(404);
  });

  it("an empty `uses` means no entities, in the type as at run time", async () => {
    const ping = defineRoute({
      method: "GET",
      path: "/ping",
      uses: [],
      handler: ({ store }) => {
        // @ts-expect-error: `uses` is empty
        store.users;
        holds<Equal<Extract<keyof typeof store, "users" | "posts">, never>>();
        return { keys: Object.keys(store) };
      },
    });
    const config = defineConfig({ jwt, entities: [users, posts], routes: [ping] });
    const res = await buildApp(config, seededPlatform()).request("/ping");
    expect(await res.json()).toEqual({ keys: [] });
  });

  it("a route without `uses` keeps the whole store, castable as before", async () => {
    const count = defineRoute({
      method: "GET",
      path: "/count",
      handler: async ({ store }) => {
        const res = await (store as Store<DB>).users.list(system);
        return { entities: Object.keys(store), users: res.ok ? res.value.rows.length : 0 };
      },
    });
    const config = defineConfig({ jwt, entities: [users, posts], routes: [count] });
    const res = await buildApp(config, seededPlatform()).request("/count");
    expect(await res.json()).toEqual({ entities: ["users", "posts"], users: 5 });
  });
});
