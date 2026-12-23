# Changelog

## Unreleased

### Added

- In-process store: `createStore` runs the entities without HTTP, and `buildApp(cfg, platform, { crud: false })` turns the generated routes off.
- `createVerifier` in `aerie/auth` to check a token, and `testToken` and `testAuth` in `aerie/testing`.
- `bun:sqlite` adapter (`aerie/adapters/bun-sqlite`).
- Entity files: `defineEntity`, `defineConfig`, and stores scoped with `only()` or a route's `uses`.
- Every write is validated, with per-field errors, defaults and timestamps. Unique and not-null failures come back as `conflict` and `invalid`.
- `list` takes `where`, `orderBy`, `limit` and `cursor`, on the store, the routes and the typed client.
- `store.transaction(async (tx) => ...)` on the SQLite adapters and on D1: every write in the block lands or none does. Each single `create`, `update` and `delete` is atomic with its hooks.
- On D1 a transaction is one atomic batch: writes are queued, and guards abort the batch if a row that was read has changed (`conflict`) or a relation target is gone. `Platform.transactions` can be `"batch"`, with `Platform.batch` and `Platform.probe`; `cloudflarePlatform(d1, r2, { probe: false })` skips the trial batch per write. Inside a transaction on D1, `list` and `include` reject on a table with a write waiting, and `ctx.platform.db` is read-only. See "Transactions on D1" in the README. The guards rely on SQLite's `bad JSON path` error text, verified on local D1 only.
- A build step that emits JavaScript and type declarations to `dist/`, so the package imports on plain Node.
- CI: type check, tests on Node, on Bun and on a local Cloudflare D1, and a check that installs the packed tarball.
- `test:d1` runs the store, route and HTTP suites on a local D1 through miniflare.
- `llms.txt`, a one-page reference for coding agents, shipped in the package. A test keeps its export and error-kind lists equal to the code and runs its examples.
- `testStore` and `seed` in `aerie/testing`: a store on an in-memory database with tables made from the config.

### Fixed

- A `{ rule }` policy on `create` was never checked, so any caller, anonymous included, could create rows. The rule is now checked against the row about to be written, and a caller it refuses gets `forbidden` (403).
- A `{ rule }` policy on `update` was checked against the stored row only, so an owner could hand a row to someone else. It must now also hold for the row after the patch. An update that changes a field the rule reads to a value the rule refuses now fails with `forbidden`; use `"system"` auth for such a change.

### Changed

- An included relation follows the target's `read` policy.
- The package root exports library code only. The Cloudflare Workers entry, the sample config, routes, entity files, `wrangler.jsonc` and migration moved to `samples/worker/`.
- `drizzle-orm` and `kysely-d1` are no longer installed with aerie. They and `better-sqlite3` are optional peer dependencies: add the ones your imports need.
