// Files move between the client and storage, not through this server. Each route
// checks who is asking and signs a URL.
//
//   1. POST /upload { contentType, size } -> { key, upload: { url, method, headers } }
//   2. the client: fetch(upload.url, { method: "PUT", headers: upload.headers, body: file })
//   3. save `key` in a `file` field; GET /files/:key -> { url } to read it back
//
// Each caller has their own scope, so a key never reaches another user's files.

import { defineRoute } from "../../../src/engine/route.ts";
import type { Storage, StorageError } from "../../../src/storage/index.ts";

export const MAX_BYTES = 10 * 1024 * 1024;

const filesOf = (storage: Storage, userId: string) => storage.scope(`users/${encodeURIComponent(userId)}`);

const fail = (status: number, error: string) => Response.json({ error }, { status });
const refuse = ({ kind }: StorageError) =>
  fail(kind === "too-large" ? 413 : kind === "not-found" ? 404 : kind === "invalid-key" || kind === "invalid" ? 400 : 500, kind);

export const upload = defineRoute({
  method: "POST",
  path: "/upload",
  auth: { roles: ["user", "admin"] },
  body: {
    parse(input) {
      const { contentType, size } = (input ?? {}) as { contentType?: unknown; size?: unknown };
      if (typeof contentType !== "string" || typeof size !== "number" || size < 1) {
        throw new Error("contentType and size are required");
      }
      return { contentType, size };
    },
  },
  handler: async ({ auth, body, platform }) => {
    if (!platform.storage) return fail(501, "storage not configured");
    const key = crypto.randomUUID();
    // With `size` signed, the URL takes exactly that many bytes, on R2 too.
    const signed = await filesOf(platform.storage, auth!.userId).signUpload(key, { ...body, maxBytes: MAX_BYTES });
    return signed.ok ? { key, upload: signed.value } : refuse(signed.error);
  },
});

export const download = defineRoute({
  method: "GET",
  path: "/files/:key",
  auth: { roles: ["user", "admin"] },
  handler: async ({ auth, params, platform }) => {
    if (!platform.storage) return fail(501, "storage not configured");
    const files = filesOf(platform.storage, auth!.userId);
    const key = params["key"]!;
    // Confirms the upload landed before handing out a link to it.
    const info = await files.head(key);
    if (!info.ok) return refuse(info.error);
    const signed = await files.signDownload(key, { downloadName: key });
    return signed.ok ? signed.value : refuse(signed.error);
  },
});
