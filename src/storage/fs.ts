// Files on disk, under one folder, on Node and Bun.
//
// A key never becomes a path: each file is named by the SHA-256 of its key, so
// no key can leave the folder, "a" and "a/b" can both be files, and keys that
// differ only in case stay apart on any disk. `<hash>.json` holds the key,
// content type and metadata, and names the data file next to it. Both are
// written to a new file first and renamed into place. Symlinks in the folder are
// not followed. Files are made for their owner only (0600, and 0700 for a folder
// this makes), since they hold what users uploaded.
//
// An upload in parts is `<id>.upload.json` plus one `<id>.<part>.<tag>.part` per
// part, in the same folder and never listed. A part arrives as `.part.tmp` and
// is renamed when it is whole. `finishUpload` writes the parts into one file the
// way `put` does, so the file appears whole or not at all.
//
// `list` reads every record, so this adapter is for development and small
// installs.

// Node and Bun only. Needs @types/node installed (@types/bun brings it).
/// <reference types="node" />
import { createHash } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { lstat, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { localSigner, type LocalSigningOpts } from "./signed.ts";
import {
  compareKeys,
  createStorage,
  joinable,
  newId,
  streamOf,
  UPLOAD_LIFETIME_MS,
  type FileInfo,
  type Storage,
  type StorageOpts,
  type StoredMeta,
} from "./storage.ts";

export { storageHandler } from "./signed.ts";

export type FsStorageOpts = StorageOpts & LocalSigningOpts;

type FileRecord = FileInfo & { data: string };
type UploadRecord = StoredMeta & { key: string; started: number };

// An upload id is only ever one this adapter made, so it is safe in a file name.
const UPLOAD_ID = /^[0-9a-f]{32}$/;
const UPLOAD_RECORD = /^([0-9a-f]{32})\.upload\.json$/;
const PART_FILE = /^([0-9a-f]{32})\.(\d{1,5})\.([0-9a-f]{32})\.part(\.tmp)?$/;
const DATA_FILE = /^([0-9a-f]{64})\.[0-9a-f-]{36}\.data$/;
/** The folder is cleaned when an upload starts, but no more often than this. */
const SWEEP_EVERY_MS = 60 * 60 * 1000;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0; // not there on Windows
const CHUNK = 256 * 1024;

const missing = (error: unknown) => (error as { code?: string }).code === "ENOENT";
const remove = (path: string) =>
  unlink(path).catch((error) => {
    if (!missing(error)) throw error;
  });

/** Signed URLs need `baseUrl` and `secret`, and `storageHandler` mounted at `baseUrl`. */
export function fsStorage(rootDir: string, opts: FsStorageOpts = {}): Storage {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const nameOf = (key: string) => createHash("sha256").update(key).digest("hex");
  const openRead = (file: string) => open(join(rootDir, file), constants.O_RDONLY | NOFOLLOW);

  async function readRecord(name: string): Promise<FileRecord | null> {
    let handle: FileHandle;
    try {
      handle = await openRead(`${name}.json`);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    try {
      const record = JSON.parse(await handle.readFile("utf8")) as FileRecord;
      // The record names a file: only one of its own, in this folder.
      if (!new RegExp(`^${name}\\.[0-9a-f-]{36}\\.data$`).test(record.data)) {
        throw new Error("damaged storage record");
      }
      return record;
    } finally {
      await handle.close();
    }
  }

  /** Write a new file through `fill`, or leave nothing behind. */
  async function create(path: string, fill: (handle: FileHandle) => Promise<void>): Promise<void> {
    const handle = await open(path, "wx", 0o600);
    try {
      await fill(handle);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      await remove(path);
      throw error;
    }
  }

  async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
    for (let at = 0; at < chunk.byteLength; ) {
      at += (await handle.write(chunk, at, chunk.byteLength - at)).bytesWritten;
    }
  }

  /** Changes to one key take turns, so none leaves the other's data file behind. */
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
    const next = (turns.get(name) ?? Promise.resolve()).then(work);
    const settled = next.then(
      () => {},
      () => {},
    );
    turns.set(name, settled);
    void settled.then(() => {
      if (turns.get(name) === settled) turns.delete(name);
    });
    return next;
  }

  /**
   * The data file, or several files one after the other, opened for one chunk
   * at a time, so a stream nobody finishes holds no file open. A file replaced
   * or deleted while it is read fails.
   */
  function dataStream(...files: string[]): ReadableStream<Uint8Array> {
    let index = 0;
    let at = 0;
    return new ReadableStream({
      async pull(controller) {
        for (;;) {
          const file = files[index];
          if (file === undefined) return controller.close();
          const handle = await openRead(file);
          try {
            const chunk = new Uint8Array(CHUNK);
            const { bytesRead } = await handle.read(chunk, 0, CHUNK, at);
            at += bytesRead;
            if (bytesRead > 0) return controller.enqueue(chunk.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
          index++;
          at = 0;
        }
      },
    });
  }

  const info = ({ data, ...rest }: FileRecord): FileInfo => rest;

  const now = opts.now ?? Date.now;
  const old = (record: UploadRecord) => now() - record.started >= UPLOAD_LIFETIME_MS;

  /** The record of an upload started for `key`, or null. One past its 7 days counts only with `evenOld`. */
  async function readUpload(key: string, id: string, evenOld = false): Promise<UploadRecord | null> {
    if (!UPLOAD_ID.test(id)) return null;
    let handle: FileHandle;
    try {
      handle = await openRead(`${id}.upload.json`);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    try {
      const record = JSON.parse(await handle.readFile("utf8")) as UploadRecord;
      return record.key === key && (evenOld || !old(record)) ? record : null;
    } finally {
      await handle.close();
    }
  }

  /** The parts one upload holds. With `arriving`, also those still being written. */
  async function partFiles(id: string, arriving = false) {
    const found: { file: string; part: number; tag: string }[] = [];
    for (const file of await readdir(rootDir)) {
      const match = PART_FILE.exec(file);
      if (match && match[1] === id && (arriving || !match[4])) {
        found.push({ file, part: Number(match[2]), tag: match[3]! });
      }
    }
    return found;
  }

  async function removeUpload(id: string): Promise<void> {
    await remove(join(rootDir, `${id}.upload.json`)); // first, so no part is taken from here on
    for (const { file } of await partFiles(id, true)) await remove(join(rootDir, file));
  }

  const exists = (file: string) =>
    lstat(join(rootDir, file)).then(
      () => true,
      (error) => {
        if (missing(error)) return false;
        throw error;
      },
    );

  let swept = -Infinity;
  /**
   * Remove uploads nobody finished in 7 days, parts whose upload is gone, and
   * what a write that died left 7 days ago or more. Works from one listing of
   * the folder, so nothing that arrives meanwhile is touched.
   */
  async function sweep(): Promise<void> {
    if (now() - swept < SWEEP_EVERY_MS) return;
    swept = now();
    const files = await readdir(rootDir);
    const listed = new Set<string>();
    for (const file of files) {
      const id = UPLOAD_RECORD.exec(file)?.[1];
      if (id === undefined) continue;
      listed.add(id);
      const record = await inTurn(id, async () => {
        const handle = await openRead(file);
        try {
          return JSON.parse(await handle.readFile("utf8")) as UploadRecord;
        } finally {
          await handle.close();
        }
      }).catch(() => null); // gone meanwhile, or not ours to judge
      if (record && old(record)) await inTurn(id, () => removeUpload(id));
    }
    const gone = new Map<string, boolean>();
    for (const file of files) {
      const id = PART_FILE.exec(file)?.[1];
      if (id !== undefined) {
        if (listed.has(id)) continue;
        // A part is only ever written for an upload whose record is there, so
        // with no record now the upload was finished or cancelled.
        if (!gone.has(id)) gone.set(id, !(await exists(`${id}.upload.json`)));
        if (gone.get(id)) await remove(join(rootDir, file));
        continue;
      }
      const name = DATA_FILE.exec(file)?.[1];
      if (name === undefined && !file.endsWith(".tmp")) continue;
      const stat = await lstat(join(rootDir, file)).catch(() => null);
      // The real clock, as the file's time is: `now` may be a test's.
      if (!stat || Date.now() - stat.mtimeMs < UPLOAD_LIFETIME_MS) continue;
      if (name === undefined) await remove(join(rootDir, file));
      else {
        await inTurn(name, async () => {
          const record = await readRecord(name).catch(() => undefined); // damaged: not ours to judge
          if (record !== undefined && record?.data !== file) await remove(join(rootDir, file));
        });
      }
    }
  }

  async function put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, meta: StoredMeta) {
    const name = nameOf(key);
    const data = `${name}.${crypto.randomUUID()}.data`;
    const temp = join(rootDir, `${crypto.randomUUID()}.tmp`);
    const reader = (body instanceof Uint8Array ? streamOf(body) : body).getReader();
    let size = 0;
    try {
      await create(join(rootDir, data), async (handle) => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          await writeAll(handle, value);
          size += value.byteLength;
        }
      });
      const record: FileRecord = { key, size, ...meta, data };
      await create(temp, (handle) => writeAll(handle, new TextEncoder().encode(JSON.stringify(record))));
      await inTurn(name, async () => {
        const before = await readRecord(name).catch(() => null);
        await rename(temp, join(rootDir, `${name}.json`));
        if (before) await remove(join(rootDir, before.data));
      });
    } catch (error) {
      await reader.cancel().catch(() => {});
      await remove(join(rootDir, data));
      await remove(temp);
      throw error;
    }
    return { size };
  }

  return createStorage(
    {
      put,

      async head(key) {
        const record = await readRecord(nameOf(key));
        return record ? info(record) : null;
      },

      async get(key) {
        const record = await readRecord(nameOf(key));
        return record ? { info: info(record), open: () => dataStream(record.data) } : null;
      },

      async list(prefix, after, limit) {
        const found: FileRecord[] = [];
        for (const file of await readdir(rootDir, { withFileTypes: true })) {
          if (!file.isFile() || !/^[0-9a-f]{64}\.json$/.test(file.name)) continue;
          const record = await readRecord(file.name.slice(0, 64)); // null: deleted meanwhile
          if (!record || !record.key.startsWith(prefix)) continue;
          if (after === undefined || compareKeys(record.key, after) > 0) found.push(record);
        }
        found.sort((a, b) => compareKeys(a.key, b.key));
        const items = found.slice(0, limit).map(({ data, metadata, ...summary }) => summary);
        return { items, more: found.length > limit };
      },

      async delete(key) {
        const name = nameOf(key);
        await inTurn(name, async () => {
          const record = await readRecord(name);
          if (!record) return;
          await remove(join(rootDir, `${name}.json`));
          await remove(join(rootDir, record.data));
        });
      },

      async startUpload(key, meta) {
        await sweep(); // no timer: what nobody finished goes when the next upload starts
        const id = newId();
        const record: UploadRecord = { key, ...meta, started: now() };
        const temp = join(rootDir, `${crypto.randomUUID()}.tmp`);
        await create(temp, (handle) => writeAll(handle, new TextEncoder().encode(JSON.stringify(record))));
        await rename(temp, join(rootDir, `${id}.upload.json`));
        return id;
      },

      async putPart(key, id, part, body, maxBytes) {
        if (!(await readUpload(key, id))) return { refused: "not-found" };
        const tag = newId();
        const file = `${id}.${part}.${tag}.part`;
        // Under another name until it is whole, so a part is never joined or
        // replaced half written.
        const arriving = join(rootDir, `${file}.tmp`);
        const reader = body.getReader();
        let size = 0;
        try {
          await create(arriving, async (handle) => {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) return;
              await writeAll(handle, value);
              size += value.byteLength;
            }
          });
        } catch (error) {
          await reader.cancel().catch(() => {});
          throw error;
        }
        return inTurn(id, async () => {
          try {
            // Finished or cancelled while the part arrived: it belongs to nothing.
            if (!(await readUpload(key, id))) return { refused: "not-found" };
            const others = await partFiles(id);
            // One upload never holds more than a file may be.
            if (maxBytes !== undefined) {
              let held = size;
              for (const other of others) {
                if (other.part !== part) held += (await lstat(join(rootDir, other.file))).size;
              }
              if (held > maxBytes) return { refused: "too-large" };
            }
            await rename(arriving, join(rootDir, file));
            // The last send of a part number is the one that counts.
            for (const other of others) if (other.part === part) await remove(join(rootDir, other.file));
            return tag;
          } finally {
            await remove(arriving); // gone already when it was renamed
          }
        });
      },

      finishUpload: (key, id, parts, maxBytes) =>
        inTurn(id, async () => {
          const record = await readUpload(key, id);
          if (!record) return { refused: "not-found" };
          const sent = new Map<number, { tag: string; size: number; file: string }>();
          for (const { file, part, tag } of await partFiles(id)) {
            const stat = await lstat(join(rootDir, file));
            if (stat.isFile()) sent.set(part, { tag, size: stat.size, file });
          }
          const whole = joinable(parts, (part) => sent.get(part), maxBytes);
          if ("refused" in whole) {
            // An upload over the limit is over, as it is on R2.
            if (whole.refused === "too-large") await removeUpload(id);
            return whole;
          }
          const { key: _key, started: _started, ...meta } = record;
          const { size } = await put(key, dataStream(...parts.map(({ part }) => sent.get(part)!.file)), meta);
          await removeUpload(id);
          return { size, ...(meta.contentType !== undefined && { contentType: meta.contentType }) };
        }),

      cancelUpload: (key, id) =>
        inTurn(id, async () => {
          if (await readUpload(key, id, true)) await removeUpload(id);
        }),
    },
    localSigner(opts),
    opts,
  );
}
