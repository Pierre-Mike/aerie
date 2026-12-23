// Pack aerie and use the tarball the way another app would.
//
//   node scripts/check-pack.mjs      (needs node, npm, bun and the npm registry)
//
// In an empty temp project it installs the tarball and checks that:
//   1. the optional peers (Drizzle, the D1 dialect, better-sqlite3) are not installed,
//   2. every export that needs none of them imports on Node and on Bun,
//   3. with the peers added, every export imports, and the types resolve,
//   4. every file an export condition names is in the tarball,
//   5. without dist/, as after a Bun git install, Bun runs the sources and the
//      type checker reads them,
//   6. the test kit makes a store on each runtime's own SQLite, and llms.txt ships,
//   7. without dist/ the sources type-check under strict compiler options, in a
//      Node and Bun project and in a Workers project with no Node types.
//   8. `aerie/storage` bundles without the database side or any Node module.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "aerie-pack-"));

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const fail = (message) => {
  throw new Error(message);
};

const exportsList = Object.keys(pkg.exports).map((key) => pkg.name + key.slice(1));
const peers = Object.keys(pkg.peerDependencies);
// Exports that import an optional peer.
const needsPeer = ["aerie/drizzle", "aerie/adapters/cloudflare", "aerie/adapters/node-sqlite"];
// "bun:sqlite" is built into Bun. Node has no such module, so it cannot import
// this adapter. Everything else must import on both runtimes. The Cloudflare
// adapter is not skipped: it only needs kysely-d1 to import, not a Worker.
const bunOnly = ["aerie/adapters/bun-sqlite"];

function project(name) {
  const dir = join(work, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, private: true, type: "module" }));
  return dir;
}

function assertNoPeers(dir, installer) {
  for (const peer of peers) {
    if (existsSync(join(dir, "node_modules", peer))) fail(`${installer} installed the optional peer ${peer}`);
  }
  console.log(`ok   ${installer}: none of ${peers.join(", ")} installed`);
}

// Runs inside the temp project, under Node or Bun.
const importer = `
const specifiers = JSON.parse(process.argv[2]);
const runtime = process.versions.bun ? "bun " : "node";
for (const specifier of specifiers) {
  await import(specifier);
  const file = import.meta.resolve(specifier).split("/node_modules/aerie/")[1];
  const wanted = process.versions.bun ? "src/" : "dist/";
  if (!file?.startsWith(wanted)) throw new Error(specifier + " resolved to " + file + ", not " + wanted);
  console.log("ok   " + runtime + " imports " + specifier + " (" + file + ")");
}
const root = Object.keys(await import("aerie")).sort().join(", ");
if (root !== "TransactionError, buildApp, createStore, defineConfig, defineEntity, defineRoute") {
  throw new Error("unexpected root exports: " + root);
}
`;

// The store on bun:sqlite, with no optional peer installed.
const smoke = `
import { createStore, defineConfig, defineEntity, type DbOf } from "aerie";
import { bunSqlitePlatform } from "aerie/adapters/bun-sqlite";

const notes = defineEntity("notes", {
  fields: { text: "string" },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
});
const cfg = defineConfig({ jwt: { secret: "x", userIdClaim: "sub" }, entities: [notes] });
const { platform, raw } = bunSqlitePlatform<DbOf<typeof cfg>>();
raw.run("CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)");
const store = createStore(cfg, platform);
await store.notes.create({ text: "hi" }, { auth: null });
const res = await store.notes.list({ auth: null });
const text: string | undefined = res.ok ? res.value.rows[0]?.text : undefined;
if (text !== "hi") throw new Error("store smoke test failed");
console.log("ok   bun  creates and lists a row from the installed package");
`;

// The test kit, on bun:sqlite with no optional peer, and on Node with
// better-sqlite3. The row type check holds with or without dist/.
const kit = `
import { defineConfig, defineEntity } from "aerie";
import { seed, testStore } from "aerie/testing";

const notes = defineEntity("notes", {
  fields: { text: "string" },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
});
const { store } = await testStore(defineConfig({ jwt: { secret: "x" }, entities: [notes] }));
const made = await seed(store, { notes: [{ text: "hi" }] });
const text: string | undefined = made.notes[0]?.text;
const res = await store.notes.list({ auth: null });
if (!res.ok || res.value.rows[0]?.text !== text) throw new Error("test kit smoke test failed");
console.log("ok   testStore creates tables and seeds a row");
`;

// Every file named by a condition of an export must be in the installed
// package. Importing only follows the condition the runtime picks, so a wrong
// "default" or "workerd" path would pass the import checks.
function assertTargets(dir) {
  const installed = join(dir, "node_modules", pkg.name);
  const missing = [];
  for (const [key, conditions] of Object.entries(pkg.exports)) {
    for (const [condition, target] of Object.entries(conditions)) {
      for (const file of [target].flat()) {
        if (!existsSync(join(installed, file))) missing.push(`${key} ${condition}: ${file}`);
      }
    }
  }
  if (missing.length) fail(`exports name files that are not in the tarball:\n  ${missing.join("\n  ")}`);
  console.log("ok   every export condition names a file in the tarball");
}

async function assertStorageAlone(dir) {
  const result = await build({
    stdin: { contents: 'export * from "aerie/storage";', resolveDir: dir },
    bundle: true,
    format: "esm",
    platform: "neutral", // a node: import would fail to resolve
    minify: true,
    metafile: true,
    write: false,
    absWorkingDir: dir,
  });
  const other = Object.keys(result.metafile.inputs).filter(
    (file) => file !== "<stdin>" && !file.includes("node_modules/aerie/dist/storage/"),
  );
  if (other.length) fail(`aerie/storage pulls in ${other.join(", ")}`);
  console.log(`ok   aerie/storage bundles alone (${result.outputFiles[0].contents.byteLength} bytes minified)`);
}

// A Bun git install has no dist/: Bun does not run `prepare`. Remove dist/ to
// get the same package, then run and type-check the smoke script with the
// compiler options `bun init` writes.
function checkWithoutDist(dir) {
  rmSync(join(dir, "node_modules", pkg.name, "dist"), { recursive: true });
  writeFileSync(join(dir, "smoke.ts"), smoke);
  run("bun", ["smoke.ts"], dir);
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        lib: ["ESNext"],
        target: "ESNext",
        module: "Preserve",
        moduleDetection: "force",
        types: ["bun-types"],
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        noFallthroughCasesInSwitch: true,
        noUncheckedIndexedAccess: true,
        noImplicitOverride: true,
      },
      files: ["smoke.ts", "kit.ts"],
    }),
  );
  writeFileSync(join(dir, "kit.ts"), kit);
  run("bun", ["kit.ts"], dir);
  run("bun", ["x", "tsc", "-p", "tsconfig.json"], dir);
  console.log("ok   without dist/: bun runs the sources and the types resolve to them");
}

function importAll(dir, specifiers) {
  writeFileSync(join(dir, "import.mjs"), importer);
  run("node", ["import.mjs", JSON.stringify(specifiers.filter((s) => !bunOnly.includes(s)))], dir);
  for (const skipped of bunOnly) console.log(`skip node ${skipped}: no bun:sqlite module on Node`);
  run("bun", ["import.mjs", JSON.stringify(specifiers)], dir);
}

// Without dist/ a consumer's compiler options apply to our sources, and
// skipLibCheck does not cover them. These are the strictest ones we support.
const strictOptions = {
  module: "ESNext",
  moduleResolution: "Bundler",
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  verbatimModuleSyntax: true,
};

// Exports a Worker has no use for: they need Node or Bun.
const notOnWorkers = ["aerie/adapters/bun-sqlite", "aerie/adapters/node-sqlite", "aerie/adapters/fs-storage", "aerie/storage/fs"];

function strictCheck(dir, specifiers, options, label) {
  rmSync(join(dir, "node_modules", pkg.name, "dist"), { recursive: true, force: true });
  const imports = specifiers.map((s, i) => `import * as m${i} from "${s}";`).join("\n");
  writeFileSync(join(dir, "strict.ts"), `${imports}\nexport const all = [${specifiers.map((_, i) => `m${i}`)}];\n`);
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { ...strictOptions, ...options }, files: ["strict.ts"] }),
  );
  run("npx", ["tsc", "-p", "tsconfig.json"], dir);
  console.log(`ok   without dist/: strict type check, ${label}`);
}

// Type-check a file that imports every export, as a consumer with either resolver would.
function typeCheck(dir) {
  const imports = exportsList.map((s, i) => `import * as m${i} from "${s}";`).join("\n");
  const uses = exportsList.map((_, i) => `m${i}`).join(", ");
  writeFileSync(
    join(dir, "consumer.ts"),
    `${imports}
import { createStore, type Cfg, type Platform, type Result, type Store } from "aerie";

type NotAny<T> = 0 extends 1 & T ? never : true;
export const typed: [NotAny<typeof createStore>, NotAny<Cfg>, NotAny<Platform>, NotAny<Result<1>>, NotAny<Store<{}>>] =
  [true, true, true, true, true];
export const all = [${uses}];
`,
  );
  for (const [module, moduleResolution] of [["ESNext", "Bundler"], ["NodeNext", "NodeNext"]]) {
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module,
          moduleResolution,
          target: "ES2022",
          lib: ["ES2022"],
          types: ["@cloudflare/workers-types", "bun-types/sqlite"].slice(0, moduleResolution === "Bundler" ? 2 : 1),
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        files: ["consumer.ts"],
      }),
    );
    run("npx", ["tsc", "-p", "tsconfig.json"], dir);
    console.log(`ok   types resolve with moduleResolution ${moduleResolution}`);
  }
}

try {
  // `npm pack` runs the `prepare` script, which builds dist/.
  run("npm", ["pack", "--pack-destination", work], root);
  const tarball = join(work, `${pkg.name}-${pkg.version}.tgz`);

  const packed = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n");
  const stray = packed.filter((f) => /^package\/(samples|tests)\//.test(f) || /\/config\.(ts|js)$/.test(f));
  if (stray.length) fail(`tarball holds app files: ${stray.join(", ")}`);
  console.log("ok   tarball holds no sample, test or config files");

  const install = ["install", "--no-audit", "--no-fund"];

  const withBun = project("bun-consumer");
  run("bun", ["add", tarball], withBun);
  assertNoPeers(withBun, "bun add");
  assertTargets(withBun);
  if (!existsSync(join(withBun, "node_modules", pkg.name, "llms.txt"))) fail("llms.txt is not in the tarball");
  console.log("ok   the tarball holds llms.txt");

  const consumer = project("consumer");
  run("npm", [...install, tarball], consumer);
  assertNoPeers(consumer, "npm install");

  console.log("\n# without the optional peers");
  importAll(consumer, exportsList.filter((s) => !needsPeer.includes(s)));
  await assertStorageAlone(consumer);
  writeFileSync(join(consumer, "smoke.ts"), smoke);
  run("bun", ["smoke.ts"], consumer);
  writeFileSync(join(consumer, "kit.ts"), kit);
  run("bun", ["kit.ts"], consumer);

  console.log("\n# with the optional peers");
  const dev = (name) => `${name}@${pkg.devDependencies[name]}`;
  run(
    "npm",
    [
      ...install,
      ...peers.map((name) => `${name}@${pkg.peerDependencies[name]}`),
      ...["typescript", "@types/better-sqlite3", "@cloudflare/workers-types", "bun-types"].map(dev),
    ],
    consumer,
  );
  importAll(consumer, exportsList);
  // Node runs the plain JavaScript of the kit: the same file without its type.
  writeFileSync(join(consumer, "kit.mjs"), kit.replace(": string | undefined", ""));
  run("node", ["kit.mjs"], consumer);
  typeCheck(consumer);

  console.log("\n# without dist/, as after a Bun git install");
  run("bun", ["add", "-d", dev("typescript"), dev("bun-types")], withBun);
  checkWithoutDist(withBun);

  console.log("\n# strict consumers of the sources");
  strictCheck(
    consumer,
    exportsList,
    { target: "ESNext", lib: ["ESNext"], types: ["bun-types", "@cloudflare/workers-types"] },
    "every export, Node and Bun types",
  );
  // As `bun init` writes it: Bun's types only.
  strictCheck(
    consumer,
    exportsList.filter((s) => s !== "aerie/adapters/cloudflare" && s !== "aerie/storage/r2"),
    { target: "ESNext", lib: ["ESNext"], types: ["bun-types"] },
    "Bun types only, without the Cloudflare adapter and R2",
  );
  // As `create-cloudflare` once wrote it: an older `lib`, and no Node types.
  const worker = project("worker-consumer");
  // aerie first, so its kysely is the one the D1 dialect finds.
  run("npm", [...install, tarball], worker);
  run(
    "npm",
    [
      ...install,
      `kysely-d1@${pkg.peerDependencies["kysely-d1"]}`,
      `drizzle-orm@${pkg.peerDependencies["drizzle-orm"]}`,
      dev("typescript"),
      dev("@cloudflare/workers-types"),
    ],
    worker,
  );
  if (existsSync(join(worker, "node_modules", "@types", "node"))) fail("the Workers project has Node types");
  strictCheck(
    worker,
    exportsList.filter((s) => !notOnWorkers.includes(s)),
    { target: "ES2021", lib: ["ES2021"], types: ["@cloudflare/workers-types"] },
    "Workers exports, lib ES2021, no Node types",
  );

  console.log("\npack check passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
