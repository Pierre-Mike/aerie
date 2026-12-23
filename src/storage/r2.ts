// Cloudflare R2: the binding for calls made by the server, presigned URLs on
// R2's S3 API for bytes moved by the client.
//
//   r2Storage(env.FILES, {
//     accountId: env.R2_ACCOUNT_ID, bucketName: "files",
//     accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY,
//   });

import { presignUrl } from "./sigv4.ts";
import {
  collect,
  contentDisposition,
  createStorage,
  type FileInfo,
  type FileSummary,
  type Signer,
  type Storage,
  type StorageOpts,
} from "./storage.ts";

export type R2SigningOpts = {
  accountId?: string | undefined;
  /** The bucket the binding points at. */
  bucketName?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
  /** The clock, in milliseconds. For tests. */
  now?: (() => number) | undefined;
};

export type R2StorageOpts = StorageOpts & R2SigningOpts;

function r2Signer({ accountId, bucketName, accessKeyId, secretAccessKey, now = Date.now }: R2SigningOpts): Signer | null {
  if (!accountId || !bucketName || !accessKeyId || !secretAccessKey) return null;
  const base = {
    host: `${accountId}.r2.cloudflarestorage.com`,
    region: "auto",
    service: "s3",
    accessKeyId,
    secretAccessKey,
  };
  /** The time the URL is signed at, in whole seconds, and when it ends. */
  const times = (expiresIn: number) => {
    const signedAt = new Date(Math.floor(now() / 1000) * 1000);
    return { now: signedAt, expiresAt: new Date(signedAt.getTime() + expiresIn * 1000).toISOString() };
  };
  return {
    async upload(key, { expiresIn, contentType, size }) {
      const { now, expiresAt } = times(expiresIn);
      const headers: Record<string, string> = contentType === undefined ? {} : { "content-type": contentType };
      const url = await presignUrl({
        ...base,
        method: "PUT",
        path: `/${bucketName}/${key}`,
        // The client's HTTP stack sends content-length itself, so it is signed and not returned.
        headers: size === undefined ? headers : { ...headers, "content-length": String(size) },
        expiresIn,
        now,
      });
      return { url, method: "PUT", headers, expiresAt };
    },
    async download(key, { expiresIn, downloadName }) {
      const { now, expiresAt } = times(expiresIn);
      const query: Record<string, string> =
        downloadName === undefined ? {} : { "response-content-disposition": contentDisposition(downloadName) };
      const url = await presignUrl({ ...base, method: "GET", path: `/${bucketName}/${key}`, query, expiresIn, now });
      return { url, expiresAt };
    },
  };
}

const summary = (object: R2Object): FileSummary => {
  const contentType = object.httpMetadata?.contentType;
  return { key: object.key, size: object.size, ...(contentType !== undefined && { contentType }) };
};
const info = (object: R2Object): FileInfo => ({ ...summary(object), metadata: { ...object.customMetadata } });

/** Without the four signing values, `signUpload` and `signDownload` fail and the rest works. */
export function r2Storage(bucket: R2Bucket, opts: R2StorageOpts = {}): Storage {
  return createStorage(
    {
      async put(key, body, { contentType, metadata }) {
        // R2 must know the length before it takes a stream, so a stream is held
        // in memory here, up to `maxBytes`. Large files belong on signed URLs.
        const bytes = body instanceof Uint8Array ? body : await collect(body);
        await bucket.put(key, bytes, {
          customMetadata: metadata,
          ...(contentType !== undefined && { httpMetadata: { contentType } }),
        });
        return { size: bytes.byteLength };
      },
      async head(key) {
        const object = await bucket.head(key);
        return object ? info(object) : null;
      },
      async get(key) {
        const object = await bucket.get(key);
        if (!object) return null;
        return { info: info(object), open: () => object.body as ReadableStream<Uint8Array> };
      },
      async list(prefix, after, limit) {
        const items: FileSummary[] = [];
        let cursor: string | undefined;
        // R2 may give fewer than asked when it includes metadata, so read on
        // until there is one more than the page, or nothing left.
        do {
          const options: R2ListOptions & { include: "httpMetadata"[] } = {
            prefix,
            limit: limit + 1 - items.length,
            include: ["httpMetadata"],
          };
          if (cursor !== undefined) options.cursor = cursor;
          else if (after !== undefined) options.startAfter = after;
          const page = await bucket.list(options);
          items.push(...page.objects.map(summary));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor !== undefined && items.length <= limit);
        return { items: items.slice(0, limit), more: items.length > limit };
      },
      async delete(key) {
        await bucket.delete(key);
      },
    },
    r2Signer(opts),
    opts,
  );
}
