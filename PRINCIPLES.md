# Design principles

aerie is a family of deep modules. Each one does a lot behind a small API, and they all share one shape. A module is done when a small model builds a correct feature from one reference page without reading the library's source.

We measured that once, on the database module: 8 of 8 trial runs built a correct feature from [`llms.txt`](./llms.txt) alone. The trial used one simple entity and did not cover relations, transactions or routes.

## The modules

| Module | What it does | Where it stands |
|---|---|---|
| `aerie/db` | Entities, rules, CRUD, transactions | On main, also imported from `aerie` |
| `aerie/storage` | Put, get, list, signed URLs | On main. R2 signed URLs are not yet verified on a real Cloudflare account |

More modules may follow. With one way of doing everything, a person or a model who has learned one module already knows the next, and what we improve in one we carry to the others.

## Principles

### 1. Deep modules

A module has a small API and hides a lot. The caller never needs to know what is behind it. `store.transaction(async (tx) => ...)` reads the same on SQLite and on Cloudflare D1, although on D1 it becomes one batch with guards (`src/engine/transaction.ts`). We prefer removing an option to adding one.

### 2. One shape for every module

Each module is a small contract, swappable adapters behind it, and a shared test kit that runs the same tests against every adapter. The database contract is `Platform` in `src/engine/platform.ts`. Its adapters are in `src/adapters/`: SQLite on Node or Bun, and Cloudflare D1. Storage follows the same shape: the contract in `src/storage/storage.ts`, adapters for memory, disk and R2, and one suite, `tests/storage-contract.ts`, run on all three. `tests/bun/store.spec.ts` and `tests/d1/store.spec.ts` run the store test files unchanged with the adapter swapped.

Feature code never knows which adapter it runs on. A behaviour that differs between adapters is a bug, or it is written down in one table. For the database, the known differences are listed today under "Transactions on D1" in the [README](./README.md).

### 3. Usable from one page

Each module has a short reference that a small model can read once. For the database that page is `llms.txt`. `tests/llms.test.ts` fails when the page and the code disagree: it compares the export and error-kind lists with the code and runs the examples.

### 4. Failures are values

A call returns `{ ok: true, value }` or `{ ok: false, error }`. The error has one of a small, closed set of kinds. The store has six: `denied`, `forbidden`, `not-found`, `invalid`, `relation-not-found` and `conflict` (`StoreErrorKind` in `src/engine/store.ts`). Every error should say what to do next. `invalid` does this today: it names the field and the problem, such as `expected int, got string`. The other kinds carry a message, and that message should also say what to do next.

### 5. Safe by default

- Every call names its caller. A store call takes `auth`: a signed-in caller, `null` for anonymous, or `"system"` for trusted code.
- The store checks rules on reads and on writes. An update must pass its rule for the stored row and for the row after the patch.
- Lists are capped and paged. The store's `list` returns 50 rows by default and 200 at most, with a `nextCursor` for the next page (`src/engine/list-options.ts`).
- A module loads only what you ask for. Related rows come only with `include`.

### 6. Scoped by default

A feature gets only what it owns. `store.only("orders")` is a store with the `orders` table and nothing else, and an entity's hooks see only that entity plus the ones it lists in `uses`. Storage has the same idea as `scope(prefix)`: a feature sees its own key prefix.

### 7. Modules stay independent

The database and storage modules do not know about each other. A `file` field holds a storage key as a plain string. Deleting a row never deletes a file. The application decides, and it can do that in its own `afterDelete` hook.

### 8. Promote late

Something starts inside the feature that needs it. It becomes a shared module only when a second feature needs the same thing. Shared modules hold plumbing and never business logic. `llms.txt` says the same about hooks: "Do not put app rules in hooks; write a function that uses the store."

### 9. Proven, and said plainly when it isn't

Tests run on every adapter in CI (`.github/workflows/ci.yml` has jobs for Node, Bun and a local D1). A separate reviewer tries to break each change before it merges. If we have verified something only locally, we say so. The README said "Not yet verified on production D1" about transactions until a run on a real Cloudflare account confirmed them. That note is the model to follow.

### 10. One manifest per slice

A slice is one feature, and it has one manifest file. That file declares the table with Drizzle's own functions and, right beside it, the aerie entity: `fieldsFrom(table)` for the fields, plus policies, relations and hooks. One file answers what we store and who can touch it.

```ts
// slices/orders/manifest.ts
import { defineEntity } from "aerie";
import { fieldsFrom } from "aerie/drizzle";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const ordersTable = sqliteTable("orders", {
  id: text("id").primaryKey(),
  item: text("item").notNull(),
  buyerId: text("buyerId").notNull(),
});

const own = { rule: "row.buyerId == auth.userId" };
export const orders = defineEntity("orders", {
  fields: fieldsFrom(ordersTable),
  policies: { create: own, read: own, update: { roles: ["admin"] }, delete: { roles: ["admin"] } },
});
```

Drizzle comes first. The manifest is a thin aerie layer around a Drizzle table, so column types, indexes and defaults stay Drizzle's. `fieldsFrom` is typed, so the row types come from the table as well: `DbOf<typeof cfg>` is the whole database type, and we write no row type by hand. We don't generate tables. `drizzle-kit` reads them from the manifests to write migrations (its `schema` option accepts a glob). aerie writes none and has no migrator of its own: with the `migrations` option, the SQLite adapters hand the folder to Drizzle's migrator when they open a file. Tables are declared in manifests and nowhere else.

aerie is the platform: it owns the connection, the policy engine and the rules. Each slice owns its tables. When two slices need the same data, one of them owns it and the other goes through that slice's interface, never its tables. We don't build a shared database slice that every change has to go through. `defineConfig` from `aerie` gathers the entities we pass to it.

Not built yet: gathering manifests automatically; checks that tables live only in manifests, that a slice stays out of another's tables, and that the table name matches the entity's (`fieldsFrom` already refuses a column key that is not the column name).

## Before adding to a module

Answer each question with yes or no. One "no" means the change is not ready.

1. Can a small model use it from the reference page alone?
2. Does it work the same on every adapter, or is the difference in the table?
3. Did the API get smaller or stay the same? If it grew, do at least two features need the addition?
4. Does every failure come back as a value, with a kind from the closed set and a next step?
5. Is it safe with no options set: caller named, rules checked, lists capped?
6. Does the module still work without knowing about any other module?
7. Do the reference page, its honesty test and the tests for every adapter cover it?
8. Is every table declared in the manifest of the one slice that owns it?

## What we say no to

- Options that only one caller needs.
- Behaviour that differs per adapter without a line in the table.
- Coupling between modules, such as the database deleting files.
- Business logic in a shared module.
- Anything the reference page cannot explain in a few lines.
- Claims we have not tested, or local results presented as verified on the real cloud service.
- Generating Drizzle tables from an aerie file.
- A shared slice that owns every table.
