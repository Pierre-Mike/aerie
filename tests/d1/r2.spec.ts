// The storage contract on an R2 bucket in miniflare. miniflare does not serve
// R2's S3 API, so the signed URLs are only made here, never used, and S3's
// ListParts is answered by a stand-in below.

import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Miniflare } from "miniflare";
import { r2Storage } from "../../src/storage/r2.ts";
import { storageContract, value } from "../storage-contract.ts";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('') } }",
  compatibilityDate: "2024-09-01",
  r2Buckets: ["B"],
});
afterAll(() => mf.dispose());

async function emptyBucket(): Promise<R2Bucket> {
  const bucket = (await mf.getR2Bucket("B")) as unknown as R2Bucket;
  for (;;) {
    const page = await bucket.list();
    if (page.objects.length === 0) return bucket;
    await bucket.delete(page.objects.map((o) => o.key));
  }
}

const signing = { accountId: "acc", bucketName: "B", accessKeyId: "AKID", secretAccessKey: "secret" };

// What S3's ListParts would answer: the size of each part sent below, a page at
// a time. Written from S3's documented response, not from a real R2 answer.
const sizes = new Map<string, Map<number, number>>();
let pageSize = 1000;
let listPartsStatus = 200;
let listPartsCalls = 0;
const partsOf = (key: string, uploadId: string) => {
  const id = `${key}\n${uploadId}`;
  return sizes.get(id) ?? sizes.set(id, new Map()).get(id)!;
};
async function listParts(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  const query = url.searchParams;
  listPartsCalls++;
  expect(url.origin).toBe("https://acc.r2.cloudflarestorage.com");
  expect(url.pathname.startsWith("/B/")).toBe(true);
  expect(query.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  expect(query.get("X-Amz-SignedHeaders")).toBe("host");
  if (listPartsStatus !== 200) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: listPartsStatus });
  const key = decodeURIComponent(url.pathname.slice(3));
  const after = Number(query.get("part-number-marker") ?? 0);
  const all = [...partsOf(key, query.get("uploadId")!)].filter(([part]) => part > after).sort((a, b) => a[0] - b[0]);
  const page = all.slice(0, pageSize);
  const more = all.length > page.length;
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><Key>k</Key><IsTruncated>${more}</IsTruncated>` +
    (more ? `<NextPartNumberMarker>${page[page.length - 1]![0]}</NextPartNumberMarker>` : "") +
    page
      .map(([part, size]) => `<Part><PartNumber>${part}</PartNumber><ETag>"e"</ETag>\n<Size>${size}</Size></Part>`)
      .join("") +
    "</ListPartsResult>";
  return new Response(xml, { headers: { "content-type": "application/xml" } });
}
beforeEach(() => {
  pageSize = 1000;
  listPartsStatus = 200;
  listPartsCalls = 0;
  vi.stubGlobal("fetch", listParts);
});
afterEach(() => vi.unstubAllGlobals());

// A client would PUT the part to the presigned URL. Here the binding takes it,
// and the tag is quoted as R2's S3 API quotes its ETag header.
storageContract("r2", async (opts) => r2Storage(await emptyBucket(), { ...signing, ...opts }), {
  miniflare: true,
  async sendPart(_storage, signed, { key, uploadId, part }, body) {
    const query = new URL(signed.url).searchParams;
    expect([query.get("uploadId"), query.get("partNumber")]).toEqual([uploadId, String(part)]);
    const bucket = (await mf.getR2Bucket("B")) as unknown as R2Bucket;
    try {
      const sent = await bucket.resumeMultipartUpload(key, uploadId).uploadPart(part, body);
      partsOf(key, uploadId).set(part, body.byteLength);
      return { status: 200, tag: `"${sent.etag}"` };
    } catch (error) {
      if (String(error).includes("(10024)")) return { status: 404, tag: "" };
      throw error;
    }
  },
});

describe("r2 without signing credentials", () => {
  it("does everything but sign", async () => {
    const files = r2Storage(await emptyBucket());
    value(await files.put("a", "x", { contentType: "text/plain" }));
    expect(await value(await files.get("a")).text()).toBe("x");
    expect(value(await files.list()).items).toEqual([{ key: "a", size: 1, contentType: "text/plain" }]);
    for (const res of [await files.signUpload("a"), await files.signDownload("a"), await files.signPart("a", "id", 1)]) {
      expect(!res.ok && res.error.kind).toBe("signing-not-configured");
    }
    // Starting, finishing and cancelling an upload in parts need no credentials.
    const bucket = (await mf.getR2Bucket("B")) as unknown as R2Bucket;
    const { uploadId } = value(await files.startUpload("big", { contentType: "text/plain" }));
    const { etag } = await bucket.resumeMultipartUpload("big", uploadId).uploadPart(1, "parts");
    expect(value(await files.finishUpload("big", uploadId, [{ part: 1, tag: etag }]))).toEqual({
      key: "big",
      size: 5,
      contentType: "text/plain",
    });
    value(await files.cancelUpload("b", value(await files.startUpload("b")).uploadId));
    value(await files.delete("big"));
    value(await files.delete("a"));
  });
});

describe("r2: a finish over maxBytes", () => {
  /** A file "old" under "a", and an upload for "a" with parts of these sizes. */
  async function setup(opts: object, ...partSizes: number[]) {
    const bucket = await emptyBucket();
    const files = r2Storage(bucket, { maxBytes: 10, ...opts });
    value(await files.put("a", "old"));
    const { uploadId } = value(await files.startUpload("a"));
    const parts = [];
    for (const [i, size] of partSizes.entries()) {
      const { etag } = await bucket.resumeMultipartUpload("a", uploadId).uploadPart(i + 1, "x".repeat(size));
      partsOf("a", uploadId).set(i + 1, size);
      parts.push({ part: i + 1, tag: etag });
    }
    return { bucket, files, uploadId, parts };
  }
  const text = async (files: ReturnType<typeof r2Storage>) => (await files.get("a")).ok && (await value(await files.get("a")).text());

  it("is refused before the join, from the sizes ListParts gives, so the file stays", async () => {
    const { bucket, files, uploadId, parts } = await setup(signing, 11);
    const res = await files.finishUpload("a", uploadId, parts);
    expect(!res.ok && res.error.kind).toBe("too-large");
    expect(await text(files)).toBe("old");
    // The upload was dropped, parts and all.
    await expect(bucket.resumeMultipartUpload("a", uploadId).uploadPart(2, "x")).rejects.toThrow("(10024)");
  });

  it("adds up the parts over every page of the list", async () => {
    pageSize = 2;
    const { files, uploadId, parts } = await setup(signing, 4, 4, 4);
    const res = await files.finishUpload("a", uploadId, parts);
    expect(!res.ok && res.error.kind).toBe("too-large");
    expect(listPartsCalls).toBe(2);
    expect(await text(files)).toBe("old");
  });

  it("counts only the parts that are listed for the join", async () => {
    const { files, uploadId, parts } = await setup(signing, 6, 6);
    expect(value(await files.finishUpload("a", uploadId, [parts[1]!]))).toEqual({ key: "a", size: 6 });
  });

  // The difference the README names: with no way to ask for the sizes, R2 has
  // replaced the file by the time its size is known.
  it("is only seen after the join without signing values, or when ListParts fails, and the file is lost", async () => {
    for (const opts of [{}, signing]) {
      listPartsStatus = 403;
      const { files, uploadId, parts } = await setup(opts, 11);
      const res = await files.finishUpload("a", uploadId, parts);
      expect(!res.ok && res.error.kind).toBe("too-large");
      expect(await text(files)).toBe(false);
      expect(value(await files.list()).items).toEqual([]);
    }
  });

  it("does not ask for sizes when there is no limit", async () => {
    const { files, uploadId, parts } = await setup({ ...signing, maxBytes: undefined }, 11);
    expect(value(await files.finishUpload("a", uploadId, parts)).size).toBe(11);
    expect(listPartsCalls).toBe(0);
  });
});

describe("r2: what miniflare would let through", () => {
  // miniflare joins an empty list into an empty file. The shared rules refuse it first.
  it("never joins an empty list of parts over a file", async () => {
    const files = r2Storage(await emptyBucket(), signing);
    value(await files.put("a", "old"));
    const { uploadId } = value(await files.startUpload("a"));
    const res = await files.finishUpload("a", uploadId, []);
    expect(!res.ok && res.error.kind).toBe("invalid");
    expect(await value(await files.get("a")).text()).toBe("old");
    value(await files.cancelUpload("a", uploadId));
  });

  // An id made for another key: the call fails, as `backend` here. Real R2 is not verified.
  it("does not finish, cancel or take a part for an upload of another key", async () => {
    const bucket = await emptyBucket();
    const files = r2Storage(bucket, signing);
    const { uploadId } = value(await files.startUpload("a"));
    const { etag } = await bucket.resumeMultipartUpload("a", uploadId).uploadPart(1, "mine");
    await expect(bucket.resumeMultipartUpload("b", uploadId).uploadPart(1, "x")).rejects.toThrow("(10024)");
    expect((await files.finishUpload("b", uploadId, [{ part: 1, tag: etag }])).ok).toBe(false);
    expect((await files.scope("a").finishUpload("a", uploadId, [{ part: 1, tag: etag }])).ok).toBe(false);
    await files.cancelUpload("b", uploadId);
    expect(value(await files.list()).items).toEqual([]);
    expect(value(await files.finishUpload("a", uploadId, [{ part: 1, tag: etag }]))).toEqual({ key: "a", size: 4 });
  });
});
