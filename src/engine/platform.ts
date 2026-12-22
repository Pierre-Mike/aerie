// Platform abstraction. The engine sees only this; adapters provide it.

import type { Kysely } from "kysely";

export interface Storage {
  put: (key: string, body: Uint8Array | ArrayBuffer, contentType?: string) => Promise<void>;
  get: (key: string) => Promise<Uint8Array | null>;
  delete: (key: string) => Promise<void>;
  /** Optional pre-signed URL helper. Adapters that don't support it return null. */
  signedUrl?: (key: string, ttlSeconds?: number) => Promise<string | null>;
}

export interface Platform<DB = unknown> {
  db: Kysely<DB>;
  storage?: Storage;
  /**
   * "interactive": `db.transaction()` works, so `store.transaction` runs and each
   * single write is atomic. "none" (the default): neither.
   */
  transactions?: "interactive" | "none";
  /** Runs a transaction block so that a query on `db` from inside it throws, not hangs. */
  isolate?: <T>(block: () => Promise<T>) => Promise<T>;
  // Future: queue, cache.
}
