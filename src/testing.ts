// Test helpers: mint a shared-secret token, or an `Auth` for direct store calls.
//
// Example:
//   const t = await testToken({ sub: "alice", role: "user" }, SECRET);
//   await app.request("/posts", { headers: { Authorization: `Bearer ${t}` } });
//   await store.posts.list({ auth: testAuth({ userId: "alice", role: "user" }) });

import { SignJWT } from "jose";
import type { Auth } from "./engine/types.ts";

/**
 * Sign `claims` with a shared secret. Expires in one hour unless `claims.exp`
 * is set. Pass `algorithm` when the config uses HS384 or HS512.
 */
export function testToken(
  claims: Record<string, unknown>,
  secret: string,
  { algorithm = "HS256" }: { algorithm?: "HS256" | "HS384" | "HS512" } = {},
): Promise<string> {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: algorithm }).setIssuedAt();
  if (claims.exp === undefined) jwt.setExpirationTime("1h");
  return jwt.sign(new TextEncoder().encode(secret));
}

/** The `Auth` a verified token with `sub` and `role` claims would give. */
export function testAuth({ userId, role }: { userId: string; role?: string }): Auth {
  return { userId, role, raw: role === undefined ? { sub: userId } : { sub: userId, role } };
}
