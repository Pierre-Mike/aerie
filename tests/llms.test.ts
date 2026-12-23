// Keeps llms.txt true: its export and error-kind lists must match the code, and
// its examples must type-check and run.

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const doc = read("llms.txt");
const pkg = JSON.parse(read("package.json"));

/** `aerie/testing` -> the source file Bun loads for it. */
const entries: [string, string][] = Object.entries<{ bun: string }>(pkg.exports).map(([key, conditions]) => [
  pkg.name + key.slice(1),
  join(root, conditions.bun),
]);

const program = ts.createProgram(
  entries.map(([, file]) => file),
  {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
  },
);
const checker = program.getTypeChecker();
const exportsOf = (file: string) =>
  checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!);

/** The members of an exported union of strings, such as `StoreErrorKind`. */
function kinds(module: string, type: string): string[] {
  const file = entries.find(([name]) => name === module)![1];
  let symbol = exportsOf(file).find((s) => s.name === type)!;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const union = checker.getDeclaredTypeOfSymbol(symbol) as ts.UnionType;
  return union.types.map((t) => (t as ts.StringLiteralType).value);
}

const ticked = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

describe("llms.txt names", () => {
  // "- `aerie/x`: `name`, ..." entries, which may wrap onto indented lines.
  const section = (doc.split("\n## Every export\n")[1] ?? "").split("\n## ")[0]!;
  const listed = new Map(
    section
      .split(/^- /m)
      .slice(1)
      .filter((item) => item.startsWith("`"))
      .map((item) => {
        const [module, ...rest] = item.split(":");
        const names = ticked(rest.join(":").replace(/\([^)]*\)/g, ""));
        return [ticked(module!)[0]!, names];
      }),
  );

  // Modules whose names are all listed under an earlier one.
  const again = ticked(/^- also the same names again: (.*)$/m.exec(section)?.[1] ?? "");

  it("mentions every module in the exports map, and no other", () => {
    const mentioned = [...[...listed.keys()].filter((name) => name?.startsWith(pkg.name)), ...again];
    expect(mentioned.sort()).toEqual(entries.map(([name]) => name).sort());
  });

  it.each(entries)("covers every export of %s, and invents none", (module, file) => {
    const actual = exportsOf(file).map((s) => s.name);
    const before = [...listed.keys()].indexOf(module);
    const earlier = [...listed.values()].slice(0, before < 0 ? listed.size : before).flat();
    const own = listed.get(module) ?? [];
    expect(actual.filter((name) => !own.includes(name) && !earlier.includes(name))).toEqual([]);
    expect(own.filter((name) => !actual.includes(name))).toEqual([]);
  });

  it.each([
    ["Store error kinds:", "aerie", "StoreErrorKind"],
    ["Auth error kinds:", "aerie/auth", "AuthErrorKind"],
    ["Storage error kinds:", "aerie/storage", "StorageErrorKind"],
  ])("'%s' lists exactly the kinds", (label, module, type) => {
    const line = doc.split("\n").find((l) => l.startsWith(`- ${label}`)) ?? "";
    expect(ticked(line).sort()).toEqual(kinds(module, type).sort());
  });
});

/** The `ts` blocks, joined into files at each `// file: name` line. */
function examples(): Map<string, string> {
  const files = new Map<string, string>();
  for (const [, block] of doc.matchAll(/^```ts\n(.*?)^```$/gms)) {
    const header = /^\/\/ file: (\S+)\n/.exec(block!);
    if (!header) throw new Error(`a ts block in llms.txt has no "// file:" line: ${block!.slice(0, 60)}`);
    if (files.has(header[1]!)) throw new Error(`two blocks for ${header[1]}`);
    files.set(header[1]!, block!);
  }
  return files;
}

describe("llms.txt examples", () => {
  // Inside the repo, so `kysely`, `bun-types` and the rest resolve.
  const dir = mkdtempSync(join(root, ".llms-examples-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const files = examples();
  for (const [name, source] of files) writeFileSync(join(dir, name), source);

  // The compiler options llms.txt tells a reader to use, plus `aerie` -> src/.
  const config = JSON.parse(/^```json\n(.*?)^```$/ms.exec(doc)![1]!);
  Object.assign(config.compilerOptions, {
    types: ["bun-types"], // what `@types/bun` brings in
    baseUrl: root,
    paths: Object.fromEntries(entries.map(([name, file]) => [name, [file]])),
  });
  config.files = [...files.keys()];
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config));

  const bun = (...args: string[]) => {
    const run = spawnSync("bun", args, { cwd: dir, encoding: "utf8" });
    return { status: run.status, output: `${run.stdout}${run.stderr}${run.error ?? ""}` };
  };

  it("type-check", () => {
    const run = spawnSync(
      process.execPath,
      [join(root, "node_modules/typescript/bin/tsc"), "-p", join(dir, "tsconfig.json")],
      { encoding: "utf8" },
    );
    expect(run.stdout + run.stderr).toBe("");
    expect(run.status).toBe(0);
  }, 30_000);

  it("run: the tests pass on bun:sqlite", () => {
    const tests = [...files.keys()].filter((name) => name.endsWith(".test.ts"));
    expect(tests.length).toBeGreaterThan(0);
    const { status, output } = bun("test", ...tests.map((name) => join(dir, name)));
    expect(status, output).toBe(0);
  }, 30_000);

  it("run: the server file opens its store", () => {
    const { status, output } = bun("server.ts");
    expect(status, output).toBe(0);
  }, 30_000);
});
