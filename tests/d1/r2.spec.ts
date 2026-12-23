// The storage contract on an R2 bucket in miniflare. miniflare does not serve
// R2's S3 API, so the signed URLs are only made here, never used.

import { afterAll, describe, it, expect } from "vitest";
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
