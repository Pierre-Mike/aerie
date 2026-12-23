// Cloudflare R2: the binding for calls made by the server, presigned URLs on
// R2's S3 API for bytes moved by the client. An upload in parts is started,
// finished and cancelled through the binding, and its parts go to presigned
// `UploadPart` URLs: R2 takes one upload from both sides.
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
  PART_SIZES,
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

type R2Signer = Signer & {
  /** A URL for S3's ListParts, which the binding has no call for. */
  listParts(key: string, uploadId: string, after: string | undefined): Promise<string>;
};

function r2Signer({ accountId, bucketName, accessKeyId, secretAccessKey, now = Date.now }: R2SigningOpts): R2Signer | null {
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
    // S3's UploadPart: a PUT on the key with the part number and the upload id, both signed.
    async part(key, { uploadId, part, expiresIn, size }) {
      const { now, expiresAt } = times(expiresIn);
      const url = await presignUrl({
        ...base,
        method: "PUT",
        path: `/${bucketName}/${key}`,
        query: { partNumber: String(part), uploadId },
        headers: size === undefined ? {} : { "content-length": String(size) },
        expiresIn,
        now,
      });
      return { url, method: "PUT", headers: {}, expiresAt };
    },
    listParts: (key, uploadId, after) =>
      presignUrl({
        ...base,
        method: "GET",
        path: `/${bucketName}/${key}`,
        query: { uploadId, ...(after !== undefined && { "part-number-marker": after }) },
        expiresIn: 60,
        now: times(60).now,
      }),
  };
}

/**
 * The size of each part R2 holds for an upload, by part number, or null when
 * R2's S3 API does not answer as expected. A page lists 1,000 parts.
 */
async function partSizes(signer: R2Signer, key: string, uploadId: string): Promise<Map<number, number> | null> {
  const sizes = new Map<number, number>();
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await fetch(await signer.listParts(key, uploadId, after));
    if (!res.ok) return null;
    const xml = await res.text();
    if (!xml.includes("<ListPartsResult")) return null;
    for (const [, part] of xml.matchAll(/<Part>(.*?)<\/Part>/gs)) {
      const number = /<PartNumber>(\d+)<\/PartNumber>/.exec(part!)?.[1];
      const size = /<Size>(\d+)<\/Size>/.exec(part!)?.[1];
      if (number === undefined || size === undefined) return null;
      sizes.set(Number(number), Number(size));
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return sizes;
    after = /<NextPartNumberMarker>(\d+)<\/NextPartNumberMarker>/.exec(xml)?.[1];
    if (after === undefined) return null;
  }
  return null;
}

const summary = (object: R2Object): FileSummary => {
  const contentType = object.httpMetadata?.contentType;
  return { key: object.key, size: object.size, ...(contentType !== undefined && { contentType }) };
};
const info = (object: R2Object): FileInfo => ({ ...summary(object), metadata: { ...object.customMetadata } });

// The number R2 ends a binding error with, as in "... does not exist. (10024)".
const errorCode = (error: unknown) => Number(/\((\d+)\)$/.exec(error instanceof Error ? error.message : "")?.[1]);
const NO_SUCH_UPLOAD = 10024;
const PART_ERRORS: Record<number, string> = {
  10025: "one of them was not sent, or was sent again since: send it and use the ETag of that response",
  10011: `one of them is too small: ${PART_SIZES}`,
  10048: `their sizes do not fit: ${PART_SIZES}`,
};

/** Without the four signing values, `signUpload` and `signDownload` fail and the rest works. */
export function r2Storage(bucket: R2Bucket, opts: R2StorageOpts = {}): Storage {
  const signer = r2Signer(opts);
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
      async startUpload(key, { contentType, metadata }) {
        const upload = await bucket.createMultipartUpload(key, {
          customMetadata: metadata,
          ...(contentType !== undefined && { httpMetadata: { contentType } }),
        });
        return upload.uploadId;
      },
      async finishUpload(key, uploadId, parts, maxBytes) {
        const upload = bucket.resumeMultipartUpload(key, uploadId);
        let object: R2Object;
        try {
          // Joining replaces what the key holds, so the sizes are added up
          // first, from S3's ListParts, and an upload over the limit is dropped
          // without touching the file.
          if (maxBytes !== undefined && signer) {
            const sizes = await partSizes(signer, key, uploadId).catch(() => null);
            let size = 0;
            for (const { part } of parts) size += sizes?.get(part) ?? 0;
            if (size > maxBytes) {
              await upload.abort();
              return { refused: "too-large" };
            }
          }
          const sent = parts.map(({ part, tag }) => ({ partNumber: part, etag: tag }));
          object = await upload.complete(sent);
        } catch (error) {
          const code = errorCode(error);
          if (code === NO_SUCH_UPLOAD) return { refused: "not-found" };
          const why = PART_ERRORS[code];
          if (why !== undefined) return { refused: "invalid", why };
          throw error;
        }
        // Without signing values, or when ListParts gave no answer, the size is
        // only known now: a file over the limit is removed, and with it what the
        // key held before.
        if (maxBytes !== undefined && object.size > maxBytes) {
          await bucket.delete(key);
          return { refused: "too-large" };
        }
        return summary(object);
      },
      async cancelUpload(key, uploadId) {
        try {
          await bucket.resumeMultipartUpload(key, uploadId).abort();
        } catch (error) {
          if (errorCode(error) !== NO_SUCH_UPLOAD) throw error;
        }
      },
    },
    signer,
    opts,
  );
}
