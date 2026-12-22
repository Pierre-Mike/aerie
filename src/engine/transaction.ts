// The transaction runner behind `store.transaction` and every single write.
// Commits when the block returns, rolls back on a failed `Result` or a throw.
//
// Example:
//   const value = await runTransaction(db, platform.isolate, async (trx, scope) => {
//     await scope.track(write(trx));   // every call is tracked and awaited
//     return "done";
//   });

import type { Kysely, KyselyPlugin } from "kysely";
import type { Platform } from "./platform.ts";

/** A transaction that cannot be run or was used wrongly. */
export class TransactionError extends Error {
  override name = "TransactionError";
}

export type Scope = {
  /** Register a store call, so the transaction never ends while it runs. */
  track: <T>(call: Promise<T>) => Promise<T>;
  /** A write threw part way: roll back even if the block catches the error. */
  doom: (error: unknown) => void;
};

class Rollback {
  constructor(readonly value: unknown) {}
}

const isFailedResult = (value: unknown) =>
  typeof value === "object" && value !== null &&
  (value as { ok?: unknown }).ok === false && "error" in value;

export async function runTransaction<DB, T>(
  db: Kysely<DB>,
  isolate: Platform["isolate"],
  block: (trx: Kysely<DB>, scope: Scope) => T | Promise<T>,
): Promise<T> {
  const pending = new Set<Promise<unknown>>();
  let failure: { error: unknown } | undefined;
  let ended = false;

  const scope: Scope = {
    track(call) {
      pending.add(call);
      const done = () => void pending.delete(call);
      call.then(done, done);
      return call;
    },
    doom(error) {
      failure ??= { error };
    },
  };
  // A handle kept past the end would write outside any transaction.
  const refuseWhenEnded: KyselyPlugin = {
    transformQuery: ({ node }) => {
      if (ended) throw new TransactionError("this transaction has ended");
      return node;
    },
    transformResult: async ({ result }) => result,
  };
  const drain = async () => {
    while (pending.size > 0) await Promise.allSettled(pending);
  };

  let rollback: Rollback | undefined;
  try {
    return await db.transaction().execute(async (trx) => {
      const run = async () => block(trx.withPlugin(refuseWhenEnded), scope);
      let value: T;
      let unawaited = false;
      try {
        value = await (isolate ? isolate(run) : run());
        unawaited = pending.size > 0;
      } finally {
        await drain();
        ended = true;
      }
      if (isFailedResult(value)) throw (rollback = new Rollback(value));
      if (failure) throw failure.error;
      if (unawaited) {
        throw new TransactionError("the block returned while a store call was running: await every call");
      }
      return value;
    });
  } catch (error) {
    if (rollback && error === rollback) return rollback.value as T;
    throw error;
  }
}
