// AWS Signature Version 4 with WebCrypto, as far as presigned URLs need it.
// Checked against AWS's published examples in tests/sigv4.test.ts.

const utf8 = new TextEncoder();
const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", utf8.encode(text)));

async function hmac(key: Uint8Array | ArrayBuffer, text: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey("raw", key as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported as CryptoKey, utf8.encode(text));
}

/** RFC 3986: everything but A-Z a-z 0-9 - _ . ~ is percent-encoded. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (path: string) => path.split("/").map(encode).join("/");

const byName = ([a]: readonly [string, string], [b]: readonly [string, string]) => (a < b ? -1 : a > b ? 1 : 0);

const canonicalQuery = (query: Record<string, string>) =>
  Object.entries(query)
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(byName)
    .map(([name, value]) => `${name}=${value}`)
    .join("&");

/** Lower-case names, trimmed values, sorted by name. */
const canonicalHeaders = (headers: Record<string, string>) =>
  Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/ +/g, " ")] as const)
    .sort(byName);

export type SigV4Request = {
  method: string;
  /** Not yet encoded. */
  path: string;
  query: Record<string, string>;
  /** The signed headers, `host` among them. */
  headers: Record<string, string>;
  payloadHash: string;
  /** `YYYYMMDDTHHMMSSZ`. */
  date: string;
  region: string;
  service: string;
  secretAccessKey: string;
};

export async function sigv4Signature(r: SigV4Request): Promise<string> {
  const headers = canonicalHeaders(r.headers);
  const canonical = [
    r.method,
    encodePath(r.path),
    canonicalQuery(r.query),
    headers.map(([name, value]) => `${name}:${value}\n`).join(""),
    headers.map(([name]) => name).join(";"),
    r.payloadHash,
  ].join("\n");
  const day = r.date.slice(0, 8);
  const scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", r.date, scope, await sha256(canonical)].join("\n");
  let key = await hmac(utf8.encode(`AWS4${r.secretAccessKey}`), day);
  for (const part of [r.region, r.service, "aws4_request"]) key = await hmac(key, part);
  return hex(await hmac(key, toSign));
}

export type PresignRequest = {
  method: string;
  host: string;
  /** Not yet encoded, starting with "/". */
  path: string;
  /** Signed headers besides `host`: the request must send them with these values. */
  headers?: Record<string, string>;
  query?: Record<string, string>;
  expiresIn: number;
  now: Date;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
};

/** An https URL that carries its own signature in the query. */
export async function presignUrl(r: PresignRequest): Promise<string> {
  const date = r.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const headers: Record<string, string> = { ...r.headers, host: r.host };
  const query: Record<string, string> = {
    ...r.query,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${r.accessKeyId}/${date.slice(0, 8)}/${r.region}/${r.service}/aws4_request`,
    "X-Amz-Date": date,
    "X-Amz-Expires": String(r.expiresIn),
    "X-Amz-SignedHeaders": canonicalHeaders(headers)
      .map(([name]) => name)
      .join(";"),
  };
  const signature = await sigv4Signature({ ...r, query, headers, date, payloadHash: "UNSIGNED-PAYLOAD" });
  return `https://${r.host}${encodePath(r.path)}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}
