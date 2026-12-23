// Storage inside aerie: the sample's signed upload and download routes, and
// `ctx.platform.storage` in hooks.

import { describe, it, expect } from "vitest";
import { defineConfig, defineEntity } from "../src/engine/entity.ts";
import { buildApp } from "../src/engine/build.ts";
import { seed, testStore } from "../src/testing.ts";
import { memoryStorage, storageHandler } from "../src/storage/index.ts";
import { buildConfig, type DB } from "../samples/worker/config.ts";
import { bearer, SECRET, seededPlatform, token } from "./helpers.ts";

describe("upload and download routes", () => {
  function sample() {
    const files = memoryStorage({ baseUrl: "/_storage", secret: SECRET });
    const platform = { ...seededPlatform<DB>(), storage: files };
    const app = buildApp(buildConfig(SECRET), platform);
    const serve = storageHandler(files);
    app.all("/_storage/*", (c) => serve(c.req.raw));
    return { app, files };
  }
  const as = async (sub: string) => bearer(await token({ sub, role: "user" }));
  const ask = (headers: HeadersInit, size: number) => ({
    method: "POST",
    headers,
    body: JSON.stringify({ contentType: "text/plain", size }),
  });

  it("rejects without auth", async () => {
    const res = await sample().app.request("/upload", ask({}, 1));
    expect(res.status).toBe(403);
  });

  it("signs an upload, takes the bytes, and signs the download for the same user only", async () => {
    const { app, files } = sample();
    const alice = await as("alice");

    const signed = await app.request("/upload", ask(alice, 13));
    expect(signed.status).toBe(200);
    const { key, upload } = (await signed.json()) as {
      key: string;
      upload: { url: string; method: string; headers: Record<string, string> };
    };
    expect((await app.request(`/files/${key}`, { headers: alice })).status).toBe(404);

    const put = await app.request(upload.url, { method: upload.method, headers: upload.headers, body: "file contents" });
    expect(put.status).toBe(200);
    const stored = await files.head(`users/alice/${key}`);
    expect(stored.ok && [stored.value.size, stored.value.contentType]).toEqual([13, "text/plain"]);

    const link = await app.request(`/files/${key}`, { headers: alice });
    const { url } = (await link.json()) as { url: string };
    const got = await app.request(url);
    expect(await got.text()).toBe("file contents");
    expect(got.headers.get("content-disposition")).toContain(`filename="${key}"`);

    expect((await app.request(`/files/${key}`, { headers: await as("bob") })).status).toBe(404);
  });

  it("refuses a body it was not asked about, and a file over the limit", async () => {
    const { app } = sample();
    const alice = await as("alice");
    expect((await app.request("/upload", ask(alice, 0))).status).toBe(400);
    expect((await app.request("/upload", ask(alice, 11 * 1024 * 1024))).status).toBe(413);
  });
});

describe("storage in hooks", () => {
  it("gives every hook the platform's storage", async () => {
    const seen: string[] = [];
    const note = async (ctx: { platform: { storage?: unknown } }, name: string) => {
      if (ctx.platform.storage === files) seen.push(name);
    };
    const docs = defineEntity("docs", {
      fields: { path: "file" },
      policies: { create: "public", read: "public", update: "public", delete: "public" },
      hooks: {
        beforeCreate: async (row, ctx) => (await note(ctx, "beforeCreate"), row),
        afterCreate: async (_row, ctx) => note(ctx, "afterCreate"),
        beforeUpdate: async (patch, _prev, ctx) => (await note(ctx, "beforeUpdate"), patch),
        afterUpdate: async (_row, _prev, ctx) => note(ctx, "afterUpdate"),
        beforeDelete: async (_row, ctx) => note(ctx, "beforeDelete"),
        // Cleaning up is the app's job: the database never touches a file.
        afterDelete: async (row, ctx) => {
          await note(ctx, "afterDelete");
          await ctx.platform.storage?.delete(row["path"] as string);
        },
      },
    });
    const cfg = defineConfig({ jwt: { secret: SECRET }, entities: [docs] });
    const { store, platform } = await testStore(cfg);
    const files = platform.storage!;
    await files.put("a.txt", "a");

    const { docs: made } = await seed(store, { docs: [{ path: "a.txt" }] });
    await store.docs.update(made[0]!.id, { path: "a.txt" }, { auth: null });
    expect((await files.head("a.txt")).ok).toBe(true);
    await store.docs.delete(made[0]!.id, { auth: null });

    expect(seen).toEqual(["beforeCreate", "afterCreate", "beforeUpdate", "afterUpdate", "beforeDelete", "afterDelete"]);
    const gone = await files.head("a.txt");
    expect(!gone.ok && gone.error.kind).toBe("not-found");
  });
});
