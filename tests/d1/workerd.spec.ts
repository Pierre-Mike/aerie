// aerie inside a Worker, not only talking to D1 from Node: the store bundled with
// esbuild and run in workerd, with and without `nodejs_compat`.

import { afterAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { join } from "node:path";

const worker = `
import { createStore, TransactionError } from "./src/engine/store.ts";
import { cloudflarePlatform } from "./src/adapters/cloudflare.ts";
import { defineConfig, defineEntity } from "./src/engine/entity.ts";

const open = { create: "public", read: "public", update: "public", delete: "public" };
const logs = defineEntity("logs", { fields: { text: "string" }, policies: open });
const cfg = defineConfig({ jwt: { secret: "unused" }, entities: [logs] });
const system = { auth: "system" };

export default {
  async fetch(_request, env) {
    await env.DB.prepare("CREATE TABLE logs (id TEXT PRIMARY KEY, text TEXT NOT NULL UNIQUE)").run();
    const store = createStore(cfg, cloudflarePlatform(env.DB));
    const single = await store.logs.create({ text: "a" }, system);
    const undone = await store.transaction(async (tx) => {
      await tx.logs.create({ text: "b" }, system);
      return tx.logs.create({ text: "a" }, system);
    });
    let outer = "ran";
    await store
      .transaction(() => store.logs.create({ text: "outer" }, system))
      .catch((error) => (outer = error instanceof TransactionError ? "refused" : String(error)));
    const rows = await env.DB.prepare("SELECT text FROM logs ORDER BY text").all();
    return Response.json({ single: single.ok, undone: undone.error?.kind, outer, rows: rows.results.map((r) => r.text) });
  },
};
`;

const instances: Miniflare[] = [];
afterAll(async () => void (await Promise.all(instances.map((mf) => mf.dispose()))));

/**
 * A Worker that makes a platform and a store for each request, as Workers do,
 * on two D1 bindings: the second has no unique index. It counts the statements
 * that look for an index.
 */
const uniqueWorker = `
import { createStore } from "./src/engine/store.ts";
import { cloudflarePlatform } from "./src/adapters/cloudflare.ts";
import { defineConfig, defineEntity } from "./src/engine/entity.ts";

const open = { create: "public", read: "public", update: "public", delete: "public" };
const users = defineEntity("users", { fields: { email: { type: "string", unique: true } }, policies: open });
const cfg = defineConfig({ jwt: { secret: "unused" }, entities: [users] });
const system = { auth: "system" };
let checks = 0;
let requests = 0;

/** The binding, with its index lookups counted. The same object for every request, as \`env.DB\` is. */
const watched = new WeakMap();
function watch(d1) {
  if (!watched.has(d1)) {
    watched.set(d1, new Proxy(d1, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args) => {
          if (key === "prepare" && String(args[0]).includes("pragma_index_list")) checks++;
          return value.apply(target, args);
        };
      },
    }));
  }
  return watched.get(d1);
}

export default {
  async fetch(_request, env) {
    const first = requests++ === 0;
    if (first) {
      await env.DB.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE)").run();
      await env.BARE.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL)").run();
    }
    const store = createStore(cfg, cloudflarePlatform(watch(env.DB)));
    const bare = createStore(cfg, cloudflarePlatform(watch(env.BARE)));
    await store.users.list(system);
    const made = await store.users.create({ email: requests + "@x" }, system);
    const again = await store.users.create({ email: requests + "@x" }, system);
    const missing = await bare.users.create({ email: "a@x" }, system).catch((error) => String(error.message));
    return Response.json({ made: made.ok, again: again.error?.kind, missing, checks });
  },
};
`;

async function run(compatibilityFlags: string[], contents = worker, requests = 1) {
  const root = join(__dirname, "../..");
  const bundle = await build({
    stdin: { contents, resolveDir: root, loader: "ts" },
    bundle: true,
    minify: true,
    format: "esm",
    conditions: ["workerd"],
    write: false,
  });
  const mf = new Miniflare({
    // Given as a module, so miniflare takes the runtime `import()` as it is.
    modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0]!.text }],
    compatibilityDate: "2024-09-23",
    compatibilityFlags,
    d1Databases: { DB: "workerd", BARE: "workerd-bare" },
  });
  instances.push(mf);
  let last: unknown;
  for (let i = 0; i < requests; i++) last = await (await mf.dispatchFetch("http://worker/")).json();
  return last;
}

describe("in workerd", () => {
  const committed = { single: true, undone: "conflict" };

  it.each(["nodejs_compat", "nodejs_als"])("with %s, the outer store is refused inside a block", async (flag) => {
    expect(await run([flag])).toEqual({ ...committed, outer: "refused", rows: ["a"] });
  });

  it("without them it loads and works, and does not catch that mistake", async () => {
    expect(await run([])).toEqual({ ...committed, outer: "ran", rows: ["a", "outer"] });
  });

  it("looks for a unique index once for a D1 binding, not once for each request or store", async () => {
    const after = (await run([], uniqueWorker, 4)) as Record<string, unknown>;
    expect(after).toMatchObject({ made: true, again: "conflict" });
    // The binding with no index is asked again at every write, and what it lacks is not taken from the other.
    expect(after["missing"]).toContain('CREATE UNIQUE INDEX "users_email_unique" ON "users" ("email");');
    // Four requests: one lookup on DB for all of them, so `env.DB` was one object throughout, and one a
    // request on BARE.
    expect(after["checks"]).toBe(1 + 4);
  });
});
