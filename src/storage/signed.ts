// Signed URLs for the memory and disk adapters, and the handler that serves
// them, so local development and tests use the same client code as R2.
//
//   const files = fsStorage("./files", { baseUrl: "http://localhost:8787/_storage", secret });
//   const serve = storageHandler(files);
//   app.all("/_storage/*", (c) => serve(c.req.raw));

import {
  contentDisposition,
  internalsOf,
  limited,
  type Signer,
  type Storage,
  type StorageErrorKind,
} from "./storage.ts";

export type LocalSigningOpts = {
  /** Where `storageHandler` is mounted: a URL, or a path such as "/_storage". */
  baseUrl?: string | undefined;
  /** At least 16 characters. Every server instance needs the same one. */
  secret?: string | undefined;
  /** The clock, in milliseconds. For tests. */
  now?: (() => number) | undefined;
};

type Claims = {
  method: "PUT" | "GET";
  key: string;
  expires: number;
  contentType: string | null;
  size: number | null;
  maxBytes: number | null;
  downloadName: string | null;
  /** Both set on a URL for one part of an upload, and on no other. */
  uploadId: string | null;
  part: number | null;
};

export type LocalSigner = Signer & {
  /** The claims of a request whose URL this signer made and that still holds, else null. */
  verify(request: Request): Promise<Claims | null>;
};

const utf8 = new TextEncoder();

/** Throws for a secret too short to sign with. None at all is fine here. */
export function checkSecret(secret: string | undefined): void {
  if (secret !== undefined && secret.length < 16) throw new Error("the storage secret must be at least 16 characters");
}

export function localSigner({ baseUrl, secret, now = Date.now }: LocalSigningOpts): LocalSigner | null {
  checkSecret(secret);
  if (baseUrl === undefined || secret === undefined) return null;
  const base = baseUrl.replace(/\/+$/, "");
  const basePath = new URL(`${base}/`, "http://local").pathname;
  let imported: ReturnType<typeof crypto.subtle.importKey> | undefined;

  async function sign(c: Claims): Promise<string> {
    imported ??= crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    // JSON, so no value can run into the next one.
    const message = JSON.stringify([
      base,
      c.method,
      c.key,
      c.expires,
      c.contentType,
      c.size,
      c.maxBytes,
      c.downloadName,
      c.uploadId,
      c.part,
    ]);
    const mac = await crypto.subtle.sign("HMAC", (await imported) as CryptoKey, utf8.encode(message));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** Takes the same time wherever the two differ. */
  function same(a: string, b: string): boolean {
    let diff = a.length ^ b.length;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  async function signed(claims: Claims) {
    const query = new URLSearchParams({ method: claims.method, expires: String(claims.expires) });
    if (claims.contentType !== null) query.set("ct", claims.contentType);
    if (claims.size !== null) query.set("size", String(claims.size));
    if (claims.maxBytes !== null) query.set("max", String(claims.maxBytes));
    if (claims.downloadName !== null) query.set("name", claims.downloadName);
    if (claims.uploadId !== null) query.set("upload", claims.uploadId);
    if (claims.part !== null) query.set("part", String(claims.part));
    query.set("sig", await sign(claims));
    const path = claims.key.split("/").map(encodeURIComponent).join("/");
    return { url: `${base}/${path}?${query}`, expiresAt: new Date(claims.expires * 1000).toISOString() };
  }

  const expiry = (expiresIn: number) => Math.floor(now() / 1000) + expiresIn;

  return {
    async upload(key, { expiresIn, contentType, size, maxBytes }) {
      const link = await signed({
        method: "PUT",
        key,
        expires: expiry(expiresIn),
        contentType: contentType ?? null,
        size: size ?? null,
        maxBytes: maxBytes ?? null,
        downloadName: null,
        uploadId: null,
        part: null,
      });
      const headers: Record<string, string> = contentType === undefined ? {} : { "content-type": contentType };
      return { ...link, method: "PUT", headers };
    },
    download: (key, { expiresIn, downloadName }) =>
      signed({
        method: "GET",
        key,
        expires: expiry(expiresIn),
        contentType: null,
        size: null,
        maxBytes: null,
        downloadName: downloadName ?? null,
        uploadId: null,
        part: null,
      }),
    async part(key, { uploadId, part, expiresIn, size, maxBytes }) {
      const link = await signed({
        method: "PUT",
        key,
        expires: expiry(expiresIn),
        contentType: null,
        size: size ?? null,
        maxBytes,
        downloadName: null,
        uploadId,
        part,
      });
      return { ...link, method: "PUT", headers: {} };
    },
    async verify(request) {
      const url = new URL(request.url);
      const method = url.searchParams.get("method");
      if (method !== request.method || (method !== "PUT" && method !== "GET")) return null;
      if (!url.pathname.startsWith(basePath)) return null;
      let key: string;
      try {
        key = url.pathname.slice(basePath.length).split("/").map(decodeURIComponent).join("/");
      } catch {
        return null;
      }
      // Digits only: anything else would be signed as null, the value of "not given".
      const number = (name: string) => {
        const value = url.searchParams.get(name);
        return value === null ? null : /^\d{1,15}$/.test(value) ? Number(value) : NaN;
      };
      const claims: Claims = {
        method,
        key,
        expires: number("expires") ?? 0,
        contentType: url.searchParams.get("ct"),
        size: number("size"),
        maxBytes: number("max"),
        downloadName: url.searchParams.get("name"),
        uploadId: url.searchParams.get("upload"),
        part: number("part"),
      };
      if ([claims.expires, claims.size, claims.maxBytes, claims.part].some(Number.isNaN)) return null;
      if ((claims.uploadId === null) !== (claims.part === null)) return null;
      if (!same(await sign(claims), url.searchParams.get("sig") ?? "")) return null;
      if (now() >= claims.expires * 1000) return null;
      if (claims.contentType !== null && request.headers.get("content-type") !== claims.contentType) return null;
      return claims;
    },
  };
}

const STATUS: Record<StorageErrorKind, number> = {
  "invalid-key": 400,
  invalid: 400,
  "not-found": 404,
  "too-large": 413,
  "signing-not-configured": 500,
  backend: 500,
};

const refuse = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });

/**
 * Serves the signed URLs of a `memoryStorage` or `fsStorage`: `PUT` stores the
 * body, or one part of an upload, and `GET` streams the file. The signature is the only credential, so it
 * needs no auth in front. Throws for a storage whose URLs it cannot check (R2
 * serves its own, and `fsStorage` needs `baseUrl` and `secret`).
 */
export function storageHandler(storage: Storage): (request: Request) => Promise<Response> {
  const internals = internalsOf(storage);
  const signer = internals?.signer as LocalSigner | null | undefined;
  if (!internals || !signer || !("verify" in signer)) {
    throw new Error("storageHandler needs a memoryStorage, or an fsStorage with a baseUrl and a secret");
  }
  const { root, putPart } = internals;
  const local = signer;

  async function upload(request: Request, { key, size, maxBytes, uploadId, part }: Claims): Promise<Response> {
    const max = Math.min(size ?? Infinity, maxBytes ?? Infinity);
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > max) return refuse(413, "too-large");
    const source = (request.body ?? new Blob([]).stream()) as ReadableStream<Uint8Array>;
    const limit = limited(source, max === Infinity ? Number.MAX_SAFE_INTEGER : max);
    // With a signed size the body must be exactly that long, so a shorter one
    // fails the stream at its end, before the file is put in place.
    let body = limit.stream;
    let short = false;
    if (size !== null) {
      body = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform: (chunk, controller) => controller.enqueue(chunk),
          flush() {
            if (limit.state.size === size) return;
            short = true;
            throw new Error("size mismatch");
          },
        }),
      );
    }
    // A part is kept aside under its upload. Anything else is the file itself.
    const res =
      uploadId !== null && part !== null
        ? await putPart(key, uploadId, part, body)
        : await root.put(key, body, { contentType: request.headers.get("content-type") || undefined });
    if (limit.state.exceeded) return refuse(413, "too-large");
    if (short) return refuse(400, "size-mismatch");
    if (!res.ok) return refuse(STATUS[res.error.kind], res.error.kind);
    // The client gives a part's ETag back to `finishUpload` as its tag.
    const headers = typeof res.value === "string" ? { etag: `"${res.value}"` } : undefined;
    return new Response(null, { status: 200, ...(headers && { headers }) });
  }

  async function download({ key, downloadName }: Claims): Promise<Response> {
    const res = await root.get(key);
    if (!res.ok) return refuse(STATUS[res.error.kind], res.error.kind);
    const headers = new Headers({
      "content-type": res.value.contentType ?? "application/octet-stream",
      "content-length": String(res.value.size),
      "cache-control": "private, no-store",
      // An uploaded HTML file must not run as a page of the app's origin.
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    });
    if (downloadName !== null) headers.set("content-disposition", contentDisposition(downloadName));
    return new Response(res.value.stream(), { headers });
  }

  return async (request) => {
    const claims = await local.verify(request);
    if (!claims) return refuse(403, "invalid-url");
    return claims.method === "PUT" ? upload(request, claims) : download(claims);
  };
}
