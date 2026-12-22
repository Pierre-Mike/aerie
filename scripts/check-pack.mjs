// Pack aerie and use the tarball the way another app would.
//
//   node scripts/check-pack.mjs      (needs node, npm, bun and the npm registry)
//
// In an empty temp project it installs the tarball and checks that:
//   1. the optional peers (Drizzle, the D1 dialect, better-sqlite3) are not installed,
//   2. every export that needs none of them imports on Node and on Bun,
//   3. with the peers added, every export imports, and the types resolve.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
if (root !== "buildApp, createStore, defineConfig, defineEntity, defineRoute") {
  throw new Error("unexpected root exports: " + root);
}
`;

// The store on bun:sqlite, with no optional peer installed.
const smoke = `
import { createStore, defineConfig, defineEntity } from "aerie";
import { bunSqlitePlatform } from "aerie/adapters/bun-sqlite";

const notes = defineEntity("notes", {
  fields: { text: "string" },
  policies: { create: "public", read: "public", update: "public", delete: "public" },
});
const { platform, raw } = bunSqlitePlatform();
raw.run("CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)");
const store = createStore(defineConfig({ jwt: { secret: "x", userIdClaim: "sub" }, entities: [notes] }), platform);
await store.notes.create({ text: "hi" }, { auth: null });
const res = await store.notes.list({ auth: null });
if (!res.ok || res.value.rows[0]?.text !== "hi") throw new Error("store smoke test failed");
console.log("ok   bun  creates and lists a row from the installed package");
`;

function importAll(dir, specifiers) {
  writeFileSync(join(dir, "import.mjs"), importer);
  run("node", ["import.mjs", JSON.stringify(specifiers.filter((s) => !bunOnly.includes(s)))], dir);
  for (const skipped of bunOnly) console.log(`skip node ${skipped}: no bun:sqlite module on Node`);
  run("bun", ["import.mjs", JSON.stringify(specifiers)], dir);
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

  const consumer = project("consumer");
  run("npm", [...install, tarball], consumer);
  assertNoPeers(consumer, "npm install");

  console.log("\n# without the optional peers");
  importAll(consumer, exportsList.filter((s) => !needsPeer.includes(s)));
  writeFileSync(join(consumer, "smoke.mjs"), smoke);
  run("bun", ["smoke.mjs"], consumer);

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
  typeCheck(consumer);

  console.log("\npack check passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
