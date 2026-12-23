// The store, route and HTTP suites on a local Cloudflare D1: `npm run test:d1`.
//
// Those files run unchanged: the Node adapter that helpers.ts and `testStore`
// import is swapped for local D1, so better-sqlite3 is never loaded.
// The fuzz suite is in list-fuzz.spec.ts, so that it runs beside this one.

import { afterAll, describe, expect, it, vi } from "vitest";
import { disposeLocalD1 } from "./local-d1.ts";

vi.mock("../../src/adapters/node-sqlite.ts", async () => ({
  nodeSqlitePlatform: (await import("./local-d1.ts")).localD1Platform,
}));

await import("../store.test.ts");
await import("../validation.test.ts");
await import("../list.test.ts");
await import("../testing.test.ts");
await import("../rule-writes.test.ts");
await import("../include-policy.test.ts");
await import("../entity.test.ts");
await import("../auth.test.ts");
await import("../body.test.ts");
await import("../client.test.ts");
await import("../expr.test.ts");
await import("../hooks.test.ts");
await import("../posts.test.ts");
await import("../relations.test.ts");
await import("../routes.test.ts");
await import("../storage.test.ts");
await import("../transaction.test.ts");
await import("../unit.test.ts");
await import("../unit-isolation.test.ts");
await import("../list-default-order.test.ts");
await import("../datetime.test.ts");
await import("../include-cap.test.ts");
await import("../unique.test.ts");
await import("../four-defaults-review.test.ts");

afterAll(disposeLocalD1);

describe("local D1", () => {
  it("is what the suites above ran on, `testStore` included", async () => {
    const { testStore } = await import("../../src/testing.ts");
    const { platform } = await testStore({ jwt: { secret: "unused" }, entities: {} });
    expect(platform.transactions).toBe("batch");
  });

  it("is what helpers.ts hands out: a failed insert carries D1's own error", async () => {
    const { onD1, seededPlatform } = await import("../helpers.ts");
    expect(onD1).toBe(true);
    const platform = seededPlatform<{ users: { id: string; name: string; email: string } }>();
    expect(platform.transactions).toBe("batch");
    const again = { id: "alice", name: "alice", email: "again@example.com" };
    const error = await platform.db.insertInto("users").values(again).execute().catch((e: Error) => e);
    expect(error instanceof Error && error.message).toContain("D1_ERROR");
  });
});
