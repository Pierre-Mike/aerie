// Marks the code that runs inside a transaction block, so that a call on the
// outer store from there is refused and the block fails. A batch platform always
// has it; an interactive one when it sets `isolate`, whose driver guard
// (adapters/sqlite-guard.ts) covers the queries on the outer `db`.
//
// `node:async_hooks` is loaded when the first block runs, and by a computed name:
// a Cloudflare Worker without `nodejs_compat` or `nodejs_als` has no such module
// and must still load aerie. There the mistake goes unnoticed.
//
// Example:
//   const marker = blockMarker(db);
//   await marker.run(async () => void marker.refuseInside()); // rejects

import type { AsyncLocalStorage } from "node:async_hooks";
import { TransactionError } from "./errors.ts";

type Flag = { open: boolean; misused?: TransactionError };
type Storage = AsyncLocalStorage<Flag>;

export type BlockMarker = {
  run: <T>(block: () => Promise<T>) => Promise<T>;
  /**
   * Inside a running block: a rejected promise to hand to the caller, and the
   * block then fails too, so a call nobody awaits is not lost. It counts as
   * handled, so it cannot stop the process. Otherwise `undefined`.
   */
  refuseInside: () => Promise<never> | undefined;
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
      const flag: Flag = { open: true };
      try {
        const value = await storage.run(flag, block);
        if (flag.misused) throw flag.misused;
        return value;
      } finally {
        // Work the block left behind may use the store once it has ended.
        flag.open = false;
      }
    },
    refuseInside() {
      const flag = storage?.getStore();
      if (!flag?.open) return undefined;
      const error = new TransactionError(
        "call on the outer store inside a transaction: use `tx` (in a hook, `ctx.store`)",
      );
      flag.misused ??= error;
      const refused = Promise.reject(error);
      refused.catch(() => {});
      return refused;
    },
  };
}
