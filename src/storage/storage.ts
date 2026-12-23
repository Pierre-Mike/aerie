// The file storage contract, and the rules every adapter shares.
//
// Feature code sees `Storage` and nothing else, so it never knows the backend.
// An adapter implements `Backend`, which only ever gets keys that passed the
// rules here, and `createStorage` turns it into a `Storage`.
//
//   const files = memoryStorage().scope("users/alice");
//   const up = await files.signUpload("avatar", { contentType: "image/png" });
//   if (up.ok) up.value;             // { url, method: "PUT", headers, expiresAt }
//   const info = await files.head("avatar");
//   if (!info.ok) info.error.kind;   // "not-found" until the client has sent the bytes
//
// A file too large for one request goes up in parts, each with its own URL:
//
//   const { uploadId } = (await files.startUpload("film")).value;
//   const part = await files.signPart("film", uploadId, 1);   // the client PUTs, and reads the ETag header
//   await files.finishUpload("film", uploadId, [{ part: 1, tag }]);
//
// Failures are values, as in the store: `{ ok: false, error: { kind, message } }`.
// Only web-standard types, so the same code runs on Bun, Node and Workers.

export type StorageErrorKind =
  | "invalid-key" // the key or list prefix breaks the key rules
  | "invalid" // an option is wrong: limit, cursor, content type, metadata, expiry
  | "not-found"
  | "too-large" // the body is over `maxBytes`
  | "signing-not-configured" // the adapter has no credentials to sign URLs with
  | "backend"; // the disk, the bucket or the body stream failed

export type StorageError = { kind: StorageErrorKind; message: string };

export type StorageResult<T> = { ok: true; value: T } | { ok: false; error: StorageError };

export type PutBody = Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | Blob | string;

export type PutOpts = {
  contentType?: string | undefined;
  /** Small string pairs kept with the file, 2,048 bytes in all. Names: a-z, 0-9, "-" and "_". */
  metadata?: Record<string, string> | undefined;
};

export type FileSummary = { key: string; size: number; contentType?: string };
export type FileInfo = FileSummary & { metadata: Record<string, string> };

/** A file and its content. Read the content once, with one of the three. */
export type StoredFile = FileInfo & {
  bytes(): Promise<Uint8Array>;
  stream(): ReadableStream<Uint8Array>;
  text(): Promise<string>;
};

export type ListOpts = {
  prefix?: string | undefined;
  /** `nextCursor` of the page before. */
  cursor?: string | null | undefined;
  /** 1 to 200, default 50. */
  limit?: number | undefined;
};
export type FilePage = { items: FileSummary[]; nextCursor: string | null };

export type SignUploadOpts = {
  /** Seconds, default 900, at most 7 days. */
  expiresIn?: number | undefined;
  /** When set, the upload must carry exactly this content type. */
  contentType?: string | undefined;
  /** The exact body size, when the client knows it. The URL then takes that size only. */
  size?: number | undefined;
  /** Largest body to take. R2 cannot enforce it: check `head` after the upload. */
  maxBytes?: number | undefined;
};
export type SignDownloadOpts = {
  /** Seconds, default 900, at most 7 days. */
  expiresIn?: number | undefined;
  /** Serve the file as an attachment with this name. */
  downloadName?: string | undefined;
};

export type SignPartOpts = {
  /** Seconds, default 900, at most 7 days. */
  expiresIn?: number | undefined;
  /** The exact size of this part, when the client knows it. The URL then takes that size only. */
  size?: number | undefined;
};
/** One sent part: its number, and the `ETag` header of the response to its `PUT`, quotes and all. */
export type UploadPart = { part: number; tag: string };

export type SignedUpload = { url: string; method: "PUT"; headers: Record<string, string>; expiresAt: string };
export type SignedDownload = { url: string; expiresAt: string };

export type Storage = {
  put(key: string, body: PutBody, opts?: PutOpts): Promise<StorageResult<FileSummary>>;
  get(key: string): Promise<StorageResult<StoredFile>>;
  head(key: string): Promise<StorageResult<FileInfo>>;
  /** Files ordered by the UTF-8 bytes of their keys. */
  list(opts?: ListOpts): Promise<StorageResult<FilePage>>;
  /** Deleting a file that is not there is not an error. */
  delete(key: string): Promise<StorageResult<void>>;
  /** A URL the client sends the bytes to, with `PUT` and the given headers. */
  signUpload(key: string, opts?: SignUploadOpts): Promise<StorageResult<SignedUpload>>;
  /** A URL the client reads the file from. Does not check that the file exists. */
  signDownload(key: string, opts?: SignDownloadOpts): Promise<StorageResult<SignedDownload>>;
  /**
   * Start an upload in parts, for a file too large for one request. Nothing
   * shows under `key` until `finishUpload`. An upload nobody finishes is dropped
   * after 7 days.
   */
  startUpload(key: string, opts?: PutOpts): Promise<StorageResult<{ uploadId: string }>>;
  /**
   * A URL the client sends part `part` (1 to 10,000) to, with `PUT`. The `ETag`
   * header of the response is the part's `tag`. Sending a part again replaces
   * it. Does not check that the upload exists: the `PUT` answers 404 then.
   */
  signPart(key: string, uploadId: string, part: number, opts?: SignPartOpts): Promise<StorageResult<SignedUpload>>;
  /**
   * Join the listed parts, by part number, into the file. Every part but the
   * last must be the same size, at least 5 MiB, and the last no larger.
   * `not-found`: the upload was finished, cancelled, or never started for this key.
   * `too-large`: the parts together are over `maxBytes`.
   */
  finishUpload(key: string, uploadId: string, parts: UploadPart[]): Promise<StorageResult<FileSummary>>;
  /** Drop the upload and its parts. Cancelling one that is not there is not an error. */
  cancelUpload(key: string, uploadId: string): Promise<StorageResult<void>>;
  /**
   * The same storage, limited to keys under `prefix/`, with keys relative to it.
   * Scopes nest. Throws on a prefix that breaks the key rules.
   */
  scope(prefix: string): Storage;
};

export type StorageOpts = {
  /** Reject bodies over this many bytes, streams included. */
  maxBytes?: number | undefined;
};

// ── What an adapter implements ────────────────────────────────────────────────

/** Keys are full and already checked. Throw on failure. */
export type Backend = {
  put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, opts: StoredMeta): Promise<{ size: number }>;
  head(key: string): Promise<FileInfo | null>;
  /** `open` is called at most once. */
  get(key: string): Promise<{ info: FileInfo; open: () => ReadableStream<Uint8Array> } | null>;
  /** Up to `limit` files under `prefix` with keys after `after`, in key order. */
  list(prefix: string, after: string | undefined, limit: number): Promise<{ items: FileSummary[]; more: boolean }>;
  delete(key: string): Promise<void>;
  /** A new upload in parts for `key`: its id, which only ever works with this key. */
  startUpload(key: string, meta: StoredMeta): Promise<string>;
  /**
   * Join `parts`, which are in part order, into the file at `key`, or say why
   * not. Leaves no file over `maxBytes`. `parts` are checked by R2's rules.
   */
  finishUpload(
    key: string,
    uploadId: string,
    parts: UploadPart[],
    maxBytes: number | undefined,
  ): Promise<{ size: number; contentType?: string } | Refused>;
  /** Nothing to do when there is no such upload for `key`. */
  cancelUpload(key: string, uploadId: string): Promise<void>;
  /**
   * Keep one part and give its tag, or say why not: there is no such upload for
   * `key`, or its parts together would pass `maxBytes`. Only for adapters whose
   * signed URLs `storageHandler` serves.
   */
  putPart?(
    key: string,
    uploadId: string,
    part: number,
    body: ReadableStream<Uint8Array>,
    maxBytes: number | undefined,
  ): Promise<string | Refused>;
};
export type StoredMeta = { contentType?: string; metadata: Record<string, string> };
/** Why an upload cannot be finished. `why` completes "parts: ". */
export type Refused = { refused: "not-found" | "too-large" } | { refused: "invalid"; why: string };

/** Signs URLs for an adapter. Options are already checked and complete. */
export type Signer = {
  upload(
    key: string,
    opts: { expiresIn: number; contentType?: string; size?: number; maxBytes?: number },
  ): Promise<SignedUpload>;
  download(key: string, opts: { expiresIn: number; downloadName?: string }): Promise<SignedDownload>;
  part(
    key: string,
    opts: { uploadId: string; part: number; expiresIn: number; size?: number; maxBytes: number },
  ): Promise<SignedUpload>;
};

// ── Rules ─────────────────────────────────────────────────────────────────────

const MAX_KEY_BYTES = 1024; // R2's limit
const MAX_METADATA_BYTES = 2048; // R2's limit
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_EXPIRES = 900;
const MAX_EXPIRES = 7 * 24 * 60 * 60; // the longest SigV4 allows

// R2's rules for an upload in parts, kept by every adapter.
const MAX_PARTS = 10_000;
const MIN_PART_BYTES = 5 * 1024 * 1024; // of every part but the last
const MAX_PART_BYTES = 5 * 1024 * 1024 * 1024;
/** R2 drops an upload nobody finished after this long, and so do the others. */
export const UPLOAD_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
// Ids and tags travel in URLs and headers: visible ASCII.
const TOKEN = /^[\x21-\x7e]{1,1024}$/;

const utf8 = new TextEncoder();
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /\p{Surrogate}/u; // would be stored as U+FFFD, so two keys would meet

const textProblem = (text: string): string | null =>
  CONTROL.test(text) ? "control characters" : LONE_SURROGATE.test(text) ? "unpaired surrogates" : null;

// What an HTTP header can carry, so every adapter can serve it back.
const CONTENT_TYPE = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/;
// Lower-case ASCII, as R2's S3 API would give the names back.
const METADATA_NAME = /^[a-z0-9_-]+$/;

/**
 * Why `key` is not allowed, or null. A list `prefix` may stop inside a segment,
 * so its last one is not checked. Nothing is decoded: "%2e%2e" is six ordinary
 * characters.
 */
function keyProblem(key: unknown, prefix = false): string | null {
  if (typeof key !== "string") return "it must be a string";
  if (key === "") return prefix ? null : "it is empty";
  const text = textProblem(key);
  if (text) return `it holds ${text}`;
  if (key.includes("\\")) return "it holds a backslash";
  if (key.startsWith("/")) return "it starts with '/'";
  const segments = key.split("/");
  if (prefix) segments.pop();
  for (const segment of segments) {
    if (segment === "") return "it holds an empty segment ('//' or a trailing '/')";
    if (segment === "." || segment === "..") return `it holds a '${segment}' segment`;
  }
  if (utf8.encode(key).length > MAX_KEY_BYTES) return `it is over ${MAX_KEY_BYTES} bytes`;
  return null;
}

/** UTF-8 byte order, which is code point order. R2 lists in this order. */
export function compareKeys(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

const toCursor = (key: string): string =>
  btoa(Array.from(utf8.encode(key), (b) => String.fromCharCode(b)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

function fromCursor(cursor: string): string | null {
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const key = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return keyProblem(key) ? null : key;
  } catch {
    return null;
  }
}

const whole = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max;

/** A new upload id or part tag: 32 hex characters nobody can guess. */
export const newId = (): string => crypto.randomUUID().replaceAll("-", "");

/** The rule on part sizes, for a message. */
export const PART_SIZES = "every part but the last must be the same size, at least 5 MiB, and the last no larger";

/**
 * What R2 checks when it joins parts, for the adapters that join them
 * themselves: the total size, or why not. `parts` are in part order, and
 * `sent` gives the part an upload holds under a number.
 */
export function joinable(
  parts: UploadPart[],
  sent: (part: number) => { tag: string; size: number } | undefined,
  maxBytes: number | undefined,
): { size: number } | Refused {
  let size = 0;
  let first: number | undefined;
  for (const [i, { part, tag }] of parts.entries()) {
    const held = sent(part);
    if (held?.tag !== tag) {
      return { refused: "invalid", why: `part ${part} was not sent, or was sent again since: send it and use the ETag of that response` };
    }
    first ??= held.size;
    const last = i === parts.length - 1;
    if (last ? held.size > first : held.size !== first || held.size < MIN_PART_BYTES) {
      return { refused: "invalid", why: `part ${part} is ${held.size} bytes: ${PART_SIZES}` };
    }
    size += held.size;
  }
  return maxBytes !== undefined && size > maxBytes ? { refused: "too-large" } : { size };
}

// ── Streams ───────────────────────────────────────────────────────────────────

/** `source`, failing as soon as it passes `max` bytes. */
export function limited(source: ReadableStream<Uint8Array>, max: number) {
  const reader = source.getReader();
  const state = { size: 0, exceeded: false };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      if (!(value instanceof Uint8Array)) throw new TypeError("a body stream must give Uint8Array chunks");
      state.size += value.byteLength;
      if (state.size > max) {
        state.exceeded = true;
        await reader.cancel().catch(() => {});
        throw new Error(`the body is over ${max} bytes`);
      }
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { stream, state };
}

/** A whole stream in memory. */
export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.byteLength) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function storedFile(info: FileInfo, open: () => ReadableStream<Uint8Array>): StoredFile {
  let read = false;
  const stream = () => {
    if (read) throw new Error("the content of this file was already read");
    read = true;
    return open();
  };
  const bytes = async () => collect(stream());
  return { ...info, stream, bytes, text: async () => new TextDecoder().decode(await bytes()) };
}

// ── The storage ───────────────────────────────────────────────────────────────

type Failure = { ok: false; error: StorageError };

const ok = <T>(value: T): StorageResult<T> => ({ ok: true, value });
const err = (kind: StorageErrorKind, message: string): Failure => ({ ok: false, error: { kind, message } });
const notFound = () => err("not-found", "no such file: check the key, or upload it first");
const notConfigured = () =>
  err(
    "signing-not-configured",
    "this storage cannot sign URLs: give fsStorage a baseUrl and a secret, or r2Storage its four R2 S3 values",
  );
const badExpiry = () => err("invalid", `expiresIn: expected a whole number of seconds from 1 to ${MAX_EXPIRES}`);
const badContentType = () =>
  err("invalid", "contentType must be visible ASCII, such as 'image/png': fix it, or leave it out");
const tooLarge = (max: number) => err("too-large", `the body is over ${max} bytes: send a smaller file`);
const badKey = (problem: string) => err("invalid-key", `invalid key: ${problem}: change the key`);
const failed = (error: unknown) =>
  err(
    "backend",
    `storage backend failed: ${error instanceof Error ? error.message : String(error)}: try again, and check the disk or bucket`,
  );

const noUpload = () =>
  err("not-found", "no such upload for this key: it was finished, cancelled, or never started: call startUpload again");

/** Why `meta` cannot be kept with a file, or null. */
function metaProblem(contentType: string | undefined, metadata: Record<string, string>): Failure | null {
  if (contentType !== undefined && !CONTENT_TYPE.test(contentType)) return badContentType();
  let bytes = 0;
  for (const [name, value] of Object.entries(metadata)) {
    if (typeof value !== "string" || !METADATA_NAME.test(name) || textProblem(value)) {
      return err(
        "invalid",
        "metadata: names take a-z, 0-9, '-' and '_', and values are strings without control characters",
      );
    }
    bytes += utf8.encode(name).length + utf8.encode(value).length;
  }
  return bytes > MAX_METADATA_BYTES ? err("invalid", `metadata is over ${MAX_METADATA_BYTES} bytes`) : null;
}

/** The parts to join, in part order and with bare tags, or what is wrong with the list. */
function listed(parts: unknown): UploadPart[] | string {
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > MAX_PARTS) {
    return `expected a list of 1 to ${MAX_PARTS} parts, each { part, tag }`;
  }
  const out: UploadPart[] = [];
  const seen = new Set<number>();
  for (const entry of parts as (Partial<UploadPart> | null)[]) {
    const part = entry?.part;
    if (!whole(part, 1, MAX_PARTS)) return `a part number must be a whole number from 1 to ${MAX_PARTS}`;
    if (seen.has(part)) return `part ${part} is listed twice: list each part once`;
    seen.add(part);
    // The ETag header comes quoted, and R2's binding wants it bare.
    const tag = typeof entry?.tag === "string" ? entry.tag.replace(/^"(.*)"$/, "$1") : "";
    if (!TOKEN.test(tag)) return `part ${part} needs its tag: the ETag header of the response to its PUT`;
    out.push({ part, tag });
  }
  return out.sort((a, b) => a.part - b.part);
}

/**
 * For `storageHandler`: the unscoped storage and its signer. Kept beside the
 * storage and not on it, so code that holds a scope has no way to the rest.
 */
export type Internals = {
  root: Storage;
  signer: Signer | null;
  /** Keep one part of an upload, for a `PUT` on a URL from `signPart`. */
  putPart(key: string, uploadId: string, part: number, body: ReadableStream<Uint8Array>): Promise<StorageResult<string>>;
};
const internals = new WeakMap<Storage, Internals>();
export const internalsOf = (storage: Storage): Internals | undefined => internals.get(storage);

export function createStorage(backend: Backend, signer: Signer | null, opts: StorageOpts = {}): Storage {
  const maxBytes = opts.maxBytes;
  if (maxBytes !== undefined && !whole(maxBytes, 0, Number.MAX_SAFE_INTEGER)) {
    throw new Error("maxBytes must be a whole number of bytes");
  }
  let root: Storage | undefined;
  /** The most one part may hold. */
  const partLimit = Math.min(maxBytes ?? MAX_PART_BYTES, MAX_PART_BYTES);

  /** Check the key, then run `work` on the full one, turning a throw into "backend". */
  async function onKey<T>(
    base: string,
    key: string,
    work: (key: string) => Promise<StorageResult<T>>,
  ): Promise<StorageResult<T>> {
    const problem = keyProblem(key) ?? keyProblem(base + key);
    if (problem) return badKey(problem);
    try {
      return await work(base + key);
    } catch (error) {
      return failed(error);
    }
  }

  const refusal = (done: Refused): Failure =>
    done.refused === "invalid"
      ? err("invalid", `parts: ${done.why}`)
      : done.refused === "not-found"
        ? noUpload()
        : tooLarge(maxBytes!);

  const putPart: Internals["putPart"] = (key, uploadId, part, body) =>
    onKey("", key, async (full) => {
      const tag = (await backend.putPart?.(full, uploadId, part, body, maxBytes)) ?? { refused: "not-found" };
      return typeof tag === "string" ? ok(tag) : refusal(tag);
    });

  /** `base` is "" or a prefix ending in "/". */
  function view(base: string): Storage {
    const on = <T>(key: string, work: (key: string) => Promise<StorageResult<T>>) => onKey(base, key, work);

    const storage: Storage = {
      put: (key, body, put = {}) =>
        on(key, async (at) => {
          const contentType = put.contentType ?? (body instanceof Blob && body.type ? body.type : undefined);
          const metadata = put.metadata ?? {};
          const problem = metaProblem(contentType, metadata);
          if (problem) return problem;

          let data: Uint8Array | ReadableStream<Uint8Array>;
          if (typeof body === "string") data = utf8.encode(body);
          else if (body instanceof ArrayBuffer) data = new Uint8Array(body);
          else if (body instanceof Uint8Array) data = body;
          else if (body instanceof Blob) {
            if (maxBytes !== undefined && body.size > maxBytes) return tooLarge(maxBytes);
            data = body.stream() as ReadableStream<Uint8Array>;
          } else if (body instanceof ReadableStream) data = body;
          else return err("invalid", "the body is of another type: pass bytes, a string, a Blob or a ReadableStream");

          let limit: ReturnType<typeof limited> | undefined;
          if (data instanceof Uint8Array) {
            if (maxBytes !== undefined && data.byteLength > maxBytes) return tooLarge(maxBytes);
          } else {
            limit = limited(data, maxBytes ?? Number.MAX_SAFE_INTEGER);
            data = limit.stream;
          }
          const type = contentType === undefined ? {} : { contentType };
          try {
            const { size } = await backend.put(at, data, { metadata: { ...metadata }, ...type });
            return ok({ key, size, ...type });
          } catch (error) {
            if (limit?.state.exceeded) return tooLarge(maxBytes!);
            throw error;
          }
        }),

      get: (key) =>
        on(key, async (at) => {
          const found = await backend.get(at);
          return found ? ok(storedFile({ ...found.info, key }, found.open)) : notFound();
        }),

      head: (key) =>
        on(key, async (at) => {
          const info = await backend.head(at);
          return info ? ok({ ...info, key }) : notFound();
        }),

      async list({ prefix = "", cursor = null, limit = DEFAULT_LIMIT } = {}) {
        const problem = keyProblem(prefix, true);
        if (problem) return badKey(problem);
        if (!whole(limit, 1, MAX_LIMIT)) return err("invalid", `limit: expected a whole number from 1 to ${MAX_LIMIT}`);
        const after = cursor === null ? undefined : fromCursor(cursor);
        if (after === null) return err("invalid", "cursor: not a cursor from this list: pass nextCursor back, or none for the first page");
        try {
          const page = await backend.list(base + prefix, after === undefined ? undefined : base + after, limit);
          const items = page.items.map((item) => ({ ...item, key: item.key.slice(base.length) }));
          const last = items[items.length - 1]; // not `at`: a Workers project may have an older `lib`
          return ok({ items, nextCursor: page.more && last ? toCursor(last.key) : null });
        } catch (error) {
          return failed(error);
        }
      },

      delete: (key) =>
        on(key, async (at) => {
          await backend.delete(at);
          return ok(undefined);
        }),

      signUpload: (key, { expiresIn = DEFAULT_EXPIRES, contentType, size, maxBytes: asked } = {}) =>
        on(key, async (at) => {
          if (!signer) return notConfigured();
          if (!whole(expiresIn, 1, MAX_EXPIRES)) return badExpiry();
          if (contentType !== undefined && !CONTENT_TYPE.test(contentType)) return badContentType();
          for (const n of [size, asked]) {
            if (n !== undefined && !whole(n, 0, Number.MAX_SAFE_INTEGER)) {
              return err("invalid", "size and maxBytes must be whole numbers of bytes");
            }
          }
          const max = asked === undefined ? maxBytes : Math.min(asked, maxBytes ?? asked);
          if (size !== undefined && max !== undefined && size > max) return tooLarge(max);
          return ok(
            await signer.upload(at, {
              expiresIn,
              ...(contentType !== undefined && { contentType }),
              ...(size !== undefined && { size }),
              ...(max !== undefined && { maxBytes: max }),
            }),
          );
        }),

      signDownload: (key, { expiresIn = DEFAULT_EXPIRES, downloadName } = {}) =>
        on(key, async (at) => {
          if (!signer) return notConfigured();
          if (!whole(expiresIn, 1, MAX_EXPIRES)) return badExpiry();
          if (downloadName !== undefined && (downloadName === "" || textProblem(downloadName))) {
            return err("invalid", "downloadName must be text without control characters");
          }
          return ok(await signer.download(at, { expiresIn, ...(downloadName !== undefined && { downloadName }) }));
        }),

      startUpload: (key, { contentType, metadata = {} } = {}) =>
        on(key, async (at) => {
          const problem = metaProblem(contentType, metadata);
          if (problem) return problem;
          const meta = { metadata: { ...metadata }, ...(contentType !== undefined && { contentType }) };
          return ok({ uploadId: await backend.startUpload(at, meta) });
        }),

      signPart: (key, uploadId, part, { expiresIn = DEFAULT_EXPIRES, size } = {}) =>
        on(key, async (at) => {
          if (!signer) return notConfigured();
          if (typeof uploadId !== "string" || !TOKEN.test(uploadId)) return noUpload();
          if (!whole(part, 1, MAX_PARTS)) return err("invalid", `part: expected a whole number from 1 to ${MAX_PARTS}`);
          // A file within the limit has no more parts than this, so parts nobody joins stay bounded.
          if (maxBytes !== undefined && part > Math.floor(maxBytes / MIN_PART_BYTES) + 1) {
            return err(
              "too-large",
              `part ${part} is past the ${maxBytes} bytes this storage takes, in parts of at least 5 MiB: number parts from 1`,
            );
          }
          if (!whole(expiresIn, 1, MAX_EXPIRES)) return badExpiry();
          if (size !== undefined && !whole(size, 0, Number.MAX_SAFE_INTEGER)) {
            return err("invalid", "size must be a whole number of bytes");
          }
          if (size !== undefined && size > partLimit) return tooLarge(partLimit);
          const sized = size === undefined ? {} : { size };
          return ok(await signer.part(at, { uploadId, part, expiresIn, maxBytes: partLimit, ...sized }));
        }),

      finishUpload: (key, uploadId, parts) =>
        on(key, async (at) => {
          if (typeof uploadId !== "string" || !TOKEN.test(uploadId)) return noUpload();
          const list = listed(parts);
          if (typeof list === "string") return err("invalid", `parts: ${list}`);
          const done = await backend.finishUpload(at, uploadId, list, maxBytes);
          return "refused" in done ? refusal(done) : ok({ ...done, key });
        }),

      cancelUpload: (key, uploadId) =>
        on(key, async (at) => {
          if (typeof uploadId === "string" && TOKEN.test(uploadId)) await backend.cancelUpload(at, uploadId);
          return ok(undefined);
        }),

      scope(prefix) {
        const problem = keyProblem(prefix) ?? keyProblem(base + prefix);
        if (problem) throw new Error(`invalid scope '${prefix}': ${problem}`);
        return view(`${base}${prefix}/`);
      },
    };
    root ??= storage;
    internals.set(storage, { root, signer, putPart });
    return storage;
  }

  return view("");
}

/** `attachment` with the name, plus an ASCII stand-in for old clients. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
