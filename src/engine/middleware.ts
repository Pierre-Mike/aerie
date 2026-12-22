// JWT middleware. Reads the bearer token and sets `auth` on the context. Any
// failure, including no token at all, means an anonymous caller.

import type { MiddlewareHandler } from "hono";
import { createVerifier } from "./auth.ts";
import type { Cfg, Vars } from "./types.ts";

type Env = { Variables: Vars };

export function authMiddleware(cfg: Cfg): MiddlewareHandler<Env> {
  const verifyToken = createVerifier(cfg.jwt);

  return async (c, next) => {
    const header = c.req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
    // A thrown error (say, JWKS unreachable) is anonymous too.
    const result = await verifyToken(token).catch(() => null);
    c.set("auth", result?.ok ? result.value : null);
    return next();
  };
}
