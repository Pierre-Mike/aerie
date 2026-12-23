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
// `list` reads every record, so this adapter is for development and small
// installs.

// Node and Bun only. Needs @types/node installed (@types/bun brings it).
/// <reference types="node" />
import { createHash } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { localSigner, type LocalSigningOpts } from "./signed.ts";
import { compareKeys, createStorage, streamOf, type FileInfo, type Storage, type StorageOpts } from "./storage.ts";

export { storageHandler } from "./signed.ts";

export type FsStorageOpts = StorageOpts & LocalSigningOpts;

type FileRecord = FileInfo & { data: string };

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
   * The data file, opened for one chunk at a time, so a stream nobody finishes
   * holds no file open. A file replaced or deleted while it is read fails.
   */
  function dataStream(file: string): ReadableStream<Uint8Array> {
    let at = 0;
    return new ReadableStream({
      async pull(controller) {
        const handle = await openRead(file);
        try {
          const chunk = new Uint8Array(CHUNK);
          const { bytesRead } = await handle.read(chunk, 0, CHUNK, at);
          at += bytesRead;
          if (bytesRead > 0) controller.enqueue(chunk.subarray(0, bytesRead));
          else controller.close();
        } finally {
          await handle.close();
        }
      },
    });
  }

  const info = ({ data, ...rest }: FileRecord): FileInfo => rest;

  return createStorage(
    {
      async put(key, body, meta) {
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
      },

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
    },
    localSigner(opts),
    opts,
  );
}
