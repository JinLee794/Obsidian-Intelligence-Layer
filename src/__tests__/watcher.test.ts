/**
 * Tests for watcher.ts — VaultWatcher: start/stop, debounced file change handling.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { VaultWatcher } from "../watcher.js";
import { GraphIndex } from "../graph.js";
import { SessionCache } from "../cache.js";
import { mkdtemp, rm, mkdir, writeFile, unlink, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

let tempDir: string;
let vaultRoot: string;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "oil-watcher-"));
  vaultRoot = join(tempDir, "vault");
  await mkdir(join(vaultRoot, "notes"), { recursive: true });

  await writeFile(
    join(vaultRoot, "notes/existing.md"),
    `---\ntags: [note]\n---\n# Existing\n`,
    "utf-8",
  );
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("VaultWatcher — lifecycle", () => {
  it("starts and stops without error", async () => {
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    const watcher = new VaultWatcher(vaultRoot, graph, cache);

    watcher.start();
    // Double-start should be a no-op
    watcher.start();
    await watcher.stop();
  });

  it("stop is safe when not started", async () => {
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    const watcher = new VaultWatcher(vaultRoot, graph, cache);
    await watcher.stop(); // Should not throw
  });

  it("reports readiness only once the initial scan has finished", async () => {
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const cache = new SessionCache();
    const watcher = new VaultWatcher(vaultRoot, graph, cache);

    expect(watcher.getStatus().ready).toBe(false);

    watcher.start();
    // Changes made before this resolves are simply not observed by chokidar,
    // which silently loses edits on a vault large enough to make the scan slow.
    await watcher.whenReady();
    expect(watcher.getStatus().ready).toBe(true);

    await watcher.stop();
    expect(watcher.getStatus().ready).toBe(false);
  });

  it("whenReady resolves immediately when never started", async () => {
    const graph = new GraphIndex(vaultRoot);
    await graph.build();
    const watcher = new VaultWatcher(vaultRoot, graph, new SessionCache());
    await expect(watcher.whenReady()).resolves.toBeUndefined();
  });
});

describe("VaultWatcher — file change detection", () => {
  let graph: GraphIndex;
  let cache: SessionCache;
  let watcher: VaultWatcher;

  afterEach(async () => {
    if (watcher) await watcher.stop();
  });

  it("detects new file and updates graph", { retry: 2 }, async () => {
    graph = new GraphIndex(vaultRoot);
    await graph.build();
    cache = new SessionCache();

    watcher = new VaultWatcher(vaultRoot, graph, cache);
    watcher.start();

    // Give chokidar time to initialize the watcher
    await new Promise((r) => setTimeout(r, 500));

    const initialCount = graph.nodeCount;

    // Create a new file
    await writeFile(
      join(vaultRoot, "notes/new-note.md"),
      `---\ntags: [new]\n---\n# New Note\n`,
      "utf-8",
    );

    // Poll for graph update (chokidar timing varies by platform)
    let detected = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (graph.nodeCount > initialCount) {
        detected = true;
        break;
      }
    }
    expect(detected).toBe(true);

    // Clean up
    await unlink(join(vaultRoot, "notes/new-note.md"));
    await new Promise((r) => setTimeout(r, 600));
  });

  it("removes from graph when called directly after file unlink", async () => {
    // Create a file first
    await writeFile(
      join(vaultRoot, "notes/to-delete.md"),
      `---\ntags: [temp]\n---\n# To Delete\n`,
      "utf-8",
    );

    graph = new GraphIndex(vaultRoot);
    await graph.build();
    cache = new SessionCache();
    watcher = new VaultWatcher(vaultRoot, graph, cache);

    expect(graph.getNode("notes/to-delete.md")).toBeDefined();

    // Simulate what the watcher would do on unlink:
    // removeNote from graph and invalidate cache
    cache.putNote("notes/to-delete.md", { path: "notes/to-delete.md", frontmatter: {}, content: "", sections: new Map(), rawContent: "" } as any);
    graph.removeNote("notes/to-delete.md");
    cache.invalidateNote("notes/to-delete.md");

    expect(graph.getNode("notes/to-delete.md")).toBeUndefined();
    expect(cache.getNote("notes/to-delete.md")).toBeUndefined();

    // Clean up
    await unlink(join(vaultRoot, "notes/to-delete.md")).catch(() => {});
  });

  it("invalidates cache on file change", async () => {
    graph = new GraphIndex(vaultRoot);
    await graph.build();
    cache = new SessionCache();

    // Cache a note
    cache.putNote("notes/existing.md", { path: "notes/existing.md", frontmatter: {}, content: "old", sections: new Map(), rawContent: "" } as any);

    watcher = new VaultWatcher(vaultRoot, graph, cache);
    watcher.start();

    // Give chokidar time to initialize
    await new Promise((r) => setTimeout(r, 500));

    // Modify the file
    await writeFile(
      join(vaultRoot, "notes/existing.md"),
      `---\ntags: [note]\n---\n# Existing\nUpdated content.\n`,
      "utf-8",
    );

    // Wait for debounce
    await new Promise((r) => setTimeout(r, 1500));

    // Cache should be invalidated
    expect(cache.getNote("notes/existing.md")).toBeUndefined();

    // Restore
    await writeFile(
      join(vaultRoot, "notes/existing.md"),
      `---\ntags: [note]\n---\n# Existing\n`,
      "utf-8",
    );
    await new Promise((r) => setTimeout(r, 600));
  });

  it("ignores non-markdown files", async () => {
    graph = new GraphIndex(vaultRoot);
    await graph.build();
    cache = new SessionCache();
    watcher = new VaultWatcher(vaultRoot, graph, cache);
    watcher.start();

    const before = graph.nodeCount;

    // Create a non-markdown file
    await writeFile(join(vaultRoot, "notes/data.json"), '{"key": "value"}', "utf-8");
    await new Promise((r) => setTimeout(r, 1000));

    expect(graph.nodeCount).toBe(before);

    // Clean up
    await unlink(join(vaultRoot, "notes/data.json"));
    await new Promise((r) => setTimeout(r, 600));
  });

  it("skips the echo of a write OIL already indexed", { retry: 2 }, async () => {
    graph = new GraphIndex(vaultRoot);
    await graph.build();
    cache = new SessionCache();
    watcher = new VaultWatcher(vaultRoot, graph, cache);
    watcher.start();
    await new Promise((r) => setTimeout(r, 500));

    const notePath = "notes/self-written.md";
    const fullPath = join(vaultRoot, notePath);

    // Stand in for a write tool: write, then mark the resulting mtime the way
    // syncIndexes does. The graph is deliberately left un-indexed so that any
    // re-index by the watcher is observable.
    await writeFile(fullPath, `---\ntags: [self]\n---\n# Self Written\n`, "utf-8");
    cache.markSelfWrite(notePath, (await stat(fullPath)).mtimeMs);

    await new Promise((r) => setTimeout(r, 2000));
    expect(graph.getNode(notePath)).toBeUndefined();

    // A genuine external edit still gets picked up
    await writeFile(
      fullPath,
      `---\ntags: [self]\n---\n# Self Written\nEdited by hand.\n`,
      "utf-8",
    );

    let detected = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (graph.getNode(notePath)) {
        detected = true;
        break;
      }
    }
    expect(detected).toBe(true);

    await unlink(fullPath).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
  });
});

describe("VaultWatcher — coalescing a burst", () => {
  let watcher: VaultWatcher;
  let burstDir: string;

  afterEach(async () => {
    if (watcher) await watcher.stop();
    if (burstDir) await rm(burstDir, { recursive: true, force: true });
  });

  /**
   * A sync landing, a `git pull`, or a bulk rename writes many notes at once.
   * Each one used to get its own timer, its own re-index, and its own
   * whole-vault link resolve — so the cost of a burst was quadratic in the
   * worst case. These check the burst arrives as one batch.
   */
  it("applies a burst of writes as a single batch", { retry: 2 }, async () => {
    burstDir = await mkdtemp(join(tmpdir(), "oil-burst-"));
    const vault = join(burstDir, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");

    const graph = new GraphIndex(vault);
    await graph.build();

    const batches: number[] = [];
    const realUpdate = graph.updateNotes.bind(graph);
    graph.updateNotes = async (paths: readonly string[]) => {
      batches.push(paths.length);
      return realUpdate(paths);
    };

    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();
    await new Promise((r) => setTimeout(r, 300));

    const BURST = 12;
    for (let i = 0; i < BURST; i++) {
      await writeFile(join(vault, `burst-${i}.md`), `# Burst ${i}\n`, "utf-8");
    }

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (graph.nodeCount >= BURST + 1) break;
    }

    expect(graph.nodeCount).toBe(BURST + 1);
    // The burst may straddle a window boundary, but it must not degenerate into
    // one call per file.
    expect(batches.length).toBeLessThan(BURST);
    expect(batches.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(BURST);
  });

  it("collapses repeated writes to one path into a single update", { retry: 2 }, async () => {
    burstDir = await mkdtemp(join(tmpdir(), "oil-burst-repeat-"));
    const vault = join(burstDir, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "hot.md"), "# Hot\n\nv0\n", "utf-8");

    const graph = new GraphIndex(vault);
    await graph.build();

    let calls = 0;
    const realUpdate = graph.updateNotes.bind(graph);
    graph.updateNotes = async (paths: readonly string[]) => {
      calls++;
      return realUpdate(paths);
    };

    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();
    await new Promise((r) => setTimeout(r, 300));

    // Rewrite the same note repeatedly inside one debounce window.
    for (let i = 1; i <= 8; i++) {
      await writeFile(join(vault, "hot.md"), `# Hot\n\nv${i}\n`, "utf-8");
      await new Promise((r) => setTimeout(r, 20));
    }

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (graph.getNode("hot.md")?.title === "Hot" && calls > 0) break;
    }

    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(8);
  });

  it("clears a pending window on stop", async () => {
    burstDir = await mkdtemp(join(tmpdir(), "oil-burst-stop-"));
    const vault = join(burstDir, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");

    const graph = new GraphIndex(vault);
    await graph.build();
    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();

    await writeFile(join(vault, "pending.md"), "# Pending\n", "utf-8");
    await watcher.stop();

    expect(watcher.getStatus().pendingUpdates).toBe(0);
  });

  it("waits on stop for a batch already being applied", { retry: 2 }, async () => {
    burstDir = await mkdtemp(join(tmpdir(), "oil-burst-inflight-"));
    const vault = join(burstDir, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");

    const graph = new GraphIndex(vault);
    await graph.build();
    let entered = false;
    let open!: () => void;
    const gate = new Promise<void>((resolveFn) => (open = resolveFn));
    const realUpdate = graph.updateNotes.bind(graph);
    graph.updateNotes = async (paths: readonly string[]) => {
      entered = true;
      await gate;
      return realUpdate(paths);
    };

    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();
    await sleep(300);
    await writeFile(join(vault, "late.md"), "# Late\n", "utf-8");
    expect(await waitFor(() => entered, 10_000)).toBe(true);

    // The caller unloads the graph next; returning now would do that under the batch.
    let stopped = false;
    const stopping = watcher.stop().then(() => (stopped = true));
    await sleep(200);
    expect(stopped).toBe(false);
    open();
    await stopping;
    expect(graph.getNode("late.md")).toBeTruthy();
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

function rawEvents(watcher: VaultWatcher): NodeJS.EventEmitter {
  return (watcher as unknown as { watcher: NodeJS.EventEmitter }).watcher;
}

describe("VaultWatcher — attachments", () => {
  let watcher: VaultWatcher | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("holds no watch on files that can never be notes, and still sees notes beside them", { retry: 2 }, async () => {
    dir = await mkdtemp(join(tmpdir(), "oil-attachments-"));
    const vault = join(dir, "vault");
    await mkdir(join(vault, "notes"), { recursive: true });
    await mkdir(join(vault, "assets"), { recursive: true });
    await writeFile(join(vault, "notes", "a.md"), "# A\n", "utf-8");
    for (let i = 0; i < 5; i++) {
      await writeFile(join(vault, "notes", `pic${i}.png`), Buffer.alloc(64));
      await writeFile(join(vault, "assets", `pic${i}.png`), Buffer.alloc(64));
    }

    const graph = new GraphIndex(vault);
    await graph.build();
    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();

    const watched = (rawEvents(watcher) as unknown as {
      getWatched(): Record<string, string[]>;
    }).getWatched();
    const entries = Object.values(watched).flat();
    expect(entries).toContain("a.md");
    expect(entries).toContain("assets");
    expect(entries.filter((name) => name.endsWith(".png"))).toEqual([]);

    // A folder holding only attachments is still watched for the notes that land in it.
    await writeFile(join(vault, "assets", "late.md"), "# Late\n", "utf-8");
    expect(await waitFor(() => graph.getNode("assets/late.md") !== undefined, 10_000)).toBe(true);
  });
});

/**
 * Delete an empty directory with legacy Windows semantics, as older tools and
 * some sync engines do. While any handle is open the name stays listed as
 * "delete pending".
 */
function legacyDeleteDir(path: string): void {
  const script = `
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class OilLegacyDelete {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref byte info, uint size);
  public static void Run(string path) {
    // DELETE access, share all, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
    using (SafeFileHandle h = CreateFileW(path, 0x00010000, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      byte deleteFile = 1;
      // FileDispositionInfo, the pre-POSIX delete.
      if (!SetFileInformationByHandle(h, 4, ref deleteFile, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
[OilLegacyDelete]::Run($env:OIL_TEST_LEGACY_DELETE)
`;
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: { ...process.env, OIL_TEST_LEGACY_DELETE: path }, stdio: "pipe" },
  );
}

/**
 * On Windows a watch handle left on a deleted directory loops forever at tens
 * of thousands of events a second, pinning a core per handle. These cover the
 * two ways chokidar never closes such a handle by itself.
 */
describe("VaultWatcher — watches on deleted directories", () => {
  let watcher: VaultWatcher | undefined;
  let dir: string | undefined;

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function startOn(vault: string): Promise<{ graph: GraphIndex; watcher: VaultWatcher }> {
    const graph = new GraphIndex(vault);
    await graph.build();
    watcher = new VaultWatcher(vault, graph, new SessionCache());
    watcher.start();
    await watcher.whenReady();
    return { graph, watcher };
  }

  it.runIf(process.platform === "win32")(
    "closes the watch on a folder deleted with legacy semantics, then watches it again once recreated",
    { timeout: 60_000 },
    async () => {
      dir = await mkdtemp(join(tmpdir(), "oil-deadwatch-"));
      const vault = join(dir, "vault");
      await mkdir(join(vault, "gone"), { recursive: true });
      await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");
      const { graph, watcher: w } = await startOn(vault);

      let raw = 0;
      rawEvents(w).on("raw", () => raw++);

      legacyDeleteDir(join(vault, "gone"));

      expect(await waitFor(() => w.getStatus().released_dead_watches > 0, 10_000)).toBe(true);
      expect(w.getStatus().last_released_watch).toBe("gone");
      expect(w.getStatus().active).toBe(true);

      await sleep(300);
      const settled = raw;
      await sleep(1000);
      // Before the fix this was tens of thousands and never stopped.
      expect(raw - settled).toBeLessThan(100);
      // Closing the last handle lets the pending delete finish.
      expect(await readdir(vault)).not.toContain("gone");

      await mkdir(join(vault, "gone"));
      await writeFile(join(vault, "gone", "back.md"), "# Back\n", "utf-8");
      expect(await waitFor(() => graph.getNode("gone/back.md") !== undefined, 10_000)).toBe(true);
    },
  );

  it.runIf(process.platform === "win32")(
    "stops watching once the vault root itself is deleted",
    { timeout: 30_000 },
    async () => {
      dir = await mkdtemp(join(tmpdir(), "oil-deadroot-"));
      const vault = join(dir, "vault");
      await mkdir(vault, { recursive: true });
      await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");
      const { watcher: w } = await startOn(vault);

      await rm(vault, { recursive: true, force: true });

      expect(await waitFor(() => !w.getStatus().active, 10_000)).toBe(true);
      expect(w.getStatus().last_error).toMatch(/vault root is no longer readable/);
      expect(w.getStatus().last_released_watch).toBe(".");
    },
  );

  it("keeps watching a folder that can still be listed", { retry: 2 }, async () => {
    dir = await mkdtemp(join(tmpdir(), "oil-livewatch-"));
    const vault = join(dir, "vault");
    const folder = join(vault, "busy");
    await mkdir(folder, { recursive: true });
    await writeFile(join(vault, "seed.md"), "# Seed\n", "utf-8");
    const { graph, watcher: w } = await startOn(vault);

    // A self-rename and a burst past the storm threshold, as a sync might raise.
    const inner = rawEvents(w);
    inner.emit("raw", "rename", `\\\\?\\${folder}`, { watchedPath: folder });
    inner.emit("raw", "rename", folder, { watchedPath: folder });
    for (let i = 0; i < 6000; i++) inner.emit("raw", "change", `n${i}.md`, { watchedPath: folder });
    await sleep(300);

    expect(w.getStatus().released_dead_watches).toBe(0);
    expect(w.getStatus().active).toBe(true);

    await writeFile(join(folder, "still-seen.md"), "# Still seen\n", "utf-8");
    expect(await waitFor(() => graph.getNode("busy/still-seen.md") !== undefined, 10_000)).toBe(true);
  });
});
