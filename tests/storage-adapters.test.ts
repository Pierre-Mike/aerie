// The contract on memory and disk, their signed URLs end to end through
// `storageHandler`, and what is particular to the disk. Also runs under
// `bun test` (tests/bun/store.spec.ts).

import { afterAll, describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStorage, storageHandler, type Storage } from "../src/storage/index.ts";
import { fsStorage } from "../src/storage/fs.ts";
import { fsStorage as oldFsStorage, memoryStorage as oldMemoryStorage } from "../src/adapters/fs-storage.ts";
import { pattern, storageContract, value } from "./storage-contract.ts";

const temp = mkdtempSync(join(tmpdir(), "aerie-storage-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let folders = 0;
const folder = () => join(temp, String(folders++));

const BASE = "http://app.test/_storage";
const SIGNING = { baseUrl: BASE, secret: "a-test-secret-of-some-length" };

storageContract("memory", (opts) => memoryStorage(opts));
storageContract("disk", (opts) => fsStorage(folder(), { ...SIGNING, ...opts }));

type Make = (opts: { maxBytes?: number; baseUrl?: string; secret?: string; now?: () => number }) => Storage;

const locals: [string, Make][] = [
  ["memory", (opts) => memoryStorage({ ...SIGNING, ...opts })],
  ["disk", (opts) => fsStorage(folder(), { ...SIGNING, ...opts })],
];

describe.each(locals)("signed URLs on %s", (_name, make) => {
  function setup(opts: { maxBytes?: number } = {}) {
    let time = Date.UTC(2030, 0, 1);
    const files = make({ ...opts, now: () => time });
    const serve = storageHandler(files);
    return { files, serve, wait: (seconds: number) => (time += seconds * 1000) };
  }
  const put = (url: string, body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
    new Request(url, { method: "PUT", body, headers, duplex: "half" } as RequestInit);
  const status = async (serve: (r: Request) => Promise<Response>, request: Request) => (await serve(request)).status;
  const stored = async (files: Storage) => value(await files.list()).items.map((i) => i.key);

  it("uploads and downloads a file", async () => {
    const { files, serve } = setup();
    const scope = files.scope("users/alice");
    const key = "a b?c#d/%2e%2e/é😀";
    const up = value(await scope.signUpload(key, { contentType: "text/plain" }));
    expect((await serve(put(up.url, "hello", up.headers))).status).toBe(200);
    const info = value(await scope.head(key));
    expect([info.size, info.contentType]).toEqual([5, "text/plain"]);

    const down = value(await scope.signDownload(key, { downloadName: 'é "1".txt' }));
    const res = await serve(new Request(down.url));
    expect(await res.text()).toBe("hello");
    expect(Object.fromEntries(res.headers)).toEqual({
      "content-type": "text/plain",
      "content-length": "5",
      "cache-control": "private, no-store",
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="_ _1_.txt"; filename*=UTF-8''%C3%A9%20%221%22.txt`,
    });
  });

  it("serves a file stored by the server, and says 404 for none", async () => {
    const { files, serve } = setup();
    await files.put("a", "x");
    const res = await serve(new Request(value(await files.signDownload("a")).url));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(await status(serve, new Request(value(await files.signDownload("nope")).url))).toBe(404);
  });

  it("takes several megabytes as a stream", async () => {
    const { files, serve } = setup();
    const size = 3 * 1024 * 1024;
    const up = value(await files.signUpload("big", { size }));
    expect(await status(serve, put(up.url, pattern(size)))).toBe(200);
    const res = await serve(new Request(value(await files.signDownload("big")).url));
    expect((await res.arrayBuffer()).byteLength).toBe(size);
  }, 30_000);

  it("stores the content type the client sends when none was signed", async () => {
    const { files, serve } = setup();
    const up = value(await files.signUpload("a"));
    await serve(put(up.url, "x", { "content-type": "image/png" }));
    expect(value(await files.head("a")).contentType).toBe("image/png");
  });

  it("refuses an expired URL", async () => {
    const { files, serve, wait } = setup();
    await files.put("a", "x");
    const up = value(await files.signUpload("b", { expiresIn: 60 }));
    const down = value(await files.signDownload("a", { expiresIn: 60 }));
    wait(59);
    expect(await status(serve, new Request(down.url))).toBe(200);
    wait(1);
    expect(await status(serve, new Request(down.url))).toBe(403);
    expect(await status(serve, put(up.url, "x"))).toBe(403);
    expect(await stored(files)).toEqual(["a"]);
  });

  it("refuses a URL that was changed, or used another way", async () => {
    const { files, serve } = setup();
    await files.put("a", "first");
    const up = value(await files.signUpload("a", { contentType: "text/plain", size: 3, maxBytes: 9 }));
    const down = value(await files.signDownload("a", { downloadName: "a.txt" }));
    const change = (url: string, edit: (u: URL) => void) => {
      const u = new URL(url);
      edit(u);
      return u.href;
    };
    const set = (name: string, to: string) => (u: URL) => u.searchParams.set(name, to);
    const drop = (name: string) => (u: URL) => u.searchParams.delete(name);
    const flip = (u: URL) => {
      const sig = u.searchParams.get("sig")!;
      u.searchParams.set("sig", (sig[0] === "0" ? "1" : "0") + sig.slice(1));
    };

    for (const edit of [
      (u: URL) => (u.pathname = "/_storage/b"),
      (u: URL) => (u.pathname = "/elsewhere/a"),
      (u: URL) => (u.pathname = "/_storage/%E0%A4%A"),
      set("method", "GET"),
      set("expires", "9999999999"),
      set("ct", "text/html"),
      drop("ct"),
      set("size", "30"),
      drop("size"),
      set("max", "999"),
      drop("max"),
      set("sig", ""),
      drop("sig"),
      flip,
    ]) {
      expect(await status(serve, put(change(up.url, edit), "new", up.headers))).toBe(403);
    }
    // Method and content type of the request itself.
    expect(await status(serve, new Request(up.url))).toBe(403);
    expect(await status(serve, new Request(up.url, { method: "DELETE" }))).toBe(403);
    expect(await status(serve, put(up.url, "new", { "content-type": "text/html" }))).toBe(403);
    expect(await status(serve, put(up.url, "new"))).toBe(403);
    expect(await status(serve, put(down.url, "new"))).toBe(403);
    expect(await status(serve, put(change(down.url, set("method", "PUT")), "new"))).toBe(403);
    for (const edit of [set("name", "evil.html"), drop("name"), flip]) {
      expect(await status(serve, new Request(change(down.url, edit)))).toBe(403);
    }
    expect(await value(await files.get("a")).text()).toBe("first");
    expect(await stored(files)).toEqual(["a"]);
  });

  it("refuses a limit added to a URL that had none", async () => {
    const { files, serve } = setup();
    const capped = value(await files.signUpload("a", { maxBytes: 4 }));
    const open = value(await files.signUpload("a"));
    // Not a number, so it would sign the same as a limit that was never there.
    for (const url of [`${capped.url}&size=x`, `${open.url}&size=x`, `${open.url}&max=x`, `${open.url}&max=`]) {
      expect(await status(serve, put(url, "123456"))).toBe(403);
    }
    expect(await stored(files)).toEqual([]);
  });

  it("cannot take a URL signed in one scope to a key outside it", async () => {
    const { files, serve } = setup();
    await files.put("users/bob/a", "bob");
    const alice = files.scope("users/alice");
    const up = value(await alice.signUpload("a"));
    const down = value(await alice.signDownload("a"));
    const other = (url: string) => url.replace("/users/alice/", "/users/bob/");
    expect(await status(serve, put(other(up.url), "mine"))).toBe(403);
    expect(await status(serve, new Request(other(down.url)))).toBe(403);
    expect(await value(await files.get("users/bob/a")).text()).toBe("bob");
  });

  it("refuses a URL signed with another secret or for another base", async () => {
    const { serve } = setup();
    for (const opts of [{ secret: "another-secret-of-some-length" }, { baseUrl: "http://other.test/_storage" }]) {
      const url = value(await make(opts).signUpload("a")).url.replace("other.test", "app.test");
      expect(await status(serve, put(url, "x"))).toBe(403);
    }
  });

  it("works with a path as baseUrl", async () => {
    const files = make({ baseUrl: "/_storage/" });
    const up = value(await files.signUpload("a"));
    expect(up.url.startsWith("/_storage/a?")).toBe(true);
    expect((await storageHandler(files)(put(`http://anywhere.test${up.url}`, "x"))).status).toBe(200);
  });

  it("refuses a body over the limit, declared or streamed", async () => {
    for (const [storageMax, asked] of [
      [4, undefined],
      [undefined, 4],
    ]) {
      const { files, serve } = setup(storageMax === undefined ? {} : { maxBytes: storageMax });
      const up = value(await files.signUpload("a", { maxBytes: asked }));
      expect(await status(serve, put(up.url, "12345"))).toBe(413);
      expect(await status(serve, put(up.url, "12345", { "content-length": "5" }))).toBe(413);
      expect(await status(serve, put(up.url, pattern(1_000_000)))).toBe(413);
      expect(await stored(files)).toEqual([]);
      expect(await status(serve, put(up.url, "1234"))).toBe(200);
    }
  });

  it("takes exactly the signed size", async () => {
    const { files, serve } = setup();
    const up = value(await files.signUpload("a", { size: 4 }));
    expect(await status(serve, put(up.url, "123"))).toBe(400);
    expect(await status(serve, put(up.url, "12345"))).toBe(413);
    expect(await status(serve, new Request(up.url, { method: "PUT" }))).toBe(400);
    expect(await stored(files)).toEqual([]);
    expect(await status(serve, put(up.url, "1234"))).toBe(200);
  });
});

describe("signing setup", () => {
  it("memory signs without being told how", async () => {
    const files = memoryStorage();
    const up = value(await files.signUpload("a"));
    expect(up.url.startsWith("http://localhost/_storage/a?")).toBe(true);
    const res = await storageHandler(files)(new Request(up.url, { method: "PUT", body: "x" }));
    expect(res.status).toBe(200);
  });

  it("disk needs a baseUrl and a secret", async () => {
    for (const opts of [{}, { baseUrl: BASE }, { secret: SIGNING.secret }]) {
      const files = fsStorage(folder(), opts);
      for (const res of [await files.signUpload("a"), await files.signDownload("a")]) {
        expect(!res.ok && res.error.kind).toBe("signing-not-configured");
      }
      expect(() => storageHandler(files)).toThrow("storageHandler needs");
      expect((await files.put("a", "x")).ok).toBe(true);
    }
    expect(() => fsStorage(folder(), { baseUrl: BASE, secret: "short" })).toThrow("16 characters");
  });

  it("refuses a maxBytes that is not a size", () => {
    expect(() => memoryStorage({ maxBytes: -1 })).toThrow("maxBytes");
  });

  it("keeps the old adapter path working", () => {
    expect(oldFsStorage).toBe(fsStorage);
    expect(oldMemoryStorage).toBe(memoryStorage);
  });
});

describe("disk", () => {
  const hash = (key: string) => createHash("sha256").update(key).digest("hex");

  it("names files by hash, so every key stays in the root", async () => {
    const root = folder();
    const files = fsStorage(root);
    await files.put("a/b/c", "x");
    await files.put("%2e%2e/%2e%2e/x", "y");
    expect(readdirSync(root).every((f) => /^[0-9a-f]{64}(\.json|\.[0-9a-f-]{36}\.data)$/.test(f))).toBe(true);
    expect(readdirSync(root).length).toBe(4);
  });

  it("is read back by a new instance", async () => {
    const root = folder();
    await fsStorage(root).put("a", "x", { contentType: "text/plain", metadata: { m: "1" } });
    expect(value(await fsStorage(root).head("a"))).toEqual({
      key: "a",
      size: 1,
      contentType: "text/plain",
      metadata: { m: "1" },
    });
  });

  it("leaves nothing behind after a failed or repeated write", async () => {
    const root = folder();
    const files = fsStorage(root, { maxBytes: 4 });
    await files.put("a", pattern(100));
    await files.put("a", new ReadableStream({ pull: (c) => c.error(new Error("gone")) }));
    expect(readdirSync(root)).toEqual([]);
    await Promise.all(["1", "2", "3", "4", "5"].map((body) => files.put("a", body)));
    expect(readdirSync(root).length).toBe(2);
    await files.delete("a");
    expect(readdirSync(root)).toEqual([]);
  });

  it("does not follow a symlink that leads out of the root", async () => {
    const root = folder();
    const outside = `${root}-secret`;
    const files = fsStorage(root);
    writeFileSync(outside, "secret");

    // In place of a data file.
    await files.put("a", "mine");
    const data = readdirSync(root).find((f) => f.endsWith(".data"))!;
    rmSync(join(root, data));
    symlinkSync(outside, join(root, data));
    await expect(value(await files.get("a")).text()).rejects.toThrow();

    // In place of a record.
    const record = `${outside}.json`;
    writeFileSync(record, JSON.stringify({ key: "b", size: 6, metadata: {}, data }));
    symlinkSync(record, join(root, `${hash("b")}.json`));
    for (const res of [await files.head("b"), await files.get("b")]) expect(!res.ok && res.error.kind).toBe("backend");
    expect(value(await files.list()).items.map((i) => i.key)).toEqual(["a"]);

    // Writing and deleting replace or remove the link, never its target.
    await files.put("b", "new");
    expect(await value(await files.get("b")).text()).toBe("new");
    await files.delete("a");
    expect(readFileSync(outside, "utf8")).toBe("secret");
    expect(readFileSync(record, "utf8")).toContain('"key":"b"');
  });

  it("refuses a record that names a file outside", async () => {
    const root = folder();
    const files = fsStorage(root);
    writeFileSync(`${root}-target`, "secret");
    writeFileSync(
      join(root, `${hash("a")}.json`),
      JSON.stringify({ key: "a", size: 6, metadata: {}, data: `../${folders - 1}-target` }),
    );
    const res = await files.get("a");
    expect(!res.ok && res.error.kind).toBe("backend");
  });
});
