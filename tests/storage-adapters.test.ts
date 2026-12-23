// The contract on memory and disk, their signed URLs end to end through
// `storageHandler`, and what is particular to the disk. Also runs under
// `bun test` (tests/bun/store.spec.ts).

import { afterAll, describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("reads the key from the path once, and the first of a repeated parameter", async () => {
    const { files, serve } = setup();
    await files.put("b", "parent");
    await files.put("ab/x", "neighbour");
    const a = files.scope("a");
    const up = value(await a.signUpload("x", { maxBytes: 3 }));
    const query = new URL(up.url).search;
    const at = (path: string) => put(`http://app.test${path}${query}`, "new");
    // Paths that would be another key if the URL were decoded twice, or not at all.
    for (const path of ["/_storage/a/%2e%2e/b", "/_storage/a/%252e%252e/b", "/_storage/a/../b", "/_storage/ab/x"]) {
      expect(await status(serve, at(path))).toBe(403);
    }
    for (const path of ["/_storage/a//x", "/_storage/a/x/", "/_storage//a/x", "/_storage/a/x%00", "/_storagea/x"]) {
      expect(await status(serve, at(path))).toBe(403);
    }
    expect(await stored(files)).toEqual(["ab/x", "b"]);
    // Another spelling of the signed key is the signed key, and nothing more.
    expect(await status(serve, at("/_storage/a%2Fx"))).toBe(200);
    expect(await stored(files)).toEqual(["a/x", "ab/x", "b"]);
    // A parameter given twice counts once, as signed: the limit stays 3.
    for (const extra of ["&max=999", "&expires=9999999999", "&method=GET"]) {
      expect(await status(serve, put(up.url + extra, "123456"))).toBe(413);
      expect(await status(serve, put(up.url.replace("?", `?${extra.slice(1)}&`), "123"))).toBe(403);
    }
    // A key that holds what a URL would decode comes back as it went in.
    const odd = "%2e%2e%2f/%252e/a+b;c";
    const signed = value(await files.signUpload(odd));
    expect(await status(serve, put(signed.url, "odd"))).toBe(200);
    expect(await (await serve(new Request(value(await files.signDownload(odd)).url))).text()).toBe("odd");
    expect(await value(await files.get(odd)).text()).toBe("odd");
  });

  it("refuses every other method and an expiry that is not a plain number", async () => {
    const { files, serve } = setup();
    await files.put("a", "first");
    const up = value(await files.signUpload("a"));
    const down = value(await files.signDownload("a"));
    for (const method of ["HEAD", "POST", "DELETE", "PATCH", "OPTIONS"]) {
      expect(await status(serve, new Request(up.url, { method }))).toBe(403);
      expect(await status(serve, new Request(down.url, { method }))).toBe(403);
    }
    for (const expires of ["-1", "1e99", "0x7fffffff", " 9999999999", "1.5", "", "NaN", "Infinity", "9".repeat(20)]) {
      const url = new URL(down.url);
      url.searchParams.set("expires", expires);
      expect(await status(serve, new Request(url))).toBe(403);
    }
    expect(await value(await files.get("a")).text()).toBe("first");
  });

  it("does not let a value move from one signed field to another", async () => {
    const { files, serve } = setup();
    const sized = new URL(value(await files.signUpload("a", { size: 7 })).url);
    // The same digits as a limit and not a size: another URL, so another signature.
    sized.searchParams.set("max", sized.searchParams.get("size")!);
    sized.searchParams.delete("size");
    expect(await status(serve, put(sized.href, "1"))).toBe(403);
    // A key that ends as the next field would begin.
    const typed = value(await files.signUpload("a", { contentType: "b" }));
    const moved = typed.url.replace("/_storage/a?", `/_storage/${encodeURIComponent('a","b')}?`).replace("&ct=b", "");
    expect(await status(serve, put(moved, "1"))).toBe(403);
    expect(await stored(files)).toEqual([]);
  });

  it("stops reading a slow body once it is over the limit, and takes an empty one", async () => {
    const { files, serve } = setup();
    const up = value(await files.signUpload("a", { maxBytes: 3 }));
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls++;
        await new Promise((done) => setTimeout(done, 1));
        controller.enqueue(new Uint8Array(2));
      },
    });
    expect(await status(serve, put(up.url, endless))).toBe(413);
    expect(pulls).toBeLessThan(5);
    expect(await stored(files)).toEqual([]);
    expect(await status(serve, new Request(up.url, { method: "PUT" }))).toBe(200);
    expect(value(await files.head("a")).size).toBe(0);
  });

  it("serves uploaded HTML so that it cannot run as a page of the app", async () => {
    const { files, serve } = setup();
    const up = value(await files.signUpload("page"));
    expect(await status(serve, put(up.url, "<script>alert(1)</script>", { "content-type": "text/html" }))).toBe(200);
    const res = await serve(new Request(value(await files.signDownload("page")).url));
    expect(res.headers.get("content-type")).toBe("text/html");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // A name cannot break out of its header.
    const named = value(await files.signDownload("page", { downloadName: 'x"; filename="evil.html' }));
    expect((await serve(new Request(named.url))).headers.get("content-disposition")).toBe(
      `attachment; filename="x_; filename=_evil.html"; filename*=UTF-8''x%22%3B%20filename%3D%22evil.html`,
    );
    for (const downloadName of ["a\r\nset-cookie: x=1", "a\nb", "a\0"]) {
      expect((await files.signDownload("page", { downloadName })).ok).toBe(false);
    }
  });

  it("gives a scope no way to the storage around it", async () => {
    const { files } = setup();
    const scope = files.scope("users/alice") as unknown as Record<string | symbol, unknown>;
    expect(Reflect.ownKeys(scope).filter((name) => typeof name === "symbol")).toEqual([]);
    expect(scope[Symbol.for("aerie.storage")]).toBeUndefined();
    expect(Object.values(scope).every((member) => typeof member === "function")).toBe(true);
    // The handler still serves what a scope signed.
    expect(() => storageHandler(files.scope("users/alice"))).not.toThrow();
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
    expect(() => fsStorage(folder(), { baseUrl: BASE, secret: "" })).toThrow("16 characters");
  });

  it("memory refuses a short secret when it is made, not at the first signature", () => {
    expect(() => memoryStorage({ secret: "short" })).toThrow("16 characters");
    expect(() => memoryStorage({ secret: "" })).toThrow("16 characters");
  });

  it("gives each memory storage its own secret", async () => {
    const [one, two] = [memoryStorage(), memoryStorage()];
    const up = value(await one.signUpload("a"));
    const send = () => new Request(up.url, { method: "PUT", body: "x" });
    expect((await storageHandler(two)(send())).status).toBe(403);
    expect((await storageHandler(one)(send())).status).toBe(200);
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

  it.skipIf(process.platform === "win32")("makes files only their owner can read", async () => {
    const root = join(folder(), "made");
    await fsStorage(root).put("a", "x");
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(readdirSync(root).map((file) => statSync(join(root, file)).mode & 0o777)).toEqual([0o600, 0o600]);
  });

  it("stays whole under writes and deletes of one key at once", async () => {
    const root = folder();
    const files = fsStorage(root);
    for (let round = 0; round < 10; round++) {
      const work = Array.from({ length: 12 }, (_, i) =>
        i % 4 === 3 ? files.delete("k") : files.put("k", String(i % 10).repeat(1000 + i)),
      );
      expect((await Promise.all(work)).every((res) => res.ok)).toBe(true);
      const info = await files.head("k");
      // Either no file and nothing on disk, or one whole file from one writer.
      expect(readdirSync(root).length).toBe(info.ok ? 2 : 0);
      if (!info.ok) continue;
      const text = await value(await files.get("k")).text();
      expect([text.length, new Set(text).size]).toEqual([info.value.size, 1]);
    }
  });

  it("keeps a record whole whatever the key, content type and metadata hold", async () => {
    const files = fsStorage(folder());
    const key = 'a","key":"b';
    const opts = { contentType: 'x"}{"key":"c', metadata: { note: '","data":"../../etc/passwd' } };
    await files.put(key, "x", opts);
    expect(value(await files.head(key))).toEqual({ key, size: 1, ...opts });
    expect(value(await files.list()).items).toEqual([{ key, size: 1, contentType: opts.contentType }]);
    for (const other of ["b", "c", "a"]) expect((await files.head(other)).ok).toBe(false);
  });

  it("does not list or serve a file it did not finish", async () => {
    const root = folder();
    const files = fsStorage(root);
    await files.put("a", "x");
    // What a crash between writing and renaming leaves behind.
    writeFileSync(join(root, "11111111-1111-4111-8111-111111111111.tmp"), JSON.stringify({ key: "ghost", size: 1 }));
    writeFileSync(join(root, `${hash("ghost")}.11111111-1111-4111-8111-111111111111.data`), "partial");
    expect(value(await files.list()).items).toEqual([{ key: "a", size: 1 }]);
    expect((await files.get("ghost")).ok).toBe(false);
  });

  it("fails a read whose file was replaced, and never mixes two contents", async () => {
    const files = fsStorage(folder());
    await files.put("k", new Uint8Array(1_000_000).fill(65));
    const reader = value(await files.get("k")).stream().getReader();
    const seen = [(await reader.read()).value!];
    await files.put("k", new Uint8Array(1_000_000).fill(66));
    const rest = (async () => {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) return;
        seen.push(chunk);
      }
    })();
    await expect(rest).rejects.toThrow();
    expect(seen.every((chunk) => chunk.every((byte) => byte === 65))).toBe(true);
    expect((await value(await files.get("k")).bytes()).every((byte) => byte === 66)).toBe(true);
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
