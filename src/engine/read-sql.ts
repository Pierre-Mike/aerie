// Whether SQL text is one statement that only reads: a SELECT, or a WITH that
// ends in one. It reads words, not grammar, and when in doubt says no.
//
// Example:
//   isOneRead("select 1");                   // true
//   isOneRead("select 1; delete from logs"); // false

/** Quoted text, comments, words, spaces, and any other character, as SQLite splits them. */
const TOKEN =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\s+|[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|./g;
const SKIPPED = /^(\s|--|\/\*)/;
/** What can follow the tables of a WITH. */
const MAIN = new Set(["select", "insert", "update", "delete", "replace", "values"]);
const WRITES = new Set(["insert", "update", "delete"]);

export function isOneRead(text: string): boolean {
  const tokens = (text.match(TOKEN) ?? []).filter((t) => !SKIPPED.test(t)).map((t) => t.toLowerCase());
  // Semicolons may only end the text.
  while (tokens[tokens.length - 1] === ";") tokens.pop();
  if (tokens.includes(";")) return false;
  // A write inside brackets, where a table of a WITH is defined. `replace(` is a function.
  if (tokens.some((t, i) => t === "(" && (WRITES.has(tokens[i + 1]!) || (tokens[i + 1] === "replace" && tokens[i + 2] === "into")))) {
    return false;
  }
  if (tokens[0] === "select") return true;
  if (tokens[0] !== "with") return false;
  let depth = 0;
  for (const token of tokens) {
    if (token === "(") depth++;
    else if (token === ")") depth--;
    else if (depth === 0 && MAIN.has(token)) return token === "select";
  }
  return false;
}
