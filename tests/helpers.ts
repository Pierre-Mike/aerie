// Shared test helpers — setup, signing, common users.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "../src/engine/build.ts";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";
import type { Cfg } from "../src/engine/types.ts";
import type { Platform } from "../src/engine/platform.ts";
import type { Store } from "../src/engine/store.ts";
import { buildConfig, type DB } from "../samples/worker/config.ts";
import { seed, testStore, testToken } from "../src/testing.ts";

type User = { id: string; name: string; email: string };

export const SECRET = "test-secret-32-bytes-minimum-padding-xx";

export function token(p: Record<string, unknown>): Promise<string> {
  return testToken(p, SECRET);
}

export function bearer(t: string): HeadersInit {
  return { Authorization: `Bearer ${t}`, "Content-Type": "application/json" };
}

/** True under vitest.d1.config.ts, where `nodeSqlitePlatform` above is a local D1. */
export const onD1 = process.env["AERIE_TEST_D1"] === "1";

const SEED_USER_IDS = ["alice", "bob", "u1", "admin1", "a1"] as const;

/** In-memory SQLite with the schema applied and users seeded. No app. */
export function seededPlatform<DB = unknown>(seedUsers = true): Platform<DB> {
  const { platform, raw } = nodeSqlitePlatform<DB>();
  const sql = readFileSync(join(__dirname, "../samples/worker/migrations/0001_init.sql"), "utf8");
  raw.exec(sql);
  if (seedUsers) {
    for (const id of SEED_USER_IDS) {
      raw.prepare("INSERT INTO users (id, name, email) VALUES (?, ?, ?)").run(
        id,
        id,
        `${id}@example.com`,
      );
    }
  }
  return platform;
}

/** Build the default app with seeded users. */
export function setup(): ReturnType<typeof buildApp> {
  return buildApp(buildConfig(SECRET), seededPlatform<DB>());
}

/**
 * Build an app for a custom config that has a `users` entity: tables made from
 * the config, and two users. Row ids are generated, so use the returned ones.
 */
export async function setupWith<C extends Cfg>(cfg: C) {
  const { store, platform } = await testStore(cfg);
  const { users } = await seed(store as unknown as Store<{ users: User }>, {
    users: ["alice", "bob"].map((name) => ({ name, email: `${name}@example.com` })),
  });
  return { app: buildApp(cfg, platform), alice: users[0]!.id, bob: users[1]!.id };
}
