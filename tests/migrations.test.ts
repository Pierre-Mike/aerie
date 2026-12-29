// The `migrations` option of the SQLite adapters: the files `drizzle-kit
// generate` wrote are run when the file is opened. Also run on bun:sqlite by
// tests/bun/store.spec.ts.

import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeSqlitePlatform } from "../src/adapters/node-sqlite.ts";

const dir = mkdtempSync(join(tmpdir(), "aerie-migrations-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FILES = [
  ["0000_first", "CREATE TABLE `notes` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`title` text NOT NULL\n);\n"],
  [
    "0001_second",
    "ALTER TABLE `notes` ADD `done` integer DEFAULT false NOT NULL;\n--> statement-breakpoint\n" +
      "CREATE TABLE `tags` (\n\t`id` text PRIMARY KEY NOT NULL\n);\n",
  ],
] as const;

let made = 0;
/** A folder as `drizzle-kit generate` lays it out, holding the first `count` files. */
function folder(count: number, into = join(dir, `drizzle-${made++}`)): string {
  mkdirSync(join(into, "meta"), { recursive: true });
  const entries = FILES.slice(0, count).map(([tag, sql], idx) => {
    writeFileSync(join(into, `${tag}.sql`), sql);
    return { idx, version: "6", when: 1_777_000_000_000 + idx, tag, breakpoints: true };
  });
  writeFileSync(join(into, "meta/_journal.json"), JSON.stringify({ version: "7", dialect: "sqlite", entries }));
  return into;
}

type Raw = ReturnType<typeof nodeSqlitePlatform>["raw"];
const tables = (raw: Raw) =>
  (raw.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string }[])
    .map((row) => row.name);
const applied = (raw: Raw) => (raw.prepare("select count(*) as n from __drizzle_migrations").get() as { n: number }).n;

describe("the migrations option", () => {
  it("without it, nothing is made", () => {
    const { raw } = nodeSqlitePlatform(join(dir, "plain.db"));
    expect(tables(raw)).toEqual([]);
    raw.close();
  });

  it("runs the files of the folder before returning", async () => {
    const { platform, raw } = nodeSqlitePlatform<{ notes: { id: string; title: string; done: number } }>(
      ":memory:",
      undefined,
      { migrations: folder(2) },
    );
    expect(tables(raw)).toEqual(["__drizzle_migrations", "notes", "tags"]);
    expect(applied(raw)).toBe(2);
    await platform.db.insertInto("notes").values({ id: "n1", title: "a", done: 0 }).execute();
    expect(await platform.db.selectFrom("notes").selectAll().execute()).toEqual([{ id: "n1", title: "a", done: 0 }]);
  });

  it("on a second open runs only the new files, and keeps the rows", () => {
    const file = join(dir, "grows.db");
    const migrations = folder(1);
    const first = nodeSqlitePlatform(file, undefined, { migrations });
    expect(tables(first.raw)).toEqual(["__drizzle_migrations", "notes"]);
    first.raw.prepare("INSERT INTO notes (id, title) VALUES (?, ?)").run("n1", "kept");
    first.raw.close();

    // Nothing new: the first file is not run again, which would fail on `notes`.
    const same = nodeSqlitePlatform(file, undefined, { migrations });
    expect(applied(same.raw)).toBe(1);
    same.raw.close();

    const second = nodeSqlitePlatform(file, undefined, { migrations: folder(2, migrations) });
    expect(tables(second.raw)).toEqual(["__drizzle_migrations", "notes", "tags"]);
    expect(applied(second.raw)).toBe(2);
    expect(second.raw.prepare("select id, title, done from notes").all()).toEqual([{ id: "n1", title: "kept", done: 0 }]);
    second.raw.close();
  });

  it("refuses a database with tables that no migration made, and changes nothing", () => {
    const file = join(dir, "unmanaged.db");
    const before = nodeSqlitePlatform(file);
    before.raw.exec("CREATE TABLE notes (id TEXT PRIMARY KEY); INSERT INTO notes (id) VALUES ('n1')");
    before.raw.close();

    const migrations = folder(2);
    let message = "";
    try {
      nodeSqlitePlatform(file, undefined, { migrations });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      `migrations: '${file}' already has tables (notes) that no migration made: it has no __drizzle_migrations ` +
        `table. Nothing in '${migrations}' was run. Open a new file, or leave out the migrations option and ` +
        `change this one yourself.`,
    );

    const after = nodeSqlitePlatform(file);
    expect(tables(after.raw)).toEqual(["notes"]);
    expect(after.raw.prepare("select id from notes").all()).toEqual([{ id: "n1" }]);
    after.raw.close();
  });

  it("throws Drizzle's own error for a folder that is not one drizzle-kit wrote", () => {
    expect(() => nodeSqlitePlatform(":memory:", undefined, { migrations: join(dir, "nowhere") })).toThrow(
      "meta/_journal.json",
    );
  });
});
