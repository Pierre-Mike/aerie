// The list fuzz suite on a local Cloudflare D1, with fewer random inputs than on
// SQLite (see `onD1` in list-fuzz.test.ts): a D1 query takes milliseconds.

import { afterAll, vi } from "vitest";
import { disposeLocalD1 } from "./local-d1.ts";

vi.mock("../../src/adapters/node-sqlite.ts", async () => ({
  nodeSqlitePlatform: (await import("./local-d1.ts")).localD1Platform,
}));

await import("../list-fuzz.test.ts");

afterAll(disposeLocalD1);
