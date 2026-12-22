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

## One file per feature

When an app is split by feature, each feature declares the entities it owns in its own file, and the config merges them:

```
src/
  config.ts
  features/
    users/users.ts
    orders/orders.ts
```

```ts
// src/features/users/users.ts
import { defineEntity } from "aerie/entity";

export const users = defineEntity("users", {
  fields: { name: "string", email: "string" },
  policies: { create: { roles: ["admin"] }, read: "public", update: { rule: "row.id == auth.userId" }, delete: { roles: ["admin"] } },
});
```

```ts
// src/features/orders/orders.ts
import { defineEntity } from "aerie/entity";
import { users } from "../users/users.ts";

export const orders = defineEntity("orders", {
  fields: { item: "string", buyerId: "string", buyerName: { type: "string", required: false } },
  policies: { create: "authenticated", read: { rule: "row.buyerId == auth.userId" }, update: { roles: ["admin"] }, delete: { roles: ["admin"] } },
  relations: { buyer: { kind: "belongsTo", target: "users", fk: "buyerId" } },
  uses: [users],                          // the other entities the hooks work with
  hooks: {
    beforeCreate: async (row, ctx) => {
      const buyer = await ctx.store.users.get(String(row.buyerId), { auth: "system" });   // typed
      return { ...row, buyerName: buyer.ok ? buyer.value.name : "" };
    },
  },
});
```

```ts
// src/config.ts
import { defineConfig } from "aerie/entity";
import type { DbOf } from "aerie/types";
import { users } from "./features/users/users.ts";
import { orders } from "./features/orders/orders.ts";

export const cfg = defineConfig({
  jwt: { secret, userIdClaim: "sub", roleClaim: "role" },
  entities: [users, orders],
});
export type DB = DbOf<typeof cfg>;        // row types, written once
```

`defineConfig` throws at startup when two entities share a name, or when a relation or `uses` names an entity that is not in the list. No entity can be named `only`, since that is a store method.

A feature can take a store that holds its own tables and nothing else:

```ts
const store = createStore<DB>(cfg, platform).only("orders");

await store.orders.list({ auth, include: ["buyer"] });   // reads users under its read policy
await store.users.list({ auth });                        // type error, and no such property
```

Relations still reach outside the scope, read-only: a `belongsTo` write checks that the target exists, and `include` returns what the caller may read.

Hooks in an entity file get `ctx.store` with the entity itself plus whatever `uses` lists, typed. Custom routes do the same with `uses`:

```ts
export const myOrders = defineRoute({
  method: "GET",
  path: "/my-orders",
  auth: "authenticated",
  uses: [orders],
  handler: async ({ auth, store }) => {
    const res = await store.orders.list({ auth });       // typed, orders only
    return res.ok ? res.value : [];
  },
});
```

The single-object config shown at the top keeps working. There, hooks and routes without `uses` get every entity.

## Adapters

An adapter builds the `Platform` (database and storage) the engine runs on.

| Import | Runtime | Database |
|---|---|---|
| `aerie/adapters/cloudflare` | Cloudflare Workers | D1, optional R2 |
| `aerie/adapters/node-sqlite` | Node | better-sqlite3, an optional peer dependency: install it yourself |
| `aerie/adapters/bun-sqlite` | Bun | `bun:sqlite`, built in, no native build |

`aerie/adapters/fs-storage` adds file or in-memory storage for the SQLite adapters.

## Custom routes

CRUD comes from the entities in the config. Anything else is one function per file, registered in the same config:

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

## Validation

Every `create` and `update` is checked before anything is written, on the routes and in the store.

```ts
fields: {
  title:  "string",                                   // required
  note:   { type: "string", required: false },        // may be left out, or null
  status: { type: "string", default: "draft" },       // may be left out on create
  cover:  { type: "file", required: false },          // a storage key, e.g. from /upload
  dueAt:  { type: "datetime", required: false },
},
timestamps: true,
```

| Type | Accepts |
|---|---|
| `string`, `file` | a string (`file` holds a storage key) |
| `int` | a whole number that a JavaScript number holds exactly |
| `bool` | `true` or `false`. Stored as `1` or `0` (an `INTEGER` column) and read back as `true` or `false` on every adapter |
| `datetime` | an ISO 8601 string: `2024-05-01`, `2024-05-01T10:30:00Z`, `2024-05-01T10:30+02:00` |

- `create` requires every field that has neither `required: false` nor a `default`, and applies defaults.
- `update` checks the fields in the patch with the same type rules and does not require the others.
- `null` is accepted only on `required: false` fields. Those columns must be nullable in the table, and their row type is `T | null` and may be absent.
- Fields that are not in the config are dropped.
- Values a hook sets are written as they are, without these checks. Hooks are your own code.
- `timestamps: true` fills `createdAt` and `updatedAt` with ISO 8601 strings. Your table must have both columns (`TEXT`). Values sent by a caller are ignored.

A failed check names every bad field:

```ts
{
  kind: "invalid",
  message: "missing field: title",                 // the first bad field
  fields: [
    { name: "title", problem: "missing" },
    { name: "dueAt", problem: "expected datetime (ISO 8601), got string" },
  ],
}
```

A `null` that the config allows but a `NOT NULL` column refuses is `invalid` too: `{ name: "level", problem: "must not be null" }`.

A write that breaks a unique constraint comes back as `conflict`, with the column names when SQLite reports them: `{ kind: "conflict", message: "already taken: email", fields: [{ name: "email", problem: "already taken" }] }`.

On the routes the body is `{ error: message, fields }`:

| Kind | Status |
|---|---|
| `invalid`, `relation-not-found` | 400 |
| `denied`, `forbidden` | 403 |
| `not-found` | 404 |
| `conflict` | 409 |

The typed client throws a `ClientError` for these, with `status`, `error` (the message) and `fields`:

```ts
import { ClientError } from "aerie/client";

try {
  await c.users.create({ name: "Al", email: "taken@example.com" });
} catch (e) {
  if (e instanceof ClientError && e.status === 409) e.fields; // [{ name: "email", problem: "already taken" }]
}
```

Any other database error is thrown by the store, and a route answers 500 without the driver's message.

`fieldsFrom(table)` carries `notNull` and defaults over from Drizzle. A nullable column is `required: false`. A column with an SQL default is left to the database, so the row returned by `create` does not include it. `$defaultFn` runs only in Drizzle's own inserts, so such a column stays required when it is `notNull`.

## Use it without HTTP

The engine is a store you call as plain functions. The CRUD routes are a thin adapter on top of it, so both doors share the same config, validation, relation checks and hooks.

```ts
import { createStore } from "aerie/store";
import type { DB } from "./config";

const store = createStore<DB>(cfg, platform);

const res = await store.posts.create({ title: "hi", body: "x", authorId: "alice" }, { auth });
if (!res.ok) return res.error;          // { kind: "denied" | "forbidden" | "not-found" | "invalid" | "relation-not-found" | "conflict", message, fields? }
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

Custom route handlers and hooks get the store in their context. With `uses` it is typed and limited to those entities (see "One file per feature"). Without it, in the single-object config, cast for typed rows: `ctx.store as Store<DB>`.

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

160/160 tests green on Node, and the 63-test store and validation suite passes on Bun. Working today:

- Entities — fields (string/int/bool/datetime/file), policies (public / authenticated / roles / arbitrary expression rules via jsep), validation of every write with per-field errors, defaults and timestamps
- Relations — `belongsTo` (FK validation on write) + `hasMany` (`?include=` expansion on read)
- Entity files — `defineEntity` per feature, `defineConfig` to merge them, `store.only(...)` for a store scoped to some entities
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
