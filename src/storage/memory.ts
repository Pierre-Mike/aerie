// Files in memory, for tests and local development. No `node:` imports.

import { checkSecret, localSigner, type LocalSigningOpts } from "./signed.ts";
import {
  collect,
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

export type MemoryStorageOpts = StorageOpts & LocalSigningOpts;

/** Signs URLs under "http://localhost/_storage" with a random secret unless told otherwise. */
export function memoryStorage(opts: MemoryStorageOpts = {}): Storage {
  const files = new Map<string, { info: FileInfo; bytes: Uint8Array }>();
  // Uploads in parts, by id. Parts live here and never among the files.
  type Upload = { key: string; meta: StoredMeta; started: number; parts: Map<number, { tag: string; bytes: Uint8Array }> };
  const uploads = new Map<string, Upload>();
  const now = opts.now ?? Date.now;
  const old = (upload: Upload) => now() - upload.started >= UPLOAD_LIFETIME_MS;
  /** The upload, if it was started for this key and is not too old. */
  const upload = (key: string, id: string) => {
    const found = uploads.get(id);
    return found && found.key === key && !old(found) ? found : null;
  };
  const copy = (info: FileInfo): FileInfo => ({ ...info, metadata: { ...info.metadata } });
  checkSecret(opts.secret); // now, not at the first signature
  let secret = opts.secret;
  // Made on the first use: Workers forbid random values while a module loads.
  let inner: ReturnType<typeof localSigner> = null;
  const local = () =>
    (inner ??= localSigner({
      baseUrl: opts.baseUrl ?? "http://localhost/_storage",
      secret: (secret ??= crypto.randomUUID() + crypto.randomUUID()),
      now: opts.now,
    })!);

  return createStorage(
    {
      async put(key, body, meta) {
        // A copy, so a caller changing its array does not change the file.
        const bytes = body instanceof Uint8Array ? new Uint8Array(body) : await collect(body);
        files.set(key, { info: { key, size: bytes.byteLength, ...meta }, bytes });
        return { size: bytes.byteLength };
      },
      async head(key) {
        const file = files.get(key);
        return file ? copy(file.info) : null;
      },
      async get(key) {
        const file = files.get(key);
        return file ? { info: copy(file.info), open: () => streamOf(new Uint8Array(file.bytes)) } : null;
      },
      async list(prefix, after, limit) {
        const keys = [...files.keys()]
          .filter((key) => key.startsWith(prefix) && (after === undefined || compareKeys(key, after) > 0))
          .sort(compareKeys);
        const items = keys.slice(0, limit).map((key) => {
          const { metadata, ...summary } = files.get(key)!.info;
          return summary;
        });
        return { items, more: keys.length > limit };
      },
      async delete(key) {
        files.delete(key);
      },
      async startUpload(key, meta) {
        // No timer: what nobody finished goes when the next upload starts.
        for (const [id, found] of uploads) if (old(found)) uploads.delete(id);
        const id = newId();
        uploads.set(id, { key, meta, started: now(), parts: new Map() });
        return id;
      },
      async putPart(key, id, part, body, maxBytes) {
        if (!upload(key, id)) return { refused: "not-found" };
        const bytes = await collect(body);
        // Looked up again: it may have been finished or cancelled meanwhile.
        const found = upload(key, id);
        if (!found) return { refused: "not-found" };
        // One upload never holds more than a file may be.
        let held = bytes.byteLength;
        for (const [number, other] of found.parts) if (number !== part) held += other.bytes.byteLength;
        if (maxBytes !== undefined && held > maxBytes) return { refused: "too-large" };
        const tag = newId();
        found.parts.set(part, { tag, bytes });
        return tag;
      },
      async finishUpload(key, id, parts, maxBytes) {
        const found = upload(key, id);
        if (!found) return { refused: "not-found" };
        const sent = (part: number) => {
          const held = found.parts.get(part);
          return held && { tag: held.tag, size: held.bytes.byteLength };
        };
        const joined = joinable(parts, sent, maxBytes);
        // An upload over the limit is over, as it is on R2.
        if (!("refused" in joined) || joined.refused === "too-large") uploads.delete(id);
        if ("refused" in joined) return joined;
        const bytes = new Uint8Array(joined.size);
        let at = 0;
        for (const { part } of parts) {
          const held = found.parts.get(part)!.bytes;
          bytes.set(held, at);
          at += held.byteLength;
        }
        files.set(key, { info: { key, size: bytes.byteLength, ...found.meta }, bytes });
        return { size: bytes.byteLength, ...(found.meta.contentType !== undefined && { contentType: found.meta.contentType }) };
      },
      async cancelUpload(key, id) {
        if (uploads.get(id)?.key === key) uploads.delete(id);
      },
    },
    {
      upload: (key, o) => local().upload(key, o),
      download: (key, o) => local().download(key, o),
      part: (key, o) => local().part(key, o),
      verify: (request: Request) => local().verify(request),
    } as ReturnType<typeof localSigner>,
    opts,
  );
}
