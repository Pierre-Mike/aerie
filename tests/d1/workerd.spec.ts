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

async function run(compatibilityFlags: string[]) {
  const root = join(__dirname, "../..");
  const bundle = await build({
    stdin: { contents: worker, resolveDir: root, loader: "ts" },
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
    d1Databases: { DB: "workerd" },
  });
  instances.push(mf);
  return (await mf.dispatchFetch("http://worker/")).json();
}

describe("in workerd", () => {
  const committed = { single: true, undone: "conflict" };

  it.each(["nodejs_compat", "nodejs_als"])("with %s, the outer store is refused inside a block", async (flag) => {
    expect(await run([flag])).toEqual({ ...committed, outer: "refused", rows: ["a"] });
  });

  it("without them it loads and works, and does not catch that mistake", async () => {
    expect(await run([])).toEqual({ ...committed, outer: "ran", rows: ["a", "outer"] });
  });
});
