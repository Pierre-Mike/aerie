// `include` is held to the target entity's read policy. Each case runs through
// both doors: the in-process store and the HTTP routes.

import { describe, it, expect } from "vitest";
import { SECRET, seededPlatform, token, bearer } from "./helpers.ts";
import { createStore } from "../src/engine/store.ts";
import { buildApp } from "../src/engine/build.ts";
import type { Auth, Cfg, Policy } from "../src/engine/types.ts";
import { buildConfig, type DB } from "../samples/worker/config.ts";

type Row = Record<string, any>;
type Read = (entity: "users" | "posts", auth: Auth | null, include: string, id?: string) => Promise<any>;

const as = (userId: string, role: string): Auth => ({ userId, role, raw: {} });
const alice = as("alice", "user");
const admin = as("admin1", "admin");

const doors = [
  {
    door: "store",
    open: (cfg: Cfg, platform: ReturnType<typeof seededPlatform<DB>>): Read => {
      const store = createStore<DB>(cfg, platform);
      return async (entity, auth, include, id) => {
        const opts = { auth, include: [include] };
        const res = id ? await store[entity].get(id, opts) : await store[entity].list(opts);
        if (!res.ok) throw new Error(res.error.message);
        return id ? res.value : (res.value as { rows: unknown }).rows;
      };
    },
  },
  {
    door: "HTTP routes",
    open: (cfg: Cfg, platform: ReturnType<typeof seededPlatform<DB>>): Read => {
      const app = buildApp(cfg, platform);
      return async (entity, auth, include, id) => {
        const headers = auth ? bearer(await token({ sub: auth.userId, role: auth.role })) : {};
        const path = id ? `/api/${entity}/${id}` : `/api/${entity}`;
        const res = await app.request(`${path}?include=${include}`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { rows?: unknown };
        return id ? body : body.rows;
      };
    },
  },
];

/** One post by alice and one by bob, with the given read policies. */
async function seeded(policies: { users?: Policy; posts?: Policy }) {
  const cfg = buildConfig(SECRET);
  if (policies.users) cfg.entities["users"]!.policies.read = policies.users;
  if (policies.posts) cfg.entities["posts"]!.policies.read = policies.posts;
  const platform = seededPlatform<DB>();
  const store = createStore<DB>(cfg, platform);
  const ids: string[] = [];
  for (const authorId of ["alice", "bob"]) {
    const res = await store.posts.create({ title: authorId, body: "x", authorId }, { auth: "system" });
    if (!res.ok) throw new Error(res.error.message);
    ids.push(res.value.id);
  }
  return { cfg, platform, alicePost: ids[0]!, bobPost: ids[1]! };
}

const titles = (user: Row) => (user["posts"] as Row[]).map((p) => p["title"]).sort();
const authors = (posts: Row[]) =>
  Object.fromEntries(posts.map((p) => [p["title"], p["author"]?.id ?? null]));

describe.each(doors)("include and read policies, through the $door", ({ open }) => {
  const adminsOnly: Policy = { roles: ["admin"] };

  it("roles-only belongsTo target: get and list give null to anonymous callers", async () => {
    const { cfg, platform, alicePost } = await seeded({ users: adminsOnly });
    const read = open(cfg, platform);

    expect((await read("posts", null, "author", alicePost)).author).toBeNull();
    expect(authors(await read("posts", null, "author"))).toEqual({ alice: null, bob: null });
    expect((await read("posts", alice, "author", alicePost)).author).toBeNull();
  });

  it("roles-only hasMany target: get and list give [] to anonymous callers", async () => {
    const { cfg, platform } = await seeded({ posts: adminsOnly });
    const read = open(cfg, platform);

    expect((await read("users", null, "posts", "alice")).posts).toEqual([]);
    const all: Row[] = await read("users", null, "posts");
    expect(all.length).toBeGreaterThan(0);
    expect(all.flatMap((u) => u["posts"])).toEqual([]);
  });

  it("row rule on a belongsTo target: only readable rows come back", async () => {
    const { cfg, platform, alicePost, bobPost } = await seeded({
      users: { rule: "row.id == auth.userId" },
    });
    const read = open(cfg, platform);

    expect((await read("posts", alice, "author", alicePost)).author).toMatchObject({ id: "alice" });
    expect((await read("posts", alice, "author", bobPost)).author).toBeNull();
    expect(authors(await read("posts", alice, "author"))).toEqual({ alice: "alice", bob: null });
    expect(authors(await read("posts", null, "author"))).toEqual({ alice: null, bob: null });
  });

  it("row rule on a hasMany target: only readable rows come back", async () => {
    const { cfg, platform } = await seeded({ posts: { rule: "row.authorId == auth.userId" } });
    const read = open(cfg, platform);

    expect(titles(await read("users", alice, "posts", "alice"))).toEqual(["alice"]);
    expect(titles(await read("users", alice, "posts", "bob"))).toEqual([]);
    const all: Row[] = await read("users", alice, "posts");
    expect(all.flatMap(titles)).toEqual(["alice"]);
    expect(titles(await read("users", null, "posts", "alice"))).toEqual([]);
  });

  it("an allowed caller sees the same included data as before", async () => {
    const { cfg, platform, alicePost } = await seeded({ users: adminsOnly, posts: adminsOnly });
    const read = open(cfg, platform);

    expect((await read("posts", admin, "author", alicePost)).author).toEqual({
      id: "alice",
      name: "alice",
      email: "alice@example.com",
    });
    expect(authors(await read("posts", admin, "author"))).toEqual({ alice: "alice", bob: "bob" });
    expect((await read("users", admin, "posts", "alice")).posts).toEqual([
      { id: alicePost, title: "alice", body: "x", authorId: "alice" },
    ]);
  });

  it("a relation to a table that is not an entity gives no data", async () => {
    const { cfg, platform, alicePost } = await seeded({});
    delete cfg.entities["users"];
    const read = open(cfg, platform);

    expect((await read("posts", admin, "author", alicePost)).author).toBeNull();
  });
});

describe("include with auth: 'system'", () => {
  it("skips the target's read policy, as a direct read does", async () => {
    const { cfg, platform, alicePost } = await seeded({ users: { roles: ["admin"] } });
    const store = createStore<DB>(cfg, platform);

    const res = await store.posts.get(alicePost, { auth: "system", include: ["author"] });
    expect(res.ok && (res.value as Row)["author"]).toMatchObject({ id: "alice" });
  });
});
