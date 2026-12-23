// The list fuzz suite on a local Cloudflare D1, with fewer random inputs than on
// SQLite (see `onD1` in list-fuzz.test.ts): a D1 query takes milliseconds.

import { afterAll, expect, it, vi } from "vitest";
import { disposeLocalD1 } from "./local-d1.ts";

vi.mock("../../src/adapters/node-sqlite.ts", async () => ({
  nodeSqlitePlatform: (await import("./local-d1.ts")).localD1Platform,
}));

await import("../list-fuzz.test.ts");

afterAll(disposeLocalD1);

it("ran on local D1: a failed insert carries D1's own error", async () => {
  const { onD1, seededPlatform } = await import("../helpers.ts");
  expect(onD1).toBe(true);
  const platform = seededPlatform<{ users: { id: string; name: string; email: string } }>();
  expect(platform.transactions ?? "none").toBe("none");
  const again = { id: "alice", name: "alice", email: "again@example.com" };
  const error = await platform.db.insertInto("users").values(again).execute().catch((e: Error) => e);
  expect(error instanceof Error && error.message).toContain("D1_ERROR");
});
