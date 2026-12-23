// Kysely's SqliteDialect has one connection behind a mutex. A query on the outer
// `db` from inside a transaction block would wait for that block to end, while
// the block waits for the query. This makes it throw instead.
//
// Example:
//   const { dialect, isolate } = guardedSqlite({ database });
//   const platform = { db: new Kysely({ dialect }), transactions: "interactive", isolate };

// Node and Bun only. Needs @types/node installed (@types/bun brings it).
/// <reference types="node" />
import { AsyncLocalStorage } from "node:async_hooks";
import { SqliteDialect, type Driver, type SqliteDialectConfig } from "kysely";
import { TransactionError } from "../engine/errors.ts";
import type { Platform } from "../engine/platform.ts";

export function guardedSqlite(config: SqliteDialectConfig) {
  // Set while code runs inside a transaction block of this database.
  const inside = new AsyncLocalStorage<{ open: boolean }>();

  class GuardedDialect extends SqliteDialect {
    override createDriver(): Driver {
      const driver = super.createDriver();
      const acquire = driver.acquireConnection.bind(driver);
      driver.acquireConnection = async () => {
        if (inside.getStore()?.open) {
          throw new TransactionError(
            "query on the outer store or db inside a transaction: use `tx` (in a hook, `ctx.store` or `ctx.platform.db`)",
          );
        }
        return acquire();
      };
      return driver;
    }
  }

  const isolate: NonNullable<Platform["isolate"]> = async (run) => {
    const block = { open: true };
    try {
      return await inside.run(block, run);
    } finally {
      // Work the block left behind may query `db` once it has ended.
      block.open = false;
    }
  };

  return { dialect: new GuardedDialect(config), isolate };
}
