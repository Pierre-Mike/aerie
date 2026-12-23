// A local Cloudflare D1 for tests: miniflare runs workerd in a child process,
// with no account and no network. `localD1Platform` has the shape of
// `nodeSqlitePlatform` ({ platform, raw }), so the suites written for SQLite run
// on it unchanged.

import { Miniflare } from "miniflare";
import { cloudflarePlatform } from "../../src/adapters/cloudflare.ts";
import { memoryStorage } from "../../src/storage/memory.ts";
import type { Platform } from "../../src/engine/platform.ts";

// Starting miniflare is slow and a D1 binding in a running one is cheap, so one
// instance holds many empty databases and each test takes the next one. When
// they run out, another instance starts.
const POOL = 256;
const names = Array.from({ length: POOL }, (_, i) => `DB${i}`);
const instances: Miniflare[] = [];
const opening: Promise<unknown>[] = [];
let next = 0;

/** A new, empty local D1 database. */
export function openLocalD1(): Promise<D1Database> {
  if (next % POOL === 0) {
    instances.push(
      new Miniflare({
        modules: true,
        script: "export default { fetch() { return new Response('') } }",
        d1Databases: Object.fromEntries(names.map((n) => [n, n])),
      }),
    );
  }
  const opened = instances.at(-1)!.getD1Database(names[next++ % POOL]!);
  opening.push(opened);
  return opened as unknown as Promise<D1Database>;
}

export async function disposeLocalD1(): Promise<void> {
  // A test may make a platform and never query it. Disposing while its database
  // is still opening would fail the run with a "poisoned stub" error.
  await Promise.allSettled(opening.splice(0));
  await Promise.all(instances.splice(0).map((mf) => mf.dispose()));
  next = 0;
}

/**
 * miniflare reaches workerd over kept-alive sockets, and workerd closes one that
 * sat idle for about five seconds. A request sent on it at that moment fails
 * with "other side closed" before workerd has read it, so it is sent once more.
 * Without this, a burst of calls some seconds after an earlier burst fails now
 * and then. A Worker calls D1 through its binding and has no such socket.
 */
async function sent<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code !== "UND_ERR_SOCKET" || cause.message !== "other side closed") throw error;
    return request();
  }
}

/**
 * `nodeSqlitePlatform`'s shape on local D1. The SQLite one is synchronous and
 * D1 is not, so `raw` statements are queued, and every query on the platform
 * waits for the database and for the statements queued before it.
 */
export function localD1Platform<DB>(): {
  platform: Platform<DB>;
  raw: { exec(sql: string): void; prepare(sql: string): { run(...params: unknown[]): void } };
} {
  const opened = openLocalD1();
  let ready: Promise<unknown> = opened;
  const queue = (sql: string, params: unknown[] = []) => {
    ready = ready.then(async () => {
      const real = await opened;
      return sent(() => real.prepare(sql).bind(...params).run());
    });
    // A failed statement fails the next query, where the test can see it.
    ready.catch(() => {});
  };
  // As much of D1Database as kysely-d1 and the Cloudflare adapter call.
  type Bound = { sql: string; params: unknown[] };
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        sql,
        params,
        all: async () => {
          await ready;
          const real = await opened;
          return sent(() => real.prepare(sql).bind(...params).all());
        },
      }),
    }),
    batch: async (statements: Bound[]) => {
      await ready;
      const real = await opened;
      const prepared = statements.map((s) => real.prepare(s.sql).bind(...s.params));
      try {
        return await sent(() => real.batch(prepared));
      } finally {
        // Held until the batch is done: miniflare frees a statement in workerd
        // once Node collects its stub, which could happen before the batch is read.
        prepared.length = 0;
      }
    },
  } as unknown as D1Database;

  return {
    platform: { ...cloudflarePlatform<DB>(d1), storage: memoryStorage() },
    raw: {
      // D1's own `exec` wants one statement per line; `prepare` takes several.
      exec: (sql) => queue(sql),
      prepare: (sql) => ({ run: (...params) => queue(sql, params) }),
    },
  };
}
