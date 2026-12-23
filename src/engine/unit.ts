// The unit of work: a transaction for a database that runs atomic batches and
// has no interactive transactions (Cloudflare D1).
//
//   - Nothing is written while the block runs. Each write is put on a queue, and
//     the row it will write is kept in an overlay, so a later read by id sees it.
//   - A row read from the database gets a guard: "still exactly what I read". A
//     `belongsTo` target gets one too: "this row exists". A guard is a SELECT
//     that raises an SQL error when its condition is false, and an error anywhere
//     in a batch undoes the whole batch. So what JavaScript checked on those
//     rows (row rules, hooks, relations) still holds at commit.
//   - `commit` sends the guards and the queue as one batch.
//   - The probe sends the same plus the next write plus a statement that always
//     fails. Nothing is kept, and the error says whether the write would work, so
//     a unique conflict comes back at the write, before any after hook. Each
//     probe resends the queue, so only the first writes get one (`probeLimit`).
//
// A guard is named by its error: SQLite's "bad JSON path" message quotes the
// path, and the path is the guard's tag. A tag holds a random name made for this
// unit, so no stored value and no other error can pass for one. An error that
// looks like a guard's and names none is reported as such: the batch was undone
// either way.
//
// Example:
//   const unit = new Unit(db, platform.batch, true);
//   await unit.get("orders", id);
//   await unit.update("orders", id, { paid: 1 }, true);
//   await unit.commit(); // GuardError if the order changed meanwhile

import { sql, type KyselyPlugin, type RawBuilder } from "kysely";
import type { Platform } from "./platform.ts";
import type { DynDb, Row, Session } from "./session.ts";
import { TransactionError } from "./errors.ts";
import { isOneRead } from "./read-sql.ts";

export type Batch = NonNullable<Platform["batch"]>;
type Statement = Parameters<Batch>[0][number];

/** What a failed guard means to the caller. */
export type GuardFailure = { kind: "conflict" | "relation-not-found"; message: string };

export class GuardError extends Error {
  override name = "GuardError";
  constructor(readonly failure: GuardFailure) {
    super(failure.message);
  }
}

/** How many writes of one unit are probed by default. Write k resends the k - 1 before it. */
const PROBED_WRITES = 25;
/** What the error of `raise` looks like when the tag in it is lost or unknown. */
const RAISED = /JSON path|integer overflow/i;
/**
 * A bad JSON path raises an error that quotes the path. Should some SQLite give
 * NULL instead, abs() of the smallest integer still raises, so the batch aborts
 * either way and only the name of the guard is lost (see `explain`).
 */
const raise = (tag: string) => sql`coalesce(json_extract('{}', ${tag}), abs(-9223372036854775808))`;
/**
 * D1 allows 100 bound parameters a statement and an expression tree 100 deep
 * (90 `and`s are already refused), so a wide row is guarded in parts.
 */
const GUARD_COLUMNS = 40;

/**
 * Hooks' `ctx.platform.db`: a raw write cannot join the batch, so only one read
 * at a time goes through. The compiled SQL is checked, raw parts included. It
 * catches mistakes and is not a wall: `executeQuery` with SQL compiled
 * elsewhere does not pass through a plugin, and `withoutPlugins()` drops this one.
 */
const readOnly = (db: DynDb): KyselyPlugin => ({
  transformQuery: ({ node, queryId }) => {
    const reading = node.kind === "SelectQueryNode" || node.kind === "RawNode";
    if (reading && isOneRead(db.getExecutor().compileQuery(node, queryId).sql)) return node;
    throw new TransactionError(
      "only reads can go through ctx.platform.db on this platform, where a transaction is one batch: " +
        "one SELECT at a time, and write through ctx.store",
    );
  },
  transformResult: async ({ result }) => result,
});

/**
 * A value read from a column, as a parameter that compares equal to it. A blob
 * is bytes on SQLite and an array of numbers on D1.
 */
function comparable(table: string, column: string, value: unknown): unknown {
  if (value === null || ["string", "number", "bigint"].includes(typeof value)) return value;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
  if (Array.isArray(value) && value.every((byte) => typeof byte === "number")) return new Uint8Array(value);
  // Leaving the column out would let a change of it go unnoticed.
  throw new TransactionError(
    `${table}.${column} holds a value (${typeof value}) that cannot be checked at the commit, ` +
      "so a transaction cannot rely on this row",
  );
}

/** An integer the driver gave as a number although a number cannot hold it exactly. */
const inexact = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value);

export class Unit implements Session {
  readonly db: DynDb;
  /** Guards on rows as they were before this unit, so they run first. */
  private snapshots: Statement[] = [];
  /** Writes and relation guards, in the order they were made. */
  private queue: Statement[] = [];
  private failures: GuardFailure[] = [];
  /** The rows read or written here; `undefined` for one that is not there. */
  private overlay = new Map<string, Row | undefined>();
  private created = new Set<string>();
  private written = new Set<string>();
  /** Writes are taken one at a time, so each probe sees the ones before it. */
  private turn: Promise<unknown> = Promise.resolve();
  private ended = false;
  private probed = 0;
  /** In every tag: nothing but this unit's own statements can raise it. */
  private readonly name = crypto.randomUUID();
  private readonly probeTag = `aerie:probe:${this.name}`;

  constructor(
    private readonly base: DynDb,
    private readonly batch: Batch,
    private readonly probing: boolean,
    private readonly probeLimit: number = PROBED_WRITES,
  ) {
    this.db = base.withPlugin(readOnly(base)).withPlugin({
      transformQuery: ({ node }) => {
        this.assertOpen();
        return node;
      },
      transformResult: async ({ result }) => result,
    });
  }

  async get(table: string, id: unknown): Promise<Row | undefined> {
    this.assertOpen();
    const key = keyOf(table, id);
    if (!this.overlay.has(key)) {
      const row = await this.base
        .selectFrom(table)
        .selectAll()
        .where("id" as never, "=", id as never)
        .executeTakeFirst();
      // Another call of this unit may have read or written it meanwhile.
      if (!this.overlay.has(key)) {
        // Guarded before it is remembered: a row that cannot be guarded is never handed out.
        if (row) this.guardSnapshot(table, row);
        this.overlay.set(key, row);
      }
    }
    const known = this.overlay.get(key);
    return known && { ...known };
  }

  async exists(table: string, id: unknown): Promise<boolean> {
    this.assertOpen();
    const key = keyOf(table, id);
    // A row this unit creates is there by the time anything refers to it.
    if (this.created.has(key)) return this.overlay.get(key) !== undefined;
    const found = this.overlay.has(key)
      ? this.overlay.get(key) !== undefined
      : Boolean(
          await this.base
            .selectFrom(table)
            .select("id" as never)
            .where("id" as never, "=", id as never)
            .executeTakeFirst(),
        );
    if (found) {
      const message = `${table} with id '${String(id)}' not found`;
      this.queue.push(this.guard(table, [sql`${sql.ref("id")} = ${id}`], { kind: "relation-not-found", message }));
    }
    return found;
  }

  async insert(table: string, values: Row, seen: Row, last: boolean): Promise<void> {
    await this.write(table, this.base.insertInto(table).values(values as never).compile(), last);
    const key = keyOf(table, seen["id"]);
    this.overlay.set(key, { ...seen });
    this.created.add(key);
  }

  async update(table: string, id: string, values: Row, last: boolean): Promise<Row | undefined> {
    if (!(await this.get(table, id))) return undefined;
    const query = this.base.updateTable(table).set(values as never).where("id" as never, "=", id as never);
    await this.write(table, query.compile(), last);
    // Merged after this write's turn: onto whatever came before it.
    const key = keyOf(table, id);
    const current = this.overlay.get(key);
    if (!current) return undefined;
    // Kysely leaves an `undefined` value out of the statement.
    const set = Object.entries(values).filter(([, value]) => value !== undefined);
    const next = { ...current, ...Object.fromEntries(set) };
    this.overlay.set(key, next);
    return { ...next };
  }

  async delete(table: string, id: string, last: boolean): Promise<void> {
    if (!(await this.get(table, id))) return;
    const query = this.base.deleteFrom(table).where("id" as never, "=", id as never);
    await this.write(table, query.compile(), last);
    this.overlay.set(keyOf(table, id), undefined);
  }

  assertQueryable(tables: string[]): void {
    this.assertOpen();
    const pending = tables.find((table) => this.written.has(table));
    if (pending === undefined) return;
    throw new TransactionError(
      `a list or include on '${pending}' would not see the writes waiting in this transaction: ` +
        "read by id (get), or query before writing",
    );
  }

  /** No more calls. What is queued stays for `commit`. */
  end(): void {
    this.ended = true;
  }

  /** Write it all, or nothing. Rejects with `GuardError` or the database's error. */
  async commit(): Promise<void> {
    this.end();
    // A unit that only read has nothing to keep.
    if (this.written.size === 0) return;
    try {
      await this.batch([...this.snapshots, ...this.queue]);
    } catch (error) {
      throw this.explain(error);
    }
  }

  private assertOpen(): void {
    if (this.ended) throw new TransactionError("this transaction has ended");
  }

  private write(table: string, statement: Statement, last: boolean): Promise<void> {
    const taken = this.turn.then(async () => {
      this.assertOpen();
      // The commit of a last write says what a probe would.
      if (this.probing && !last && this.probed < this.probeLimit) {
        this.probed++;
        await this.probe(statement);
      }
      this.queue.push(statement);
      this.written.add(table);
    });
    this.turn = taken.catch(() => {});
    return taken;
  }

  /** Run everything up to and with `statement`, and undo it. Rejects as `commit` would. */
  private async probe(statement: Statement): Promise<void> {
    // Last, and with no condition: whatever came before it, this batch fails.
    const abort = sql`select ${raise(this.probeTag)} as ok`.compile(this.base);
    try {
      await this.batch([...this.snapshots, ...this.queue, statement, abort]);
    } catch (error) {
      if (messageOf(error).includes(this.probeTag)) return;
      throw this.explain(error);
    }
    // The last statement always fails, so a batch that succeeds has been kept.
    throw new TransactionError(
      "platform.batch ran a statement that must fail: this database cannot run transactions as batches, " +
        "and what this transaction had written so far may have been kept",
    );
  }

  /** The error of a batch that failed, as the caller should get it. The batch kept nothing. */
  private explain(error: unknown): unknown {
    const message = messageOf(error);
    const [, rest] = message.split(`aerie:guard:${this.name}:`);
    const failure = rest === undefined ? undefined : this.failures[parseInt(rest, 10)];
    if (failure) return new GuardError(failure);
    // The statement that ends a probe, or a guard, without the name it should carry.
    if (!RAISED.test(message)) return error;
    return new TransactionError(
      `a check of this transaction stopped it and its error was not recognised (${message}): nothing was written. ` +
        "The database does not word a bad JSON path as SQLite does, so aerie cannot tell which check failed",
      { cause: error },
    );
  }

  private guard(table: string, conditions: RawBuilder<unknown>[], failure: GuardFailure): Statement {
    const tag = `aerie:guard:${this.name}:${this.failures.push(failure) - 1}`;
    const where = sql.join(conditions, sql` and `);
    return sql`select case when exists (select 1 from ${sql.table(table)} where ${where})
      then 1 else ${raise(tag)} end as ok`.compile(this.base);
  }

  /**
   * "The row is still exactly what I read." `is` also matches NULL with NULL, and
   * `collate binary` keeps a NOCASE or RTRIM column from calling a change equal.
   */
  private guardSnapshot(table: string, row: Row): void {
    const columns = Object.keys(row).filter((column) => column !== "id");
    const lossy = columns.filter((column) => inexact(row[column]));
    // Such a column compares unequal unless the number read happens to be exact:
    // the write is refused, never made on a row that may have changed.
    const message =
      `${table} '${String(row["id"])}' was changed by another request` +
      (lossy.length ? `, or its ${lossy.join(", ")} is an integer too large to read exactly and so to check` : "");
    for (let from = 0; from === 0 || from < columns.length; from += GUARD_COLUMNS) {
      const same = columns
        .slice(from, from + GUARD_COLUMNS)
        .map((c) => sql`${sql.ref(c)} is ${comparable(table, c, row[c])} collate binary`);
      const conditions = [sql`${sql.ref("id")} = ${row["id"]}`, ...same];
      this.snapshots.push(this.guard(table, conditions, { kind: "conflict", message }));
    }
  }
}

const keyOf = (table: string, id: unknown) => `${table}\0${String(id)}`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
