// Files in memory, for tests and local development. No `node:` imports.

import { checkSecret, localSigner, type LocalSigningOpts } from "./signed.ts";
import {
  collect,
  compareKeys,
  createStorage,
  streamOf,
  type FileInfo,
  type Storage,
  type StorageOpts,
} from "./storage.ts";

export type MemoryStorageOpts = StorageOpts & LocalSigningOpts;

/** Signs URLs under "http://localhost/_storage" with a random secret unless told otherwise. */
export function memoryStorage(opts: MemoryStorageOpts = {}): Storage {
  const files = new Map<string, { info: FileInfo; bytes: Uint8Array }>();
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
    },
    {
      upload: (key, o) => local().upload(key, o),
      download: (key, o) => local().download(key, o),
      verify: (request: Request) => local().verify(request),
    } as ReturnType<typeof localSigner>,
    opts,
  );
}
