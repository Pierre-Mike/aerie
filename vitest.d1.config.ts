// `npm run test:d1`: the suites in tests/d1, on a local Cloudflare D1.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/d1/*.spec.ts"],
    // Tells the shared suites to sample, or to skip what D1 cannot do (`onD1` in tests/helpers.ts).
    env: { AERIE_TEST_D1: "1" },
    // Each D1 query is a round trip to another process.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
