# Changelog

## Unreleased

### Docs

- `llms.txt` teaches one manifest per feature (Drizzle table, then `fieldsFrom`) as the way to declare an entity, and its test writes the migration with `drizzle-kit` and runs the store on it. Its row types now come from `DbOf<typeof cfg>` alone.

### Security

- `fsStorage` joined keys to its folder with no check, so a key holding `..` could read, write or delete files outside it. Every adapter now refuses such keys, and the disk adapter names files by a hash of the key and does not follow symlinks in its folder.

- Storage content types must be visible ASCII and metadata names `a-z`, `0-9`, `-` and `_`, on every adapter. The disk adapter makes its files readable by their owner only. A scoped storage holds no reference to the storage around it.

### Changed (breaking)

- A field may be `unique: true`, and `fieldsFrom` sets it for a Drizzle column with `.unique()`; a duplicate is `conflict`, and `testStore` makes the index. The first write of such an entity throws if the table has no unique index on the column; it wrote before. To upgrade: create the index (the error holds the SQL), after removing duplicates.
- An included `hasMany` holds at most 200 rows per parent, in the target's default order, with `<name>NextCursor` beside it; it held every row, in no set order. To upgrade: where `<name>NextCursor` is not `null`, read on with `list` (`where` on the foreign key, and that cursor), and index `(fk, createdAt, id)`. A field or relation already called `<name>NextCursor` has to be renamed.
- A `datetime` takes an ISO 8601 date-time with a zone, or a `Date`, and is stored and read back as `YYYY-MM-DDTHH:mm:ss.sssZ` (UTC), also in `where`, defaults and hook results; a date alone or a time without a zone is `invalid`, and was stored as sent. To upgrade: send a zone, and rewrite each datetime column once: `UPDATE t SET c = strftime('%Y-%m-%dT%H:%M:%fZ', c)` (it reads a value without a zone as UTC and a date alone as midnight UTC, so check that is what you meant). A rule compares the stored text, so `createStore` now throws for a datetime literal in a rule that is not in the stored form, and says what to write.
- `list` with no `orderBy` returns the newest rows first (`-createdAt`, then `id`) on entities with `timestamps: true`; it was `id` order. To upgrade: pass `orderBy: "id"` for the old order, restart paging (a cursor from the old default is `invalid`), and create an index on `("createdAt", "id")`.
- `fieldsFrom` refuses what it could not type truthfully. It throws for `$onUpdate`, for a `notNull` column with an SQL default, for a text-mode `numeric` column, for a key that is not the column name, for an `id` that is not text and for a table with no `id`; the last four do not compile either. A generated column is no longer a field. To upgrade: use `.default(value)`, `timestamps: true` or a hook in place of `$onUpdate` and the SQL default, `numeric(name, { mode: "number" })`, and the column name as the key.

### Added

- `createTables(raw, entities)` in `aerie/testing` makes the tables `testStore` makes, in a database the caller opened: the `raw` of `bunSqlitePlatform` or `nodeSqlitePlatform`. It is synchronous and can be called again, once per list of entities. A table already there with the same columns is kept; one with other columns throws an error that names it, and nothing is changed. `testStore` builds its tables with the same code.
- `bunSqlitePlatform(file, storage, { migrations })` and `nodeSqlitePlatform` with the same option run the `drizzle-kit` files of that folder that the database has not run yet, with Drizzle's migrator, before they return. A database with tables and no `__drizzle_migrations` table throws a clear error and nothing is run. The option needs `drizzle-orm`; without it nothing changes. To upgrade: the `migrate(drizzle(raw), ...)` call after opening can go.
- `fieldsFrom(table)` is typed: an entity built from a Drizzle table has the same row types as one with hand-written fields, in `DbOf`, `createStore`, `testStore`, `seed` and the typed client. `create` may leave out nullable columns and ones with `.default(...)`, and a field written after the spread overrides the column in the types too. No hand-written `DB` type or `InferSelectModel` is needed. A table with a json, bigint, blob or custom column no longer compiles (it threw before, and still does). To upgrade: replace a hand-written `DB` type with `DbOf<typeof cfg>`; an old one keeps working.
- `aerie/storage`: one storage contract (`put`, `get`, `head`, `list`, `delete`, `signUpload`, `signDownload`, `scope`) with adapters for memory, disk (`aerie/storage/fs`) and R2 (`aerie/storage/r2`), and `storageHandler` to serve the signed URLs of memory and disk. It does not import the database side. The same test suite runs on all three.
- Storage takes large files in parts: `startUpload`, `signPart`, `finishUpload` and `cancelUpload`, with the same behaviour on memory, disk and R2. Each part goes to its own signed URL and can be sent again alone, and the file appears only at the finish. `storageHandler` serves the part URLs of memory and disk. On R2 the upload is made through the binding and the parts go to presigned `UploadPart` URLs: tested in miniflare and by the structure of the URL, not yet on real R2. With `maxBytes`, one upload never holds more than that on memory and disk, and on R2 a finish over the limit is refused before the parts are joined when the signing values are set, so the file that was there stays. See "Large files in parts" in the README.
- `aerie/db`, a second name for the package root.
- Hooks get the storage as `ctx.platform.storage`, as routes do.
- `cloudflarePlatform(d1, r2, { signing })` takes the R2 S3 credentials for signed URLs. The R2 signing is checked against AWS's published examples, not yet against real R2.
- In-process store: `createStore` runs the entities without HTTP, and `buildApp(cfg, platform, { crud: false })` turns the generated routes off.
- `createVerifier` in `aerie/auth` to check a token, and `testToken` and `testAuth` in `aerie/testing`.
- `bun:sqlite` adapter (`aerie/adapters/bun-sqlite`).
- Entity files: `defineEntity`, `defineConfig`, and stores scoped with `only()` or a route's `uses`.
- Every write is validated, with per-field errors, defaults and timestamps. Unique and not-null failures come back as `conflict` and `invalid`.
- `list` takes `where`, `orderBy`, `limit` and `cursor`, on the store, the routes and the typed client.
- `store.transaction(async (tx) => ...)` on the SQLite adapters and on D1: every write in the block lands or none does. Each single `create`, `update` and `delete` is atomic with its hooks.
- On D1 a transaction is one atomic batch: writes are queued, and guards abort the batch if a row that was read has changed (`conflict`) or a relation target is gone. `Platform.transactions` can be `"batch"`, with `Platform.batch` and `Platform.probe`; `cloudflarePlatform(d1, r2, { probe: false })` skips the trial batch per write, which only the first 25 writes of a block get. Inside a transaction on D1, `list` and `include` reject on a table with a write waiting, and `ctx.platform.db` is read-only. See "Transactions on D1" in the README. The guards rely on SQLite's `bad JSON path` error text, which matched in one run on production D1 (2026-12-23, commit `c378cc3`). That run also passed commit, rollback on a failed write and on a throw, `conflict`, `relation-not-found`, two interleaved transactions with exactly one committing, a target deleted mid-transaction, an after-hook throw and the probe turned off. It did not cover HTTP routes, concurrency across requests, wide rows and blobs, or anything merged after it (the include query, `pragma_index_list` for unique fields, the D1 binding identity check).
- A build step that emits JavaScript and type declarations to `dist/`, so the package imports on plain Node.
- CI: type check, tests on Node, on Bun and on a local Cloudflare D1, and a check that installs the packed tarball.
- `Platform.probeLimit` and `cloudflarePlatform(d1, r2, { probeLimit })` set how many writes of a block get the early check (default 25).
- `test:d1` runs the store, route and HTTP suites on a local D1 through miniflare.
- `llms.txt`, a one-page reference for coding agents, shipped in the package. A test keeps its export and error-kind lists equal to the code and runs its examples.
- `testStore` and `seed` in `aerie/testing`: a store on an in-memory database with tables made from the config.

### Fixed

- Entities declared inside the `entities` list of `defineConfig` lost `createdAt` and `updatedAt` from their row types when there were two or more. They are typed like entities declared on their own.
- With no `dist/` (a Bun git install), the sources type-check under `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature`, with a `lib` below ES2022, in a Workers project with no Node types, and with `bun init`'s types when `aerie/client` is imported. CI checks this.
- `bun run build` no longer needs a POSIX shell.
- A `{ rule }` policy on `create` was never checked, so any caller, anonymous included, could create rows. The rule is now checked against the row about to be written, and a caller it refuses gets `forbidden` (403).
- A `{ rule }` policy on `update` was checked against the stored row only, so an owner could hand a row to someone else. It must now also hold for the row after the patch. An update that changes a field the rule reads to a value the rule refuses now fails with `forbidden`; use `"system"` auth for such a change.

- A negative number in a rule (`row.n > -1`) refused every row. A minus on a number literal now works, in memory and in SQL.
- A call on the outer store inside a transaction or hook that nobody awaited was an unhandled rejection, which can stop a Node process. The transaction now rejects with `TransactionError`, also when the code catches that call's error.
- On D1, a raw query such as `select 1; delete from ...` on a hook's `ctx.platform.db` passed the read-only check and ran the second statement. Only one `SELECT` or `WITH ... SELECT` goes through now.
- On D1, a change that a column's collation calls equal (only the case in a `COLLATE NOCASE` column, only trailing spaces in `RTRIM`) went unnoticed, and the row was written anyway. It is a `conflict` now.
- `defineRoute` with `uses: []` typed `ctx.store` as the whole store while it held nothing. The type now holds nothing too.
- `where[f][null]=false` over HTTP answered "expected string, got object". It now means "is set", and `list` takes `where: { f: { null: false } }` on the store and the typed client.

### Changed

- A write does less work: what an entity store needs from the config alone is worked out once, when the store is created.
- `Platform.storage` is now the `aerie/storage` contract, which breaks the old shape. `put` takes `{ contentType, metadata }` instead of a content type, every call returns a result, and `get` returns the file with its content type and metadata instead of the bytes.
- `signedUrl` is gone (on disk it returned a `file://` path). Use `signDownload` and `signUpload`.
- Files written by the old `fsStorage` are not read by the new one, which lays its folder out by hash.
- `aerie/adapters/fs-storage` still exports `fsStorage` and `memoryStorage`.
- Optional properties of `Platform`, `Auth` and `ListQuery` now accept an explicit `undefined`.
- A Bun install from `github:` no longer holds the tests, samples, lockfile or test configs.
- On D1 (`cloudflarePlatform`), single writes used to run statement by statement with no transaction. They are now one atomic batch with their hooks, as on SQLite, which changes what existing D1 code sees:
  - Returned where it used to succeed: `update` and `delete` return `conflict` (HTTP 409) when the row was changed or deleted by another request between the read and the commit, and `create` or `update` return `relation-not-found` when a `belongsTo` target was deleted meanwhile. Nothing is retried.
  - Thrown as `TransactionError` in a hook that used to run: a write through `ctx.platform.db` (any query that is not a select); `list`, or `include` of a table, after the write or an earlier hook wrote to that table (an `afterCreate` listing its own entity); a call on the outer `store` (noticed only with the `nodejs_compat` or `nodejs_als` flag); `ctx.store` or `ctx.platform.db` kept and used after the write returned; and a failed `ctx.store` write that the hook ignores.
  - Undone where it used to stay: the row, and what hooks wrote through `ctx.store`, when a hook throws.
  - Read differently: `ctx.platform.db` in a hook does not see the row being written or other waiting writes; `update` returns the stored row merged with the patch, not a re-read; after hooks run before the commit, so their side effects can be for a write that then fails with `conflict`.
  - A row holding an integer beyond 2^53 that a JavaScript number cannot hold exactly cannot be updated or deleted through the store on D1: the write returns `conflict`.
- An included relation follows the target's `read` policy.
- The package root exports library code only. The Cloudflare Workers entry, the sample config, routes, entity files, `wrangler.jsonc` and migration moved to `samples/worker/`.
- `drizzle-orm` and `kysely-d1` are no longer installed with aerie. They and `better-sqlite3` are optional peer dependencies: add the ones your imports need.
