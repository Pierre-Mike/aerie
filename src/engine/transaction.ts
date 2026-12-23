// The transaction behind `store.transaction` and every single write. It commits
// when the block returns and every write in it succeeded, and rolls back on a
// failed `Result`, a throw, or a failed write the block did not return.
//
// The platform picks how: an interactive database transaction (SQLite), or a
// unit of work that ends in one atomic batch (D1, see unit.ts).
//
// Example:
//   const transactions = transactionsOf(platform, refusalOf);
//   await transactions?.run(async (session, scope) => {
//     await scope.track(write(session));   // every call is tracked and awaited
//     return "done";
//   });

import type { KyselyPlugin } from "kysely";
import type { Platform } from "./platform.ts";
import { kyselySession, type DynDb, type Session } from "./session.ts";
import { Unit, type Batch } from "./unit.ts";
import { blockMarker, type BlockMarker } from "./block.ts";
import { TransactionError } from "./errors.ts";

export { TransactionError };

/** Why the database refused a write, as the store reports it. */
export type Refusal = { kind: string; message: string };

export type Work<T> = (session: Session, scope: Scope) => T | Promise<T>;

export type Transactions = {
  /**
   * A batch platform may learn only at the commit that a write is refused:
   * `refused` then gives the value, and without it the run rejects.
   */
  run: <T>(work: Work<T>, refused?: (refusal: Refusal) => T) => Promise<T>;
  /**
   * Refuses a use of the outer store inside a block (see block.ts). Set on a
   * batch platform, and on an interactive one that has `isolate`.
   */
  refuseInside?: BlockMarker["refuseInside"] | undefined;
};

export type Scope = {
  /** Register a store call, so the transaction never ends while it runs. */
  track: <T>(call: Promise<T>) => Promise<T>;
  /** A write threw part way: roll back even if the block catches the error. */
  doom: (error: unknown) => void;
  /** A write came back as a failed `Result`: roll back even if the block ignores it. */
  failed: (write: string, error: { kind: string; message: string }) => void;
};

class Rollback {
  constructor(readonly value: unknown) {}
}

const isFailedResult = (value: unknown) =>
  typeof value === "object" && value !== null &&
  (value as { ok?: unknown }).ok === false && "error" in value;

/** Runs a block and judges it: returns the value to commit, or throws to roll back. */
async function judged<T>(
  block: (scope: Scope) => T | Promise<T>,
  isolate: Platform["isolate"],
  end: () => void,
): Promise<T> {
  const pending = new Set<Promise<unknown>>();
  let failure: { error: unknown } | undefined;
  let ignored: TransactionError | undefined;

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
    failed(write, error) {
      ignored ??= new TransactionError(
        `${write} failed inside a transaction (${error.kind}: ${error.message}) and the code carried on, ` +
          "so everything was rolled back: return the failed Result, or check with get or list first",
        { cause: error },
      );
    },
  };
  const run = async () => block(scope);
  let value: T;
  let unawaited = false;
  try {
    value = await (isolate ? isolate(run) : run());
    unawaited = pending.size > 0;
  } finally {
    while (pending.size > 0) await Promise.allSettled(pending);
    end();
  }
  if (isFailedResult(value)) throw new Rollback(value);
  if (failure) throw failure.error;
  if (unawaited) {
    throw new TransactionError("the block returned while a store call was running: await every call");
  }
  // Committing the rest would keep half of what the block meant to write.
  if (ignored) throw ignored;
  return value;
}

/** A failed `Result` rolls back, and is still what the transaction resolves to. */
async function unwrapRollback<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Rollback) return error.value as T;
    throw error;
  }
}

function interactive(db: DynDb, isolate: Platform["isolate"]): Transactions {
  // Without `isolate` the outer store may have a connection of its own.
  const marker = isolate && blockMarker(db);
  const isolated: Platform["isolate"] = marker && ((block) => marker.run(() => isolate(block)));
  return {
    refuseInside: marker?.refuseInside,
    run: <T>(work: Work<T>) =>
      unwrapRollback<T>(() =>
        db.transaction().execute(async (trx) => {
          let ended = false;
          // A handle kept past the end would write outside any transaction.
          const refuseWhenEnded: KyselyPlugin = {
            transformQuery: ({ node }) => {
              if (ended) throw new TransactionError("this transaction has ended");
              return node;
            },
            transformResult: async ({ result }) => result,
          };
          const session = kyselySession(trx.withPlugin(refuseWhenEnded));
          return judged((scope) => work(session, scope), isolated, () => void (ended = true));
        }),
      ),
  };
}

function batched(
  db: DynDb,
  batch: Batch,
  probe: boolean,
  probeLimit: number | undefined,
  refusalOf: (error: unknown) => Refusal | null,
): Transactions {
  const marker = blockMarker(db);
  // NaN or a negative number is no count of writes: the default applies.
  const limit = probeLimit !== undefined && probeLimit >= 0 ? probeLimit : undefined;
  return {
    refuseInside: marker.refuseInside,
    run: <T>(work: Work<T>, refused?: (refusal: Refusal) => T) =>
      unwrapRollback<T>(async () => {
        const unit = new Unit(db, batch, probe, limit);
        const value = await judged((scope) => work(unit, scope), marker.run, () => unit.end());
        try {
          await unit.commit();
        } catch (error) {
          const refusal = refusalOf(error);
          if (!refusal) throw error;
          if (refused) return refused(refusal);
          throw new TransactionError(
            `the transaction could not commit (${refusal.kind}: ${refusal.message}): nothing was written`,
            { cause: refusal },
          );
        }
        return value;
      }),
  };
}

/** The transactions of this platform, or `null` when it has none. */
export function transactionsOf<DB>(
  platform: Platform<DB>,
  refusalOf: (error: unknown) => Refusal | null,
): Transactions | null {
  const db = platform.db as unknown as DynDb;
  if (platform.transactions === "interactive") return interactive(db, platform.isolate);
  if (platform.transactions !== "batch") return null;
  if (!platform.batch) throw new Error('a platform with transactions: "batch" needs a `batch` function');
  return batched(db, platform.batch, platform.probe ?? true, platform.probeLimit, refusalOf);
}
