// Platform abstraction. The engine sees only this; adapters provide it.

import type { Kysely } from "kysely";

export interface Storage {
  put: (key: string, body: Uint8Array | ArrayBuffer, contentType?: string) => Promise<void>;
  get: (key: string) => Promise<Uint8Array | null>;
  delete: (key: string) => Promise<void>;
  /** Optional pre-signed URL helper. Adapters that don't support it return null. */
  signedUrl?: ((key: string, ttlSeconds?: number) => Promise<string | null>) | undefined;
}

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
   * the first `probeLimit` writes of a transaction; later ones are checked at
   * the commit.
   */
  probe?: boolean | undefined;
  /**
   * "batch" only: how many writes of one transaction are tried early, default
   * 25, also for NaN or a negative number. Each try resends the writes before
   * it, so the statements sent grow with the square of this.
   */
  probeLimit?: number | undefined;
  /**
   * "interactive" only: runs a block so that a query on `db` from inside it
   * throws, not hangs. With it set, a call on the outer store from inside a block
   * fails the block too.
   */
  isolate?: <T>(block: () => Promise<T>) => Promise<T>;
  // Future: queue, cache.
}
