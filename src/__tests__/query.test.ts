/**
 * Tests for query.ts — frontmatter predicate query engine.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { queryNotes } from "../query.js";
import { GraphIndex } from "../graph.js";
import { DEFAULT_CONFIG } from "../config.js";
import type { OilConfig } from "../types.js";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempDir: string;
let vaultRoot: string;
let graph: GraphIndex;
let config: OilConfig;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "oil-query-"));
  vaultRoot = join(tempDir, "vault");
  config = { ...DEFAULT_CONFIG };

  await mkdir(join(vaultRoot, "Customers"), { recursive: true });
  await mkdir(join(vaultRoot, "Meetings"), { recursive: true });
  await mkdir(join(vaultRoot, "People"), { recursive: true });

  await writeFile(
    join(vaultRoot, "Customers/Contoso.md"),
    `---
tags: [customer, active]
tpid: "12345"
status: engaged
---

# Contoso
`,
    "utf-8",
  );

  await writeFile(
    join(vaultRoot, "Customers/Fabrikam.md"),
    `---
tags: [customer]
status: prospecting
---

# Fabrikam
`,
    "utf-8",
  );

  await writeFile(
    join(vaultRoot, "Meetings/2026-03-01 - Sync.md"),
    `---
tags: [meeting]
customer: Contoso
date: "2026-03-01"
status: completed
---

# Sync
`,
    "utf-8",
  );

  await writeFile(
    join(vaultRoot, "Meetings/2026-02-15 - Kickoff.md"),
    `---
tags: [meeting]
customer: Fabrikam
date: "2026-02-15"
status: scheduled
---

# Kickoff
`,
    "utf-8",
  );

  await writeFile(
    join(vaultRoot, "People/Alice.md"),
    `---
tags: [person, internal]
company: Microsoft
org: internal
---

# Alice
`,
    "utf-8",
  );

  graph = new GraphIndex(vaultRoot);
  await graph.build();
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("queryNotes — WHERE predicate", () => {
  it("matches by tags (single)", () => {
    const results = queryNotes(graph, config, { where: { tags: "customer" } });
    expect(results.length).toBe(2);
    expect(results.map((r) => r.title).sort()).toEqual(["Contoso", "Fabrikam"]);
  });

  it("matches by tags (array — all must match)", () => {
    const results = queryNotes(graph, config, {
      where: { tags: ["customer", "active"] },
    });
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Contoso");
  });

  it("matches by frontmatter field (status)", () => {
    const results = queryNotes(graph, config, {
      where: { status: "engaged" },
    });
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Contoso");
  });

  it("matches by customer field", () => {
    const results = queryNotes(graph, config, {
      where: { customer: "Contoso" },
    });
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Sync");
  });

  it("field matching is case-insensitive", () => {
    const results = queryNotes(graph, config, {
      where: { customer: "contoso" },
    });
    expect(results.length).toBe(1);
  });

  it("returns empty for no match", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "nonexistent" },
    });
    expect(results).toEqual([]);
  });
});

describe("queryNotes — AND / OR predicates", () => {
  it("AND narrows results", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      and: [{ status: "completed" }],
    });
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Sync");
  });

  it("OR broadens results", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "customer" },
      or: [{ status: "engaged" }, { status: "prospecting" }],
    });
    expect(results.length).toBe(2);
  });

  it("AND + OR combined", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      and: [{ tags: "meeting" }],
      or: [{ customer: "Contoso" }, { customer: "Fabrikam" }],
    });
    expect(results.length).toBe(2);
  });
});

describe("queryNotes — folder filter", () => {
  it("restricts to folder prefix", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      folder: "Meetings/",
    });
    expect(results.length).toBe(2);
    expect(results.every((r) => r.path.startsWith("Meetings/"))).toBe(true);
  });

  it("returns empty if folder has no matches", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "customer" },
      folder: "Meetings/",
    });
    expect(results.length).toBe(0);
  });
});

describe("queryNotes — ordering and limits", () => {
  it("orders by date ascending", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      orderBy: "date",
    });
    expect(results[0].title).toBe("Kickoff"); // 2026-02-15
    expect(results[1].title).toBe("Sync"); // 2026-03-01
  });

  it("orders by date descending", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      orderBy: "-date",
    });
    expect(results[0].title).toBe("Sync");
    expect(results[1].title).toBe("Kickoff");
  });

  it("limits results", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "meeting" },
      limit: 1,
    });
    expect(results.length).toBe(1);
  });

  it("orderBy title sorts alphabetically", () => {
    const results = queryNotes(graph, config, {
      where: { tags: "customer" },
      orderBy: "title",
    });
    expect(results[0].title).toBe("Contoso");
    expect(results[1].title).toBe("Fabrikam");
  });
});

describe("queryNotes — folder predicate in where", () => {
  it("filters by folder in predicate", () => {
    const results = queryNotes(graph, config, {
      where: { folder: "People/" },
    });
    expect(results.length).toBe(1);
    expect(results[0].title).toBe("Alice");
  });
});

// YAML types unquoted dates and numbers, and the persisted index turns a Date
// into an ISO string, so these answers used to depend on how the note was
// written and on whether the server had restarted since.
describe("queryNotes — values written without quotes", () => {
  const INDEX = "_typed-graph.json";
  let typedVault: string;
  const graphs: Array<[string, GraphIndex]> = [];

  beforeAll(async () => {
    typedVault = join(tempDir, "typed");
    await mkdir(typedVault, { recursive: true });
    await writeFile(
      join(typedVault, "Typed.md"),
      "---\ndate: 2026-12-01\nstarted: 2026-12-01T09:30:00Z\npriority: 3\nopportunityId: opp-1\nreviews: [{ on: 2026-11-30 }]\n---\n# Typed\n",
      "utf-8",
    );
    const built = new GraphIndex(typedVault);
    await built.build();
    await built.saveToDisk(INDEX);
    const reloaded = new GraphIndex(typedVault);
    await reloaded.loadFromDisk(INDEX);

    // What 0.10.0 and earlier left on disk.
    const saved = JSON.parse(await readFile(join(typedVault, INDEX), "utf-8"));
    saved.nodes[0].frontmatter.date = "2026-12-01T00:00:00.000Z";
    await writeFile(join(typedVault, "_old-graph.json"), JSON.stringify(saved), "utf-8");
    const older = new GraphIndex(typedVault);
    await older.loadFromDisk("_old-graph.json");

    graphs.push(["built", built], ["reloaded", reloaded], ["saved by 0.10.0", older]);
  });

  it.each([
    [{ date: "2026-12-01" }],
    [{ started: "2026-12-01T09:30:00.000Z" }],
    [{ "reviews.on": "2026-11-30" }],
    [{ priority: 3 }],
    [{ priority: "3" }],
    // query_frontmatter lists this key in lowercase.
    [{ opportunityid: "opp-1" }],
  ])("matches %j before and after a restart", (where) => {
    for (const [state, g] of graphs) {
      expect(queryNotes(g, config, { where }), state).toHaveLength(1);
    }
  });

  it("still rejects a different value", () => {
    for (const [, g] of graphs) {
      expect(queryNotes(g, config, { where: { date: "2026-12-02" } })).toHaveLength(0);
      expect(queryNotes(g, config, { where: { priority: "33" } })).toHaveLength(0);
    }
  });
});
