// Platform abstraction. The engine sees only this; adapters provide it.

import type { Kysely } from "kysely";
import type { Storage } from "../storage/storage.ts";

/** The file storage contract, from `aerie/storage`. */
export type { Storage };

export interface Platform<DB = unknown> {
  db: Kysely<DB>;
  storage?: Storage | undefined;
  /**
   * How `store.transaction` and atomic single writes work.
   * "interactive": `db.transaction()` works.
   * "batch": no interactive transactions, but `batch` is atomic; writes are
   * queued and sent as one batch at the end.
   * "none" (the default): neither.
   */
  transactions?: "interactive" | "batch" | "none";
  /**
   * Needed for "batch": run the statements in order, all or none, each seeing the
   * ones before it, and reject with the database's error message.
   */
  batch?: (statements: { sql: string; parameters: readonly unknown[] }[]) => Promise<unknown>;
  /**
   * "batch" only, default true: first try each write of a transaction in a batch
   * that is undone, so a conflict shows at the write. A round trip a write, for
   * the first 25 writes of a transaction; later ones are checked at the commit.
   */
  probe?: boolean | undefined;
  /** "interactive" only: runs a block so that a query on `db` from inside it throws, not hangs. */
  isolate?: <T>(block: () => Promise<T>) => Promise<T>;
  // Future: queue, cache.
}
