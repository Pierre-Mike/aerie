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

Writing an app with a coding agent? Give it [`llms.txt`](./llms.txt): the whole library on one page, shipped in the package.

How we decide what goes into aerie: [design principles](./PRINCIPLES.md).

## Why

80% of apps are auth + CRUD. Building it should be one file.

- **One source of truth** — entities, fields, policies, validation in `config.ts`. Add a field once.
- **End-to-end types** — config flows into Kysely, Hono routes, and the RPC client. No codegen.
- **External auth** — bring any IdP that issues a JWT (Clerk, Auth0, WorkOS, Better-Auth, Supabase). Aerie verifies and reads claims; never owns identity.
- **Cloudflare-first, not Cloudflare-only** — D1 + R2 + KV out of the box; `Platform` adapter swaps to Postgres/S3/Redis on Node, AWS, Bun.
- **Local-first** — `wrangler dev` gives you the full stack against local D1. Tests run via Vitest with in-memory SQLite, and on a local D1.
- **Tiny** — ~600 LOC of engine + sample. Read it in an afternoon. Own it.

## Install

aerie is not on a package registry yet. Depend on it by git URL, pinned to a tag or commit:

```bash
bun add github:Pierre-Mike/aerie#<tag-or-commit>
npm install github:Pierre-Mike/aerie#<tag-or-commit>
```

`dist/` (JavaScript and type declarations) is not in git. The `prepare` script builds it, and npm runs that script on a git install, so Node needs the npm install.

Bun does not run it, and does not need to: Bun and Wrangler resolve to the TypeScript sources, and the type checker falls back to them when `dist/` is missing. If `aerie` is in `trustedDependencies`, Bun runs `prepare`, which finds no build tools and leaves `dist/` out; the install still works.

With no `dist/`, `tsc` checks aerie's sources with your compiler options, and `skipLibCheck` does not skip them. The `tsconfig.json` needs these:

```jsonc
{
  "compilerOptions": {
    "moduleResolution": "Bundler",      // not "NodeNext"
    "allowImportingTsExtensions": true, // the sources import each other as "./file.ts"
    "noEmit": true,                     // required by the line above
    "strict": true
  }
}
```

The `tsconfig.json` that `bun init` writes has all four. `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUncheckedIndexedAccess`, `noImplicitOverride` and `verbatimModuleSyntax` may be on or off. `erasableSyntaxOnly` does not work: the sources use constructor parameter properties.

`lib` may be older than ES2022. aerie asks for the two ES2022 parts it uses (`es2022.object` and `es2022.error`), so your own code sees those too.

A Workers project made with `create-cloudflare` has to add `allowImportingTsExtensions`. The Node and Bun adapters (`aerie/adapters/bun-sqlite`, `node-sqlite`, `fs-storage`) also need `@types/node`, which `@types/bun` brings.

An install that has `dist/` (the npm git install, or a packed tarball) reads the declarations and needs none of this.

A Bun install from `github:` leaves out the tests and samples (`.gitattributes`). Other git URLs, such as `git+https://`, copy the whole repository.

`hono`, `jose`, `jsep` and `kysely` come with aerie. Add these yourself when you import what needs them:

| Import | Also install |
|---|---|
| `aerie/drizzle` | `drizzle-orm` |
| `aerie/adapters/cloudflare` | `kysely-d1`, and `@cloudflare/workers-types` (or `wrangler types`) for the D1 and R2 types; with `dist/` missing, list them in your `tsconfig.json` |
| `aerie/adapters/node-sqlite` | `better-sqlite3`, and `@types/better-sqlite3` for its types; `drizzle-orm` for the `migrations` option |
| `aerie/adapters/bun-sqlite` | nothing; `@types/bun` for the types; `drizzle-orm` for the `migrations` option |

## Quick start

To work on aerie itself:

```bash
bun install
bun run test                # vitest on Node, in-memory better-sqlite3, no infra needed
bun run test:bun            # store, validation, list and test kit suites on Bun, in-memory bun:sqlite
bun run test:d1             # store, route and HTTP suites on a local D1 (miniflare), no account needed
bun run migrate:local       # apply migrations to local D1
bun run dev                 # the sample Worker in samples/worker → http://localhost:8787
bun run build               # JavaScript and declarations in dist/
bun run check:pack          # install the packed tarball into an empty project and import every export
```

## Layout

| Path | What is in it |
|---|---|
| `src/` | The library. `src/index.ts` is the `aerie` root export; it loads no config |
| `samples/worker/` | A runnable Cloudflare Workers app: entry, config, entity files, custom routes, `wrangler.jsonc`, migration |
| `samples/posts/` | Drizzle schema, policies and an in-process demo (`node --experimental-transform-types samples/posts/demo.ts`, Node 22.7+) |

The samples import from `../../src` so they run without a build. In your app, import from `aerie` and its subpaths.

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
    return res.ok ? res.value.rows : [];
  },
});
```

An empty list, `uses: []`, means no other entities: a route's store then holds none. The single-object config shown at the top keeps working. There, hooks and routes without `uses` get every entity.

## Adapters

An adapter builds the `Platform` (database and storage) the engine runs on.

| Import | Runtime | Database |
|---|---|---|
| `aerie/adapters/cloudflare` | Cloudflare Workers | D1 through `kysely-d1`, an optional peer dependency; optional R2 |
| `aerie/adapters/node-sqlite` | Node | better-sqlite3, an optional peer dependency: install it yourself |
| `aerie/adapters/bun-sqlite` | Bun | `bun:sqlite`, built in, no native build |

The SQLite adapters come with in-memory storage. `aerie/db` is a second name for the package root, beside `aerie/storage`.

## Storage

`aerie/storage` keeps files. It imports nothing from the database side. User files move by signed URL, so their bytes never pass through your server:

```ts
const files = platform.storage.scope(`users/${userId}`);

// 1. The server signs, and the client sends the file straight to storage.
const up = await files.signUpload(id, { contentType, size, maxBytes: 10_000_000 });
// client: await fetch(up.value.url, { method: up.value.method, headers: up.value.headers, body: file })

// 2. The server confirms the file landed, and records what it needs.
const info = await files.head(id); // info.value.size, info.value.contentType

// 3. To read it back, sign a download.
const down = await files.signDownload(id, { downloadName: "report.pdf" });
```

`put` and `get` are there too, for small files the server makes itself and for tests.

| Adapter | Make one | Signed URLs |
|---|---|---|
| R2 (`aerie/storage/r2`) | `r2Storage(bucket, { accountId, bucketName, accessKeyId, secretAccessKey })` | Presigned on R2's S3 API. Without the four values the two sign calls fail with `signing-not-configured`; the rest uses the binding and works |
| Disk (`aerie/storage/fs`) | `fsStorage("./files", { baseUrl, secret })` | Served by `storageHandler(files)`. Without `baseUrl` and `secret`, `signing-not-configured` |
| Memory (`aerie/storage`) | `memoryStorage()` | Served by `storageHandler(files)`, with a random secret unless you pass one |

On Cloudflare, `cloudflarePlatform(d1, bucket, { signing })` builds the R2 storage for you. For R2, browsers also need a CORS rule on the bucket that allows `PUT` from your origin with the `content-type` header. For memory and disk, mount the handler where `baseUrl` points, with no auth in front, because the signature is the credential:

```ts
const serve = storageHandler(files);
app.all("/_storage/*", (c) => serve(c.req.raw));
```

The calls are `put`, `get`, `head`, `list`, `delete`, `signUpload`, `signDownload`, `scope`, and for large files `startUpload`, `signPart`, `finishUpload` and `cancelUpload`. Each but `scope` resolves to `{ ok: true, value }` or `{ ok: false, error: { kind, message } }`, with the kinds `invalid-key`, `invalid`, `not-found`, `too-large`, `signing-not-configured` and `backend`. `list` is ordered by the UTF-8 bytes of the key, takes a limit from 1 to 200 (default 50) and returns `nextCursor`. The content of a file from `get` is read once.

### Large files in parts

A file too large for one request goes up in parts. Each part has its own signed URL, so the bytes still never pass through your server, and a part that fails is sent again alone.

```ts
const files = platform.storage.scope(`users/${userId}`);

// 1. Start. Nothing shows under the key until step 4.
const started = await files.startUpload(id, { contentType }); // started.value.uploadId

// 2. Sign one URL per part, numbered from 1. `size` makes the URL take that many bytes only.
const part = await files.signPart(id, uploadId, 1, { size });
// client: const res = await fetch(part.value.url, { method: "PUT", body: slice });
//         const tag = res.headers.get("ETag");

// 3. If the client gives up, drop what it sent.
await files.cancelUpload(id, uploadId);

// 4. Join the parts. The file appears now, whole.
const done = await files.finishUpload(id, uploadId, [{ part: 1, tag }, { part: 2, tag: tag2 }]);
// done.value: { key, size, contentType? }
```

The upload id only works with the key, and so the scope, it was started for. Memory and disk keep the key with the upload and compare it on every call. On R2 the id is R2's own and R2 pairs it with the key: aerie adds no check of its own there. `signPart` does not look the upload up: for one that is not there, the `PUT` answers 404. `finishUpload` takes the parts in any order, joins them by part number and drops parts you leave out. It answers `invalid` when a listed part was never sent, has another tag or breaks the size rule, and `not-found` when the upload was finished, cancelled, or never started for that key. After `invalid` the upload is still there, so the client can send the part again and finish.

In the browser:

```ts
const PART = 8 * 1024 * 1024; // every part this size, the last one whatever is left

// `api` stands for your own routes around startUpload, signPart, finishUpload and cancelUpload.
async function uploadInParts(file: File) {
  const { uploadId } = await api.start(file.name, file.type);
  const count = Math.ceil(file.size / PART);
  const parts: { part: number; tag: string }[] = [];
  let next = 1;

  async function worker() {
    while (next <= count) {
      const part = next++;
      const slice = file.slice((part - 1) * PART, part * PART);
      for (let attempt = 1; ; attempt++) {
        try {
          const { url, method, headers } = await api.signPart(uploadId, part, slice.size);
          const res = await fetch(url, { method, headers, body: slice });
          if (!res.ok) throw new Error(`part ${part}: ${res.status}`);
          parts.push({ part, tag: res.headers.get("ETag")! }); // with its quotes: finishUpload takes them off
          break;
        } catch (error) {
          if (attempt === 3) throw error; // only this part is sent again
        }
      }
    }
  }

  try {
    await Promise.all([worker(), worker(), worker(), worker()]); // four parts at a time
    return await api.finish(uploadId, parts);
  } catch (error) {
    await api.cancel(uploadId);
    throw error;
  }
}
```

Three rules, the same on every adapter:

1. **Part size.** Parts are numbered from 1 to 10,000. Every part but the last is the same size, at least 5 MiB, and the last is no larger. These are R2's rules, and memory and disk hold to them too, so a test on memory fails where R2 would. A file under 5 MiB is one part, or a plain `signUpload`, and an empty file has no parts, so it takes `signUpload` or `put`.
2. **The tag is the `ETag` response header.** The header comes wrapped in double quotes. Pass it to `finishUpload` as it comes: aerie takes the quotes off, because R2's binding wants the tag bare, and a tag you already stripped works too. On R2 the browser can only read it when the bucket's CORS policy exposes it:

   ```json
   [
     {
       "AllowedOrigins": ["https://example.com"],
       "AllowedMethods": ["PUT", "GET"],
       "AllowedHeaders": ["Content-Type"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   With memory and disk, the same goes for your own CORS setup when the handler is on another origin than the page: expose `ETag`.
3. **Unfinished uploads go after 7 days.** `cancelUpload` removes the parts at once. An upload nobody finished or cancelled stops working 7 days after it started. R2 removes it by the bucket's default lifecycle rule. Memory and disk remove it when another upload starts, since aerie runs no timers, and disk looks through its folder for this once an hour at most.

**Set `maxBytes`, and decide who may start an upload.** Parts nobody joins take space until the upload goes. With `maxBytes` on the storage:

- `signPart` refuses a part number that a file within the limit could not have, so number parts from 1 without gaps.
- On memory and disk one part is never larger than `maxBytes`, and the parts of one upload together never are: the `PUT` that would pass it answers 413 and stores nothing. So an unfinished upload holds `maxBytes` at most.
- R2 serves the part URLs itself and knows nothing of `maxBytes`. It holds a part to a size only when you sign `size`, so sign it whenever the client knows it. A part there can be up to 5 GiB.

Without `maxBytes` a part can be 5 GiB and an upload 10,000 parts, on every adapter. Nothing limits how many uploads are started: that is for your routes to decide, as with any write.

Sending a part again replaces it, and a tag from before the resend no longer counts.

**Not yet verified on real R2.** Tests run the whole flow on memory and disk through `storageHandler`, and on R2 in miniflare with the parts sent through the binding, because miniflare does not serve R2's S3 API. The presigned part URL is checked by its structure only. Cloudflare's documentation says an upload created through the binding can be used through the S3 API, which is what this relies on. Still to be tried on a real bucket:

- that the `ETag` of a part sent to a presigned URL, without its quotes, is the tag the binding accepts at the finish. In miniflare the binding's tags are random strings and it refuses a quoted one;
- that R2 reports a wrong part and a missing upload with the error codes miniflare uses (10024, 10025, 10011, 10048). Any other error fails the call as `backend`, never as a success;
- what R2 answers for an upload id made for another key. miniflare refuses it, as an internal error on finish and cancel;
- that S3's `ListParts` on R2 answers a presigned `GET` with the part sizes, which is how a finish over `maxBytes` is caught before the join. It is tested against a stand-in written from S3's documentation. If it does not answer, the finish falls back to checking the size after the join, as in the table below.

### Key rules

The same for every adapter. A key:

- is not empty and is at most 1,024 bytes, the scope's prefix included
- has no `.` or `..` segment, no empty segment (`//` or a trailing `/`) and no leading `/`
- has no backslash, control character or unpaired surrogate

Nothing is decoded and nothing is normalised: `%2e%2e` is six ordinary characters, and two Unicode forms of one name (`é` as one code point or as `e` plus an accent) are two files, so normalise names you take from users. `scope(prefix)` gives a storage whose keys are all under `prefix/`, and scopes nest. It throws on a prefix that breaks the rules. If an id you put in a prefix can contain `/`, encode it, or one user's scope can sit inside another's.

### Where the adapters differ

| | Memory | Disk | R2 |
|---|---|---|---|
| `maxBytes` on a signed upload | enforced | enforced | not enforced: check `head` after the upload and delete what is too big |
| `maxBytes` on an upload in parts | each part is capped as it arrives, and the part that would take the upload past the limit gets 413. The file that was there stays | the same | a part is capped only when signed with `size`. With the signing values, `finishUpload` adds up the part sizes first: over the limit it answers `too-large`, drops the upload and leaves the file that was there. **Without the signing values, or if R2 does not list the parts, the size is only known after the join: the file over the limit is deleted, and what the key held before is lost** |
| An upload nobody finished | no longer works 7 days after its start, and is removed when another upload starts (on disk, once an hour at most) | the same | aborted by the bucket's default lifecycle rule after 7 days, which you can change on the bucket |
| `finishUpload` with a wrong part | `invalid`, and the message names the part | the same | `invalid`, and the message names the rule |
| `put` with a stream | held in memory | written as it arrives | held in memory up to `maxBytes`, because R2 needs the length first |
| File replaced or deleted while being read | the read finishes with the old content | the read fails | as R2 behaves |
| `list` | from memory | reads every record, so for development and small installs: about a second a page at 10,000 files | R2 list |

A file replaced or deleted during a read on disk makes `bytes()`, `text()` or the stream reject. It never gives a mix of the old and the new content.

A content type is visible ASCII, such as `image/png`. Metadata is at most 2,048 bytes, with names of `a-z`, `0-9`, `-` and `_`. Every adapter checks both the same way. Metadata values outside ASCII are not yet verified on real R2.

A signed upload takes a content type and an exact `size` when you pass them. With no `size` and no `maxBytes`, on the URL or on the storage, an upload has no limit, and a stream given to `put` on R2 is held in memory whole, so set `maxBytes`. A signed URL works for anyone who has it, as often as they like, until it expires (15 minutes by default, 7 days at most): an upload URL can replace the file again until then.

`storageHandler` serves a file with the content type it was uploaded with, plus `content-security-policy: sandbox` and `x-content-type-options: nosniff`, so an uploaded HTML file cannot run as a page of your app. R2 serves its signed URLs from its own host.

The disk adapter makes its files readable by their owner only. It expects one server process per folder: a second process, or a crash in the middle of a write, can leave a `.data` or `.tmp` file that is never listed or served. Such a file is removed once it is 7 days old, when an upload starts, and can be deleted by hand before. The parts of an upload are `.part` files in the same folder, never listed or served.

The database and storage are independent on purpose. A `file` field is a string key, deleting a row never deletes a file, and your app decides when a file goes. Hooks have the storage, so one line does it:

```ts
hooks: { afterDelete: async (row, ctx) => { await ctx.platform.storage?.delete(row.path as string); } },
```

Storage is not part of a database transaction: if a write rolls back, or a D1 batch fails at the commit, a file a hook already deleted stays deleted.

## Custom routes

CRUD comes from the entities in the config. Anything else is one function per file, registered in the same config:

```ts
// src/routes/checkout.ts
import { defineRoute } from "aerie/route";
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
const { rows, nextCursor } = await c.posts.list({ where: { authorId: "alice" }, limit: 20 });
const expanded = await c.posts.get(post.id, { include: ["author"] });
await c.posts.update(post.id, { title: "edited" });
```

Types derive from your config. No codegen, no separate schema.

## Listing

`list` returns one page: `{ rows, nextCursor }`. No raw queries are needed for "my orders, newest first, 20 at a time":

```ts
const res = await store.orders.list({
  auth,
  where: { status: "paid", total: { gte: 100 }, buyerId: { in: ["alice", "bob"] } },
  orderBy: "-createdAt",
  limit: 20,
  cursor,                    // nothing or null for the first page
  include: ["buyer"],
});
if (res.ok) {
  res.value.rows;            // typed rows
  res.value.nextCursor;      // pass it back as `cursor`; null on the last page
}
```

| Option | Meaning |
|---|---|
| `where` | A value means equality; `{ in: [...] }`, `gt`, `gte`, `lt`, `lte` otherwise. All conditions are joined with AND. `null` (or `{ null: true }`) finds unset optional fields, `{ null: false }` the set ones. Bools take equality, `in` and `null`. An empty `in` matches nothing; a condition that is `undefined` is left out |
| `orderBy` | One field, `"title"` ascending or `"-title"` descending, with `id` as tie-breaker. Default `"-createdAt"` with `timestamps: true` (newest first), else `"id"` |
| `limit` | Default 50, at most 200. Anything else is `invalid` |
| `cursor` | The `nextCursor` of the page before, with the same `orderBy`. Anything else is `invalid` |

The fields you can filter and sort on are the entity's `fields`, `id`, and with `timestamps: true` `createdAt` and `updatedAt`. An unknown field or a value of the wrong type is `invalid`, with `fields` naming it. A `datetime` value in `where` is normalised like a written one (see [Validation](#validation)). Over HTTP, write the `+` of an offset as `%2B`; the typed client does. Paging continues after the last row's sort value and id, not by offset, so rows added or removed between pages do not shift it. A cursor is that place in an order and nothing more. Passed with another `where` or by another caller it continues from the same place in that list, and shows only rows that list holds.

With `timestamps: true`, the default order reads `createdAt`, then `id`. `testStore` creates the index for it. You create your production tables, so add it there too:

```sql
CREATE INDEX "orders_createdAt_id" ON "orders" ("createdAt", "id");
```

On the routes the same options are query parameters, and the body is `{ "rows": [...], "nextCursor": "..." | null }`:

```
GET /api/orders?where[status]=paid&where[total][gte]=100&orderBy=-createdAt&limit=20
GET /api/orders?where[buyerId][in]=alice&where[buyerId][in]=bob&include=buyer&cursor=WyJp...
GET /api/orders?where[note][null]=true          # the field is not set
GET /api/orders?where[note][null]=false         # the field is set
GET /api/orders?where[buyerId][none]=true       # an empty `in`: no rows (only `true`, and not beside `in`)
```

Values are converted by field type (`int`, and `true` / `false` for `bool`). Parameters the route does not know are ignored; anything starting with `where[` that it cannot read is a 400. The typed client takes the same options and writes these parameters.

### Row rules in SQL

A `read` rule of these shapes becomes part of the query, with every value bound as a parameter:

- `row.<field> <op> auth.<path>` or `row.<field> <op> <literal>` (a number may be negative: `row.balance > -100`), either way round, with `==`, `!=`, `<`, `<=`, `>`, `>=`
- `&&` and `||` of those, including parts that only read `auth`, such as `auth.role == 'admin' || row.ownerId == auth.userId`

Any other rule is checked in memory: the table is read in batches (100 rows, then doubling up to 10,000) until the page is full, so paging stays correct but a rule that rejects most rows reads most of the table in one call. That includes `!`, a bare `row.published`, comparing two row fields, comparing a field with a value of another type (`row.done == 1` on a bool), and ranges on strings that hold characters from U+D800 up (such as emoji). A rule compares the stored text of a `datetime`, as SQL and in memory alike, so write a literal in the stored form: `row.dueAt < '2026-01-01T00:00:00.000Z'`. `createStore` throws for a literal in another form (an offset, no milliseconds, a date alone) and says what to write. A claim cannot be checked that way: if a rule compares a `datetime` with `auth.raw.<claim>`, put the claim in the stored form yourself, or the comparison is wrong without a sign. The compiled clause assumes SQLite's default text comparison, so do not declare `COLLATE NOCASE` on a column a rule reads.

### Row rules on writes

A `{ rule }` policy is checked against a row on every action, and a caller it refuses gets `forbidden` (403):

| Policy | The rule must hold for |
|---|---|
| `read` | the stored row (`list` leaves other rows out) |
| `create` | the row about to be written: after validation, defaults and `beforeCreate`, with a field left out read as `null` |
| `update` | the stored row, and the row as it would be after the patch |
| `delete` | the stored row |

So `create: { rule: "row.authorId == auth.userId" }` lets a signed-in caller create rows for themselves only and refuses anonymous callers, and the same rule on `update` stops an author from handing a row to someone else. A change the rule forbids, such as moving a row to another owner, takes `"system"` auth. The row is not written when a rule refuses, and inside a transaction it counts as a failed write. On create the request body is read before the rule can be checked.

## Validation

Every `create` and `update` is checked before anything is written, on the routes and in the store.

```ts
fields: {
  title:  "string",                                   // required
  note:   { type: "string", required: false },        // may be left out, or null
  status: { type: "string", default: "draft" },       // may be left out on create
  slug:   { type: "string", unique: true },           // no two rows alike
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
| `datetime` | an ISO 8601 date and time with a zone (`2024-05-01T10:30:00Z`, `2024-05-01T12:30+02:00`), or a `Date`. Stored and read back as UTC with milliseconds, `2024-05-01T10:30:00.000Z` |

- `create` requires every field that has neither `required: false` nor a `default`, and applies defaults.
- `update` checks the fields in the patch with the same type rules and does not require the others.
- `null` is accepted only on `required: false` fields. Those columns must be nullable in the table, and their row type is `T | null` and may be absent.
- Fields that are not in the config are dropped.
- Values a hook sets are written as they are, without these checks, except datetimes: a hook's datetime is put into the stored form, or the write is `invalid`.
- `timestamps: true` fills `createdAt` and `updatedAt` in the same stored form. Your table must have both columns (`TEXT`). Values sent by a caller are ignored.

Every `datetime` has one stored form, so text order is time order on every adapter. A date alone (`2024-05-01`) and a time without a zone (`2024-05-01T10:30`) are `invalid`: aerie does not guess a zone, and the problem says what to send. Dates that do not exist, leap seconds and years outside 0000 to 9999 are `invalid` too. Digits past milliseconds are dropped. The same applies to defaults and to values in `where`. There is no date-only type: keep a calendar date in a `string` field. A default that your database fills (such as `CURRENT_TIMESTAMP`) is stored as the database writes it, not in this form.

A failed check names every bad field:

```ts
{
  kind: "invalid",
  message: "missing field: title",                 // the first bad field
  fields: [
    { name: "title", problem: "missing" },
    { name: "dueAt", problem: "has no zone: add Z or an offset, such as 2024-05-01T10:30:00+02:00" },
  ],
}
```

A `null` that the config allows but a `NOT NULL` column refuses is `invalid` too: `{ name: "level", problem: "must not be null" }`.

### Unique fields

`fields: { email: { type: "string", unique: true } }` says no two rows hold the same value. A duplicate on `create` or `update` returns `conflict` and names the field, on every adapter. As in SQL, `null` is not a value: any number of rows may leave an optional unique field `null`. Text is compared exactly, on every adapter: `Ann@x.io` and `ann@x.io` are two values, and so are `a` and `a` with a space after it. An empty string is a value. To ignore case, lower the value before you write it, or declare the index as `("email" COLLATE NOCASE)`.

The database enforces it, with a unique index on that column alone. `testStore` makes it. You make your production tables, so add it there:

```sql
CREATE UNIQUE INDEX "users_email_unique" ON "users" ("email");   -- or UNIQUE on the column
```

The first write of an entity with a unique field looks for the index (`pragma_index_list`). If it is missing, the write throws an error that holds this statement, and nothing is written. A compound or partial index does not count, and reads are not held back. It throws, and is not a `Result`, because it is a fault in the setup, like an unknown relation target: no caller can act on it. The check is one query. Once found, the index is not looked for again while the process or Worker isolate lives, so dropping it later goes unnoticed. What was found is kept for the database (on D1, the binding object), not the store, so a Worker that builds a store per request still asks once. An index on an expression such as `lower(email)` does not count either. There is no compound form: for a unique pair, make the index yourself and leave `unique` off; a duplicate is still a `conflict`.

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

`fieldsFrom(table)` carries `notNull`, defaults and a column's `.unique()` over from Drizzle. A nullable column is `required: false`. A nullable column with an SQL default is left to the database, so the row returned by `create` does not include it. `$defaultFn` runs only in Drizzle's own inserts, so such a column stays required when it is `notNull`.

The fields are typed, so an entity declared with `fieldsFrom(table)` has the row types of one with hand-written fields: `DbOf<typeof cfg>`, the store, `testStore` and the typed client all follow the table, and we write no row type by hand. A text column is `string`, any number column `number` (stored as a whole number), `mode: "boolean"` is `boolean`, and a timestamp mode is an ISO 8601 string. `create` may leave out nullable columns and ones with `.default(...)`. A field written after the spread (`{ ...fieldsFrom(table), dueAt: { type: "datetime", required: false } }`) wins, in the types too. A json, bigint, blob, text-mode `numeric` or custom column does not compile, and throws.

`fieldsFrom` refuses a table whose rows it could not type truthfully. Three cases do not compile, and throw: a key that is not the column name (`buyerId: text("buyer_id")`), an `id` that is not a text column, and a table with no `id`. Two throw when the manifest loads, because Drizzle's types cannot tell them from `.default(value)`: `$onUpdate`, which the store does not run, and a `notNull` column with an SQL default, whose value `create` cannot return (in a batch transaction, as on D1, nothing is written before the commit). Use `.default(value)`, `timestamps: true` or a hook instead.

Four limits to know. A generated column is not a field: `get` and `list` read it, the row type does not have it, and we cannot filter on it. An integer primary key other than `id` is required like any other column. Drizzle's `enum` and `$type` are not checked by the store, so those columns are plain `string` or `number`. A timestamp-mode column holds the ISO text the store writes, not the integer Drizzle writes, so read and write it through the store only.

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
await store.posts.list({ auth, orderBy: "title", limit: 20 });   // { rows, nextCursor }
await store.posts.update(post.id, { title: "edited" }, { auth });
await store.posts.delete(post.id, { auth: "system" });
```

An included relation (`include` in the store, `?include=` on the routes) never shows more than a direct read of that entity would. The target's `read` policy applies to the same caller: a related row they may not read is `null` for `belongsTo` and left out of a `hasMany` list. However many rows the page has, a relation is one query (a read rule that cannot run as SQL may take a few). A relation that points at a table with no entity in the config comes back empty for everyone but `"system"`.

An included `hasMany` is the first page of `list` on the target, for each row: at most 200 related rows the caller may read, in the target's default order (newest first with timestamps, else by `id`). Beside the list, `<name>NextCursor` is `null` when that is all of them. Otherwise it is the cursor for the rest:

```ts
const res = await store.users.get(id, { auth, include: ["posts"] });
// { ..., posts: [...], postsNextCursor: "..." | null }
await store.posts.list({ auth, where: { authorId: id }, cursor: postsNextCursor });
```

A field or relation may not be called `<name>NextCursor` when `<name>` is a `hasMany` relation: `createStore` throws. Like the included rows, the cursor is not in the row type, so read it with a cast.

Index the foreign key with the default order. With that index an include reads 201 rows for each parent and no more, however many there are: 200 parents of 5,000 rows each took about 0.2 s on SQLite in memory. With an index on the foreign key alone it reads every row of those parents (about 2 s), and with none it searches the whole table once for each parent (about 4 s). A read rule that has to run in memory reads the rows of all the parents in batches, newest first, until each parent has its 200 or they run out.

```sql
CREATE INDEX "posts_authorId_createdAt_id" ON "posts" ("authorId", "createdAt", "id");   -- without timestamps: ("authorId", "id")
```

Every call says who is asking. Pass an `Auth` (or `null` for anonymous) and the entity's policies apply, exactly as on the routes. Pass `"system"` to skip policy checks from trusted code that enforces its own rules. Validation, relation checks and hooks always run. Expected failures come back as values; the store doesn't throw for them.

If your rules live in your own functions, turn the generated routes off so no request can write around them:

```ts
const app = buildApp(cfg, platform, { crud: false });   // auth + custom routes only
```

Custom route handlers and hooks get the store in their context. With `uses` it is typed and limited to those entities (see "One file per feature"). Without it, in the single-object config, cast for typed rows: `ctx.store as Store<DB>`.

## Transactions

When several writes must all land or none of them, run them in one block. `tx` is the store again, with the same entities, policies, validation and hooks:

```ts
const res = await store.transaction(async (tx) => {
  const order = await tx.orders.create({ buyerId: auth.userId }, { auth });
  if (!order.ok) return order;                       // failed Result: rolled back
  return tx.lines.create({ orderId: order.value.id, sku: "tea" }, { auth });
});
if (res.ok) res.value;                               // the line; both rows are saved
```

| The block | What happens | `transaction` gives |
|---|---|---|
| returns a value, and every write succeeded | commit | that value |
| returns a failed `Result` | roll back | that same `Result` |
| throws, or a write inside it threw (even if you caught it) | roll back | rejects with the error |
| carries on after a `create`, `update` or `delete` came back failed | roll back | rejects with `TransactionError`; its `cause` is the write's error |

- A transaction commits only if every write in it succeeded. Return a failed `Result` to hand it to the caller; if you ignore it, nothing is saved and `transaction` rejects. There is no way to try a write and keep going, so check first with `get` or `list` (a failed read is fine).
- Inside the block use `tx`, and inside a hook `ctx.store` or `ctx.platform.db`. A call on the outer `store` there is refused with `TransactionError` and the whole transaction rejects with it, whether the call was awaited, caught or neither. On SQLite a query on `platform.db` there throws `TransactionError` too; one you do not await still shows up as an unhandled rejection, which can stop a Node process. D1 catches less, see below.
- `await` every call. A block that returns while one is still running is rolled back and rejects, and `tx` throws once the block has ended.
- Transactions do not nest, and no entity can be named `transaction`. A scoped store (`store.only(...)`) gives a `tx` with the same scope.

Each single `create`, `update` and `delete` is a transaction of its own, hooks included: a throwing `afterCreate` leaves no row, a failed result undoes what a `before` hook wrote, and a hook that ignores a failed `ctx.store` write makes the whole write reject. Keep blocks and hooks short. Work a hook does outside the database (an email, a file) is not undone, and runs before the commit.

| Adapter | `Platform.transactions` | `store.transaction` | Single writes |
|---|---|---|---|
| `node-sqlite`, `bun-sqlite` | `"interactive"` | a database transaction. One connection, so other queries wait while it is open: never call your own app over HTTP from a block or a hook | atomic |
| `cloudflare` (D1) | `"batch"` | writes wait, then go as one D1 batch. Nobody waits; a row changed meanwhile is a `conflict` | atomic, the same way |
| your own `Platform` that says nothing | `"none"` | rejects with `TransactionError` before the block runs | not atomic: a throwing `afterCreate` leaves the row |

A `Platform` you write yourself with one shared connection also needs `isolate(block)`: it runs the block and makes a query on the outer `db` from inside it throw, or that query hangs. The two SQLite adapters do this already; no helper for your own is exported.

### Transactions on D1

D1 has atomic batches and no interactive transactions, so aerie runs a transaction as one batch:

1. The block runs, and its checks (validation, row rules, relations, hooks) run in JavaScript as on SQLite. Each write is queued, not sent.
2. Every row read by id gets a guard in the batch: the row is still exactly what was read. Every `belongsTo` target gets one: the row exists. A failed guard aborts the whole batch.
3. At each of the first 25 writes (`probeLimit`), the queue plus that write is tried in a batch that is always undone (the probe), so a unique conflict or a NOT NULL refusal comes back from the write, as on SQLite.
4. When the block returns, guards and writes are sent as one batch. All of them land, or none.

What a block that commits can rely on: all of its writes landed together, every row it read by id through `tx` or wrote to was at the commit exactly what it read (every column, blobs included), and every `belongsTo` target it checked was still there. So a read-modify-write of a row by id loses no update, and a row rule that passed still held for the row that was written.

What it cannot rely on: anything it learned from a `list`, an `include`, a `get` that found nothing, or a read through `ctx.platform.db`. None of those is checked at the commit, and its reads are not one snapshot. Two examples:

- "Look that no row has this name, then create it" is safe only if the column is UNIQUE: the constraint then refuses the second create. Without one, two blocks can both create it.
- "List the children, and delete the parent if there are none" is not safe: a child created meanwhile is not noticed. The child's own create is refused with `relation-not-found` only if the parent's delete commits first. Use a foreign key with `ON DELETE CASCADE` or `RESTRICT` for this.

How this differs from SQLite:

- **Concurrent changes fail instead of waiting.** If a row you read was changed or deleted before the commit, you get `conflict` (`relation-not-found` for a vanished target): as the `Result` of a single write (HTTP 409), or for a block as a `TransactionError` with that error as its `cause`. With the probe on, a write inside the block can return it first, as any failed write. So of two updates of one row at the same moment, one wins and one gets `conflict`; on SQLite both succeed, one after the other. `delete` can return it too. Nothing is retried for you.
- **Only rows read by id are guarded.** A `list`, an included row, or a row that was not found may be out of date at the commit. Rely on a unique constraint, not on "I looked and there was none".
- **`list` and `include` do not see waiting writes.** `get` by id does. A `list`, or an `include` of a table, that the block has already written to rejects with `TransactionError`, also in a hook: an `afterCreate` that lists its own entity fails on D1. Query before writing.
- **`update` returns the row as computed**, the stored row with your patch, not a re-read. What a trigger or the column's type would change is not in it. A row the block created reads back with `null` in the columns you left out, even where the table has an SQL default. Triggers and cascading deletes are not visible until the commit: after the block deleted a parent, a child that the cascade will remove is still read, and an update of it reports success and writes nothing.
- **A block that only reads** sends no batch, and its reads are not one snapshot.
- **Hooks write through `ctx.store`**, which joins the batch. `ctx.platform.db` is read-only there: it takes one `SELECT` at a time (`WITH ... SELECT` too), and anything else throws `TransactionError`, a second statement after a `;` included. This catches mistakes and is not a wall: `executeQuery` with SQL compiled elsewhere (`CompiledQuery.raw`, or a query compiled on another `Kysely`) skips the check, and so does everything on `ctx.platform.db.withoutPlugins()`. It does not see waiting writes, so an `afterCreate` does not find its own new row there (`ctx.store` gets it by id), and what it reads is not guarded.
- **The outer `platform.db` is not caught.** A query on it inside a block or a hook runs at once and is not rolled back. The outer `store` throws there if the Worker has the `nodejs_compat` or `nodejs_als` flag; without one it also runs at once, on its own.
- **After hooks run before the commit**, which can still fail if a guard does. So an email sent or a file written by an `afterCreate`, `afterUpdate` or `afterDelete` can be for a write that then comes back as `conflict` and was never saved. On SQLite a hook's side effect can also outlive a rollback, but only when a later step throws; on D1 another request is enough. Do such work after the write returned `ok`, not in a hook.
- **A value that cannot be compared stops the write.** An integer beyond 2^53 that a JavaScript number cannot hold exactly loses digits when read, so a row holding one cannot be checked: every write to it, and every block that read it, is refused with `conflict` (the message says so). Fields of type `int` never hold one; a column filled by other code can.

The probe costs one round trip per write (none for a single write with no after hook), and each one sends the guards and the whole queue again. So only the first 25 writes of a block are probed; `cloudflarePlatform(env.DB, env.BUCKET, { probeLimit: 50 })` (or `Platform.probeLimit`) changes the number. Past it, and for every write with the probe off (`cloudflarePlatform(env.DB, env.BUCKET, { probe: false })`), a conflict shows only at the commit: the write reports success, its after hooks run, and the block rejects (a single write still returns the failed `Result`). Statements sent by a block that reads one row and then makes n creates, measured in `tests/unit-isolation.test.ts`:

| Writes | Probe on: batches, statements | Probe off: batches, statements |
|---|---|---|
| 10 | 11, 86 | 1, 11 |
| 50 | 26, 426 | 1, 51 |
| 200 | 26, 576 | 1, 201 |

Without the limit of 25, the probe would send 1,426 statements for 50 writes and 20,701 for 200. Each row read adds one statement to every batch (more for a table of over 40 columns).

**Checked once on production D1**, on 2026-12-23, at commit `c378cc3`. A guard is told apart by SQLite's error text, `bad JSON path: '...'`, which quotes the guard's name. On a real D1 database that text matched, and these passed: commit, rollback on a failed write and on a throw, `conflict`, `relation-not-found`, two interleaved transactions with exactly one committing, a target deleted mid-transaction, an after-hook throw, and the probe turned off. That run did not cover HTTP routes, concurrency across requests, wide rows and blobs, or anything merged after it (the include query, `pragma_index_list` for unique fields, the D1 binding identity check). If production worded the error without the name, batches would still abort and nothing partial would be written, but a failed guard would reject with a `TransactionError` that says its error was not recognised, in place of `conflict`, and with the probe on every probed write would reject the same way. The pull request that added this has a small Worker to check it once on your account. D1's limits on statements per batch and queries per request are not checked; each guard and each write is one statement.

## Check a token

```ts
import { createVerifier } from "aerie/auth";

const verifyToken = createVerifier(cfg.jwt);
const res = await verifyToken(token);

if (res.ok) await store.posts.list({ auth: res.value });
else res.error.kind; // "missing" | "malformed" | "expired" | "bad-signature" | "bad-claims"
```

Set `issuer` and `audience` in `cfg.jwt` to require a matching `iss` and `aud`. Problems with the token come back as values; other failures, such as an unreachable JWKS URL, throw. The routes use the same check and treat every failure as an anonymous caller.

## Test your app

`aerie/testing` needs no migration file and no SQL:

```ts
import { seed, testAuth, testStore } from "aerie/testing";

const { store } = await testStore(cfg);       // tables made from cfg, in memory
const { users } = await seed(store, { users: [{ name: "Al", email: "al@example.com" }] });
await store.posts.list({ auth: testAuth({ userId: users[0]!.id }) });
```

`testStore` uses `bun:sqlite` on Bun and better-sqlite3 on Node, and returns `{ store, platform }` (pass `platform` to `buildApp` to test routes). Its tables have a unique index for each `unique` field, and no foreign keys. `seed` writes with `"system"` auth, returns the created rows and throws at the first bad one. Ids are generated.

`createTables` makes the same tables in a database you opened yourself, for example one that several features share in a test:

```ts
import { bunSqlitePlatform } from "aerie/adapters/bun-sqlite";
import { createTables } from "aerie/testing";

const { platform, raw } = bunSqlitePlatform<DB>();   // or nodeSqlitePlatform
createTables(raw, [users]);                          // synchronous: the tables are there on the next line
createTables(raw, [posts]);                          // once per feature, on the same database
```

It can be called again. A table that is already there with the same columns (name, type, not null and primary key) is kept with its rows, and a missing index is added. For a table with other columns it throws an error that names the table and the columns, and the call changes nothing. It doesn't alter or drop a table: that is a migration's work. These tables are not the ones your migrations make: they have no foreign keys, no SQL defaults and only the `unique` and `(createdAt, id)` indexes. It needs the synchronous `raw` of a SQLite adapter, so it doesn't run on D1.

It also mints tokens without any signing code:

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
      fields: fieldsFrom(posts),                    // ← derived and typed, not duplicated
      policies: { /* ... */ },
      relations: { /* ... */ },
    },
  },
};
```

```bash
bunx --bun drizzle-kit generate    # emits SQL migration
bunx --bun drizzle-kit push        # applies to D1 / SQLite / Postgres
```

On Bun and Node, the SQLite adapters run those files when they open the database:

```ts
import { bunSqlitePlatform } from "aerie/adapters/bun-sqlite";   // nodeSqlitePlatform takes the same arguments

const { platform } = bunSqlitePlatform<DB>("app.db", undefined, { migrations: "./drizzle" });
```

`migrations` is the folder `drizzle-kit generate` wrote: the numbered `.sql` files and `meta/_journal.json`. The files the database hasn't run yet are run before the call returns, by Drizzle's own migrator (`drizzle-orm/bun-sqlite/migrator` or `drizzle-orm/better-sqlite3/migrator`), which keeps count in the table `__drizzle_migrations`. So the option needs `drizzle-orm` installed. A database that already has tables but no `__drizzle_migrations` table was not made by these files. The call then throws an error that says so and runs nothing, where the first file would have failed with "table already exists". Without the option the adapters make and run nothing, as before. On D1 you apply the files yourself, with `wrangler d1 migrations apply`.

Drizzle owns columns + migrations. Aerie owns auth, policies, CRUD, hooks, relations, the typed client. Same approach works against any Drizzle-supported DB. End-to-end runnable example in [`samples/posts/`](./samples/posts/); a Cloudflare Workers app is in [`samples/worker/`](./samples/worker/).

For an app split into features, we keep each table beside its entity in one manifest per feature: see [One manifest per slice](./PRINCIPLES.md#10-one-manifest-per-slice).

## Status

723 tests pass on Node and 575 on Bun. On a local D1 and R2, 490 pass: the storage contract on an R2 bucket, the store, transaction, route, HTTP and list fuzz suites (the fuzz and exhaustive rule tests with a sample of their inputs), tests for D1's own errors and values, and the store bundled and run in workerd. Skipped: 8 on Node and Bun and 4 on D1, each meant for the other kind of transaction. Working today:

- Entities — fields (string/int/bool/datetime/file), policies (public / authenticated / roles / arbitrary expression rules via jsep), validation of every write with per-field errors, defaults and timestamps
- Listing — filters, sort, limit and cursor paging, with common row rules compiled to SQL
- Relations — `belongsTo` (FK validation on write) + `hasMany` (`?include=` expansion on read)
- Entity files — `defineEntity` per feature, `defineConfig` to merge them, `store.only(...)` for a store scoped to some entities
- Lifecycle hooks — beforeCreate / afterCreate / beforeUpdate / afterUpdate / beforeDelete / afterDelete
- Custom routes via `defineRoute` (one file per handler), composed in `cfg.routes`
- JWT verify — HS256 shared secret or remote JWKS (Clerk / Auth0 / Better-Auth)
- Storage — `aerie/storage`: signed uploads and downloads, large files in parts, R2, disk and memory adapters, sample upload and download routes
- Typed client — `createClient<DB>()` derives shapes from the config
- Test kit — `testStore`, `createTables` and `seed` in `aerie/testing`; a one-page reference in `llms.txt`
- In-process store — `createStore<DB>()` runs the same engine without HTTP; CRUD routes optional via `buildApp(cfg, platform, { crud: false })`
- D1 adapter (Workers), better-sqlite3 adapter (Node), bun:sqlite adapter (Bun)
- Drizzle bridge — `fieldsFrom(table)` derives typed aerie fields, and so the row types, from a Drizzle schema; migrations via `drizzle-kit`

Not production-ready. Known gaps: computed fields (function-based read-only columns), OpenAPI export, multi-tenant patterns, soft-delete sugar, Postgres/MySQL platform adapters (Kysely supports them — just need wiring).

## License

MIT.
