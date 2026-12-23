// Cloudflare Workers adapter. Wraps a D1 binding (and optional R2) into a Platform.

import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import type { Platform } from "../engine/platform.ts";
import { databaseOf } from "../engine/unique.ts";
import { r2Storage, type R2SigningOpts } from "../storage/r2.ts";

export function cloudflarePlatform<DB>(
  d1: D1Database,
  r2?: R2Bucket,
  /**
   * `probe` and `probeLimit`: see `Platform.probe` and `Platform.probeLimit`.
   * `signing`: the R2 S3 credentials, without which `storage.signUpload` and
   * `signDownload` fail.
   */
  opts: { probe?: boolean; probeLimit?: number; signing?: R2SigningOpts } = {},
): Platform<DB> {
  const db = new Kysely<DB>({ dialect: new D1Dialect({ database: d1 }) });
  // A Worker makes a platform per request: the binding is what stays.
  databaseOf.set(db, d1);
  return {
    db,
    ...(r2 && { storage: r2Storage(r2, opts.signing) }),
    // D1 has no interactive transactions (kysely-d1 throws on `begin`), but a
    // batch is one transaction.
    transactions: "batch",
    batch: (statements) => d1.batch(statements.map((s) => d1.prepare(s.sql).bind(...s.parameters))),
    probe: opts.probe,
    probeLimit: opts.probeLimit,
  };
}
