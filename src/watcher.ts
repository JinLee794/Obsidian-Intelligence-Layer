/**
 * OIL — File watcher
 * Monitors the vault for changes and triggers incremental graph index updates.
 */

import { watch, type FSWatcher } from "chokidar";
import type { Stats } from "node:fs";
import { relative, join, resolve, isAbsolute } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { isAllowedFile } from "./vault.js";
import { normalizeNotePath, type GraphIndex } from "./graph.js";
import type { SessionCache } from "./cache.js";

/**
 * Raw events one watched directory may raise within a second before its handle
 * is health-checked. Real bursts stay far below this; a dead handle loops at
 * tens of thousands per second.
 */
const RAW_EVENT_STORM_PER_SEC = 5000;
/** Minimum gap between health checks of the same directory. */
const DEAD_WATCH_RECHECK_MS = 2000;
/** Longest `stop()` waits for a batch that is already being applied. */
const STOP_FLUSH_WAIT_MS = 5000;

/**
 * True when a raw event names the watched directory itself.
 *
 * Ordinary events carry a name relative to the watched directory. libuv on
 * Windows reports a watched directory that is being deleted as a `rename` of
 * its own absolute path, prefixed with `\\?\`.
 */
function isSelfEvent(evPath: string, watchedPath: string): boolean {
  let p = evPath;
  if (p.startsWith("\\\\?\\UNC\\")) p = `\\\\${p.slice(8)}`;
  else if (p.startsWith("\\\\?\\")) p = p.slice(4);
  return isAbsolute(p) && samePath(p, watchedPath);
}

function samePath(a: string, b: string): boolean {
  const x = resolve(a);
  const y = resolve(b);
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export class VaultWatcher {
  private watcher: FSWatcher | null = null;
  private vaultPath: string;
  private graph: GraphIndex;
  private cache: SessionCache;

  /**
   * chokidar does not report changes until its initial scan completes, which on
   * a large vault takes seconds. Edits made in that window are simply not seen,
   * so readiness is tracked and reported rather than assumed.
   */
  private _ready = false;
  private readyPromise: Promise<void> = Promise.resolve();
  /** Most recent watch fault, surfaced through get_health rather than thrown. */
  private lastError: string | null = null;

  /**
   * Changes seen but not yet applied, keyed by path so repeated events for the
   * same note collapse. Last event wins: an add followed by an unlink is an
   * unlink.
   */
  private pendingChanges = new Map<string, "add" | "change" | "unlink">();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushDeadline: NodeJS.Timeout | null = null;
  private readonly debounceMs = 300;
  /**
   * Longest a steady stream of events may defer a flush.
   *
   * The debounce restarts on every event, so a sync or a `git pull` writing
   * files continuously would otherwise postpone indexing until it finished.
   */
  private readonly maxDeferMs = 2000;
  /** Tail of the in-flight flush, so windows apply one after another. */
  private flushChain: Promise<void> = Promise.resolve();
  /** Flushes currently applying changes to the graph. */
  private flushing = 0;

  /** Watch handles closed because their directory was deleted underneath them. */
  private releasedWatches = 0;
  private lastReleasedWatch: string | null = null;
  private readonly checkingDirs = new Set<string>();
  private readonly lastDirCheck = new Map<string, number>();
  private rawWindowStart = 0;
  private readonly rawCounts = new Map<string, number>();

  constructor(
    vaultPath: string,
    graph: GraphIndex,
    cache: SessionCache,
  ) {
    this.vaultPath = vaultPath;
    this.graph = graph;
    this.cache = cache;
  }

  /**
   * Start watching the vault for file changes.
   */
  start(): void {
    if (this.watcher) return;

    this.watcher = watch(this.vaultPath, {
      // chokidar 4 dropped glob support, so `ignored` must be a predicate.
      // It is also handed absolute paths — testing a dot-segment pattern
      // against those would ignore the *entire* vault whenever the vault root
      // itself lives under a dotted directory (e.g. `~/MCAPS-IQ/.vault`),
      // silently disabling every graph and cache invalidation. Always decide
      // based on the path *relative to the vault root*.
      //
      // Files that can never be notes are skipped too. chokidar holds a handle
      // and a stat poller for every file it watches, so a vault full of
      // attachments cost one OS handle per image for nothing: change events on
      // them were discarded anyway. Directories and stat-less calls are never
      // skipped, or whole subtrees would go unwatched.
      ignored: (fullPath: string, stats?: Stats) =>
        this.shouldIgnore(fullPath) || (stats?.isFile() === true && !isAllowedFile(fullPath)),
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 100,
      },
    });

    this.watcher
      .on("add", (fullPath) => this.handleChange(fullPath, "add"))
      .on("change", (fullPath) => this.handleChange(fullPath, "change"))
      .on("unlink", (fullPath) => this.handleChange(fullPath, "unlink"))
      .on("raw", (event, evPath, details) => this.handleRaw(event, evPath, details))
      // chokidar emits `error` for EMFILE, ENOSPC and permission failures —
      // routine on a synced or virus-scanned vault. An EventEmitter with no
      // `error` listener *throws*, so omitting this turns a recoverable watch
      // fault into a dead MCP server. Degrade to a stale-but-serving index.
      .on("error", (err: unknown) => {
        this.lastError = err instanceof Error ? err.message : String(err);
        console.error(
          `[OIL] File watcher error (${this.lastError}) — vault changes may be missed until the next restart.`,
        );
      });

    this.readyPromise = new Promise((resolve) => {
      this.watcher?.on("ready", () => {
        this._ready = true;
        resolve();
      });
    });
  }

  /** Resolves once the initial scan is done and changes are actually observed. */
  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  /** True when no change is waiting to be applied and none is being applied. */
  get idle(): boolean {
    return this.pendingChanges.size === 0 && this.flushing === 0;
  }

  /**
   * Stop watching, and wait (bounded) for a batch already being applied.
   */
  async stop(): Promise<void> {
    // Timers first: a debounce firing while the watch closes would start a
    // flush after this returned.
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushDeadline) {
      clearTimeout(this.flushDeadline);
      this.flushDeadline = null;
    }
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    this._ready = false;
    this.readyPromise = Promise.resolve();
    this.pendingChanges.clear();
    this.rawCounts.clear();
    this.lastDirCheck.clear();
    // A caller about to unload the graph must not do it under a batch that is
    // still writing to it. Bounded so a hung read cannot hold up shutdown.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.flushChain.catch(() => {}),
      new Promise<void>((resolveFn) => {
        timer = setTimeout(resolveFn, STOP_FLUSH_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  getStatus(): {
    backend: "chokidar";
    active: boolean;
    ready: boolean;
    pendingUpdates: number;
    last_error: string | null;
    released_dead_watches: number;
    last_released_watch: string | null;
  } {
    return {
      backend: "chokidar",
      active: this.watcher !== null,
      ready: this._ready,
      pendingUpdates: this.pendingChanges.size,
      last_error: this.lastError,
      released_dead_watches: this.releasedWatches,
      last_released_watch: this.lastReleasedWatch,
    };
  }

  /**
   * Spot a watch handle left on a deleted directory.
   *
   * On Windows, libuv re-arms a directory watch after reporting its deletion,
   * and the re-arm fails at once, so a handle on a deleted directory loops at
   * tens of thousands of events a second and pins a core. chokidar closes it
   * only once the parent listing drops the name. That never happens when the
   * vault root itself is deleted. It also never happens when the directory was
   * deleted with legacy semantics, because the open handle keeps the name in
   * place as "delete pending". The loop then lasts as long as the process.
   */
  private handleRaw(event: string, evPath: string | null | undefined, details: unknown): void {
    const watchedPath = (details as { watchedPath?: unknown } | null | undefined)?.watchedPath;
    if (typeof watchedPath !== "string") return;

    if (event === "rename" && evPath && isSelfEvent(evPath, watchedPath)) {
      void this.checkWatchedDirectory(watchedPath);
      return;
    }

    // Backstop for loops that do not carry the self-rename signature.
    const now = Date.now();
    if (now - this.rawWindowStart >= 1000) {
      this.rawWindowStart = now;
      this.rawCounts.clear();
    }
    const count = (this.rawCounts.get(watchedPath) ?? 0) + 1;
    this.rawCounts.set(watchedPath, count);
    if (count === RAW_EVENT_STORM_PER_SEC) void this.checkWatchedDirectory(watchedPath);
  }

  /** Close the watch on a directory only if it can no longer be listed. */
  private async checkWatchedDirectory(dirPath: string): Promise<void> {
    if (this.checkingDirs.has(dirPath)) return;
    const last = this.lastDirCheck.get(dirPath);
    if (last !== undefined && Date.now() - last < DEAD_WATCH_RECHECK_MS) return;

    this.checkingDirs.add(dirPath);
    try {
      // Still listable means a genuine burst, so keep watching it.
      await readdir(dirPath);
    } catch (err) {
      await this.releaseDeadWatch(dirPath, err);
    } finally {
      this.checkingDirs.delete(dirPath);
      this.lastDirCheck.set(dirPath, Date.now());
    }
  }

  private async releaseDeadWatch(dirPath: string, err: unknown): Promise<void> {
    const watcher = this.watcher;
    if (!watcher) return;

    const code = (err as NodeJS.ErrnoException | null)?.code ?? "unreadable";
    const rel = normalizeNotePath(relative(this.vaultPath, dirPath)) || ".";
    this.releasedWatches++;
    this.lastReleasedWatch = rel;

    if (samePath(dirPath, this.vaultPath)) {
      await this.stop();
      this.lastError = `vault root is no longer readable (${code}); file watching stopped`;
      console.error(`[OIL] File watcher error (${this.lastError}).`);
      return;
    }

    // `_closePath` closes the handle without adding the path to chokidar's
    // ignore list, so a folder recreated under the same name is watched again.
    const internals = watcher as unknown as { _closePath?: (path: string) => void };
    if (typeof internals._closePath === "function") internals._closePath(dirPath);
    else watcher.unwatch(dirPath);
    console.error(
      `[OIL] Closed the file watch on deleted folder "${rel}" (${code}) to stop a busy event loop.`,
    );
  }

  /**
   * Decide whether a watched path should be skipped.
   *
   * Evaluated against the vault-relative path so that dotted segments in the
   * vault root (a very common Obsidian layout, e.g. `<repo>/.vault`) do not
   * cause every file in the vault to be ignored.
   */
  private shouldIgnore(fullPath: string): boolean {
    const rel = normalizeNotePath(relative(this.vaultPath, fullPath));
    if (rel === "") return false; // the vault root itself
    if (rel.startsWith("../")) return true; // outside the vault
    return rel
      .split("/")
      .some((segment) => segment.startsWith(".") || segment === "node_modules");
  }

  /**
   * Handle a file change event with debouncing.
   *
   * Events are collected into a single window rather than each path getting its
   * own timer. A burst — a sync landing, a `git pull`, a bulk rename — then costs
   * one pass over the changed notes and one search invalidation, instead of one
   * of each per file.
   */
  private handleChange(
    fullPath: string,
    event: "add" | "change" | "unlink",
  ): void {
    if (!isAllowedFile(fullPath)) return;

    // `relative()` yields backslashes on Windows; the graph and session cache
    // are both keyed on POSIX-style vault paths, so normalize before dispatch.
    const notePath = normalizeNotePath(relative(this.vaultPath, fullPath));

    this.pendingChanges.set(notePath, event);

    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flushChanges(), this.debounceMs);

    // A continuous stream keeps resetting the debounce above, so cap how long
    // the vault is allowed to stay stale.
    if (!this.flushDeadline) {
      this.flushDeadline = setTimeout(() => void this.flushChanges(), this.maxDeferMs);
    }
  }

  /**
   * Apply every change collected in the current window.
   *
   * Serialized: a burst arriving mid-flush queues behind the one in flight
   * rather than mutating the graph underneath it.
   */
  private flushChanges(): Promise<void> {
    this.flushChain = this.flushChain.then(
      () => this.runFlushCounted(),
      () => this.runFlushCounted(),
    );
    return this.flushChain;
  }

  private async runFlushCounted(): Promise<void> {
    this.flushing++;
    try {
      await this.runFlush();
    } finally {
      this.flushing--;
    }
  }

  private async runFlush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushDeadline) {
      clearTimeout(this.flushDeadline);
      this.flushDeadline = null;
    }

    const batch = [...this.pendingChanges];
    this.pendingChanges.clear();
    if (batch.length === 0) return;

    const removed: string[] = [];
    const updated: string[] = [];

    for (const [notePath, event] of batch) {
      if (event === "unlink") {
        removed.push(notePath);
        continue;
      }
      if (await this.isOwnEcho(notePath)) continue;
      updated.push(notePath);
    }

    if (removed.length === 0 && updated.length === 0) return;

    // Invalidate session cache first (always safe)
    for (const notePath of [...removed, ...updated]) {
      this.cache.invalidateNote(notePath);
    }

    if (removed.length > 0) {
      this.graph.removeNotes(removed);
    }
    if (updated.length > 0) {
      await this.graph.updateNotes(updated);
    }
    // Search indexes catch up from graph.changesSince() on their next query,
    // so a burst of external edits is patched in one pass, not rebuilt.
  }

  /**
   * True when this event is the echo of a write OIL just made and already
   * re-indexed inline. Matched on mtime, so an external edit landing on the
   * same path between the two is still picked up.
   */
  private async isOwnEcho(notePath: string): Promise<boolean> {
    try {
      const { mtimeMs } = await stat(join(this.vaultPath, notePath));
      return this.cache.consumeSelfWrite(notePath, mtimeMs);
    } catch {
      return false;
    }
  }
}
