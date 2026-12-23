/**
 * Tests for tools/write.ts — OIL v2 atomic write tools.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { registerWriteTools } from "../tools/write.js";
import { registerRetrieveTools } from "../tools/retrieve.js";
import { GraphIndex } from "../graph.js";
import { SessionCache } from "../cache.js";
import { DEFAULT_CONFIG } from "../config.js";
import type { OilConfig } from "../types.js";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MockMcpServer } from "./harness.js";

let tempDir: string;
let vaultRoot: string;
let config: OilConfig;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "oil-tools-write-v2-"));
  vaultRoot = join(tempDir, "vault");
  config = { ...DEFAULT_CONFIG };

  await mkdir(join(vaultRoot, "Customers/Contoso"), { recursive: true });

  await writeFile(
    join(vaultRoot, "Customers/Contoso/Contoso.md"),
    `---
tags: [customer]
---

# Contoso

## Agent Insights

- Initial insight

## Team

- Alice
`,
    "utf-8",
  );
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("write v2 — atomic_append", () => {
  let server: MockMcpServer;

  beforeEach(async () => {
    server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerWriteTools(server as any, vaultRoot, graph, cache, config);
  });

  it("appends when expected_mtime matches", async () => {
    const stats = await readCurrentMtime(vaultRoot, config);

    const result = await server.callToolJson("atomic_append", {
      path: "Customers/Contoso/Contoso.md",
      heading: "Agent Insights",
      content: "- New validated insight",
      expected_mtime: stats,
    });

    expect(result.status).toBe("executed");
    expect(result.ref).toBe("Customers/Contoso/Contoso.md#Agent Insights");
    expect(result.version).toBe(result.mtime_ms);

    const content = await readFile(join(vaultRoot, "Customers/Contoso/Contoso.md"), "utf-8");
    expect(content).toContain("New validated insight");
  });

  it("rejects stale append when mtime mismatches", async () => {
    const stats = await readCurrentMtime(vaultRoot, config);

    await writeFile(
      join(vaultRoot, "Customers/Contoso/Contoso.md"),
      `---\ntags: [customer]\n---\n\n# Contoso\n\n## Agent Insights\n\n- Modified by another writer\n`,
      "utf-8",
    );

    const result = await server.callToolJson("atomic_append", {
      path: "Customers/Contoso/Contoso.md",
      heading: "Agent Insights",
      content: "- Should fail",
      expected_mtime: stats,
    });

    expect(result.error).toContain("Stale write rejected");
    expect(result.error_code).toBe("CONFLICT");
    expect(result.agent_guidance.suggested_tools).toContain("get_note_metadata");
  });

  it("serializes concurrent appends on the same path", async () => {
    await writeFile(
      join(vaultRoot, "Customers/Contoso/Contoso.md"),
      `---
tags: [customer]
---

# Contoso

## Agent Insights

- Initial insight

## Team

- Alice
`,
      "utf-8",
    );
    const stats = await readCurrentMtime(vaultRoot, config);

    const [first, second] = await Promise.all([
      server.callToolJson("atomic_append", {
        path: "Customers/Contoso/Contoso.md",
        heading: "Agent Insights",
        content: "- Concurrent A",
        expected_mtime: stats,
      }),
      server.callToolJson("atomic_append", {
        path: "Customers/Contoso/Contoso.md",
        heading: "Agent Insights",
        content: "- Concurrent B",
        expected_mtime: stats,
      }),
    ]);

    const results = [first, second];
    expect(results.filter((result) => result.status === "executed")).toHaveLength(1);
    expect(results.filter((result) => result.error_code === "CONFLICT")).toHaveLength(1);

    const content = await readFile(join(vaultRoot, "Customers/Contoso/Contoso.md"), "utf-8");
    const appendedCount = Number(content.includes("Concurrent A")) + Number(content.includes("Concurrent B"));
    expect(appendedCount).toBe(1);
  });

  it("serializes concurrent create_note calls on the same path", async () => {
    const [first, second] = await Promise.all([
      server.callToolJson("create_note", {
        path: "Daily/2026-03-21.md",
        content: "# 2026-03-21\n\n- First create\n",
      }),
      server.callToolJson("create_note", {
        path: "Daily/2026-03-21.md",
        content: "# 2026-03-21\n\n- Second create\n",
      }),
    ]);

    const results = [first, second];
    expect(results.filter((result) => result.status === "created")).toHaveLength(1);
    expect(results.filter((result) => result.error_code === "CONFLICT")).toHaveLength(1);

    const content = await readFile(join(vaultRoot, "Daily/2026-03-21.md"), "utf-8");
    const createdCount = Number(content.includes("First create")) + Number(content.includes("Second create"));
    expect(createdCount).toBe(1);
  });
});

describe("write v2 — atomic_replace", () => {
  let server: MockMcpServer;

  beforeEach(async () => {
    server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerWriteTools(server as any, vaultRoot, graph, cache, config);
  });

  it("replaces full content when expected_mtime matches", async () => {
    const stats = await readCurrentMtime(vaultRoot, config);

    const result = await server.callToolJson("atomic_replace", {
      path: "Customers/Contoso/Contoso.md",
      content: "# Replaced\n\nFresh content",
      expected_mtime: stats,
    });

    expect(result.status).toBe("executed");
    expect(result.path).toBe("Customers/Contoso/Contoso.md");
    expect(result.ref).toBeUndefined();
    expect(result.version).toBe(result.mtime_ms);

    const content = await readFile(join(vaultRoot, "Customers/Contoso/Contoso.md"), "utf-8");
    expect(content).toContain("# Replaced");
  });

  it("rejects stale replace when mtime mismatches", async () => {
    const stats = await readCurrentMtime(vaultRoot, config);

    await writeFile(
      join(vaultRoot, "Customers/Contoso/Contoso.md"),
      "# Concurrent update\n",
      "utf-8",
    );

    const result = await server.callToolJson("atomic_replace", {
      path: "Customers/Contoso/Contoso.md",
      content: "# Should not write",
      expected_mtime: stats,
    });

    expect(result.error).toContain("Stale write rejected");
    expect(result.error_code).toBe("CONFLICT");
    expect(result.agent_guidance.suggested_tools).toContain("get_note_metadata");
  });
});

describe("write v2 — atomic_replace_section", () => {
  let server: MockMcpServer;
  const notePath = "Customers/Sectioned.md";

  beforeEach(async () => {
    await writeFile(
      join(vaultRoot, notePath),
      `# Sectioned\n\n## Keep\n\nkeep body\n\n## Target\n\nold body\n\n### Sub\n\nsub body\n\n## Tail\n\ntail body\n`,
      "utf-8",
    );

    server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);
  });

  it("replaces one section and leaves the rest of the note intact", async () => {
    const meta = await server.callToolJson("get_note_metadata", { path: notePath });

    const result = await server.callToolJson("atomic_replace_section", {
      path: notePath,
      heading: "Target",
      content: "new body",
      expected_mtime: meta.mtime_ms,
    });

    expect(result.status).toBe("executed");
    expect(result.ref).toBe(`${notePath}#Target`);
    expect(result.version).toBe(result.mtime_ms);

    const content = await readFile(join(vaultRoot, notePath), "utf-8");
    expect(content).toContain("new body");
    expect(content).not.toContain("old body");
    expect(content).toContain("keep body");
    expect(content).toContain("tail body");
    expect(content).toContain("## Target");
  });

  // Section bounds must match parseSections, or an agent cannot verify its write.
  it("writes where read_note_section will find it", async () => {
    const meta = await server.callToolJson("get_note_metadata", { path: notePath });
    await server.callToolJson("atomic_replace_section", {
      path: notePath,
      heading: "Target",
      content: "new body",
      expected_mtime: meta.mtime_ms,
    });

    const section = await server.callToolJson("read_note_section", {
      path: notePath,
      heading: "Target",
    });
    expect(section.content).toContain("new body");
    expect(section.content).not.toContain("old body");
  });

  it("reports available headings instead of inventing a section", async () => {
    const meta = await server.callToolJson("get_note_metadata", { path: notePath });

    const result = await server.callToolJson("atomic_replace_section", {
      path: notePath,
      heading: "Nonexistent",
      content: "nope",
      expected_mtime: meta.mtime_ms,
    });

    expect(result.error_code).toBe("NOT_FOUND");
    expect(result.available_headings).toContain("Target");
    expect(result.agent_guidance.suggested_tools).toContain("atomic_append");

    const content = await readFile(join(vaultRoot, notePath), "utf-8");
    expect(content).not.toContain("nope");
  });

  it("rejects a stale section write", async () => {
    const meta = await server.callToolJson("get_note_metadata", { path: notePath });
    await writeFile(join(vaultRoot, notePath), "# Concurrent\n\n## Target\n\nother\n", "utf-8");

    const result = await server.callToolJson("atomic_replace_section", {
      path: notePath,
      heading: "Target",
      content: "should not write",
      expected_mtime: meta.mtime_ms,
    });

    expect(result.error_code).toBe("CONFLICT");
    const content = await readFile(join(vaultRoot, notePath), "utf-8");
    expect(content).not.toContain("should not write");
  });
});

describe("section targeting — reads and writes agree", () => {
  let server: MockMcpServer;
  const notePath = "Customers/Targeting.md";
  const onDisk = () => readFile(join(vaultRoot, notePath), "utf-8");

  const setup = async (content: string): Promise<number> => {
    await writeFile(join(vaultRoot, notePath), content, "utf-8");
    server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);
    return (await server.callToolJson("get_note_metadata", { path: notePath })).mtime_ms;
  };

  const repeated = "# Day\n\n## Standup\n\n### Notes\n\nfirst\n\n## Review\n\n### Notes\n\nsecond\n";

  // Reads returned the last duplicate and writes replaced the first, so editing
  // what had just been read destroyed the other section and reported success.
  it.each(["atomic_replace_section", "atomic_append"])(
    "%s refuses a repeated heading, then writes only the chosen one",
    async (tool) => {
      const expected_mtime = await setup(repeated);
      const args = { path: notePath, heading: "Notes", content: "edited", expected_mtime };

      const refused = await server.callToolJson(tool, args);
      expect(refused.error_code).toBe("CONFLICT");
      expect(refused.occurrences).toEqual([
        { occurrence: 1, under: "Standup", preview: "first" },
        { occurrence: 2, under: "Review", preview: "second" },
      ]);
      expect(await onDisk()).toBe(repeated);

      const written = await server.callToolJson(tool, { ...args, occurrence: 2 });
      expect(written.status).toBe("executed");
      const read = (occurrence: number) =>
        server.callToolJson("read_note_section", { path: notePath, heading: "Notes", occurrence });
      expect((await read(1)).content).toBe("first");
      expect((await read(2)).content).toContain("edited");
    },
  );

  it("says so when a section it reads is one of several", async () => {
    await setup(repeated);
    const read = await server.callToolJson("read_note_section", { path: notePath, heading: "Notes" });
    expect(read).toMatchObject({ content: "first", occurrence: 1, occurrence_count: 2 });

    const beyond = await server.callToolJson("read_note_section", {
      path: notePath, heading: "Notes", occurrence: 3,
    });
    expect(beyond).toMatchObject({ error_code: "NOT_FOUND", occurrence_count: 2 });

    const single = await server.callToolJson("read_note_section", { path: notePath, heading: "Review" });
    expect(single).not.toHaveProperty("occurrence_count");
  });

  it("does not take a comment in a code block for a heading", async () => {
    const expected_mtime = await setup(
      "# Fence\n\n## Script\n\n```bash\n# install deps\nnpm ci\n```\n\nafter\n\n## Next\n\nend\n",
    );
    const read = await server.callToolJson("read_note_section", { path: notePath, heading: "Script" });
    expect(read.content).toBe("```bash\n# install deps\nnpm ci\n```\n\nafter");

    await server.callToolJson("atomic_append", {
      path: notePath, heading: "Script", content: "appended", expected_mtime,
    });
    expect(await onDisk()).toContain("npm ci\n```\n\nafter\nappended\n## Next");
  });

  it("keeps later sections reachable after a fence that never closes", async () => {
    await setup("# Stray\n\n## One\n\n```\nunclosed\n\n## Two\n\nstill here\n");
    const read = await server.callToolJson("read_note_section", { path: notePath, heading: "Two" });
    expect(read.content).toBe("still here");
  });

  it("does not write into frontmatter whose comment matches the heading", async () => {
    const expected_mtime = await setup("---\n# Log\ntags: [x]\n---\n\n## Log\n\n- a\n");
    await server.callToolJson("atomic_append", {
      path: notePath, heading: "Log", content: "- b", expected_mtime,
    });
    expect(await onDisk()).toBe("---\n# Log\ntags: [x]\n---\n\n## Log\n\n- a\n- b\n");
  });
});

describe("write/read integration", () => {
  it("uses get_note_metadata mtime_ms for a successful atomic update", async () => {
    const server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);

    const meta = await server.callToolJson("get_note_metadata", {
      path: "Customers/Contoso/Contoso.md",
    });

    const result = await server.callToolJson("atomic_append", {
      path: "Customers/Contoso/Contoso.md",
      heading: "Agent Insights",
      content: "- Update with metadata mtime",
      expected_mtime: meta.mtime_ms,
    });

    expect(result.status).toBe("executed");
  });

  // appendToSection and parseSections must agree on where a section ends.
  // They previously did not: appendToSection stopped at the next same-or-higher
  // heading, so a write to a heading that has sub-headings — or to the H1 title,
  // whose siblings are all deeper — landed outside the section the reader
  // reports, and an agent verifying its own write would not find it.
  it("writes where read_note_section will find it, for a heading with sub-headings", async () => {
    const notePath = "Customers/Nested.md";
    await writeFile(
      join(vaultRoot, notePath),
      `# Nested\n\n## Parent\n\nparent body\n\n### Child\n\nchild body\n\n## Other\n\nother body\n`,
      "utf-8",
    );

    const server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);

    const meta = await server.callToolJson("get_note_metadata", { path: notePath });
    const write = await server.callToolJson("atomic_append", {
      path: notePath,
      heading: "Parent",
      content: "- appended to parent",
      expected_mtime: meta.mtime_ms,
    });
    expect(write.status).toBe("executed");

    const parent = await server.callToolJson("read_note_section", {
      path: notePath,
      heading: "Parent",
    });
    expect(parent.content).toContain("appended to parent");

    const child = await server.callToolJson("read_note_section", {
      path: notePath,
      heading: "Child",
    });
    expect(child.content).not.toContain("appended to parent");
  });

  it("writes under an H1 title where read_note_section will find it", async () => {
    const notePath = "Customers/TitleOnly.md";
    await writeFile(
      join(vaultRoot, notePath),
      `# TitleOnly\n\n## Team\n\n- Alice\n`,
      "utf-8",
    );

    const server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);

    const meta = await server.callToolJson("get_note_metadata", { path: notePath });
    await server.callToolJson("atomic_append", {
      path: notePath,
      heading: "TitleOnly",
      content: "- under the title",
      expected_mtime: meta.mtime_ms,
    });

    const section = await server.callToolJson("read_note_section", {
      path: notePath,
      heading: "TitleOnly",
    });
    expect(section.content).toContain("under the title");
  });

  // Writes no longer drop the search indexes; they must patch in from the
  // graph's change log instead, so a warm index still sees the new text.
  it("makes an append searchable through an already-warm index", async () => {
    const notePath = "Customers/Contoso/Contoso.md";
    const server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerRetrieveTools(server as any, vaultRoot, graph, cache, config);
    registerWriteTools(server as any, vaultRoot, graph, cache, config);

    const search = async (query: string) =>
      (await server.callToolJson("search_vault", { query, limit: 5 })).results.map(
        (r: { path: string }) => r.path,
      );
    expect(await search("quokkaledger")).not.toContain(notePath);

    const meta = await server.callToolJson("get_note_metadata", { path: notePath });
    const write = await server.callToolJson("atomic_append", {
      path: notePath,
      heading: "Agent Insights",
      content: "- quokkaledger milestone signed",
      expected_mtime: meta.mtime_ms,
    });
    expect(write.status).toBe("executed");

    expect(await search("quokkaledger")).toContain(notePath);
  });
});

describe("write v2 — create_note", () => {
  let server: MockMcpServer;

  beforeEach(async () => {
    server = new MockMcpServer();
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    registerWriteTools(server as any, vaultRoot, graph, cache, config);
  });

  it("creates a new note when the file does not exist", async () => {
    const result = await server.callToolJson("create_note", {
      path: "Daily/2026-03-19.md",
      content: "# 2026-03-19\n\n## Morning Triage\n\n- First item\n",
    });

    expect(result.status).toBe("created");
    expect(result.path).toBe("Daily/2026-03-19.md");
    expect(result.ref).toBeUndefined();
    expect(result.mtime_ms).toBeGreaterThan(0);
    expect(result.version).toBe(result.mtime_ms);

    const content = await readFile(join(vaultRoot, "Daily/2026-03-19.md"), "utf-8");
    expect(content).toContain("# 2026-03-19");
    expect(content).toContain("First item");
  });

  it("rejects creation when the file already exists", async () => {
    const result = await server.callToolJson("create_note", {
      path: "Customers/Contoso/Contoso.md",
      content: "# Should not overwrite",
    });

    expect(result.error).toContain("already exists");
    expect(result.error_code).toBe("CONFLICT");
    expect(result.agent_guidance.suggested_tools).toContain("atomic_replace");
  });

  it("rejects path traversal attempts", async () => {
    const result = await server.callToolJson("create_note", {
      path: "../../../etc/passwd",
      content: "nope",
    });

    expect(result.error).toBeDefined();
    expect(result.error_code).toBe("INVALID_INPUT");
    expect(result.agent_guidance.next_step).toContain("vault-relative path");
  });

  it("writes a retrievable audit entry for create_note", async () => {
    const result = await server.callToolJson("create_note", {
      path: "Daily/2026-03-20.md",
      content: "# 2026-03-20\n",
    });

    expect(result.status).toBe("created");

    const date = new Date().toISOString().slice(0, 10);
    const log = await server.callToolJson("get_agent_log", { date });

    expect(log.path).toBe(`_agent-log/${date}.md`);
    expect(log.log).toContain("create_note");
    expect(log.log).toContain("Daily/2026-03-20.md");
  });
});

async function readCurrentMtime(vaultRoot: string, _config: OilConfig): Promise<number> {
  const server = new MockMcpServer();
  const graph = new GraphIndex(vaultRoot);
  await graph.build();
  const cache = new SessionCache();
  registerRetrieveTools(server as any, vaultRoot, graph, cache, DEFAULT_CONFIG);
  const metadata = await server.callToolJson("get_note_metadata", {
    path: "Customers/Contoso/Contoso.md",
  });
  return metadata.mtime_ms;
}
