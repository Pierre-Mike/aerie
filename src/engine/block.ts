// Marks the code that runs inside a transaction block of a batch platform, so
// that a call on the outer store from there throws. (The SQLite adapters do
// this in their driver: adapters/sqlite-guard.ts.)
//
// `node:async_hooks` is loaded when the first block runs, and by a computed name:
// a Cloudflare Worker without `nodejs_compat` or `nodejs_als` has no such module
// and must still load aerie. There the mistake goes unnoticed.
//
// Example:
//   const marker = blockMarker(db);
//   await marker.run(async () => marker.refuseInside()); // throws

import type { AsyncLocalStorage } from "node:async_hooks";
import { TransactionError } from "./errors.ts";

type Storage = AsyncLocalStorage<{ open: boolean }>;

export type BlockMarker = {
  run: <T>(block: () => Promise<T>) => Promise<T>;
  /** Throws when called from inside a block that is still running. */
  refuseInside: () => void;
};

/** One per database, so every store on it sees the same blocks. */
const markers = new WeakMap<object, BlockMarker>();

export function blockMarker(db: object): BlockMarker {
  const known = markers.get(db);
  if (known) return known;
  const marker = createMarker();
  markers.set(db, marker);
  return marker;
}

async function loadStorage(): Promise<Storage | null> {
  const name = ["node", "async_hooks"].join(":");
  try {
    const hooks = await import(/* @vite-ignore */ name);
    return new hooks.AsyncLocalStorage() as Storage;
  } catch {
    return null;
  }
}

function createMarker(): BlockMarker {
  let loading: Promise<Storage | null> | undefined;
  let storage: Storage | null = null;
  return {
    async run(block) {
      storage = await (loading ??= loadStorage());
      if (!storage) return block();
      const flag = { open: true };
      try {
        return await storage.run(flag, block);
      } finally {
        // Work the block left behind may use the store once it has ended.
        flag.open = false;
      }
    },
    refuseInside() {
      if (!storage?.getStore()?.open) return;
      throw new TransactionError(
        "call on the outer store inside a transaction: use `tx` (in a hook, `ctx.store`)",
      );
    },
  };
}
