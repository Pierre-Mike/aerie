# aerie

One config file → typed CRUD + auth, on Cloudflare Workers (or anywhere).

```ts
// src/config.ts — your whole backend
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { fieldsFrom } from "aerie/drizzle";

export const posts = sqliteTable("posts", {
  id:       text("id").primaryKey(),
  title:    text("title").notNull(),
  body:     text("body").notNull(),
  authorId: text("authorId").notNull(),
});

export default {
  jwt: { secret: env.JWT_SECRET, userIdClaim: "sub", roleClaim: "role" },
  entities: {
    posts: {
      fields: fieldsFrom(posts),
      policies: {
        create: { roles: ["user", "admin"] },
        read:   "public",
        update: { rule: "row.authorId == auth.userId" },
        delete: { roles: ["admin"] },
      },
    },
  },
} satisfies Cfg;
```

That's it. Drizzle owns columns + migrations. Aerie owns auth, policies, CRUD routes, row-level filters, and end-to-end TS types — all derived from this file.

## Why

80% of apps are auth + CRUD. Building it should be one file.

- **One source of truth** — entities, fields, policies, validation in `config.ts`. Add a field once.
- **End-to-end types** — config flows into Kysely, Hono routes, and the RPC client. No codegen.
- **External auth** — bring any IdP that issues a JWT (Clerk, Auth0, WorkOS, Better-Auth, Supabase). Aerie verifies and reads claims; never owns identity.
- **Cloudflare-first, not Cloudflare-only** — D1 + R2 + KV out of the box; `Platform` adapter swaps to Postgres/S3/Redis on Node, AWS, Bun.
- **Local-first** — `wrangler dev` gives you the full stack against local D1. Tests run via Vitest with in-memory SQLite.
- **Tiny** — ~600 LOC of engine + sample. Read it in an afternoon. Own it.

## Quick start

```bash
bun install
bun run test                # vitest on Node, in-memory better-sqlite3, no infra needed
bun run test:bun            # store suite on Bun, in-memory bun:sqlite
bun run migrate:local       # apply migrations to local D1
bun run dev                 # wrangler dev → http://localhost:8787
```

## Adapters

An adapter builds the `Platform` (database and storage) the engine runs on.

| Import | Runtime | Database |
|---|---|---|
| `aerie/adapters/cloudflare` | Cloudflare Workers | D1, optional R2 |
| `aerie/adapters/node-sqlite` | Node | better-sqlite3, an optional peer dependency: install it yourself |
| `aerie/adapters/bun-sqlite` | Bun | `bun:sqlite`, built in, no native build |

`aerie/adapters/fs-storage` adds file or in-memory storage for the SQLite adapters.

## Custom routes

CRUD lives in `config.ts`. Anything else is one function per file, registered in the same config:

```ts
// src/routes/checkout.ts
import { defineRoute } from "../engine/route.ts";
export const checkout = defineRoute({
  method: "POST",
  path: "/checkout",
  auth: { roles: ["user", "admin"] },   // same Policy DSL as entities
  body: CheckoutBody,                    // any { parse(unknown) => T } — Zod, Valibot, hand-rolled
  handler: ({ auth, body }) => {
    /* ... */
    return { url };
  },
});

// src/config.ts
import { checkout } from "./routes/checkout.ts";
export const cfg = { entities: { /* ... */ }, routes: [checkout] };
```

One file, one route, fully typed. JWT verified by the same middleware. The config still lists every endpoint in the app.

## Typed client

```ts
import { createClient } from "aerie/client";
import type { DB } from "./config";

const c = createClient<DB>("https://api.example.com", { token: clerkJwt });

const post = await c.posts.create({ title: "hi", body: "x", authorId: "alice" });
//    ^? typed return — { id, title, body, authorId }
const list = await c.posts.list();
const expanded = await c.posts.get(post.id, { include: ["author"] });
await c.posts.update(post.id, { title: "edited" });
```

Types derive from your config. No codegen, no separate schema.

## Use it without HTTP

The engine is a store you call as plain functions. The CRUD routes are a thin adapter on top of it, so both doors share the same config, validation, relation checks and hooks.

```ts
import { createStore } from "aerie/store";
import type { DB } from "./config";

const store = createStore<DB>(cfg, platform);

const res = await store.posts.create({ title: "hi", body: "x", authorId: "alice" }, { auth });
if (!res.ok) return res.error;          // { kind: "denied" | "forbidden" | "not-found" | "invalid" | "relation-not-found", message }
const post = res.value;                 // typed row

await store.posts.get(post.id, { auth, include: ["author"] });
await store.posts.list({ auth });
await store.posts.update(post.id, { title: "edited" }, { auth });
await store.posts.delete(post.id, { auth: "system" });
```

An included relation (`include` in the store, `?include=` on the routes) never shows more than a direct read of that entity would. The target's `read` policy applies to the same caller: a related row they may not read is `null` for `belongsTo` and left out of a `hasMany` list. A relation that points at a table with no entity in the config comes back empty for everyone but `"system"`.

Every call says who is asking. Pass an `Auth` (or `null` for anonymous) and the entity's policies apply, exactly as on the routes. Pass `"system"` to skip policy checks from trusted code that enforces its own rules. Validation, relation checks and hooks always run. Expected failures come back as values; the store doesn't throw for them.

If your rules live in your own functions, turn the generated routes off so no request can write around them:

```ts
const app = buildApp(cfg, platform, { crud: false });   // auth + custom routes only
```

Custom route handlers and hooks get the same store in their context (`ctx.store as Store<DB>` for typed rows).

## Check a token

```ts
import { createVerifier } from "aerie/auth";

const verifyToken = createVerifier(cfg.jwt);
const res = await verifyToken(token);

if (res.ok) await store.posts.list({ auth: res.value });
else res.error.kind; // "missing" | "malformed" | "expired" | "bad-signature" | "bad-claims"
```

Set `issuer` and `audience` in `cfg.jwt` to require a matching `iss` and `aud`. Problems with the token come back as values; other failures, such as an unreachable JWKS URL, throw. The routes use the same check and treat every failure as an anonymous caller.

In tests, mint tokens without any signing code:

```ts
import { testToken, testAuth } from "aerie/testing";

const t = await testToken({ sub: "alice", role: "user" }, secret);
await store.posts.list({ auth: testAuth({ userId: "alice", role: "user" }) });
```

## Schema & migrations (optional: Drizzle)

For real migrations, point Drizzle at your config and let aerie infer fields from the same tables:

```ts
// config.ts — schema + policies in one file
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { fieldsFrom } from "aerie/drizzle";

export const posts = sqliteTable("posts", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  authorId: text("authorId").notNull().references(() => users.id),
});

export const cfg = {
  entities: {
    posts: {
      fields: fieldsFrom(posts),                    // ← derived, not duplicated
      policies: { /* ... */ },
      relations: { /* ... */ },
    },
  },
};
```

```bash
bunx drizzle-kit generate    # emits SQL migration
bunx drizzle-kit push        # applies to D1 / SQLite / Postgres
```

Drizzle owns columns + migrations. Aerie owns auth, policies, CRUD, hooks, relations, the typed client. Same approach works against any Drizzle-supported DB. End-to-end runnable example in [`samples/posts/`](./samples/posts/).

## Status

110/110 tests green on Node, and the 27-test store suite passes on Bun. Working today:

- Entities — fields (string/int/bool/datetime/file), policies (public / authenticated / roles / arbitrary expression rules via jsep), validation
- Relations — `belongsTo` (FK validation on write) + `hasMany` (`?include=` expansion on read)
- Lifecycle hooks — beforeCreate / afterCreate / beforeUpdate / afterUpdate / beforeDelete / afterDelete
- Custom routes via `defineRoute` (one file per handler), composed in `cfg.routes`
- JWT verify — HS256 shared secret or remote JWKS (Clerk / Auth0 / Better-Auth)
- Storage — Platform.storage (R2 on CF, FS / memory on Node) + sample upload route
- Typed client — `createClient<DB>()` derives shapes from the config
- In-process store — `createStore<DB>()` runs the same engine without HTTP; CRUD routes optional via `buildApp(cfg, platform, { crud: false })`
- D1 adapter (Workers), better-sqlite3 adapter (Node), bun:sqlite adapter (Bun)
- Drizzle bridge — `fieldsFrom(table)` derives aerie fields from a Drizzle schema; migrations via `drizzle-kit`

Not production-ready. Known gaps: computed fields (function-based read-only columns), OpenAPI export, multi-tenant patterns, soft-delete sugar, Postgres/MySQL platform adapters (Kysely supports them — just need wiring).

## License

MIT.
