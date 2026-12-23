// Token verifier and test helpers. The JWKS path uses a local key set.

import { describe, it, expect, beforeAll } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createVerifier, type AuthErrorKind, type VerifierOpts } from "../src/engine/auth.ts";
import { createStore } from "../src/engine/store.ts";
import { testAuth, testToken } from "../src/testing.ts";
import { buildConfig, type DB } from "../samples/worker/config.ts";
import type { Cfg } from "../src/engine/types.ts";
import { SECRET, seededPlatform, setup, bearer } from "./helpers.ts";

type Claims = Record<string, unknown>;
type Path = {
  jwt: Cfg["jwt"];
  opts: VerifierOpts;
  sign: (claims: Claims) => Promise<string>;
  signWithOtherKey: (claims: Claims) => Promise<string>;
};

const past = () => Math.floor(Date.now() / 1000) - 60;

async function secretPath(): Promise<Path> {
  return {
    jwt: { secret: SECRET },
    opts: {},
    sign: (claims) => testToken(claims, SECRET),
    signWithOtherKey: (claims) => testToken(claims, "another-secret-32-bytes-minimum-pad-xx"),
  };
}

async function jwksPath(): Promise<Path> {
  const mine = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(mine.publicKey)), kid: "k1", alg: "RS256" };
  const signWith = (key: KeyLike) => (claims: Claims) => {
    const jwt = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" });
    if (claims["exp"] === undefined) jwt.setExpirationTime("1h");
    return jwt.sign(key);
  };
  return {
    jwt: { jwksUrl: "https://idp.invalid/.well-known/jwks.json" },
    opts: { keys: createLocalJWKSet({ keys: [jwk] }) },
    sign: signWith(mine.privateKey),
    signWithOtherKey: signWith(other.privateKey),
  };
}

describe.each([
  ["shared secret", secretPath],
  ["JWKS", jwksPath],
])("verifyToken (%s)", (_name, makePath) => {
  let path: Path;
  beforeAll(async () => {
    path = await makePath();
  });

  const verify = (token: string, extra: Partial<Cfg["jwt"]> = {}) =>
    createVerifier({ ...path.jwt, ...extra }, path.opts)(token);

  const kindOf = async (token: string, extra: Partial<Cfg["jwt"]> = {}): Promise<AuthErrorKind | "ok"> => {
    const res = await verify(token, extra);
    return res.ok ? "ok" : res.error.kind;
  };

  it("returns the Auth for a good token", async () => {
    const res = await verify(await path.sign({ sub: "alice", role: "user" }));
    expect(res).toMatchObject({ ok: true, value: { userId: "alice", role: "user", raw: { sub: "alice" } } });
  });

  it("fails with missing for an empty token", async () => {
    expect(await kindOf("")).toBe("missing");
  });

  it("fails with malformed for a string that is not a JWT", async () => {
    expect(await kindOf("nonsense")).toBe("malformed");
    expect(await kindOf("a.b.c")).toBe("malformed");
  });

  it("fails with expired for a past exp", async () => {
    expect(await kindOf(await path.sign({ sub: "alice", exp: past() }))).toBe("expired");
  });

  it("fails with bad-signature for another key", async () => {
    expect(await kindOf(await path.signWithOtherKey({ sub: "alice" }))).toBe("bad-signature");
  });

  it("fails with bad-signature for an unsigned token", async () => {
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    expect(await kindOf(`${part({ alg: "none" })}.${part({ sub: "alice" })}.`)).toBe("bad-signature");
  });

  it("fails with bad-claims when there is no user id", async () => {
    expect(await kindOf(await path.sign({ role: "user" }))).toBe("bad-claims");
    expect(await kindOf(await path.sign({ sub: "alice" }), { userIdClaim: "app.id" })).toBe("bad-claims");
  });

  it("reads dotted claim paths", async () => {
    const token = await path.sign({ app: { user: { id: "u9" }, role: "admin" } });
    const res = await verify(token, { userIdClaim: "app.user.id", roleClaim: "app.role" });
    expect(res).toMatchObject({ ok: true, value: { userId: "u9", role: "admin" } });
  });

  it("checks issuer and audience when set", async () => {
    const want = { issuer: "https://idp.example", audience: "aerie" };
    const good = { sub: "alice", iss: want.issuer, aud: want.audience };
    expect(await kindOf(await path.sign(good), want)).toBe("ok");
    expect(await kindOf(await path.sign({ ...good, iss: "https://evil.example" }), want)).toBe("bad-claims");
    expect(await kindOf(await path.sign({ ...good, aud: "other" }), want)).toBe("bad-claims");
    expect(await kindOf(await path.sign({ sub: "alice" }), want)).toBe("bad-claims");
  });
});

describe("verifyToken failures that are not the token's fault", () => {
  it("throws when the key source fails", async () => {
    const path = await jwksPath();
    const verify = createVerifier(path.jwt, {
      keys: async () => {
        throw new Error("jwks unreachable");
      },
    });
    await expect(verify(await path.sign({ sub: "alice" }))).rejects.toThrow("jwks unreachable");
  });
});

describe("auth module", () => {
  it("does not import hono", () => {
    const source = readFileSync(join(__dirname, "../src/engine/auth.ts"), "utf8");
    expect(source).not.toMatch(/(from|import\()\s*["']hono/);
  });
});

describe("authMiddleware", () => {
  it("treats an expired token as anonymous", async () => {
    const app = setup();
    const expired = await testToken({ sub: "alice", role: "user", exp: past() }, SECRET);
    expect((await app.request("/api/posts", { headers: bearer(expired) })).status).toBe(200);
    const res = await app.request("/api/posts", {
      method: "POST",
      headers: bearer(expired),
      body: JSON.stringify({ title: "hi", body: "x", authorId: "alice" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("testing helpers", () => {
  it("testToken signs with the algorithm asked for", async () => {
    const token = await testToken({ sub: "alice" }, SECRET, { algorithm: "HS512" });
    const res = await createVerifier({ secret: SECRET, algorithm: "HS512" })(token);
    expect(res.ok).toBe(true);
  });

  it("testAuth matches a verified token and works with the store", async () => {
    const auth = testAuth({ userId: "alice", role: "user" });
    const res = await createVerifier({ secret: SECRET })(
      await testToken({ sub: "alice", role: "user" }, SECRET),
    );
    expect(res).toMatchObject({ ok: true, value: { userId: auth.userId, role: auth.role, raw: auth.raw } });
    const store = createStore<DB>(buildConfig(SECRET), seededPlatform<DB>());
    const post = await store.posts.create({ title: "hi", body: "x", authorId: "alice" }, { auth });
    expect(post.ok).toBe(true);
  });
});
