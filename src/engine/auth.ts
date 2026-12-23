// Token verification. Checks HS-* (shared secret) or RS-* (JWKS) tokens and
// turns their claims into an `Auth`. No requests or status codes in here — the
// HTTP middleware is one adapter on top (see middleware.ts).
//
// Example:
//   const verifyToken = createVerifier(cfg.jwt);
//   const res = await verifyToken(token);
//   if (res.ok) res.value.userId;
//   else res.error.kind; // "missing" | "malformed" | "expired" | ...

import { jwtVerify, createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, type JWTVerifyOptions } from "jose";
import type { Result } from "./store.ts";
import type { Auth, Cfg } from "./types.ts";

export type { Auth, Result };

export type AuthErrorKind =
  | "missing" // no token given
  | "malformed" // not a readable JWT
  | "expired"
  | "bad-signature" // wrong key, unknown key id or algorithm not accepted
  | "bad-claims"; // no user id, or issuer / audience / nbf rejected

export type AuthError = { kind: AuthErrorKind; message: string };

export type VerifyToken = (token: string) => Promise<Result<Auth, AuthError>>;

export type VerifierOpts = {
  /**
   * Where to find public keys for a `jwksUrl` config, in place of fetching that
   * URL. For example jose's `createLocalJWKSet`. Ignored for a `secret` config.
   */
  keys?: JWTVerifyGetKey;
};

const fail = (kind: AuthErrorKind, message: string): Result<never, AuthError> => ({
  ok: false,
  error: { kind, message },
});

/**
 * Build `verifyToken` from the `jwt` section of the config. Problems with the
 * token come back as values. Anything else, such as a JWKS endpoint that can't
 * be reached, throws.
 */
export function createVerifier(jwt: Cfg["jwt"], opts: VerifierOpts = {}): VerifyToken {
  const userIdClaim = jwt.userIdClaim ?? "sub";
  const roleClaim = jwt.roleClaim ?? "role";
  const verify = "secret" in jwt ? buildHsVerifier(jwt) : buildJwksVerifier(jwt, opts.keys);

  return async (token) => {
    if (!token) return fail("missing", "no token");
    let payload: Record<string, unknown>;
    try {
      payload = await verify(token);
    } catch (e) {
      const kind = errorKind(e);
      if (!kind) throw e;
      return fail(kind, (e as Error).message);
    }
    const userId = readClaim(payload, userIdClaim);
    const role = readClaim(payload, roleClaim);
    if (typeof userId !== "string") {
      return fail("bad-claims", `no user id in claim '${userIdClaim}'`);
    }
    return {
      ok: true,
      value: { userId, role: typeof role === "string" ? role : undefined, raw: payload },
    };
  };
}

type JwtCfg<K extends string> = Extract<Cfg["jwt"], Record<K, unknown>>;

function buildHsVerifier(jwt: JwtCfg<"secret">) {
  const key = new TextEncoder().encode(jwt.secret);
  const options = {
    algorithms: [jwt.algorithm ?? "HS256"],
    issuer: jwt.issuer,
    audience: jwt.audience,
  } as JWTVerifyOptions;
  return async (token: string): Promise<JWTPayload> =>
    (await jwtVerify(token, key, options)).payload;
}

function buildJwksVerifier(jwt: JwtCfg<"jwksUrl">, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? createRemoteJWKSet(new URL(jwt.jwksUrl));
  const options = { issuer: jwt.issuer, audience: jwt.audience } as JWTVerifyOptions;
  return async (token: string): Promise<JWTPayload> =>
    (await jwtVerify(token, jwks, options)).payload;
}

/** Which failure a jose error is, or null if the token is not at fault. */
function errorKind(e: unknown): AuthErrorKind | null {
  if (e instanceof errors.JWTExpired) return "expired";
  if (e instanceof errors.JWTClaimValidationFailed) return "bad-claims";
  if (e instanceof errors.JWSInvalid || e instanceof errors.JWTInvalid) return "malformed";
  if (
    e instanceof errors.JWSSignatureVerificationFailed ||
    e instanceof errors.JWKSNoMatchingKey ||
    e instanceof errors.JWKSMultipleMatchingKeys ||
    e instanceof errors.JOSEAlgNotAllowed ||
    e instanceof errors.JOSENotSupported
  ) {
    return "bad-signature";
  }
  return null;
}

function readClaim(payload: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, k) => {
    if (acc && typeof acc === "object" && k in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[k];
    }
    return undefined;
  }, payload);
}
