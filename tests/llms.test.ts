// Keeps llms.txt true: its export and error-kind lists must match the code, and
// its examples must type-check and run.

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  for (const [name, source] of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), source);
  }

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

  const manifests = [...files.keys()].filter((name) => /^slices\/\w+\/manifest\.ts$/.test(name));

  it("declare every entity in a manifest, with its table", () => {
    expect(manifests.length).toBeGreaterThan(0);
    for (const [name, source] of files) {
      const declares = /defineEntity\(|sqliteTable\(/.test(source);
      expect(declares, name).toBe(manifests.includes(name));
      if (declares) expect(source, name).toMatch(/sqliteTable\([\s\S]*defineEntity\([\s\S]*fieldsFrom\(/);
    }
  });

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

  // The command llms.txt gives writes the migration, and server.ts applies it.
  // The tables a reader gets this way must work, not only the ones testStore makes.
  it("run: drizzle-kit writes a migration and the server's store works on it", () => {
    const command = /`bunx --bun drizzle-kit (generate [^`]+)`/.exec(doc)![1]!;
    const args = command.split(" ").map((arg) => arg.replaceAll('"', ""));
    const kit = bun("--bun", join(root, "node_modules/drizzle-kit/bin.cjs"), ...args);
    expect(kit.status, kit.output).toBe(0);
    const sql = readdirSync(join(dir, "drizzle")).filter((name) => name.endsWith(".sql"));
    expect(sql, kit.output).toHaveLength(1);

    writeFileSync(
      join(dir, "migrated.ts"),
      `import { store } from "./server.ts";
const user = await store.users.create({ name: "ann" }, { auth: "system" });
if (!user.ok) throw new Error(user.error.message);
const auth = { userId: user.value.id, raw: {} };
const made = await store.orders.create({ item: "tea", quantity: 1, buyerId: auth.userId }, { auth });
if (!made.ok) throw new Error(made.error.message);
const paid: boolean = made.value.paid; // the migration's default
if (paid) throw new Error("a new order is paid");
const page = await store.orders.list({ auth });
if (!page.ok || page.value.rows[0]?.id !== made.value.id) throw new Error("the row is not listed");
const again = await store.users.create({ name: "ann" }, { auth: "system" });
if (again.ok || again.error.kind !== "conflict") throw new Error("a repeated name was accepted");
`,
    );
    const { status, output } = bun("migrated.ts");
    expect(status, output).toBe(0);
  }, 60_000);

  it("run: the server file opens its store", () => {
    const { status, output } = bun("server.ts");
    expect(status, output).toBe(0);
  }, 30_000);
});
