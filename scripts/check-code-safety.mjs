/**
 * Code-safety inventory of what is actually shipped.
 *
 * The published server is one bundled file, so a dependency's `eval` is this
 * server's `eval`. Source scanners skip node_modules and never see it: that is
 * how a frontmatter parser able to run JavaScript from a note went unnoticed.
 * This reads the bundle itself, attributes every place that can execute code to
 * the module it came from, and fails on any that is not listed below.
 *
 * Usage: node scripts/check-code-safety.mjs   (after `npm run build`)
 */

import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Reviewed uses, with the number expected and why each is safe. Adding a line
 * is a security decision: say what stops vault content from reaching it.
 */
const REVIEWED = {
  "node_modules/gray-matter/lib/engines.js": {
    eval: 1,
    why: "src/matter.ts replaces this engine before any note is parsed; test:security proves it",
  },
  "node_modules/js-yaml/lib/js-yaml/type/js/function.js": {
    "new Function": 2,
    why: "only in js-yaml's unsafe schema; gray-matter calls safeLoad; test:security proves it",
  },
  "node_modules/ajv/dist/compile/index.js": {
    "new Function": 1,
    why: "compiles JSON schemas supplied by the SDK and this server, never by a note",
  },
  "src/shared/launcher.ts": {
    child_process: 1,
    why: "starts the shared server: this same file, with this process's own arguments and no shell",
  },
  "src/shared/stub.ts": {
    child_process: 1,
    why: "starts the launcher: this same file, with this process's own arguments and no shell",
  },
};

const DANGEROUS = {
  eval: /\beval\s*\(/g,
  "new Function": /\bnew\s+Function\s*\(/g,
  "Function()": /(?<!new\s+|[.\w$])Function\s*\(/g,
  child_process: /["'](?:node:)?child_process["']/g,
  vm: /["'](?:node:)?vm["']/g,
};

const problems = [];

// ── What the bundle can execute ───────────────────────────────────────────
const bundle = await readFile(join(root, "bundle", "cli.js"), "utf-8").catch(() => {
  console.error("bundle/cli.js not found — run `npm run build` first.");
  process.exit(1);
});

const found = new Map();
let module = "(bundle preamble)";
for (const line of bundle.split("\n")) {
  // esbuild marks where each source module starts.
  const marker = /^\/\/ ((?:\.\.\/)*(?:node_modules|src)\/\S+)$/.exec(line);
  if (marker) {
    module = marker[1].replace(/^(?:\.\.\/)+/, "");
    continue;
  }
  for (const [kind, pattern] of Object.entries(DANGEROUS)) {
    const count = [...line.matchAll(pattern)].length;
    if (count === 0) continue;
    const kinds = found.get(module) ?? {};
    kinds[kind] = (kinds[kind] ?? 0) + count;
    found.set(module, kinds);
  }
}
if (!bundle.includes("\n// src/")) {
  problems.push("The bundle has no module markers, so nothing in it can be attributed.");
}

for (const [path, kinds] of found) {
  for (const [kind, count] of Object.entries(kinds)) {
    const expected = REVIEWED[path]?.[kind] ?? 0;
    if (count !== expected) {
      problems.push(`${path}: ${count} use(s) of ${kind}, ${expected} reviewed.`);
    }
  }
}
for (const [path, { why, ...kinds }] of Object.entries(REVIEWED)) {
  for (const kind of Object.keys(kinds)) {
    if (!found.get(path)?.[kind]) {
      problems.push(`${path}: reviewed use of ${kind} is gone. Remove it from the list (${why}).`);
    }
  }
}

// ── One door for untrusted frontmatter ────────────────────────────────────
for (const entry of await readdir(join(root, "src"), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
  const path = join(entry.parentPath ?? entry.path, entry.name);
  const relative = path.slice(root.length + 1).replace(/\\/g, "/");
  if (relative === "src/matter.ts" || relative.startsWith("src/__tests__/")) continue;
  if (/["'](?:gray-matter|js-yaml)["']/.test(await readFile(path, "utf-8"))) {
    problems.push(`${relative}: parse frontmatter through src/matter.ts, not the library directly.`);
  }
}

// ── Dependencies come from the public registry ────────────────────────────
// A lockfile written behind a company proxy points everyone else at a host they
// cannot reach, and at a source nobody reviewed.
const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf-8"));
for (const [name, { resolved, integrity }] of Object.entries(lock.packages)) {
  if (!name) continue;
  if (!resolved?.startsWith("https://registry.npmjs.org/")) {
    problems.push(`package-lock.json: ${name} resolves to ${resolved ?? "nothing"}.`);
  } else if (!integrity) {
    problems.push(`package-lock.json: ${name} has no integrity hash.`);
  }
}

if (problems.length > 0) {
  console.error("Code-safety check failed:\n");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nReviewed uses are listed at the top of scripts/check-code-safety.mjs.");
  process.exit(1);
}
console.log(`Code-safety check passed: ${found.size} module(s) can execute code, all reviewed.`);
for (const path of found.keys()) console.log(`  ${path} — ${REVIEWED[path].why}`);
