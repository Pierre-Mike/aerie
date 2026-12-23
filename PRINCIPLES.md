# Design principles

aerie is a family of deep modules: each one does a lot behind a small surface, and they all share one shape. A module is done when a small model builds a correct feature from one reference page without reading the library's source.

We measured that once, on the database module: 8 of 8 trial runs built a correct feature from [`llms.txt`](./llms.txt) alone. The trial used one simple entity and did not cover relations, transactions or routes.

## The modules

| Module | What it does | Where it stands |
|---|---|---|
| `aerie/db` | Entities, rules, CRUD, transactions | On main, also imported from `aerie` |
| `aerie/storage` | Put, get, list, signed URLs | On main. R2 signed URLs are not yet verified on a real Cloudflare account |

More modules may follow. With one way of doing everything, a person or a model who has learned one module already knows the next, and what we improve in one we carry to the others.

## Principles

### 1. Deep modules

A module has a small surface and hides a lot. The caller never needs to know what is behind it. `store.transaction(async (tx) => ...)` reads the same on SQLite and on Cloudflare D1, although on D1 it becomes one batch with guards (`src/engine/transaction.ts`). We prefer removing an option to adding one.

### 2. One shape for every module

Each module is a small contract, swappable adapters behind it, and a shared test kit that runs the same tests against every adapter. The database contract is `Platform` in `src/engine/platform.ts`. Its adapters are in `src/adapters/`: SQLite on Node or Bun, and Cloudflare D1. Storage follows the same shape: the contract in `src/storage/storage.ts`, adapters for memory, disk and R2, and one suite, `tests/storage-contract.ts`, run on all three. `tests/bun/store.spec.ts` and `tests/d1/store.spec.ts` run the store test files unchanged with the adapter swapped.

Feature code never knows which adapter it runs on. A behaviour that differs between adapters is a bug, or it is written down in one table. For the database, the known differences are listed today under "Transactions on D1" in the [README](./README.md).

### 3. Usable from one page

Each module has a short reference that a small model can read once. For the database that page is `llms.txt`. `tests/llms.test.ts` fails when the page and the code disagree: it compares the export and error-kind lists with the code and runs the examples.

### 4. Failures are values

A call returns `{ ok: true, value }` or `{ ok: false, error }`. The error has one of a small, closed set of kinds. The store has six: `denied`, `forbidden`, `not-found`, `invalid`, `relation-not-found` and `conflict` (`StoreErrorKind` in `src/engine/store.ts`). Every error should say what to do next. `invalid` does this today: it names the field and the problem, such as `expected int, got string`. The other kinds carry a message and are held to the same bar.

### 5. Safe by default

- Every call names its caller. A store call takes `auth`: a signed-in caller, `null` for anonymous, or `"system"` for trusted code.
- Rules are checked on reads and on writes. An update must pass its rule for the stored row and for the row after the patch.
- Lists are capped and paged. `list` returns 50 rows by default and 200 at most, with a `nextCursor` (`src/engine/list-options.ts`).
- Nothing is loaded unless asked for. Related rows come only with `include`.

### 6. Scoped by default

A feature gets only what it owns. `store.only("orders")` is a store with the `orders` table and nothing else, and an entity's hooks see only that entity plus the ones it lists in `uses`. Storage has the same idea as `scope(prefix)`: a feature sees its own key prefix.

### 7. Modules stay independent

The database and storage modules do not know about each other. A `file` field holds a storage key as a plain string. Deleting a row never deletes a file. The application decides, and it can do that in its own `afterDelete` hook.

### 8. Promote late

Something starts inside the feature that needs it. It becomes a shared module only when a second feature needs the same thing. Shared modules hold plumbing and never business logic. `llms.txt` says the same about hooks: "Do not put app rules in hooks; write a function that uses the store."

### 9. Proven, and said plainly when it isn't

Tests run on every adapter in CI (`.github/workflows/ci.yml` has jobs for Node, Bun and a local D1). A separate reviewer tries to break each change before it merges. Anything verified only locally is stated as such. The README said "Not yet verified on production D1" about transactions until a run on a real Cloudflare account confirmed them. That note is the model to follow.

## Before adding to a module

Answer each question with yes or no. One "no" means the change is not ready.

1. Can a small model use it from the reference page alone?
2. Does it work the same on every adapter, or is the difference in the table?
3. Did the surface get smaller or stay the same? If it grew, do at least two features need the addition?
4. Does every failure come back as a value, with a kind from the closed set and a next step?
5. Is it safe with no options set: caller named, rules checked, lists capped?
6. Does the module still work without knowing about any other module?
7. Do the reference page, its honesty test and the tests for every adapter cover it?

## What we say no to

- Options that only one caller needs.
- Behaviour that differs per adapter without a line in the table.
- Coupling between modules, such as the database deleting files.
- Business logic in a shared module.
- Anything the reference page cannot explain in a few lines.
- Claims we have not tested, or local results presented as verified on the real cloud service.
