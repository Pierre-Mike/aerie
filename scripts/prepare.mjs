// Runs on `npm install` in a checkout and on a git install: builds dist/.
//
// A package manager that runs this script without installing the dev
// dependencies (Bun, when aerie is in `trustedDependencies`) cannot build.
// The script then skips the build instead of failing the install: Bun and
// Wrangler use the TypeScript sources in src/ and need no dist/.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const needed = ["typescript", "@cloudflare/workers-types", "bun-types", "kysely"];
const missing = needed.filter((name) => !existsSync(`${root}node_modules/${name}`));

if (missing.length) {
  console.log(`aerie: dist/ not built (${missing.join(", ")} not installed here); the sources in src/ are used.`);
} else {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
}
