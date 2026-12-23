// What every storage adapter must do. Run on memory and disk in
// tests/storage-adapters.test.ts and on R2 in tests/d1/r2.spec.ts.

import { describe, it, expect } from "vitest";
import type {
  FilePage,
  PutOpts,
  SignedUpload,
  Storage,
  StorageErrorKind,
  StorageResult,
  UploadPart,
} from "../src/storage/storage.ts";

/** A new, empty storage that can sign URLs. */
export type MakeStorage = (opts?: { maxBytes?: number }) => Storage | Promise<Storage>;

export type Parts = {
  /**
   * Send one part as a client would and give back the status and the `ETag`
   * response header. `storage` is what `make` gave, and `to` holds the full key.
   */
  sendPart(
    storage: Storage,
    signed: SignedUpload,
    to: { key: string; uploadId: string; part: number },
    body: Uint8Array,
  ): Promise<{ status: number; tag: string }>;
  /**
   * miniflare answers an upload id it never made, or one made for another key,
   * with its internal error where the other adapters say `not-found`. What real
   * R2 answers is not verified, so on miniflare both kinds pass.
   */
  miniflare?: boolean;
};

export function value<T>(res: StorageResult<T>): T {
  if (!res.ok) throw new Error(`${res.error.kind}: ${res.error.message}`);
  return res.value;
}

const kind = (res: StorageResult<unknown>): StorageErrorKind | "ok" => (res.ok ? "ok" : res.error.kind);

const bytes = (text: string) => new TextEncoder().encode(text);

/** A stream of `size` bytes in 64 KiB chunks, byte `i` being `i % 251`. */
export function pattern(size: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= size) return controller.close();
      const chunk = new Uint8Array(Math.min(65536, size - at));
      for (let i = 0; i < chunk.length; i++) chunk[i] = (at + i) % 251;
      at += chunk.length;
      controller.enqueue(chunk);
    },
  });
}

const chunks = (...parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(bytes(part));
      controller.close();
    },
  });

const keysOf = async (s: Storage, prefix = "") => value(await s.list({ prefix, limit: 200 })).items.map((i) => i.key);

export const BAD_KEYS: [string, string][] = [
  ["empty", ""],
  ["parent", "../x"],
  ["parent in the middle", "a/../../x"],
  ["parent at the end", "a/.."],
  ["just dots", ".."],
  ["current folder", "./a"],
  ["current folder in the middle", "a/./b"],
  ["absolute", "/etc/passwd"],
  ["backslash", "a\\b"],
  ["backslash traversal", "..\\x"],
  ["NUL", "a\0b"],
  ["newline", "a\nb"],
  ["delete character", "a\u007fb"],
  ["C1 control", "a\u0085b"],
  ["unpaired surrogate", "a\ud800"],
  ["double slash", "a//b"],
  ["trailing slash", "a/"],
  ["1,025 bytes", "k".repeat(1025)],
  ["1,025 bytes of two-byte characters", "é".repeat(512) + "k"],
];

const MIB = 1024 * 1024;
const filled = (size: number, byte: number) => new Uint8Array(size).fill(byte);

export function storageContract(name: string, make: MakeStorage, { sendPart, miniflare = false }: Parts): void {
  describe(`${name}: uploads in parts`, () => {
    /** Sign part `part` on `view`, whose keys start with `prefix` in `root`, and send it. */
    async function send(
      root: Storage,
      view: Storage,
      prefix: string,
      key: string,
      uploadId: string,
      part: number,
      body: Uint8Array | string,
    ): Promise<UploadPart> {
      const signed = value(await view.signPart(key, uploadId, part));
      const data = typeof body === "string" ? bytes(body) : body;
      const sent = await sendPart(root, signed, { key: prefix + key, uploadId, part }, data);
      expect(sent.status).toBe(200);
      return { part, tag: sent.tag };
    }
    const start = async (s: Storage, key: string, opts?: PutOpts) => value(await s.startUpload(key, opts)).uploadId;
    /** No such upload. */
    const gone = (res: StorageResult<unknown>, strict = !miniflare) =>
      expect(strict ? ["not-found"] : ["not-found", "backend"]).toContain(kind(res));

    it("joins three parts sent out of order and at once, and refuses uneven ones", async () => {
      const root = await make();
      const alice = root.scope("users/alice");
      const metadata = { owner: "alice" };
      const id = await start(alice, "big", { contentType: "video/mp4", metadata });
      const sizes: Record<number, number> = { 1: 5 * MIB, 2: 5 * MIB, 3: 17, 4: 5 * MIB + 1, 5: 3 };
      const sent = await Promise.all(
        [3, 5, 1, 4, 2].map((part) => send(root, alice, "users/alice/", "big", id, part, filled(sizes[part]!, part))),
      );
      const pick = (...numbers: number[]) => numbers.map((n) => sent.find((p) => p.part === n)!);

      // Nothing to see before the finish, and the parts are never files.
      expect(kind(await alice.head("big"))).toBe("not-found");
      expect(kind(await alice.get("big"))).toBe("not-found");
      expect(await keysOf(root)).toEqual([]);

      // Parts 1 and 4 differ in size, and neither is the last.
      const uneven = await alice.finishUpload("big", id, pick(1, 4, 5));
      expect(kind(uneven)).toBe("invalid");
      expect(kind(await alice.head("big"))).toBe("not-found");

      // The list may come in any order; parts left out are dropped.
      const done = value(await alice.finishUpload("big", id, pick(3, 1, 2)));
      expect(done).toEqual({ key: "big", size: 10 * MIB + 17, contentType: "video/mp4" });
      expect(value(await alice.head("big"))).toEqual({ ...done, metadata });
      const content = await value(await alice.get("big")).bytes();
      expect(content.length).toBe(10 * MIB + 17);
      const at = [0, 5 * MIB - 1, 5 * MIB, 10 * MIB - 1, 10 * MIB, 10 * MIB + 16].map((i) => content[i]);
      expect(at).toEqual([1, 1, 2, 2, 3, 3]);
      expect(value(await root.list()).items).toEqual([
        { key: "users/alice/big", size: 10 * MIB + 17, contentType: "video/mp4" },
      ]);
    }, 60_000);

    it("keeps the last send of a part, and replaces the file that was there", async () => {
      const s = await make();
      await s.put("a", "old", { contentType: "text/plain", metadata: { v: "1" } });
      const id = await start(s, "a");
      const first = await send(s, s, "", "a", id, 1, "first");
      const second = await send(s, s, "", "a", id, 1, "second");
      expect(first.tag).not.toBe(second.tag);
      expect(kind(await s.finishUpload("a", id, [first]))).toBe("invalid");
      expect(await value(await s.get("a")).text()).toBe("old");
      expect(value(await s.finishUpload("a", id, [second]))).toEqual({ key: "a", size: 6 });
      expect(await value(await s.get("a")).text()).toBe("second");
      expect(value(await s.head("a"))).toEqual({ key: "a", size: 6, metadata: {} });
    });

    it("takes a tag as the ETag header gives it, with or without its quotes", async () => {
      const s = await make();
      for (const strip of [true, false]) {
        const id = await start(s, "a");
        const { tag } = await send(s, s, "", "a", id, 1, "x");
        expect(tag).toMatch(/^".+"$/);
        expect(kind(await s.finishUpload("a", id, [{ part: 1, tag: strip ? tag.slice(1, -1) : tag }]))).toBe("ok");
      }
    });

    it("refuses a list of parts that does not match what was sent", async () => {
      const s = await make();
      const id = await start(s, "a");
      const one = await send(s, s, "", "a", id, 1, "x");
      const lists: unknown[] = [
        [],
        "nope",
        undefined,
        [one, { part: 2, tag: one.tag }], // never sent
        [{ part: 1, tag: "another" }],
        [one, one],
        [{ part: 0, tag: one.tag }],
        [{ part: 10_001, tag: one.tag }],
        [{ part: 1.5, tag: one.tag }],
        [{ part: "1", tag: one.tag }],
        [{ part: 1, tag: "" }],
        [{ part: 1, tag: "a b" }],
        [{ part: 1, tag: 5 }],
        [{ part: 1 }],
        [null],
        Array.from({ length: 10_001 }, () => one),
      ];
      for (const parts of lists) {
        expect(kind(await s.finishUpload("a", id, parts as UploadPart[]))).toBe("invalid");
      }
      for (const part of [0, 10_001, 1.5, -1, NaN, "1" as unknown as number]) {
        expect(kind(await s.signPart("a", id, part))).toBe("invalid");
      }
      expect(await keysOf(s)).toEqual([]);
      // A refused finish leaves the upload as it was.
      expect(kind(await s.finishUpload("a", id, [one]))).toBe("ok");
    });

    it("refuses a part before the last that is under 5 MiB", async () => {
      const s = await make();
      const id = await start(s, "a");
      const parts = [await send(s, s, "", "a", id, 1, "small"), await send(s, s, "", "a", id, 2, "last")];
      const res = await s.finishUpload("a", id, parts);
      expect(kind(res)).toBe("invalid");
      expect(!res.ok && res.error.message).toContain("5 MiB");
      expect(await keysOf(s)).toEqual([]);
      expect(kind(await s.cancelUpload("a", id))).toBe("ok");
    });

    it("refuses a total over maxBytes, and keeps the file that was there", async () => {
      const max = 5 * MIB + 10;
      const s = await make({ maxBytes: max });
      expect(kind(await s.signPart("a", "any", 1, { size: max + 1 }))).toBe("too-large");
      value(await s.put("a", "old", { contentType: "text/plain" }));
      const id = await start(s, "a");
      const first = await send(s, s, "", "a", id, 1, filled(5 * MIB, 1));
      // The part that takes the upload over the limit is turned away as it
      // arrives where aerie serves the URL. R2 takes it, and the finish refuses.
      const signed = value(await s.signPart("a", id, 2));
      const second = await sendPart(s, signed, { key: "a", uploadId: id, part: 2 }, filled(11, 2));
      expect(second.status).toBe(miniflare ? 200 : 413);
      if (miniflare) {
        expect(kind(await s.finishUpload("a", id, [first, { part: 2, tag: second.tag }]))).toBe("too-large");
        gone(await s.finishUpload("a", id, [first]), true); // the upload is over
      } else {
        // The upload holds what it held, and a part that fits is still taken.
        const fits = await send(s, s, "", "a", id, 2, filled(10, 2));
        expect(kind(await s.cancelUpload("a", id))).toBe("ok");
        gone(await s.finishUpload("a", id, [first, fits]), true);
      }
      expect(await value(await s.get("a")).text()).toBe("old");
      expect(value(await s.list()).items).toEqual([{ key: "a", size: 3, contentType: "text/plain" }]);
    }, 30_000);

    it("finishes once, and cancels as often as asked", async () => {
      const s = await make();
      const id = await start(s, "a");
      const parts = [await send(s, s, "", "a", id, 1, "x")];
      expect(kind(await s.finishUpload("a", id, parts))).toBe("ok");
      gone(await s.finishUpload("a", id, parts), true);
      expect(kind(await s.cancelUpload("a", id))).toBe("ok");
      expect(await value(await s.get("a")).text()).toBe("x");

      const other = await start(s, "b");
      const sent = [await send(s, s, "", "b", other, 1, "x")];
      expect(await s.cancelUpload("b", other)).toEqual({ ok: true, value: undefined });
      expect(kind(await s.cancelUpload("b", other))).toBe("ok");
      gone(await s.finishUpload("b", other, sent), true);
      // A part for an upload that is over finds nothing to join.
      const signed = value(await s.signPart("b", other, 1));
      expect((await sendPart(s, signed, { key: "b", uploadId: other, part: 1 }, bytes("x"))).status).toBe(404);
      expect(await keysOf(s)).toEqual(["a"]);
    });

    it("knows no upload it did not start", async () => {
      const s = await make();
      const parts = [{ part: 1, tag: "x" }];
      gone(await s.finishUpload("a", "nope", parts));
      if (!miniflare) expect(kind(await s.cancelUpload("a", "nope"))).toBe("ok");
      // An id of no possible shape never reaches the backend.
      for (const id of ["", "a b", "é", "a\nb", "x".repeat(1025), 5 as unknown as string]) {
        gone(await s.finishUpload("a", id, parts), true);
        gone(await s.signPart("a", id, 1), true);
        expect(kind(await s.cancelUpload("a", id))).toBe("ok");
      }
      expect(await keysOf(s)).toEqual([]);
    });

    it("keeps an upload to the key and the scope that started it", async () => {
      const root = await make();
      const alice = root.scope("users/alice");
      const bob = root.scope("users/bob");
      const id = await start(alice, "a");
      const parts = [await send(root, alice, "users/alice/", "a", id, 1, "alice")];

      for (const res of [
        await bob.finishUpload("a", id, parts),
        await alice.finishUpload("b", id, parts),
        await root.finishUpload("users/bob/a", id, parts),
        await root.finishUpload("a", id, parts),
      ]) {
        gone(res);
      }
      // Signing does not look the upload up, so the part itself is turned away.
      const signed = value(await bob.signPart("a", id, 1));
      const sent = await sendPart(root, signed, { key: "users/bob/a", uploadId: id, part: 1 }, bytes("bob"));
      expect(sent.status).toBe(404);
      // Cancelling from elsewhere cancels nothing.
      await bob.cancelUpload("a", id);
      await root.cancelUpload("a", id);

      expect(value(await alice.finishUpload("a", id, parts))).toEqual({ key: "a", size: 5 });
      expect(await value(await alice.get("a")).text()).toBe("alice");
      expect(await keysOf(root)).toEqual(["users/alice/a"]);
    });

    it("signs a part for the key in its scope, and checks what it is asked", async () => {
      const open = (await make()).scope("users/alice");
      const before = Math.floor(Date.now() / 1000) * 1000;
      const signed = value(await open.signPart("a b.bin", "an-upload-id", 10_000));
      expect([signed.method, signed.headers]).toEqual(["PUT", {}]);
      expect(new URL(signed.url).pathname).toContain("/users/alice/a%20b.bin");
      const lasts = Date.parse(signed.expiresAt) - before;
      expect(lasts >= 900_000 && lasts < 930_000).toBe(true);
      const s = (await make({ maxBytes: 100 })).scope("users/alice");
      for (const expiresIn of [0, -1, 1.5, 604_801]) {
        expect(kind(await s.signPart("a", "an-upload-id", 1, { expiresIn }))).toBe("invalid");
      }
      for (const size of [-1, 1.5, NaN]) expect(kind(await s.signPart("a", "an-upload-id", 1, { size }))).toBe("invalid");
      expect(kind(await s.signPart("a", "an-upload-id", 1, { size: 100 }))).toBe("ok");
      expect(kind(await s.signPart("a", "an-upload-id", 1, { size: 101 }))).toBe("too-large");
      // 100 bytes fit in one part, so there is no second one to sign.
      expect(kind(await s.signPart("a", "an-upload-id", 2))).toBe("too-large");
      const two = await make({ maxBytes: 5 * MIB });
      expect(kind(await two.signPart("a", "an-upload-id", 2))).toBe("ok");
      expect(kind(await two.signPart("a", "an-upload-id", 3))).toBe("too-large");
    });

    it("checks the content type and metadata of an upload as put does", async () => {
      const s = await make();
      for (const opts of [{ contentType: "a\r\nx: y" }, { metadata: { Owner: "x" } }, { metadata: { a: "x".repeat(2048) } }]) {
        expect(kind(await s.startUpload("a", opts))).toBe("invalid");
      }
    });
  });

  describe(`${name}: the storage contract`, () => {
    it("reads back every kind of body", async () => {
      const s = await make();
      const view = bytes("xxviewxx").subarray(2, 6);
      const bodies = {
        bytes: bytes("bytes"),
        view,
        buffer: bytes("buffer").slice().buffer as ArrayBuffer,
        string: "héllo 😀",
        blob: new Blob(["bl", "ob"]),
        stream: chunks("str", "eam"),
        "empty-string": "",
        "empty-stream": chunks(),
      };
      const wanted: Record<string, string> = {
        bytes: "bytes",
        view: "view",
        buffer: "buffer",
        string: "héllo 😀",
        blob: "blob",
        stream: "stream",
        "empty-string": "",
        "empty-stream": "",
      };
      for (const [key, body] of Object.entries(bodies)) {
        const size = bytes(wanted[key]!).length;
        expect(value(await s.put(key, body))).toEqual({ key, size });
        const file = value(await s.get(key));
        expect([file.key, file.size, await file.text()]).toEqual([key, size, wanted[key]]);
      }
    });

    it("reads content type and metadata back from get, head and list", async () => {
      const s = await make();
      const metadata = { owner: "alice", note: "héllo" };
      expect(value(await s.put("a", "x", { contentType: "text/plain", metadata }))).toEqual({
        key: "a",
        size: 1,
        contentType: "text/plain",
      });
      expect(value(await s.head("a"))).toEqual({ key: "a", size: 1, contentType: "text/plain", metadata });
      const file = value(await s.get("a"));
      expect([file.contentType, file.metadata]).toEqual(["text/plain", metadata]);
      expect(value(await s.list()).items).toEqual([{ key: "a", size: 1, contentType: "text/plain" }]);

      await s.put("blob", new Blob(["x"], { type: "image/png" }));
      expect(value(await s.head("blob")).contentType).toBe("image/png");
      await s.put("bare", "x");
      expect(value(await s.head("bare"))).toEqual({ key: "bare", size: 1, metadata: {} });
    });

    it("refuses a content type or metadata it cannot keep", async () => {
      const s = await make();
      const refused: PutOpts[] = [
        { contentType: "" },
        { contentType: "a\r\nx: y" },
        // A header could not carry these back, so no adapter takes them.
        { contentType: " " },
        { contentType: "текст/plain" },
        { contentType: "text/plain\u2028" },
        { metadata: { a: "b\n" } },
        { metadata: { "": "b" } },
        // Names are lower-case ASCII, so backends that fold or encode names cannot differ.
        { metadata: { Owner: "x" } },
        { metadata: { "é": "x" } },
        { metadata: { "a b": "x" } },
        { metadata: { "a:b": "x" } },
        { metadata: { a: 1 as unknown as string } },
        { metadata: { a: "x".repeat(2048) } },
      ];
      for (const opts of refused) {
        expect(kind(await s.put("a", "x", opts))).toBe("invalid");
      }
      expect(kind(await s.put("a", 5 as unknown as string))).toBe("invalid");
      expect(kind(await s.head("a"))).toBe("not-found");
    });

    it("says not-found for a missing file, and deletes it quietly", async () => {
      const s = await make();
      expect(kind(await s.get("nope"))).toBe("not-found");
      expect(kind(await s.head("nope"))).toBe("not-found");
      expect(await s.delete("nope")).toEqual({ ok: true, value: undefined });
      await s.put("a", "x");
      expect(kind(await s.delete("a"))).toBe("ok");
      expect(kind(await s.delete("a"))).toBe("ok");
      expect(kind(await s.get("a"))).toBe("not-found");
      expect(await keysOf(s)).toEqual([]);
    });

    it("replaces content, content type and metadata on overwrite", async () => {
      const s = await make();
      await s.put("a", "first, and longer", { contentType: "text/plain", metadata: { v: "1" } });
      await s.put("a", "second");
      expect(value(await s.head("a"))).toEqual({ key: "a", size: 6, metadata: {} });
      expect(await value(await s.get("a")).text()).toBe("second");
      expect(await keysOf(s)).toEqual(["a"]);
    });

    it("keeps its own copy, and lets the content be read once", async () => {
      const s = await make();
      const body = bytes("abc");
      await s.put("a", body);
      body[0] = 0;
      const file = value(await s.get("a"));
      expect(await file.bytes()).toEqual(bytes("abc"));
      await expect(file.text()).rejects.toThrow("already read");
    });

    it("treats 'a', 'a/b' and 'A' as three files", async () => {
      const s = await make();
      for (const key of ["a", "a/b", "A"]) expect(kind(await s.put(key, key))).toBe("ok");
      for (const key of ["a", "a/b", "A"]) expect(await value(await s.get(key)).text()).toBe(key);
      expect(await keysOf(s)).toEqual(["A", "a", "a/b"]);
    });

    it("lists by the UTF-8 bytes of the key, under a prefix", async () => {
      const s = await make();
      const sorted = ["Z", "a", "a.txt", "a/1", "a/2", "ab", "b", "é", "\uff61", "😀"];
      for (const key of [...sorted].reverse()) await s.put(key, "x");
      expect(await keysOf(s)).toEqual(sorted);
      expect(await keysOf(s, "a")).toEqual(["a", "a.txt", "a/1", "a/2", "ab"]);
      expect(await keysOf(s, "a/")).toEqual(["a/1", "a/2"]);
      expect(await keysOf(s, "zzz")).toEqual([]);
      expect(await keysOf(s, ".")).toEqual([]);
      // Pages cut between the two, so the cursor carries the same order.
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: FilePage = value(await s.list({ cursor, limit: 1 }));
        seen.push(...page.items.map((i) => i.key));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(seen).toEqual(sorted);
    });

    it("pages through 500 files with no gap and no repeat", async () => {
      const s = await make();
      const keys = Array.from({ length: 500 }, (_, i) => `k/${String(i).padStart(3, "0")}`);
      for (let i = 0; i < keys.length; i += 25) {
        await Promise.all(keys.slice(i, i + 25).map((key) => s.put(key, "x", { contentType: "text/plain" })));
      }
      const seen: string[] = [];
      const sizes: number[] = [];
      let cursor: string | null = null;
      do {
        const page: FilePage = value(await s.list({ cursor }));
        sizes.push(page.items.length);
        expect(page.items.every((i) => i.contentType === "text/plain")).toBe(true);
        seen.push(...page.items.map((i) => i.key));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(sizes).toEqual(Array(10).fill(50));
      expect(seen).toEqual(keys);
      expect(value(await s.list({ limit: 200 })).items.length).toBe(200);
    }, 60_000);

    it("takes a limit from 1 to 200 and only its own cursors", async () => {
      const s = await make();
      await s.put("a", "x");
      expect(value(await s.list({ limit: 1 })).nextCursor).toBeNull();
      for (const limit of [0, 201, 1.5, -1, NaN, "5" as unknown as number]) {
        expect(kind(await s.list({ limit }))).toBe("invalid");
      }
      for (const cursor of ["***", "", "Ly4u", "_w"]) expect(kind(await s.list({ cursor }))).toBe("invalid");
    });

    it("streams several megabytes in and out", async () => {
      const s = await make();
      const size = 5 * 1024 * 1024 + 17;
      expect(value(await s.put("big", pattern(size))).size).toBe(size);
      const reader = value(await s.get("big")).stream().getReader();
      let at = 0;
      let wrong = 0;
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        for (const byte of chunk) if (byte !== at++ % 251) wrong++;
      }
      expect([at, wrong]).toEqual([size, 0]);
    }, 30_000);

    it("refuses bodies over maxBytes, and keeps the file that was there", async () => {
      const s = await make({ maxBytes: 4 });
      expect(kind(await s.put("a", "1234"))).toBe("ok");
      expect(kind(await s.put("b", chunks("12", "34")))).toBe("ok");
      for (const body of ["12345", bytes("12345"), new Blob(["12345"]), chunks("123", "45")]) {
        expect(kind(await s.put("a", body))).toBe("too-large");
      }
      expect(await value(await s.get("a")).text()).toBe("1234");
      expect(await keysOf(s)).toEqual(["a", "b"]);
    });

    it("stops reading an endless stream at maxBytes", async () => {
      const s = await make({ maxBytes: 100_000 });
      let pulled = 0;
      let cancelled = false;
      const endless = new ReadableStream<Uint8Array>({
        pull: (c) => {
          pulled++;
          c.enqueue(new Uint8Array(10_000));
        },
        cancel: () => {
          cancelled = true;
        },
      });
      expect(kind(await s.put("a", endless))).toBe("too-large");
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(20);
      expect(kind(await s.head("a"))).toBe("not-found");
    });

    it("turns a failing body stream into a backend error and stores nothing", async () => {
      const s = await make();
      const broken = new ReadableStream<Uint8Array>({
        pull: (c) => c.error(new Error("client went away")),
      });
      expect(kind(await s.put("a", broken))).toBe("backend");
      expect(await keysOf(s)).toEqual([]);
    });

    it.each(BAD_KEYS)("refuses the key: %s", async (_name, key) => {
      const s = await make();
      for (const res of [
        await s.put(key, "x"),
        await s.get(key),
        await s.head(key),
        await s.delete(key),
        await s.signUpload(key),
        await s.signDownload(key),
        await s.startUpload(key),
        await s.signPart(key, "an-upload-id", 1),
        await s.finishUpload(key, "an-upload-id", [{ part: 1, tag: "x" }]),
        await s.cancelUpload(key, "an-upload-id"),
      ]) {
        expect(kind(res)).toBe("invalid-key");
      }
      expect(() => s.scope(key)).toThrow("invalid scope");
      expect(await keysOf(s)).toEqual([]);
    });

    it("takes ordinary characters as they are, and decodes nothing", async () => {
      const s = await make();
      // The last three look like "..", "../" and "a/b" and are none of them.
      const keys = ["%2e%2e", "%2e%2e/x", "%252e", "..a", "a..", "...", ".env", "a b?c#d&e=f+g;h", "k".repeat(1024)];
      keys.push("\u2025", "\uff0e\uff0e/x", "a\uff0fb");
      for (const key of keys) {
        expect(kind(await s.put(key, key))).toBe("ok");
        expect(await value(await s.get(key)).text()).toBe(key);
      }
      expect((await keysOf(s)).sort()).toEqual([...keys].sort());
    });

    it("keeps two Unicode forms of one name as two files", async () => {
      const s = await make();
      const [composed, decomposed] = ["caf\u00e9", "cafe\u0301"];
      await s.put(composed, "one");
      expect(kind(await s.head(decomposed))).toBe("not-found");
      await s.put(decomposed, "two");
      expect(await value(await s.get(composed)).text()).toBe("one");
      expect(await value(await s.get(decomposed)).text()).toBe("two");
      expect(await keysOf(s)).toEqual([decomposed, composed]);
      expect(await keysOf(s.scope(composed))).toEqual([]);
    });

    it("checks list prefixes by the same rules", async () => {
      const s = await make();
      for (const prefix of ["../", "a/../", "./", "/a", "a\\", "a//", "a\0", "k".repeat(1025)]) {
        expect(kind(await s.list({ prefix }))).toBe("invalid-key");
      }
    });

    it("keeps a scope inside its prefix", async () => {
      const s = await make();
      await s.put("users/alice/a", "alice");
      await s.put("users/alice2/b", "alice2");
      await s.put("users/bob/c", "bob");
      await s.put("users/alice", "not inside");
      const alice = s.scope("users/alice");

      expect(await keysOf(alice)).toEqual(["a"]);
      expect(value(await alice.head("a")).key).toBe("a");
      expect(value(await alice.get("a")).key).toBe("a");
      expect(value(await alice.put("new", "x")).key).toBe("new");
      expect(await value(await s.get("users/alice/new")).text()).toBe("x");

      for (const key of ["../bob/c", "..", "/users/bob/c", "a/../../bob/c", "..\\bob\\c"]) {
        for (const res of [await alice.get(key), await alice.put(key, "mine"), await alice.delete(key)]) {
          expect(kind(res)).toBe("invalid-key");
        }
      }
      // A full key is just a relative one in here.
      expect(kind(await alice.get("users/bob/c"))).toBe("not-found");
      await alice.delete("users/bob/c");
      expect(await value(await s.get("users/bob/c")).text()).toBe("bob");
      expect(kind(await alice.list({ prefix: "../" }))).toBe("invalid-key");
      expect(value(await alice.list({ prefix: "users" })).items).toEqual([]);
      // The end of a prefix is not a segment, so ".." there is two characters, not the parent.
      for (const prefix of ["..", ".", "a/..", "\u2025"]) {
        expect(value(await alice.list({ prefix })).items).toEqual([]);
      }
      // A cursor from the whole storage moves within the scope and shows nothing outside it.
      const outside = value(await s.list({ limit: 1 })).nextCursor;
      expect(value(await alice.list({ cursor: outside })).items.every((i) => ["a", "new"].includes(i.key))).toBe(true);
      // The length limit counts the prefix.
      expect(kind(await alice.put("k".repeat(1024), "x"))).toBe("invalid-key");
    });

    it("nests scopes", async () => {
      const s = await make();
      const docs = s.scope("users/alice").scope("docs");
      await docs.put("a", "x");
      await s.put("users/alice/other", "y");
      expect(await keysOf(docs)).toEqual(["a"]);
      expect(await keysOf(s)).toEqual(["users/alice/docs/a", "users/alice/other"]);
      expect(kind(await docs.get("../other"))).toBe("invalid-key");
      for (const prefix of ["..", "../bob", "/x", "x/", ""]) expect(() => docs.scope(prefix)).toThrow("invalid scope");
    });

    it("signs upload and download URLs for the key in its scope", async () => {
      const s = (await make()).scope("users/alice");
      const before = Math.floor(Date.now() / 1000) * 1000;
      const up = value(await s.signUpload("a b.txt", { contentType: "text/plain" }));
      expect(up.method).toBe("PUT");
      expect(up.headers).toEqual({ "content-type": "text/plain" });
      expect(new URL(up.url).pathname).toContain("/users/alice/a%20b.txt");
      const lasts = Date.parse(up.expiresAt) - before;
      expect(lasts >= 900_000 && lasts < 930_000).toBe(true);
      expect(value(await s.signUpload("a")).headers).toEqual({});

      const down = value(await s.signDownload("a", { expiresIn: 604_800 }));
      expect(new URL(down.url).pathname).toContain("/users/alice/a");
    });

    it("checks what it is asked to sign", async () => {
      const s = await make({ maxBytes: 100 });
      for (const expiresIn of [0, -1, 1.5, 604_801]) {
        expect(kind(await s.signUpload("a", { expiresIn }))).toBe("invalid");
        expect(kind(await s.signDownload("a", { expiresIn }))).toBe("invalid");
      }
      expect(kind(await s.signUpload("a", { contentType: "a\nb" }))).toBe("invalid");
      expect(kind(await s.signUpload("a", { contentType: "текст/plain" }))).toBe("invalid");
      expect(kind(await s.signUpload("a", { size: -1 }))).toBe("invalid");
      expect(kind(await s.signUpload("a", { maxBytes: 1.5 }))).toBe("invalid");
      expect(kind(await s.signDownload("a", { downloadName: "a\nb" }))).toBe("invalid");
      expect(kind(await s.signUpload("a", { size: 101 }))).toBe("too-large");
      expect(kind(await s.signUpload("a", { size: 11, maxBytes: 10 }))).toBe("too-large");
      // Asking for more than the storage takes does not raise its limit.
      expect(kind(await s.signUpload("a", { size: 101, maxBytes: 1000 }))).toBe("too-large");
      expect(kind(await s.signUpload("a", { size: 100 }))).toBe("ok");
    });
  });
}
