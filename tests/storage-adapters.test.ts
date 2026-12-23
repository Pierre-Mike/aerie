// The contract on memory and disk, their signed URLs end to end through
// `storageHandler`, and what is particular to the disk. Also runs under
// `bun test` (tests/bun/store.spec.ts).

import { afterAll, describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryStorage, storageHandler, type Storage } from "../src/storage/index.ts";
import { fsStorage } from "../src/storage/fs.ts";
import { fsStorage as oldFsStorage, memoryStorage as oldMemoryStorage } from "../src/adapters/fs-storage.ts";
import { pattern, storageContract, value, type Parts } from "./storage-contract.ts";

const temp = mkdtempSync(join(tmpdir(), "aerie-storage-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let folders = 0;
const folder = () => join(temp, String(folders++));

const BASE = "http://app.test/_storage";
const SIGNING = { baseUrl: BASE, secret: "a-test-secret-of-some-length" };

// A part goes to the signed URL, through the handler, as a browser would send it.
const parts: Parts = {
  async sendPart(storage, signed, _to, body) {
    const request = new Request(signed.url, { method: signed.method, headers: signed.headers, body });
    const res = await storageHandler(storage)(request);
    return { status: res.status, tag: res.headers.get("etag") ?? "" };
  },
};

storageContract("memory", (opts) => memoryStorage(opts), parts);
storageContract("disk", (opts) => fsStorage(folder(), { ...SIGNING, ...opts }), parts);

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

  describe("for parts", () => {
    const change = (url: string, edit: (u: URL) => void) => {
      const u = new URL(url);
      edit(u);
      return u.href;
    };
    const set = (name: string, to: string) => (u: URL) => u.searchParams.set(name, to);
    const drop = (name: string) => (u: URL) => u.searchParams.delete(name);
    const started = async (files: Storage, key: string) => value(await files.startUpload(key)).uploadId;

    it("takes a part, answers with its tag, and shows nothing until the finish", async () => {
      const { files, serve } = setup();
      const id = await started(files, "a");
      const signed = value(await files.signPart("a", id, 1));
      expect(new URL(signed.url).searchParams.get("method")).toBe("PUT");
      const res = await serve(put(signed.url, "hello"));
      expect(res.status).toBe(200);
      const tag = res.headers.get("etag")!;
      expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(await stored(files)).toEqual([]);
      expect(await status(serve, new Request(value(await files.signDownload("a")).url))).toBe(404);
      // The same URL again is a retry of the part.
      const again = (await serve(put(signed.url, "HELLO"))).headers.get("etag")!;
      expect(again).not.toBe(tag);
      expect(value(await files.finishUpload("a", id, [{ part: 1, tag: again }])).size).toBe(5);
      expect(await (await serve(new Request(value(await files.signDownload("a")).url))).text()).toBe("HELLO");
    });

    it("refuses a part URL that was changed, or used another way", async () => {
      const { files, serve } = setup();
      const id = await started(files, "a");
      const twin = await started(files, "a");
      const elsewhere = await started(files, "b");
      const signed = value(await files.signPart("a", id, 2));
      for (const edit of [
        set("part", "3"),
        set("part", "2.0"),
        drop("part"),
        set("upload", twin),
        set("upload", elsewhere),
        drop("upload"),
        (u: URL) => (u.pathname = "/_storage/b"),
        set("expires", "9999999999"),
        set("size", "5"),
        set("max", "5"),
        set("method", "GET"),
        set("sig", ""),
        drop("sig"),
      ]) {
        expect(await status(serve, put(change(signed.url, edit), "new"))).toBe(403);
      }
      for (const method of ["GET", "HEAD", "POST", "DELETE", "PATCH"]) {
        expect(await status(serve, new Request(signed.url, { method }))).toBe(403);
      }
      // A URL for a whole file is not one for a part, and the other way round.
      const whole = value(await files.signUpload("a"));
      expect(await status(serve, put(`${whole.url}&upload=${id}&part=2`, "new"))).toBe(403);
      const limited = value(await files.signPart("a", id, 2, { size: 3 }));
      const moved = change(limited.url, (u) => {
        u.searchParams.set("max", u.searchParams.get("size")!);
        u.searchParams.delete("size");
      });
      expect(await status(serve, put(moved, "1"))).toBe(403);
      // None of them stored a part.
      expect((await files.finishUpload("a", id, [{ part: 2, tag: "x" }])).ok).toBe(false);
      expect((await files.finishUpload("a", twin, [{ part: 2, tag: "x" }])).ok).toBe(false);
      expect(await status(serve, put(signed.url, "new"))).toBe(200);
      expect(await stored(files)).toEqual([]);
    });

    it("refuses an expired part URL", async () => {
      const { files, serve, wait } = setup();
      const id = await started(files, "a");
      const signed = value(await files.signPart("a", id, 1, { expiresIn: 60 }));
      wait(59);
      expect(await status(serve, put(signed.url, "x"))).toBe(200);
      wait(1);
      expect(await status(serve, put(signed.url, "x"))).toBe(403);
    });

    it("refuses a part over the limit, declared or streamed, and one of another size", async () => {
      const { files, serve } = setup({ maxBytes: 4 });
      const id = await started(files, "a");
      const signed = value(await files.signPart("a", id, 1));
      expect(await status(serve, put(signed.url, "12345"))).toBe(413);
      expect(await status(serve, put(signed.url, "12345", { "content-length": "5" }))).toBe(413);
      expect(await status(serve, put(signed.url, pattern(1_000_000)))).toBe(413);
      expect((await files.finishUpload("a", id, [{ part: 1, tag: "x" }])).ok).toBe(false);
      expect(await status(serve, put(signed.url, "1234"))).toBe(200);

      const sized = value(await files.signPart("a", id, 1, { size: 3 }));
      expect(await status(serve, put(sized.url, "12"))).toBe(400);
      expect(await status(serve, put(sized.url, "1234"))).toBe(413);
      expect(await status(serve, put(sized.url, "123"))).toBe(200);
    });

    it("keeps one upload within maxBytes, part by part", async () => {
      const { files, serve } = setup({ maxBytes: 10 });
      const id = await started(files, "a");
      const url = async (part: number) => value(await files.signPart("a", id, part)).url;
      // maxBytes allows one part number only, so the storage is opened up to try more.
      expect((await files.signPart("a", id, 2)).ok).toBe(false);
      expect(await status(serve, put(await url(1), "123456"))).toBe(200);
      expect(await status(serve, put(await url(1), "12345678901"))).toBe(413);
      // Sending a part again counts the new bytes and not the old ones.
      const res = await serve(put(await url(1), "1234567890"));
      expect(res.status).toBe(200);
      expect(value(await files.finishUpload("a", id, [{ part: 1, tag: res.headers.get("etag")! }])).size).toBe(10);
    });

    it("turns away the part that would take an upload past maxBytes, and keeps the others", async () => {
      const MIB = 1024 * 1024;
      const { files, serve } = setup({ maxBytes: 5 * MIB + 4 });
      const id = await started(files, "a");
      const send = async (part: number, body: Uint8Array | string) =>
        serve(put(value(await files.signPart("a", id, part)).url, body as string));
      const one = await send(1, new Uint8Array(5 * MIB));
      expect((await send(2, "12345")).status).toBe(413);
      const two = await send(2, "1234");
      expect([one.status, two.status]).toEqual([200, 200]);
      // Part 2 again, larger: refused, and the part it would have replaced still counts.
      expect((await send(2, "12345")).status).toBe(413);
      const parts = [one, two].map((res, i) => ({ part: i + 1, tag: res.headers.get("etag")! }));
      expect(value(await files.finishUpload("a", id, parts)).size).toBe(5 * MIB + 4);
    });

    it("keeps a part whole when it is sent twice at once", async () => {
      const { files, serve } = setup();
      const id = await started(files, "a");
      const { url } = value(await files.signPart("a", id, 1));
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const slow = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode("sl")),
        async pull(controller) {
          await held;
          controller.enqueue(new TextEncoder().encode("ow"));
          controller.close();
        },
      });
      // The slow send has begun when the quick one is done, and ends after it.
      const late = serve(put(url, slow));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const quick = await serve(put(url, "quick"));
      release();
      const last = await late;
      expect([quick.status, last.status]).toEqual([200, 200]);
      const stale = await files.finishUpload("a", id, [{ part: 1, tag: quick.headers.get("etag")! }]);
      expect(!stale.ok && stale.error.kind).toBe("invalid");
      expect(value(await files.finishUpload("a", id, [{ part: 1, tag: last.headers.get("etag")! }])).size).toBe(4);
      expect(await value(await files.get("a")).text()).toBe("slow");
    });

    it("reads a part number one way, whatever its spelling", async () => {
      const { files, serve } = setup();
      const id = await started(files, "a");
      const signed = value(await files.signPart("a", id, 1));
      for (const part of ["1e0", "1.0", "+1", " 1", "0x1", "-1", "0", "10001", "9".repeat(16)]) {
        expect(await status(serve, put(change(signed.url, set("part", part)), "x"))).toBe(403);
      }
      // "01" is the number 1, the part that was signed, and no other.
      const res = await serve(put(change(signed.url, set("part", "01")), "x"));
      expect(res.status).toBe(200);
      expect((await files.finishUpload("a", id, [{ part: 1, tag: res.headers.get("etag")! }])).ok).toBe(true);
    });

    it("does not let a download URL, or a URL of another storage, send a part", async () => {
      const { files, serve } = setup();
      const other = make({ secret: "another-secret-of-some-length" });
      const id = await started(files, "a");
      const theirs = await started(other, "a");
      const down = value(await files.signDownload("a"));
      const asPart = change(down.url, (u) => {
        u.searchParams.set("method", "PUT");
        u.searchParams.set("upload", id);
        u.searchParams.set("part", "1");
      });
      expect(await status(serve, put(asPart, "x"))).toBe(403);
      expect(await status(serve, put(value(await other.signPart("a", id, 1)).url, "x"))).toBe(403);
      // An id from the other storage is no upload here.
      expect(await status(serve, put(value(await files.signPart("a", theirs, 1)).url, "x"))).toBe(404);
      const res = await files.finishUpload("a", theirs, [{ part: 1, tag: "x" }]);
      expect(!res.ok && res.error.kind).toBe("not-found");
      expect(await stored(files)).toEqual([]);
    });

    it("says 404 for a part of an upload that is not there", async () => {
      const { files, serve } = setup();
      const id = await started(files, "a");
      await files.cancelUpload("a", id);
      for (const upload of [id, "nope", "../../etc/passwd", "0".repeat(32)]) {
        const signed = value(await files.signPart("a", upload, 1));
        expect(await status(serve, put(signed.url, "x"))).toBe(404);
      }
      expect(await stored(files)).toEqual([]);
    });

    it("drops an upload nobody finished after 7 days", async () => {
      const { files, serve, wait } = setup();
      const id = await started(files, "a");
      const tag = (await serve(put(value(await files.signPart("a", id, 1)).url, "x"))).headers.get("etag")!;
      wait(7 * 24 * 60 * 60 - 1);
      expect(await status(serve, put(value(await files.signPart("a", id, 2)).url, "y"))).toBe(200);
      wait(1);
      expect(await status(serve, put(value(await files.signPart("a", id, 3)).url, "z"))).toBe(404);
      const res = await files.finishUpload("a", id, [{ part: 1, tag }]);
      expect(!res.ok && res.error.kind).toBe("not-found");
      expect(await stored(files)).toEqual([]);
    });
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

  describe("uploads in parts", () => {
    const signing = (time: () => number) => ({ ...SIGNING, now: time });
    async function sendTo(files: Storage, key: string, id: string, part: number, body: string) {
      const signed = value(await files.signPart(key, id, part));
      const res = await storageHandler(files)(new Request(signed.url, { method: "PUT", body }));
      expect(res.status).toBe(200);
      return { part, tag: res.headers.get("etag")! };
    }

    it.skipIf(process.platform === "win32")("keeps parts in files only their owner can read", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      const id = value(await files.startUpload("a")).uploadId;
      await sendTo(files, "a", id, 1, "x");
      const names = readdirSync(root);
      expect(names.length).toBe(2);
      expect(names.every((file) => file.startsWith(`${id}.`))).toBe(true);
      expect(names.map((file) => statSync(join(root, file)).mode & 0o777)).toEqual([0o600, 0o600]);
    });

    it("leaves one file after a finish and nothing after a cancel", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      const id = value(await files.startUpload("a")).uploadId;
      await sendTo(files, "a", id, 1, "first");
      await sendTo(files, "a", id, 2, "never listed");
      const one = await sendTo(files, "a", id, 1, "again");
      expect(readdirSync(root).length).toBe(3); // the record and one file per part number
      value(await files.finishUpload("a", id, [one]));
      expect(readdirSync(root).every((f) => /^[0-9a-f]{64}(\.json|\.[0-9a-f-]{36}\.data)$/.test(f))).toBe(true);
      expect(readdirSync(root).length).toBe(2);

      const other = value(await files.startUpload("b")).uploadId;
      await sendTo(files, "b", other, 1, "x");
      value(await files.cancelUpload("b", other));
      expect(readdirSync(root).length).toBe(2);
    });

    it("is carried on by a new instance", async () => {
      const root = folder();
      const first = fsStorage(root, SIGNING);
      const id = value(await first.startUpload("a", { contentType: "text/plain", metadata: { m: "1" } })).uploadId;
      const one = await sendTo(first, "a", id, 1, "x");
      const second = fsStorage(root, SIGNING);
      value(await second.finishUpload("a", id, [one]));
      expect(value(await second.head("a"))).toEqual({ key: "a", size: 1, contentType: "text/plain", metadata: { m: "1" } });
    });

    it("removes uploads older than 7 days, and parts with no upload, at the next start", async () => {
      const root = folder();
      let time = Date.UTC(2030, 0, 1);
      const files = fsStorage(root, signing(() => time));
      const old = value(await files.startUpload("a")).uploadId;
      await sendTo(files, "a", old, 1, "x");
      time += 6 * 24 * 60 * 60 * 1000;
      const young = value(await files.startUpload("b")).uploadId;
      await sendTo(files, "b", young, 1, "y");
      writeFileSync(join(root, `${"f".repeat(32)}.1.${"e".repeat(32)}.part`), "orphan");
      await files.put("kept", "z");
      time += 24 * 60 * 60 * 1000;
      const now = value(await files.startUpload("c")).uploadId;
      const left = readdirSync(root).filter((file) => !/^[0-9a-f]{64}\./.test(file));
      const part = left.find((file) => file.startsWith(`${young}.1.`))!;
      expect(left.sort()).toEqual([`${young}.upload.json`, `${now}.upload.json`, part].sort());
      expect(await value(await files.get("kept")).text()).toBe("z");
    });

    it("keeps nothing of a part that is still arriving when the upload is finished", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      const serve = storageHandler(files);
      const id = value(await files.startUpload("a")).uploadId;
      const one = await sendTo(files, "a", id, 1, "x");
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const slow = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode("late")),
        async pull(controller) {
          await held;
          controller.close();
        },
      });
      const signed = value(await files.signPart("a", id, 2));
      const late = serve(new Request(signed.url, { method: "PUT", body: slow, duplex: "half" } as RequestInit));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(readdirSync(root).some((file) => file.endsWith(".part.tmp"))).toBe(true);
      expect(value(await files.finishUpload("a", id, [one])).size).toBe(1);
      release();
      expect((await late).status).toBe(404);
      expect(readdirSync(root).every((f) => /^[0-9a-f]{64}(\.json|\.[0-9a-f-]{36}\.data)$/.test(f))).toBe(true);
      expect(await value(await files.get("a")).text()).toBe("x");
    });

    it("looks through the folder once an hour at most", async () => {
      const root = folder();
      let time = Date.UTC(2030, 0, 1);
      const files = fsStorage(root, signing(() => time));
      const orphan = `${"f".repeat(32)}.1.${"e".repeat(32)}.part`;
      value(await files.startUpload("a"));
      writeFileSync(join(root, orphan), "orphan");
      time += 60 * 60 * 1000 - 1;
      value(await files.startUpload("b"));
      expect(readdirSync(root)).toContain(orphan);
      time += 1;
      value(await files.startUpload("c"));
      expect(readdirSync(root)).not.toContain(orphan);
    });

    it("removes what a write that died left a week ago, and nothing a file needs", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      await files.put("kept", "z");
      const id = value(await files.startUpload("a")).uploadId;
      const name = createHash("sha256").update("kept").digest("hex");
      const uuid = "11111111-1111-4111-8111-111111111111";
      const dead = [`${name}.${uuid}.data`, `${"0".repeat(64)}.${uuid}.data`, `${uuid}.tmp`];
      const young = [`${"1".repeat(64)}.${uuid}.data`, `22222222-1111-4111-8111-111111111111.tmp`];
      const arriving = `${id}.1.${"e".repeat(32)}.part.tmp`;
      for (const file of [...dead, ...young, arriving]) writeFileSync(join(root, file), "half");
      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 1000);
      for (const file of [...dead, arriving, ...readdirSync(root).filter((f) => f.startsWith(name))]) {
        utimesSync(join(root, file), weekAgo, weekAgo);
      }
      // A new instance, so the folder is looked through at its first start.
      value(await fsStorage(root, SIGNING).startUpload("b"));
      const left = readdirSync(root);
      for (const file of dead) expect(left).not.toContain(file);
      for (const file of [...young, arriving]) expect(left).toContain(file);
      expect(await value(await files.get("kept")).text()).toBe("z");
      // The part that never arrived whole goes with its upload.
      value(await files.cancelUpload("a", id));
      expect(readdirSync(root)).not.toContain(arriving);
    });

    it("does not join or list a part that is still arriving", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      const id = value(await files.startUpload("a")).uploadId;
      const tag = "e".repeat(32);
      writeFileSync(join(root, `${id}.1.${tag}.part.tmp`), "half");
      const res = await files.finishUpload("a", id, [{ part: 1, tag }]);
      expect(!res.ok && res.error.kind).toBe("invalid");
      for (const prefix of ["", id, `${id}.`, `${id}.1.${tag}.part`]) {
        expect(value(await files.list({ prefix })).items).toEqual([]);
      }
      for (const key of [id, `${id}.upload.json`, `${id}.1.${tag}.part.tmp`, `${id}.upload`]) {
        expect((await files.get(key)).ok).toBe(false);
      }
    });

    it("keeps the file that was there when a finish is over maxBytes", async () => {
      const root = folder();
      const wide = fsStorage(root, SIGNING);
      const narrow = fsStorage(root, { ...SIGNING, maxBytes: 3 });
      value(await narrow.put("a", "old"));
      const id = value(await wide.startUpload("a")).uploadId;
      const one = await sendTo(wide, "a", id, 1, "four");
      const res = await narrow.finishUpload("a", id, [one]);
      expect(!res.ok && res.error.kind).toBe("too-large");
      expect(await value(await narrow.get("a")).text()).toBe("old");
      expect(readdirSync(root).filter((file) => file.startsWith(id))).toEqual([]);
    });

    it("never takes the parts of an upload that starts while the folder is looked through", async () => {
      const root = folder();
      let time = Date.UTC(2030, 0, 1);
      const files = fsStorage(root, signing(() => time));
      for (let i = 0; i < 200; i++) writeFileSync(join(root, `${String(i).padStart(32, "a")}.1.${"e".repeat(32)}.part`), "");
      for (let round = 0; round < 20; round++) {
        time += 60 * 60 * 1000;
        const looking = files.startUpload(`s${round}`);
        const id = value(await files.startUpload(`r${round}`)).uploadId;
        const one = await sendTo(files, `r${round}`, id, 1, "x");
        value(await looking);
        expect(value(await files.finishUpload(`r${round}`, id, [one])).size).toBe(1);
      }
    });

    it("takes an upload id for a name and never for a path", async () => {
      const root = folder();
      const files = fsStorage(root, SIGNING);
      writeFileSync(`${root}-id.upload.json`, JSON.stringify({ key: "a", metadata: {}, started: Date.now() }));
      for (const id of [`../${folders - 1}-id`, "..", "a/b", "A".repeat(32), "0".repeat(31)]) {
        const res = await files.finishUpload("a", id, [{ part: 1, tag: "x" }]);
        expect(!res.ok && res.error.kind).toBe("not-found");
        expect((await files.cancelUpload("a", id)).ok).toBe(true);
      }
      expect(readFileSync(`${root}-id.upload.json`, "utf8")).toContain('"key":"a"');
      expect(readdirSync(root)).toEqual([]);
    });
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
