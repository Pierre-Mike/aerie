// The transaction suites run once per mode: "interactive" (SQLite as it is) and
// "batch", the unit of work D1 uses. On Node and Bun the batch mode is SQLite
// with its transactions hidden behind `batch`, which is quick; on D1 it is the
// real thing and the only mode.

import { CompiledQuery } from "kysely";
import type { Platform } from "../src/engine/platform.ts";
import { onD1 } from "./helpers.ts";

export type Mode = "interactive" | "batch";
export const MODES: Mode[] = onD1 ? ["batch"] : ["interactive", "batch"];

/** A SQLite platform that can only run a transaction as one batch, as D1 does. */
function batchOnly<DB>(platform: Platform<DB>): Platform<DB> {
  const { db } = platform;
  const { isolate: _interactiveOnly, ...rest } = platform;
  return {
    ...rest,
    transactions: "batch",
    batch: (statements) =>
      db.transaction().execute(async (trx) => {
        for (const s of statements) await trx.executeQuery(CompiledQuery.raw(s.sql, [...s.parameters]));
      }),
  };
}

export function inMode<DB>(platform: Platform<DB>, mode: Mode): Platform<DB> {
  return mode === "batch" && platform.transactions !== "batch" ? batchOnly(platform) : platform;
}
