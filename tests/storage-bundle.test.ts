// `aerie/storage` must not drag in the database side.

import { describe, it, expect } from "vitest";
import { build } from "esbuild";
import { join } from "node:path";

describe("aerie/storage bundle", () => {
  it("holds the storage files only: no Kysely, no engine, no node: modules", async () => {
    const result = await build({
      entryPoints: [join(__dirname, "../src/storage/index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral", // a node: import would fail to resolve
      minify: true,
      metafile: true,
      write: false,
    });
    const inputs = Object.keys(result.metafile.inputs).map((path) => path.split("src/")[1]);
    expect(inputs.sort()).toEqual([
      "storage/index.ts",
      "storage/memory.ts",
      "storage/signed.ts",
      "storage/storage.ts",
    ]);
    expect(result.outputFiles[0]!.text).not.toContain("kysely");
    console.log(`aerie/storage: ${result.outputFiles[0]!.contents.byteLength} bytes minified`);
  });
});
