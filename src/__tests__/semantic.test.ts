/**
 * Semantic tier — Ollama-backed embeddings.
 *
 * A loopback HTTP stub stands in for Ollama so these tests assert the tier's
 * own contract (change detection, persistence, degradation, fusion) without
 * requiring a model on the machine running them.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GraphIndex } from "../graph.js";
import { DEFAULT_CONFIG } from "../config.js";
import {
  SemanticIndex,
  attachSemanticIndex,
  detachSemanticIndex,
  semanticRemedy,
} from "../semantic.js";
import { cascadeSearch, invalidateSearchIndex } from "../search.js";
import { setArchivePolicy } from "../archive-policy.js";
import { acquireIndexLock, lockPath } from "../index-lock.js";
import type { SemanticConfig } from "../types.js";

// ─── Fake Ollama ──────────────────────────────────────────────────────────────

const DIMENSIONS = 8;

/**
 * Deterministic pseudo-embedding: a bag-of-characters projection. Not a real
 * language model, but it is stable and gives texts sharing vocabulary a higher
 * cosine than texts that don't — enough to exercise ranking.
 */
function fakeEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const char of text.toLowerCase()) {
    const code = char.charCodeAt(0);
    if (code < 97 || code > 122) continue;
    vector[(code - 97) % DIMENSIONS] += 1;
  }
  return vector;
}

interface Stub {
  server: Server;
  endpoint: string;
  /** Requests seen, so tests can assert re-embedding actually was skipped. */
  embedCalls: string[][];
  failNext: boolean;
  /** When set, embed responses wait for it. */
  gate: Promise<void> | null;
}

async function startStub(): Promise<Stub> {
  const stub: Partial<Stub> = { embedCalls: [], failNext: false, gate: null };

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (stub.failNext) {
        res.writeHead(500).end("stub failure");
        return;
      }
      // Reachability probes hit the tag listing; only /api/embed is an embed.
      if (req.url?.startsWith("/api/tags")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "stub-model" }] }));
        return;
      }
      const parsed = JSON.parse(body || "{}") as { input?: string[] };
      const inputs = parsed.input ?? [];
      stub.embedCalls!.push(inputs);
      void (stub.gate ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embeddings: inputs.map(fakeEmbedding) }));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("no port");

  stub.server = server;
  stub.endpoint = `http://127.0.0.1:${address.port}`;
  return stub as Stub;
}

// ─── Fixture ──────────────────────────────────────────────────────────────────

let tempDir: string;
let vaultRoot: string;
let graph: GraphIndex;
let stub: Stub;

function makeConfig(overrides: Partial<SemanticConfig> = {}): SemanticConfig {
  return { ...DEFAULT_CONFIG.semantic, endpoint: stub.endpoint, ...overrides };
}

beforeAll(async () => {
  stub = await startStub();
  tempDir = await mkdtemp(join(tmpdir(), "oil-semantic-"));
  process.env.OIL_LOCK_DIR = join(tempDir, "locks");
  vaultRoot = join(tempDir, "vault");
  await mkdir(join(vaultRoot, "Customers"), { recursive: true });

  await writeFile(
    join(vaultRoot, "Customers/Contoso.md"),
    `---\ntags: [customer]\n---\n# Contoso\n\nCloud migration engagement.\n`,
    "utf-8",
  );
  await writeFile(
    join(vaultRoot, "Customers/Northwind.md"),
    `---\ntags: [customer]\n---\n# Northwind\n\nRenewal at risk.\n`,
    "utf-8",
  );

  graph = new GraphIndex(vaultRoot);
  await graph.build();
  invalidateSearchIndex();
});

afterAll(async () => {
  delete process.env.OIL_LOCK_DIR;
  detachSemanticIndex(graph);
  await new Promise<void>((resolve) => stub.server.close(() => resolve()));
  await rm(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  stub.embedCalls.length = 0;
  stub.failNext = false;
  stub.gate = null;
  // Each test models a fresh process with no sidecar. Without this, a new index
  // adopts vectors an earlier test persisted — correct in production, where it
  // is how parallel sessions share one embedding pass, but not what these
  // tests are measuring.
  await rm(join(vaultRoot, DEFAULT_CONFIG.semantic.indexFile), { force: true });
});

// ─── Indexing ─────────────────────────────────────────────────────────────────

describe("SemanticIndex — indexing", () => {
  // Dates came back from the saved index in a different form than from a parse,
  // which changed the embedded text and re-embedded every dated note.
  it("does not re-embed a dated note after the index is reloaded", async () => {
    const dir = await mkdtemp(join(tempDir, "dated-"));
    await writeFile(join(dir, "Dated.md"), "---\ndate: 2026-12-01\n---\n# Dated\n\nBody.\n", "utf-8");
    const built = new GraphIndex(dir);
    await built.build();
    await built.saveToDisk("_graph.json");
    const index = new SemanticIndex(dir, makeConfig());
    await index.refresh(built);
    expect(stub.embedCalls.flat()).toHaveLength(1);

    const reloaded = new GraphIndex(dir);
    await reloaded.loadFromDisk("_graph.json");
    await index.refresh(reloaded);
    expect(stub.embedCalls.flat()).toHaveLength(1);
  });

  it("embeds every note on first refresh and reports ready", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);

    expect(index.status).toBe("ready");
    expect(index.stats.note_count).toBe(2);
    expect(index.stats.dimensions).toBe(DIMENSIONS);
    expect(stub.embedCalls.flat()).toHaveLength(2);
  });

  it("skips notes whose text has not changed", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    stub.embedCalls.length = 0;

    await index.refresh(graph);
    expect(stub.embedCalls).toHaveLength(0);
    expect(index.stats.note_count).toBe(2);
  });

  it("persists vectors so a restart costs no embedding calls", async () => {
    const first = new SemanticIndex(vaultRoot, makeConfig());
    await first.refresh(graph);
    stub.embedCalls.length = 0;

    const second = new SemanticIndex(vaultRoot, makeConfig());
    await second.load();
    await second.refresh(graph);

    expect(stub.embedCalls).toHaveLength(0);
    expect(second.stats.note_count).toBe(2);
  });

  it("discards the sidecar when the model changes", async () => {
    const first = new SemanticIndex(vaultRoot, makeConfig({ model: "model-a" }));
    await first.refresh(graph);

    const second = new SemanticIndex(vaultRoot, makeConfig({ model: "model-b" }));
    await second.load();
    expect(second.stats.note_count).toBe(0);
  });

  it("writes the sidecar to the configured vault-relative path", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);

    const raw = await readFile(join(vaultRoot, DEFAULT_CONFIG.semantic.indexFile), "utf-8");
    const parsed = JSON.parse(raw) as { entries: Record<string, unknown> };
    expect(Object.keys(parsed.entries).sort()).toEqual([
      "Customers/Contoso.md",
      "Customers/Northwind.md",
    ]);
  });

  it("does nothing at all when disabled", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ enabled: false }));
    await index.refresh(graph);

    expect(index.status).toBe("disabled");
    expect(stub.embedCalls).toHaveLength(0);
    expect(await index.search("migration", 5)).toEqual([]);
  });

  it("keeps the sidecar when the graph is unloaded, and reads it back after its own unload", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    const released = new GraphIndex(vaultRoot);
    await released.build();
    released.unload();

    // An unloaded graph lists no notes; reconciling against it would read
    // every vector as orphaned and empty the sidecar for every session.
    await index.refresh(released);
    index.ensureFresh(released);
    expect(index.busy).toBe(false);
    const raw = await readFile(join(vaultRoot, DEFAULT_CONFIG.semantic.indexFile), "utf-8");
    expect(Object.keys((JSON.parse(raw) as { entries: object }).entries)).toHaveLength(2);

    index.unload();
    expect(index.status).toBe("cold");
    expect(index.stats.note_count).toBe(0);
    await index.load();
    expect(index.stats.note_count).toBe(2);
  });

  it("abandons a refresh it was unloaded under, without refilling or saving", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    let open!: () => void;
    stub.gate = new Promise<void>((resolveFn) => (open = resolveFn));
    const running = index.refresh(graph);
    for (let i = 0; i < 200 && stub.embedCalls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(stub.embedCalls.length).toBeGreaterThan(0);

    index.unload();
    open();
    await running;

    expect(index.status).toBe("cold");
    expect(index.stats.note_count).toBe(0);
    await expect(readFile(join(vaultRoot, DEFAULT_CONFIG.semantic.indexFile), "utf-8")).rejects.toThrow();

    // The embed lease went with it, so the next load embeds normally.
    await index.refresh(graph);
    expect(index.stats.note_count).toBe(2);
  });

  it("names the layer that disabled it, rather than always blaming the yaml", async () => {
    const config = makeConfig({ enabled: false });
    // Pointing someone at oil.config.yaml when they passed `--no-semantic`
    // sends them to a file that may not even exist.
    expect(new SemanticIndex(vaultRoot, config, "flag").stats.reason).toBe(
      "Disabled by the --no-semantic flag",
    );
    expect(new SemanticIndex(vaultRoot, config, "environment").stats.reason).toBe(
      "Disabled by OIL_SEMANTIC in the environment",
    );
    expect(new SemanticIndex(vaultRoot, config, "oil.config.yaml").stats.reason).toBe(
      "Disabled in oil.config.yaml",
    );
    // No source supplied: stay truthful rather than naming one.
    expect(new SemanticIndex(vaultRoot, config).stats.reason).not.toMatch(/oil\.config\.yaml/);
  });
});

// ─── Shared sidecar across synced machines ────────────────────────────────────

describe("SemanticIndex — one sidecar shared through a synced vault", () => {
  const canonical = () => join(vaultRoot, DEFAULT_CONFIG.semantic.indexFile);
  // OneDrive names a forked file after the machine that lost the race.
  const forked = () => join(vaultRoot, "_oil-vectors-Jin’s MacBook Pro (2).json");

  afterEach(async () => {
    await rm(forked(), { force: true });
  });

  it("folds a sync-conflict copy back in and deletes it without re-embedding", async () => {
    const other = new SemanticIndex(vaultRoot, makeConfig());
    await other.refresh(graph);
    // The other machine's save became the conflict copy; this machine has none.
    await writeFile(forked(), await readFile(canonical(), "utf-8"), "utf-8");
    await rm(canonical());
    stub.embedCalls.length = 0;

    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.load();
    await index.refresh(graph);

    expect(stub.embedCalls).toHaveLength(0);
    expect(index.stats.note_count).toBe(2);
    expect(index.status).toBe("ready");
    const saved = JSON.parse(await readFile(canonical(), "utf-8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(saved.entries)).toHaveLength(2);
    await expect(readFile(forked(), "utf-8")).rejects.toThrow();
  });

  it("deletes a redundant conflict copy even when nothing needs saving", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    await writeFile(forked(), await readFile(canonical(), "utf-8"), "utf-8");

    const next = new SemanticIndex(vaultRoot, makeConfig());
    await next.load();
    await next.refresh(graph);

    await expect(readFile(forked(), "utf-8")).rejects.toThrow();
  });

  it("leaves a file that only shares the name untouched", async () => {
    await writeFile(forked(), "not an index", "utf-8");

    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.load();
    await index.refresh(graph);

    expect(await readFile(forked(), "utf-8")).toBe("not an index");
  });

  it("clears a temp file orphaned by a killed save, even when nothing needs saving", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    const orphan = `${canonical()}.93214aa800ad.tmp`;
    await writeFile(orphan, "partial", "utf-8");
    const old = new Date(Date.now() - 5 * 60_000);
    await utimes(orphan, old, old);

    const next = new SemanticIndex(vaultRoot, makeConfig());
    await next.load();

    await expect(readFile(orphan, "utf-8")).rejects.toThrow();
  });
});

// ─── Degradation ──────────────────────────────────────────────────────────────

describe("SemanticIndex — degradation", () => {
  it("marks itself unavailable instead of throwing when Ollama fails", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    stub.failNext = true;

    await expect(index.refresh(graph)).resolves.toBeUndefined();
    expect(index.status).toBe("unavailable");
    expect(index.stats.reason).toContain("500");
  });

  it("returns no hits rather than failing a search when the endpoint is down", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);

    stub.failNext = true;
    expect(await index.search("anything at all", 5)).toEqual([]);
  });

  it("leaves the cascade working when the tier is unreachable", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ endpoint: "http://127.0.0.1:1" }));
    attachSemanticIndex(graph, index);
    try {
      const { results, tiersUsed } = await cascadeSearch(graph, "Cntoso", 5, undefined);
      expect(tiersUsed).not.toContain("semantic");
      expect(results.length).toBeGreaterThan(0);
    } finally {
      // The search fired a background refresh; let it release the embed lock
      // so it cannot leak into the next test.
      await index.refresh(graph).catch(() => {});
      detachSemanticIndex(graph);
    }
  });

  it("surfaces the reason Ollama gave, not just the status code", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    stub.failNext = true;
    await index.refresh(graph);

    expect(index.stats.reason).toContain("stub failure");
  });

  it("recovers on a later refresh after a transient failure", async () => {
    // Ollama can fail a batch while a model loads or memory is tight. Recovery
    // has to be automatic, since nothing prompts a user to retry an index.
    const index = new SemanticIndex(vaultRoot, makeConfig());
    stub.failNext = true;
    await index.refresh(graph);
    expect(index.status).toBe("unavailable");

    stub.failNext = false;
    await index.refresh(graph);

    expect(index.status).toBe("ready");
    expect(index.stats.reason).toBeNull();
    expect(index.stats.note_count).toBe(2);
  });

  // A reason without a remedy makes an agent report "the tier is down" and
  // stop. The fix has to travel with the diagnosis, because `doctor` — which
  // has always carried remedies — is a CLI a client never runs.
  it("carries a remedy alongside the reason when the tier is not serving", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ endpoint: "http://127.0.0.1:1" }));
    await index.refresh(graph);

    expect(index.status).toBe("unavailable");
    expect(index.stats.remedy).toContain("ollama.com");
    expect(index.stats.remedy).toContain("http://127.0.0.1:1");
    expect(index.stats.remedy).toContain("keyword tiers");
  });

  it("offers no remedy while the tier is healthy", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);

    expect(index.status).toBe("ready");
    expect(index.stats.remedy).toBeNull();
  });
  it("retries automatically via ensureFresh after a failure", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    stub.failNext = true;
    await index.refresh(graph);
    expect(index.status).toBe("unavailable");

    // A failed pass must not record the graph version, or the tier would
    // consider itself current and never try again.
    stub.failNext = false;
    index.ensureFresh(graph);
    await index.refresh(graph);

    expect(index.status).toBe("ready");
  });

  it("counts a failed query embedding without changing what the caller sees", async () => {
    // Both halves of the contract in one test, because they are in tension.
    //
    // Production must not notice: a query the embedder could not answer still
    // returns an empty list, never an exception, so an unreachable Ollama
    // degrades a search instead of breaking it.
    //
    // Measurement must notice: the same event has to be countable, or a harness
    // scores "the embedder timed out" as "the semantic tier found nothing" and
    // publishes an environmental failure as a quality number.
    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    expect(index.status).toBe("ready");
    expect(index.degradation.queryFailures).toBe(0);

    const healthy = await index.search("cloud migration", 5);
    expect(index.degradation.queryFailures).toBe(0);

    stub.failNext = true;
    const degradedResults = await index.search("a query the embedder cannot serve", 5);

    expect(degradedResults).toEqual([]);
    expect(index.degradation.queryFailures).toBe(1);
    expect(index.degradation.lastReason).toContain("stub failure");
    // The healthy call really did return something, so the empty list above is
    // attributable to the failure rather than to an inert tier.
    expect(healthy.length).toBeGreaterThan(0);
  });

  it("separates an empty answer from a failed one", async () => {
    // The distinction the eval harness depends on: a query that simply matches
    // nothing above the floor must leave the counters alone, so a refusal to
    // score only ever fires on a real failure.
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: 2 }));
    await index.refresh(graph);

    const nothing = await index.search("cloud migration", 5);

    expect(nothing).toEqual([]);
    expect(index.degradation.queryFailures).toBe(0);
    expect(index.degradation.indexFailures).toBe(0);
  });

  it("counts a failed refresh separately from a failed query", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig());
    stub.failNext = true;
    await index.refresh(graph);

    expect(index.degradation.indexFailures).toBe(1);
    expect(index.degradation.queryFailures).toBe(0);
  });

  it("does not report ready from a cached index alone", async () => {
    // Every query still has to be embedded, so a complete sidecar with no
    // reachable Ollama is not a working tier.
    const first = new SemanticIndex(vaultRoot, makeConfig());
    await first.refresh(graph);
    expect(first.status).toBe("ready");

    const offline = new SemanticIndex(
      vaultRoot,
      makeConfig({ endpoint: "http://127.0.0.1:1" }),
    );
    await offline.load();
    expect(offline.stats.note_count).toBe(2);

    await offline.refresh(graph);
    expect(offline.status).toBe("unavailable");
    expect(offline.stats.reason).toBeTruthy();
  });

  it("re-checks the endpoint after a query fails, rather than trusting an earlier success", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    expect(index.status).toBe("ready");

    // Ollama goes away after the index was already built and verified.
    stub.failNext = true;
    expect(await index.search("anything", 5)).toEqual([]);
    expect(index.status).toBe("unavailable");

    // Nothing needs embedding, so this refresh takes the cached-index path. It
    // must still probe rather than assume the earlier success still holds.
    stub.failNext = true;
    await index.refresh(graph);
    expect(index.status).toBe("unavailable");

    stub.failNext = false;
    await index.refresh(graph);
    expect(index.status).toBe("ready");
  });
});

// ─── Query ────────────────────────────────────────────────────────────────────

// ─── Cross-process coordination ───────────────────────────────────────────────

describe("SemanticIndex — one embedding pass per vault", () => {
  it("adopts vectors another process persisted instead of embedding again", async () => {
    const leader = new SemanticIndex(vaultRoot, makeConfig());
    await leader.refresh(graph);
    expect(stub.embedCalls.length).toBeGreaterThan(0);

    stub.embedCalls.length = 0;
    const follower = new SemanticIndex(vaultRoot, makeConfig());
    await follower.refresh(graph);

    expect(stub.embedCalls).toEqual([]);
    expect(follower.status).toBe("ready");
    expect(follower.stats.note_count).toBe(2);
  });

  it("does not embed while another process holds the embed lock, then catches up", async () => {
    const held = await acquireIndexLock(vaultRoot, "embed");
    expect(held).not.toBeNull();

    const follower = new SemanticIndex(vaultRoot, makeConfig());
    try {
      await follower.refresh(graph);
      expect(stub.embedCalls).toEqual([]);
      expect(follower.status).toBe("indexing");
      expect(follower.stats.reason).toContain("Another OIL process");
    } finally {
      follower.stop();
      await held!.release();
    }

    // The holder went away without saving; the next pass takes over the job.
    await follower.refresh(graph);
    expect(stub.embedCalls.length).toBeGreaterThan(0);
    expect(follower.status).toBe("ready");
    expect(follower.stats.note_count).toBe(2);
  });

  it("takes over a lock whose holder is dead", async () => {
    const { writeFile: write, mkdir: mk } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const { hostname } = await import("node:os");
    const path = lockPath(vaultRoot, "embed");
    await mk(dirname(path), { recursive: true });
    // A pid that cannot be running: the max 32-bit value.
    await write(
      path,
      JSON.stringify({ pid: 2 ** 31 - 2, host: hostname(), token: "dead", job: "embed" }),
      "utf-8",
    );

    const index = new SemanticIndex(vaultRoot, makeConfig());
    await index.refresh(graph);
    expect(stub.embedCalls.length).toBeGreaterThan(0);
    expect(index.status).toBe("ready");
  });
});

describe("SemanticIndex — query", () => {
  it("caches the query vector across repeated searches", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    stub.embedCalls.length = 0;

    await index.search("migration", 5);
    await index.search("migration", 5);
    expect(stub.embedCalls).toHaveLength(1);
  });

  it("honours the minimum-score floor", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: 1.1 }));
    await index.refresh(graph);
    expect(await index.search("migration", 5)).toEqual([]);
  });

  it("applies the accept filter", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);

    const hits = await index.search("migration", 5, (path) => path.includes("Northwind"));
    expect(hits.every((hit) => hit.path.includes("Northwind"))).toBe(true);
  });

  it("returns hits ordered by descending similarity", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);

    const hits = await index.search("cloud migration engagement", 5);
    expect(hits.length).toBeGreaterThan(1);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score);
    }
  });
});

// ─── Cascade integration ──────────────────────────────────────────────────────

describe("cascadeSearch — semantic tier", () => {
  it("reports the semantic tier once it contributes results", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    attachSemanticIndex(graph, index);

    try {
      const { tiersUsed, results } = await cascadeSearch(graph, "Cntoso", 5, undefined);
      expect(tiersUsed).toContain("semantic");
      expect(results.some((r) => r.matchedBy.includes("semantic"))).toBe(true);
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("never pays for an embedding call when lexical covers the query", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    attachSemanticIndex(graph, index);
    stub.embedCalls.length = 0;

    try {
      // The default limit, not limit=1. A specific query rarely fills a page of
      // ten, and gating the tier on result count rather than term coverage made
      // it embed on nearly every query.
      const { tiersUsed } = await cascadeSearch(graph, "Contoso", 10, undefined);
      expect(tiersUsed).not.toContain("semantic");
      expect(stub.embedCalls).toHaveLength(0);
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("does not embed when a partial-coverage query is still fully matched", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    attachSemanticIndex(graph, index);
    stub.embedCalls.length = 0;

    try {
      await cascadeSearch(graph, "customer", 10, undefined);
      expect(stub.embedCalls).toHaveLength(0);
    } finally {
      detachSemanticIndex(graph);
    }
  });
});

// ─── Ran vs contributed ───────────────────────────────────────────────────────

/**
 * A tier that ran and found nothing used to be indistinguishable from a tier
 * that never ran, because both were simply absent from `tiersUsed`. That is not
 * a cosmetic gap: it led a reader to conclude the cascade was not wired to the
 * semantic tier at all, when in truth the tier had run on every escalated query
 * and nothing had cleared the similarity floor.
 */
describe("cascadeSearch — tiers that ran vs tiers that contributed", () => {
  it("reports a tier that ran and cleared nothing, distinctly from one that never ran", async () => {
    // An unreachable floor: the tier embeds, scores every note, and admits none.
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: 1.1 }));
    await index.refresh(graph);
    attachSemanticIndex(graph, index);
    stub.embedCalls.length = 0;

    try {
      const ran = await cascadeSearch(graph, "Cntoso", 5, undefined);
      // It really did run — an embedding round trip was paid for.
      expect(stub.embedCalls.length).toBeGreaterThan(0);
      expect(ran.tiersRan).toContain("semantic");
      expect(ran.tiersUsed).not.toContain("semantic");

      // ...and a query the lexical tier covered never reaches the tier at all.
      stub.embedCalls.length = 0;
      const skipped = await cascadeSearch(graph, "customer", 10, undefined);
      expect(stub.embedCalls).toHaveLength(0);
      expect(skipped.tiersRan).not.toContain("semantic");
      expect(skipped.tiersUsed).not.toContain("semantic");
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("still names the tiers that contributed, which is the older signal", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ minScore: -1 }));
    await index.refresh(graph);
    attachSemanticIndex(graph, index);

    try {
      const { tiersUsed, tiersRan } = await cascadeSearch(graph, "Cntoso", 5, undefined);
      expect(tiersUsed).toContain("semantic");
      // Anything that contributed necessarily ran.
      for (const tier of tiersUsed) expect(tiersRan).toContain(tier);
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("does not claim a disabled tier ran", async () => {
    const index = new SemanticIndex(vaultRoot, makeConfig({ enabled: false }));
    attachSemanticIndex(graph, index);

    try {
      const { tiersRan, escalation } = await cascadeSearch(graph, "Cntoso", 5, undefined);
      expect(escalation).not.toBeNull();
      expect(tiersRan).not.toContain("semantic");
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("does not claim an unreachable tier ran", async () => {
    // The whole point of the field is to be trusted; reporting a tier that
    // could not serve would reintroduce the same untruth somewhere new.
    const index = new SemanticIndex(
      vaultRoot,
      makeConfig({ endpoint: "http://127.0.0.1:1", minScore: -1 }),
    );
    await index.refresh(graph);
    attachSemanticIndex(graph, index);

    try {
      const { tiersRan } = await cascadeSearch(graph, "Cntoso", 5, undefined);
      // Whatever it is mid-retry — `unavailable`, or `indexing` while a
      // background refresh fails again — it is not serving, and must not claim
      // to have run.
      expect(index.status).not.toBe("ready");
      expect(tiersRan).not.toContain("semantic");
    } finally {
      detachSemanticIndex(graph);
    }
  });

  it("reports the fuzzy tier as run even when it recovers nothing", async () => {
    const { tiersRan, tiersUsed } = await cascadeSearch(graph, "zzzzqqqq", 5, undefined);
    expect(tiersRan).toContain("fuzzy");
    expect(tiersUsed).not.toContain("fuzzy");
  });

  it("omits the fuzzy tier entirely when the query is too long for it", async () => {
    // Bitap cost scales per token per document, so a long query skips the tier.
    const { tiersRan } = await cascadeSearch(
      graph,
      "a rambling question with far too many words for fuzzy matching",
      5,
      undefined,
    );
    expect(tiersRan).not.toContain("fuzzy");
  });
});

describe("semanticRemedy", () => {
  const model = "nomic-embed-text";
  const endpoint = "http://127.0.0.1:11434";

  it("tells a disabled tier how to turn itself on", () => {
    const remedy = semanticRemedy("disabled", "Disabled in oil.config.yaml", model, endpoint);
    expect(remedy).toContain("OIL_SEMANTIC=on");
    expect(remedy).toContain("oil.config.yaml");
  });

  it("points a connection failure at installing and running Ollama", () => {
    const remedy = semanticRemedy("unavailable", "fetch failed (ECONNREFUSED)", model, endpoint);
    expect(remedy).toContain("https://ollama.com");
    expect(remedy).toContain(endpoint);
  });

  it("points a reachable-but-failing Ollama at the model instead", () => {
    // Ollama named itself in the error, so it answered — telling the user to
    // install it would send them to fix something that is already working.
    const remedy = semanticRemedy(
      "unavailable",
      "Ollama /api/embed returned HTTP 500",
      model,
      endpoint,
    );
    expect(remedy).toContain(`ollama pull ${model}`);
    expect(remedy).not.toContain("https://ollama.com");
  });

  it("stays silent for states that resolve themselves", () => {
    for (const status of ["cold", "indexing", "ready"] as const) {
      expect(semanticRemedy(status, null, model, endpoint)).toBeNull();
    }
  });

  it("never instructs anyone to install software automatically", () => {
    // The remedy is read by an agent that can run shell commands. It must read
    // as guidance for the user, not as a command for the agent to execute.
    const remedies = [
      semanticRemedy("disabled", null, model, endpoint),
      semanticRemedy("unavailable", "fetch failed (ECONNREFUSED)", model, endpoint),
    ];
    for (const remedy of remedies) {
      expect(remedy).not.toMatch(/winget|brew install|apt-get|curl .*\| ?sh/i);
    }
  });
});

// ─── Archive ──────────────────────────────────────────────────────────────────

describe("SemanticIndex — archived notes", () => {
  let archiveVault: string;
  let archiveGraph: GraphIndex;

  beforeAll(async () => {
    archiveVault = join(tempDir, "archive-vault");
    await mkdir(join(archiveVault, "Projects"), { recursive: true });
    await mkdir(join(archiveVault, "Archive/Projects"), { recursive: true });
    await writeFile(join(archiveVault, "Projects/Live.md"), "# Live\n\nOngoing work.\n", "utf-8");
    await writeFile(join(archiveVault, "Projects/Flagged.md"), "---\narchived: true\n---\n# Flagged\n\nDone.\n", "utf-8");
    await writeFile(join(archiveVault, "Archive/Projects/Moved.md"), "# Moved\n\nShipped.\n", "utf-8");
    archiveGraph = new GraphIndex(archiveVault);
    await archiveGraph.build();
  });

  afterEach(() => setArchivePolicy({ enabled: false, root: "Archive/" }));

  it("embeds only active notes while archiving is on", async () => {
    setArchivePolicy({ enabled: true, root: "Archive/" });
    const index = new SemanticIndex(archiveVault, makeConfig());
    await index.refresh(archiveGraph);
    expect(index.stats.note_count).toBe(1);
    expect(stub.embedCalls.flat()).toHaveLength(1);
  });

  it("embeds archived notes too when embed_archived is set", async () => {
    setArchivePolicy({ enabled: true, root: "Archive/", embedArchived: true });
    const index = new SemanticIndex(archiveVault, makeConfig());
    await index.refresh(archiveGraph);
    expect(index.stats.note_count).toBe(3);
  });

  it("embeds everything while archiving is off", async () => {
    const index = new SemanticIndex(archiveVault, makeConfig());
    await index.refresh(archiveGraph);
    expect(index.stats.note_count).toBe(3);
  });
});
