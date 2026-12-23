// R2's signed URLs cannot be tried here, so the signer is checked against AWS's
// published examples and the R2 URLs by their parts.

import { describe, it, expect } from "vitest";
import { presignUrl, sigv4Signature } from "../src/storage/sigv4.ts";
import { r2Storage } from "../src/storage/r2.ts";

describe("AWS Signature Version 4", () => {
  // "get-vanilla" from the AWS SigV4 test suite.
  it("signs get-vanilla", async () => {
    const signature = await sigv4Signature({
      method: "GET",
      path: "/",
      query: {},
      headers: { Host: "example.amazonaws.com", "X-Amz-Date": "20150830T123600Z" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      date: "20150830T123600Z",
      region: "us-east-1",
      service: "service",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    });
    expect(signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  // "Authenticating Requests: Using Query Parameters" in the S3 API reference.
  it("presigns the S3 example URL", async () => {
    const url = await presignUrl({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      expiresIn: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
      region: "us-east-1",
      service: "s3",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("R2 signed URLs", () => {
  const signing = {
    accountId: "acc",
    bucketName: "files",
    accessKeyId: "AKID",
    secretAccessKey: "secret",
    now: () => Date.parse("2030-01-02T03:04:05.678Z"),
  };
  // Signing never touches the bucket.
  const files = r2Storage({} as R2Bucket, signing).scope("users/alice");
  const parts = async (result: ReturnType<typeof files.signDownload>) => {
    const res = await result;
    if (!res.ok) throw new Error(res.error.message);
    const url = new URL(res.value.url);
    return { res: res.value, url, query: Object.fromEntries(url.searchParams) };
  };

  it("points an upload at the S3 API with the content type signed", async () => {
    const { res, url, query } = await parts(files.signUpload("a b(1).png", { contentType: "image/png", expiresIn: 60 }));
    expect(url.origin).toBe("https://acc.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/files/users/alice/a%20b%281%29.png");
    expect(res).toMatchObject({ method: "PUT", headers: { "content-type": "image/png" } });
    expect(res.expiresAt).toBe("2030-01-02T03:05:05.000Z");
    expect(query).toEqual({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": "AKID/20300102/auto/s3/aws4_request",
      "X-Amz-Date": "20300102T030405Z",
      "X-Amz-Expires": "60",
      "X-Amz-SignedHeaders": "content-type;host",
      "X-Amz-Signature": expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("signs content-length only for an exact size", async () => {
    const sized = await parts(files.signUpload("a", { size: 10 }));
    expect(sized.query["X-Amz-SignedHeaders"]).toBe("content-length;host");
    expect((sized.res as unknown as { headers: object }).headers).toEqual({});
    const capped = await parts(files.signUpload("a", { maxBytes: 10 }));
    expect(capped.query["X-Amz-SignedHeaders"]).toBe("host");
  });

  // Not yet tried against real R2: the URL is checked by its parts.
  it("points a part at S3's UploadPart, with the part number and the upload id signed", async () => {
    const sign = (part: number, uploadId: string, opts = {}) => parts(files.signPart("big file.bin", uploadId, part, opts));
    const { res, url, query } = await sign(3, "an-id_with-all.its~chars", { expiresIn: 60 });
    expect(url.origin).toBe("https://acc.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/files/users/alice/big%20file.bin");
    expect(res).toMatchObject({ method: "PUT", headers: {}, expiresAt: "2030-01-02T03:05:05.000Z" });
    expect(query).toEqual({
      partNumber: "3",
      uploadId: "an-id_with-all.its~chars",
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": "AKID/20300102/auto/s3/aws4_request",
      "X-Amz-Date": "20300102T030405Z",
      "X-Amz-Expires": "60",
      "X-Amz-SignedHeaders": "host",
      "X-Amz-Signature": expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // Both are inside the signature: another part or upload is another URL.
    const signatures = [query, (await sign(4, "an-id_with-all.its~chars", { expiresIn: 60 })).query].map(
      (q) => q["X-Amz-Signature"],
    );
    signatures.push((await sign(3, "another-id", { expiresIn: 60 })).query["X-Amz-Signature"]);
    expect(new Set(signatures).size).toBe(3);
    // The same signature as the signer gives for that query by hand.
    const { "X-Amz-Signature": signature, ...signed } = query;
    expect(
      await sigv4Signature({
        method: "PUT",
        path: "/files/users/alice/big file.bin",
        query: signed as Record<string, string>,
        headers: { host: "acc.r2.cloudflarestorage.com" },
        payloadHash: "UNSIGNED-PAYLOAD",
        date: "20300102T030405Z",
        region: "auto",
        service: "s3",
        secretAccessKey: "secret",
      }),
    ).toBe(signature);
    // An id with characters a query must escape is escaped once.
    const odd = await sign(1, "a+b/c=d&e");
    expect(odd.url.search).toContain("uploadId=a%2Bb%2Fc%3Dd%26e&");
    expect(odd.query["uploadId"]).toBe("a+b/c=d&e");
  });

  it("signs content-length for a part of an exact size", async () => {
    const sized = await parts(files.signPart("a", "id", 1, { size: 10 }));
    expect(sized.query["X-Amz-SignedHeaders"]).toBe("content-length;host");
    expect((sized.res as unknown as { headers: object }).headers).toEqual({});
  });

  it("signs the download name into the query", async () => {
    const plain = await parts(files.signDownload("a"));
    const named = await parts(files.signDownload("a", { downloadName: "r.pdf" }));
    expect(named.query["response-content-disposition"]).toBe(`attachment; filename="r.pdf"; filename*=UTF-8''r.pdf`);
    expect(named.query["X-Amz-Signature"]).not.toBe(plain.query["X-Amz-Signature"]);
  });

  it("encodes each part of the key once and keeps the slashes", async () => {
    const key = "a b/c+d/é😀/~-_.!*'()/%2F?#&=;,@:$";
    const { url } = await parts(files.signDownload(key));
    expect(url.pathname).toBe(
      "/files/users/alice/a%20b/c%2Bd/%C3%A9%F0%9F%98%80/~-_.%21%2A%27%28%29/%252F%3F%23%26%3D%3B%2C%40%3A%24",
    );
    expect(decodeURIComponent(url.pathname)).toBe(`/files/users/alice/${key}`);
  });

  it("never puts the secret in a URL, and signs for 7 days at most", async () => {
    const storage = r2Storage({} as R2Bucket, { ...signing, secretAccessKey: "kept-out-of-every-url" });
    const week = await storage.signDownload("a", { expiresIn: 604_800, downloadName: "a.txt" });
    const up = await storage.signUpload("a", { contentType: "text/plain", size: 1 });
    for (const res of [week, up]) expect(res.ok && res.value.url.includes("kept-out-of-every-url")).toBe(false);
    expect(week.ok && new URL(week.value.url).searchParams.get("X-Amz-Expires")).toBe("604800");
    const longer = await storage.signDownload("a", { expiresIn: 604_801 });
    expect(!longer.ok && longer.error.kind).toBe("invalid");
    expect(JSON.stringify(longer)).not.toContain("kept-out-of-every-url");
  });

  it("says when a credential is missing", async () => {
    for (const missing of ["accountId", "bucketName", "accessKeyId", "secretAccessKey"] as const) {
      const storage = r2Storage({} as R2Bucket, { ...signing, [missing]: undefined });
      for (const res of [await storage.signUpload("a"), await storage.signDownload("a"), await storage.signPart("a", "id", 1)]) {
        expect(!res.ok && res.error.kind).toBe("signing-not-configured");
      }
    }
  });
});
