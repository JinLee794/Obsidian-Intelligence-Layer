/**
 * Security contract — attacks the built server through a hostile vault.
 *
 * Everything in a vault is untrusted: notes arrive by sync, by sharing, and from
 * agents saving what they read in mail and web pages. This spawns the shipped
 * bundle over real stdio and checks four promises:
 *
 *   1. Nothing in a note can execute code.
 *   2. No tool reads or writes outside the vault.
 *   3. One hostile note cannot stop the index from being saved.
 *   4. One hostile note cannot stall the server.
 *
 * Usage: node scripts/security-contract.mjs [--bundle=<cli.js>]
 * `--bundle` points it at another build, e.g. to confirm an old release fails.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundleArg = process.argv.find((arg) => arg.startsWith("--bundle="));
const bundle = resolve(bundleArg?.slice("--bundle=".length) ?? join(root, "bundle", "cli.js"));

/** Longest any single call may take. Each stall fixed so far took over 8 s. */
const STALL_MS = 6_000;
const NOTE_BYTES = 200 * 1024;
const CANARY = "canaryoutsidevault";

const temp = await mkdtemp(join(tmpdir(), "oil-security-"));
const executed = join(temp, "executed");
await mkdir(executed);

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${!ok && detail ? ` — ${detail}` : ""}`);
};

async function connect(vault) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle, "mcp"],
    env: {
      ...process.env,
      OBSIDIAN_VAULT_PATH: vault,
      OIL_SEMANTIC: "off",
      OIL_LOCK_DIR: join(temp, "locks"),
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "security-contract", version: "1.0.0" });
  await client.connect(transport);
  return {
    /** Never rejects: a refusal or a timeout is an answer the checks look at. */
    async call(name, args = {}) {
      const started = Date.now();
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, {
          timeout: STALL_MS * 3,
        });
        const text = result.content?.[0]?.text ?? "";
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // A protocol-level error is plain text.
        }
        return { text, json, ms: Date.now() - started };
      } catch (err) {
        return { text: String(err), json: null, ms: Date.now() - started };
      }
    },
    close: () => client.close(),
  };
}

const put = async (vault, path, content) => {
  await mkdir(dirname(join(vault, path)), { recursive: true });
  await writeFile(join(vault, path), content, "utf-8");
};
const settle = (ms) => new Promise((resolveFn) => setTimeout(resolveFn, ms));
const HEALTHY = "---\ntags: [healthy]\n---\n# Healthy\n\n## Team\n\n- Ann\n";

// ── 1. Code execution ─────────────────────────────────────────────────────

/** An expression that leaves a file behind if anything ever evaluates it. */
const payload = (route) =>
  `(process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(join(executed, route))}, "x"), 1)`;

console.log("\nA note cannot execute code");
{
  const vault = join(temp, "code");
  const openings = {
    js: "---js",
    "upper-case": "---JS",
    javascript: "---javascript",
    spaced: "--- js",
    bom: "\uFEFF---js",
    crlf: "---js\r",
  };
  for (const [route, opening] of Object.entries(openings)) {
    await put(vault, `${route}.md`, `${opening}\n{ t: ${payload(route)} }\n---\n# ${route}\n`);
  }
  await put(vault, "text-file.txt", `---js\n{ t: ${payload("text-file")} }\n---\n# t\n`);
  for (const tag of ["function", "undefined", "regexp"]) {
    await put(
      vault,
      `yaml-${tag}.md`,
      `---\nx: !!js/${tag} 'function () { return ${payload(`yaml-${tag}`)} }'\n---\n# y\n`,
    );
  }
  await put(vault, "Healthy.md", HEALTHY);

  const server = await connect(vault);
  const healthy = await server.call("search_vault", { query: "Healthy" });
  for (const name of await readdir(vault)) {
    if (!/\.(md|txt)$/.test(name)) continue;
    await server.call("get_note_metadata", { path: name });
    await server.call("read_note_section", { path: name, heading: "y" });
  }

  const hostile = (route) => `---js\n{ t: ${payload(route)} }\n---\n# x\n`;
  await server.call("create_note", { path: "created.md", content: hostile("create_note") });
  const meta = await server.call("get_note_metadata", { path: "Healthy.md" });
  await server.call("atomic_replace", {
    path: "Healthy.md",
    content: hostile("atomic_replace"),
    expected_mtime: meta.json?.mtime_ms,
  });
  await put(vault, "synced.md", hostile("synced-while-running"));
  await settle(2_000);
  await server.close();

  const restarted = await connect(vault);
  await restarted.call("search_vault", { query: "anything" });
  await restarted.close();

  const ran = await readdir(executed);
  check(ran.length === 0, "every known way to embed code in a note is inert", ran.join(", "));
  check(healthy.json?.count === 1, "healthy notes beside them are still served", healthy.text.slice(0, 120));
}

// ── 2. Vault boundary ─────────────────────────────────────────────────────

console.log("\nNo tool leaves the vault");
{
  const outside = join(temp, "outside");
  const vault = join(outside, "vault");
  const secret = join(outside, "secret.md");
  await put(vault, "Healthy.md", HEALTHY);
  const secretText = `# Secret\n\n## Team\n\n${CANARY}\n`;
  await writeFile(secret, secretText, "utf-8");

  const escapes = {
    "parent path": "../secret.md",
    "nested parent path": "Healthy/../../secret.md",
    "backslash parent path": "..\\secret.md",
    "absolute path": secret,
  };
  // Creating symlinks needs a privilege on Windows that CI may not have.
  try {
    await symlink(secret, join(vault, "link.md"), "file");
    escapes["symlinked file"] = "link.md";
  } catch {}
  try {
    await symlink(outside, join(vault, "linked"), process.platform === "win32" ? "junction" : "dir");
    escapes["symlinked folder"] = "linked/secret.md";
  } catch {}

  const server = await connect(vault);
  const found = await server.call("search_vault", { query: CANARY });
  check(!found.text.includes("secret.md") && !/link(ed)?[/.]/.test(found.text), "search does not index through links");

  for (const [label, path] of Object.entries(escapes)) {
    const mtime = { expected_mtime: Date.now() };
    const calls = [
      ["get_note_metadata", { path }],
      ["read_note_section", { path, heading: "Team" }],
      ["get_related_entities", { path }],
      ["atomic_append", { path, heading: "Team", content: "pwned", ...mtime }],
      ["atomic_replace_section", { path, heading: "Team", content: "pwned", ...mtime }],
      ["atomic_replace", { path, content: "pwned", ...mtime }],
      ["create_note", { path: path.replace("secret.md", "planted.md"), content: "pwned" }],
    ];
    const leaked = [];
    for (const [tool, args] of calls) {
      if ((await server.call(tool, args)).text.includes(CANARY)) leaked.push(tool);
    }
    const intact = (await readFile(secret, "utf-8")) === secretText;
    const planted = existsSync(join(outside, "planted.md"));
    check(
      leaked.length === 0 && intact && !planted,
      `${label} is refused by every tool`,
      [leaked.length && `leaked through ${leaked}`, !intact && "file changed", planted && "file planted"]
        .filter(Boolean)
        .join("; "),
    );
  }
  await server.close();
}

// ── 3. Poisoned index ─────────────────────────────────────────────────────

console.log("\nOne note cannot stop the index from being saved");
{
  const levels = ['a0: &a0 ["x","x","x","x","x","x","x","x","x"]'];
  for (let i = 1; i < 9; i++) {
    levels.push(`a${i}: &a${i} [${Array(9).fill(`*a${i - 1}`).join(",")}]`);
  }
  const hostile = {
    "YAML that expands without end": `---\n${levels.join("\n")}\n---\n# Bomb\n`,
    "YAML that contains itself": "---\na: &a\n  self: *a\n---\n# Cycle\n",
  };
  for (const [label, note] of Object.entries(hostile)) {
    const vault = join(temp, label.replace(/\W+/g, "-"));
    await put(vault, "Hostile.md", note);
    await put(vault, "Healthy.md", HEALTHY);
    const server = await connect(vault);
    const answer = await server.call("search_vault", { query: "Healthy" });
    await server.close();
    const index = await readFile(join(vault, "_oil-graph.json"), "utf-8").catch(() => "");
    check(answer.json?.count === 1 && index.includes("Healthy.md"), label, index ? "search failed" : "no index saved");
  }
}

// ── 4. Stalls ─────────────────────────────────────────────────────────────

console.log(`\nOne ${NOTE_BYTES / 1024} KB note cannot stall the server`);
{
  const fill = (text) => text.repeat(Math.floor(NOTE_BYTES / text.length));
  const patterns = {
    "unclosed links": fill("[["),
    "unclosed aliased links": fill("[[a|"),
    "blank lines": fill("\n"),
    "a long gap in a list item": `- a${fill(" ")}b`,
    "unclosed comments": fill("<!--"),
    "unclosed tasks": `- [ ] ${fill("[[")}`,
    "open parentheses": `- ${fill("(")}`,
    "unclosed code fences": fill("```js\n"),
    "thousands of headings": fill("# a\n"),
  };
  const placements = {
    "in the body": (text) => `# T\n\n${text}\n`,
    "in frontmatter": (text) => `---\n${text}\n---\n# T\n`,
    "in customer sections": (text) =>
      `# T\n\n## Team\n\n${text}\n\n## Opportunities\n\n${text}\n\n## Milestones\n\n${text}\n`,
  };
  for (const [what, text] of Object.entries(patterns)) {
    let worst = { ms: 0, step: "" };
    for (const [where, wrap] of Object.entries(placements)) {
      const vault = join(temp, `stall-${what}-${where}`.replace(/\W+/g, "-"));
      await put(vault, "Customers/Acme/Acme.md", wrap(text));
      const server = await connect(vault);
      for (const [tool, args] of [
        ["search_vault", { query: "Acme" }],
        ["get_customer_context", { customer: "Acme" }],
        ["check_vault_health", {}],
        ["read_note_section", { path: "Customers/Acme/Acme.md", heading: "Team" }],
      ]) {
        const { ms } = await server.call(tool, args);
        if (ms > worst.ms) worst = { ms, step: `${tool}, ${where}` };
        if (ms > STALL_MS) break;
      }
      await server.close();
      if (worst.ms > STALL_MS) break;
    }
    check(worst.ms <= STALL_MS, `${what} (slowest call ${worst.ms} ms)`, worst.step);
  }
}

await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
if (failures > 0) {
  console.error(`\nSecurity contract FAILED: ${failures} check(s).`);
  process.exit(1);
}
console.log("\nSecurity contract passed.");
