/**
 * OIL — Graph index engine
 * Wikilink parser, backlink computation, tag index, N-hop traversal.
 * Built at startup, updated incrementally via file watcher.
 * Persisted to _oil-graph.json for fast restart.
 */

import { readFile, writeFile, rename, unlink, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, basename, extname } from "node:path";
import matter from "gray-matter";
import type {
  BrokenLink,
  GraphNode,
  GraphStats,
  NoteRef,
  RelatedNoteRef,
  TagCount,
} from "./types.js";
import { listAllNotes, extractWikilinks, normalizeWikilinkTarget, isAllowedFile, normalizeLineEndings } from "./vault.js";
import { findConflictCopies, removeFiles, sameMtime, sweepStaleTemps } from "./sidecar-sync.js";

/** Extensions a wikilink may carry and still target an indexed note. */
const MARKDOWN_LINK_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

// ─── Persisted Graph Format ───────────────────────────────────────────────────

interface PersistedGraphNode {
  path: string;
  title: string;
  tags: string[];
  headings: string[];
  bodySnippet?: string;
  frontmatter: Record<string, unknown>;
  rawOutLinks: string[];
  lastModified: number;
}

interface PersistedGraph {
  version: 1 | 2;
  builtAt: string;
  nodes: PersistedGraphNode[];
}

/** A note read from disk, not yet folded into the index. */
interface ParsedNote {
  path: string;
  mtimeMs: number;
  title: string;
  wikilinks: string[];
  tags: string[];
  headings: string[];
  bodySnippet: string;
  frontmatter: Record<string, unknown>;
}

/**
 * How many vault files to have open at once.
 *
 * Indexing is latency-bound rather than CPU-bound — on a synced or network
 * vault a single stat or read costs tens of milliseconds — so the work wants to
 * be overlapped. Bounded because an unbounded fan-out over a large vault
 * exhausts file descriptors (EMFILE), which is the failure this server is least
 * able to afford.
 */
const IO_CONCURRENCY = 32;

/**
 * Notes to re-index between checkpoint saves.
 *
 * Small enough that a session ending mid-rebuild loses seconds of work rather
 * than all of it; large enough that the save itself stays a rounding error.
 */
const CHECKPOINT_EVERY = 500;

/**
 * Longest a rebuild may run without persisting anything.
 *
 * The note threshold alone assumes a rebuild rate. Where that assumption fails
 * — large notes, a slow disk, an on-access virus scanner — a short session can
 * end having saved nothing at all, and repeat the same work on every connect.
 * Two seconds is well inside the window a client allows between disconnecting
 * and killing the process.
 */
const CHECKPOINT_INTERVAL_MS = 2000;

/**
 * Notes re-read per batch.
 *
 * Decoupled from the checkpoint thresholds so that progress can be measured
 * often enough for a time-based checkpoint to be responsive.
 */
const BATCH_SIZE = 128;

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ─── Graph Index ──────────────────────────────────────────────────────────────

/**
 * Vault note paths are canonically POSIX-style (Obsidian convention), but
 * `path.relative()` on Windows returns backslashes. Normalizing at every
 * index boundary keeps watcher-driven updates matching the indexed keys.
 */
export function normalizeNotePath(notePath: string): string {
  return notePath.replace(/\\/g, "/");
}

/**
 * Read Obsidian frontmatter aliases. Obsidian accepts both `aliases` and the
 * singular `alias`, as either a scalar or a list, and OIL matches frontmatter
 * keys case-insensitively — so all of those spellings resolve here.
 */
export function readAliases(frontmatter: Record<string, unknown>): string[] {
  if (!frontmatter || typeof frontmatter !== "object") return [];

  const aliases: string[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    const normalized = key.toLowerCase();
    if (normalized !== "aliases" && normalized !== "alias") continue;

    const candidates = Array.isArray(value) ? value : [value];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const trimmed = candidate.trim();
      if (trimmed) aliases.push(trimmed);
    }
  }
  return aliases;
}

/**
 * True when a wikilink target names a non-markdown file — an attachment embed
 * such as `![[diagram.png]]`. A bare title like "Jin Lee (HLS US SE)" has no
 * extension and is never mistaken for one.
 */
function isAttachmentTarget(target: string): boolean {
  const ext = extname(target).toLowerCase();
  return ext !== "" && !MARKDOWN_LINK_EXTENSIONS.has(ext);
}

export class GraphIndex {
  /** path → GraphNode */
  private nodes = new Map<string, GraphNode>();
  /** tag → set of note paths */
  private tagIndex = new Map<string, Set<string>>();
  /** title (lowercase) → path — for resolving wikilinks by title */
  private titleIndex = new Map<string, string>();
  /**
   * Set while the set of names a wikilink can resolve through has changed but
   * the whole-vault resolve that change demands has not run yet.
   *
   * A note's body can be rewritten without affecting how any *other* note's
   * links resolve; its title or filename changing, or the note appearing or
   * disappearing, can affect all of them. Telling those two apart is what lets
   * an ordinary edit skip the full pass.
   *
   * Sticky, rather than a counter compared across an update, because a removal
   * raises it *before* the next batch starts: a batch snapshotting a counter on
   * entry would take that snapshot after the bump, see no difference, and skip
   * the very resolve the removal needed.
   */
  private _namesDirty = false;
  /**
   * Names given up by a removal or a retitle that another live note may still
   * answer to. Recorded rather than chased down there and then, so a bulk
   * delete pays one pass over the vault instead of one per file.
   */
  private orphanedNames = new Set<string>();
  /**
   * frontmatter alias (lowercase) → path. Kept separate from titleIndex so a
   * real filename or H1 title always wins over another note's alias, whatever
   * order notes happen to be indexed in.
   */
  private aliasIndex = new Map<string, string>();
  /** Aliases given up by an edit or removal; the alias analogue of `orphanedNames`. */
  private orphanedAliases = new Set<string>();
  /** path → raw wikilink targets (before resolution) — kept for persistence */
  private rawOutLinks = new Map<string, string[]>();
  /** path → file mtime (ms) — for incremental rebuild */
  private fileMtimes = new Map<string, number>();

  private vaultPath: string;
  private _lastIndexed: Date = new Date();
  private _building = false;
  private _version = 0;
  /** Mutations not yet persisted. Drives save-on-shutdown. */
  private _dirty = false;
  /** Set by `unload()`; blocks saves until the graph is loaded again. */
  private _unloaded = false;

  /**
   * Recent per-note mutations, so a derived index can refresh only what moved.
   * Bounded: past the limit the oldest entries are dropped and anyone lagging
   * that far is told to rebuild, which is cheaper than tracking forever.
   */
  private mutationLog: Array<{ version: number; path: string }> = [];
  private static readonly MUTATION_LOG_LIMIT = 2048;
  /** Deltas below this version have been discarded or invalidated wholesale. */
  private logFloor = 0;

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
  }

  get lastIndexed(): Date {
    return this._lastIndexed;
  }

  get nodeCount(): number {
    return this.nodes.size;
  }

  /**
   * Bumped by every mutation. Derived indexes (search) key their caches on it —
   * node count alone cannot detect an in-place content edit.
   */
  get version(): number {
    return this._version;
  }

  /** True while a build or incremental update is in progress. */
  get building(): boolean {
    return this._building;
  }

  /**
   * True when the in-memory index holds work that is not on disk.
   *
   * Indexing that is never persisted is indexing that runs again next session,
   * so callers save on the way out rather than discarding it.
   */
  get dirty(): boolean {
    return this._dirty;
  }

  /** True after `unload()` until the next `build()` or `loadFromDisk()`. */
  get unloaded(): boolean {
    return this._unloaded;
  }

  /** Persist only if there is something to persist. */
  async flush(graphIndexFile: string): Promise<boolean> {
    if (!this._dirty || this._unloaded) return false;
    await this.saveToDisk(graphIndexFile);
    return true;
  }

  /**
   * Drop every in-memory node so an idle session stops holding the vault.
   *
   * Callers flush first. Until the next load, saves are refused: an emptied
   * graph written over `_oil-graph.json` would cost every session a full
   * rebuild. The version is bumped so derived indexes cannot serve stale hits.
   */
  unload(): void {
    this._version++;
    this.nodes.clear();
    this.tagIndex.clear();
    this.titleIndex.clear();
    this.aliasIndex.clear();
    this.rawOutLinks.clear();
    this.fileMtimes.clear();
    this.orphanedNames.clear();
    this.orphanedAliases.clear();
    this._namesDirty = false;
    this.resetMutationLog();
    this._dirty = false;
    this._unloaded = true;
  }

  private recordMutation(path: string): void {
    this._dirty = true;
    this.mutationLog.push({ version: this._version, path });
    if (this.mutationLog.length > GraphIndex.MUTATION_LOG_LIMIT) {
      const dropped = this.mutationLog.splice(
        0,
        this.mutationLog.length - GraphIndex.MUTATION_LOG_LIMIT,
      );
      this.logFloor = dropped[dropped.length - 1].version;
    }
  }

  /** Forget the delta history — callers at any earlier version must rebuild. */
  private resetMutationLog(): void {
    this.mutationLog.length = 0;
    this.logFloor = this._version;
  }

  /**
   * Notes mutated since `sinceVersion`, or null when that delta is no longer
   * available and the caller has to rebuild from scratch.
   *
   * A path is returned whether it was added, edited or deleted; callers are
   * expected to re-read the node and treat a missing one as a removal.
   */
  changesSince(sinceVersion: number): string[] | null {
    if (sinceVersion < this.logFloor) return null;
    if (sinceVersion >= this._version) return [];

    const paths = new Set<string>();
    for (const entry of this.mutationLog) {
      if (entry.version > sinceVersion) paths.add(entry.path);
    }
    return [...paths];
  }

  // ─── Full Index Build ───────────────────────────────────────────────────

  /**
   * Build the complete graph index by parsing all markdown files.
   */
  async build(): Promise<void> {
    this._building = true;
    this._unloaded = false;
    this._version++;
    this.nodes.clear();
    this.tagIndex.clear();
    this.titleIndex.clear();
    this.aliasIndex.clear();
    this.rawOutLinks.clear();
    this.fileMtimes.clear();
    this.resetMutationLog();

    const notePaths = await listAllNotes(this.vaultPath);

    // Phase 1: Read all notes in parallel, then fold them in list order so the
    // result does not depend on which read finished first.
    const parsed = await mapWithConcurrency(notePaths, IO_CONCURRENCY, (notePath) =>
      this.readNote(notePath),
    );
    for (const note of parsed) {
      if (note) this.applyNote(note);
    }

    // Phase 2: Resolve wikilinks → paths and compute backlinks
    this.resolveLinks();
    this.orphanedNames.clear();
    this.orphanedAliases.clear();
    this._namesDirty = false;

    this._lastIndexed = new Date();
    this._building = false;
  }

  /**
   * Parse a single note and add it to the index.
   */
  private async indexNote(notePath: string): Promise<void> {
    const parsed = await this.readNote(notePath);
    if (parsed) this.applyNote(parsed);
  }

  /**
   * Read and parse a note without touching the index.
   *
   * Split from the mutation half so many notes can be read at once: vault IO is
   * latency-bound, and doing it one note at a time is what made indexing scale
   * with vault size. Returns null for anything unreadable — a file that
   * disappeared mid-walk is normal, not an error.
   */
  private async readNote(notePath: string): Promise<ParsedNote | null> {
    try {
      const fullPath = join(this.vaultPath, notePath);
      const [raw, fileStat] = await Promise.all([
        readFile(fullPath, "utf-8"),
        stat(fullPath).catch(() => null),
      ]);
      // Normalize CRLF up front — heading/tag regexes below use `.` and `$`,
      // neither of which tolerates a trailing "\r".
      const { data: frontmatter, content } = matter(normalizeLineEndings(raw));

      return {
        path: notePath,
        mtimeMs: fileStat?.mtimeMs ?? Date.now(),
        title: this.extractTitle(notePath, content),
        wikilinks: extractWikilinks(content),
        tags: this.extractTags(frontmatter, content),
        headings: this.extractHeadings(content),
        bodySnippet: content.slice(0, 10_000),
        frontmatter: frontmatter as Record<string, unknown>,
      };
    } catch {
      // Skip files that can't be read or parsed
      return null;
    }
  }

  /**
   * Fold a parsed note into the index.
   *
   * Synchronous on purpose: callers apply in a stable order so that a title
   * collision between two notes resolves the same way on every run, whichever
   * read happened to finish first.
   */
  private applyNote(parsed: ParsedNote): void {
    const notePath = parsed.path;

    this.fileMtimes.set(notePath, parsed.mtimeMs);

    this._version++;
    this.recordMutation(notePath);

    // Store raw wikilink targets for persistence
    this.rawOutLinks.set(notePath, parsed.wikilinks);

    const node: GraphNode = {
      path: notePath,
      title: parsed.title,
      tags: parsed.tags,
      headings: parsed.headings,
      bodySnippet: parsed.bodySnippet,
      frontmatter: parsed.frontmatter,
      outLinks: new Set(parsed.wikilinks), // Temporarily stores link targets (names)
      inLinks: new Set(),
    };

    this.nodes.set(notePath, node);

    // Index by title for wikilink resolution
    this.indexTitle(parsed.title.toLowerCase(), notePath);
    // Also index by filename without extension
    const fileName = basename(notePath, extname(notePath));
    this.indexTitle(fileName.toLowerCase(), notePath);
    // Obsidian resolves `[[alias]]` via frontmatter aliases — mirror that.
    this.indexAliases(notePath, parsed.frontmatter as Record<string, unknown>);

    // Build tag index
    for (const tag of parsed.tags) {
      let paths = this.tagIndex.get(tag);
      if (!paths) {
        paths = new Set();
        this.tagIndex.set(tag, paths);
      }
      paths.add(notePath);
    }
  }

  /**
   * Resolve wikilink targets from names to paths, and compute backlinks.
   *
   * Resolution reads from `rawOutLinks`, not from `node.outLinks`. The latter
   * has already been rewritten from names to paths by any earlier pass, with
   * whatever failed to resolve dropped — so re-resolving from it could never
   * recover a link that dangled at build time, and the index diverged
   * permanently from a rebuild once a link's target arrived late.
   */
  private resolveLinks(): void {
    for (const path of this.nodes.keys()) {
      this.resolveLinksForNote(path);
    }
  }

  /** Resolve just these notes' wikilinks, updating their targets' backlinks. */
  private resolveLinksFor(notePaths: readonly string[]): void {
    for (const notePath of notePaths) {
      this.resolveLinksForNote(notePath);
    }
  }

  private resolveLinksForNote(notePath: string): void {
    const node = this.nodes.get(notePath);
    if (!node) return;

    const resolvedLinks = new Set<string>();
    for (const linkTarget of this.rawOutLinks.get(notePath) ?? node.outLinks) {
      const resolved = this.resolveWikilink(linkTarget);
      if (!resolved) continue;
      resolvedLinks.add(resolved);
      this.nodes.get(resolved)?.inLinks.add(notePath);
    }

    node.outLinks = resolvedLinks;
  }

  /**
   * Register a note's frontmatter aliases so `[[alias]]` resolves to it.
   */
  private indexAliases(
    notePath: string,
    frontmatter: Record<string, unknown>,
  ): void {
    for (const alias of readAliases(frontmatter)) {
      const key = alias.toLowerCase();
      if (this.aliasIndex.get(key) === notePath) continue;
      this.aliasIndex.set(key, notePath);
      this._namesDirty = true;
    }
  }

  /** Drop aliases this note claims, other than those in `keep`. */
  private unindexAliases(
    notePath: string,
    frontmatter: Record<string, unknown>,
    keep: ReadonlySet<string> = new Set(),
  ): void {
    for (const alias of readAliases(frontmatter)) {
      const key = alias.toLowerCase();
      if (keep.has(key) || this.aliasIndex.get(key) !== notePath) continue;
      this.aliasIndex.delete(key);
      this.orphanedAliases.add(key);
      this._namesDirty = true;
    }
  }

  /**
   * Resolve a wikilink target to a note path.
   * Tries: exact path match → title match → filename match → frontmatter alias.
   */
  private resolveWikilink(target: string): string | undefined {
    // Direct path match (e.g., "Customers/Contoso")
    const withExt = target.endsWith(".md") ? target : `${target}.md`;
    if (this.nodes.has(withExt)) return withExt;

    // Title/filename match
    const byTitle = this.titleIndex.get(target.toLowerCase());
    if (byTitle) return byTitle;

    // Frontmatter alias match
    return this.aliasIndex.get(target.toLowerCase());
  }

  // ─── Incremental Updates ────────────────────────────────────────────────

  /**
   * Re-index a single note after it changes on disk.
   */
  async updateNote(notePath: string): Promise<void> {
    await this.updateNotes([notePath]);
  }

  /**
   * Re-index a batch of notes, resolving links once for the whole batch.
   *
   * This used to be one note at a time, and each one triggered a full
   * whole-vault backlink resolve — measured at 85% of the cost of an edit on a
   * 6,000-note vault, and paid again for every file in a burst. A `git pull` or
   * a sync touching 200 notes therefore cost 200 whole-vault resolves.
   *
   * Two things fix that. The batch resolves once rather than once per note; and
   * where the batch has not changed any note's title or filename — an ordinary
   * body edit, which is nearly every edit — only the edited notes' own links can
   * have changed meaning, so the resolve is confined to them. Everyone else's
   * backlinks are left standing rather than cleared and rebuilt.
   */
  async updateNotes(notePaths: readonly string[]): Promise<void> {
    const keys = [...new Set(notePaths.map((p) => normalizeNotePath(p)))];
    if (keys.length === 0) return;

    const parsed = await mapWithConcurrency(keys, IO_CONCURRENCY, (key) => this.readNote(key));

    const touched: string[] = [];

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const note = parsed[i];

      if (!note) {
        // Unreadable or gone: fall back to a plain removal, which also detaches
        // it from every note that linked to it. Deferred, so a batch of them
        // resolves once at the end rather than once apiece.
        this.removeNoteDeferred(key);
        continue;
      }

      // Other notes' links to this one are unaffected by its contents being
      // rewritten, so they are carried across rather than destroyed and
      // rebuilt. Detaching only the *outgoing* half is what makes this cheap.
      const existing = this.nodes.get(key);
      const inherited = existing ? new Set(existing.inLinks) : null;
      if (existing) {
        this.detachOutLinks(key, existing);
        // A renamed note must give up the name it used to answer to. Only when
        // it actually changed, so that the ordinary body edit leaves the epoch
        // untouched and keeps the cheap path.
        const previousTitle = existing.title.toLowerCase();
        if (previousTitle !== note.title.toLowerCase()) {
          this.unindexTitle(previousTitle, key);
        }
        const nextAliases = new Set(
          readAliases(note.frontmatter as Record<string, unknown>).map((a) => a.toLowerCase()),
        );
        this.unindexAliases(key, existing.frontmatter as Record<string, unknown>, nextAliases);
      }

      this.applyNote(note);
      if (inherited) {
        const refreshed = this.nodes.get(key);
        if (refreshed) refreshed.inLinks = inherited;
      }
      touched.push(key);
    }

    if (this._namesDirty) {
      // A name entered or left the index, so links anywhere in the vault may
      // resolve differently now. Nothing less than a full pass is correct.
      this.resolveAllBacklinks();
    } else {
      this.resolveLinksFor(touched);
    }
  }

  /**
   * Detach a note's outgoing links without disturbing its incoming ones.
   *
   * The tag index goes too, since `applyNote` will re-add both from the freshly
   * parsed note.
   */
  private detachOutLinks(notePath: string, node: GraphNode): void {
    for (const targetPath of node.outLinks) {
      this.nodes.get(targetPath)?.inLinks.delete(notePath);
    }
    for (const tag of node.tags) {
      this.tagIndex.get(tag)?.delete(notePath);
    }
  }

  /**
   * Remove a note from the index.
   */
  removeNote(notePath: string): void {
    this.removeNotes([notePath]);
  }

  /**
   * Remove a batch of notes, resolving once for the whole batch.
   *
   * A removal can change what a wikilink points at — it frees the names the
   * note answered to — so it needs the whole-vault pass. Taking it once per
   * batch rather than once per note is what keeps a bulk delete off the
   * O(vault)-per-file path that a burst of edits already avoids.
   */
  removeNotes(notePaths: readonly string[]): void {
    for (const notePath of notePaths) {
      this.removeNoteDeferred(notePath);
    }
    this.settleNameChanges();
  }

  /** Remove without settling names — for callers that resolve once at the end. */
  private removeNoteDeferred(notePath: string): void {
    const key = normalizeNotePath(notePath);
    const node = this.nodes.get(key);
    if (!node) return;
    this.removeNodeInternal(key, node);
  }

  private removeNodeInternal(notePath: string, node: GraphNode): void {
    this._version++;
    this.recordMutation(notePath);

    // Remove from tag index
    for (const tag of node.tags) {
      this.tagIndex.get(tag)?.delete(notePath);
    }

    // Remove backlinks pointing to this note
    for (const targetPath of node.outLinks) {
      this.nodes.get(targetPath)?.inLinks.delete(notePath);
    }

    // Remove incoming link references from source nodes
    for (const sourcePath of node.inLinks) {
      this.nodes.get(sourcePath)?.outLinks.delete(notePath);
    }

    this.nodes.delete(notePath);
    this.rawOutLinks.delete(notePath);
    this.fileMtimes.delete(notePath);
    // Clean title index
    const title = node.title.toLowerCase();
    this.unindexTitle(title, notePath);
    const fileName = basename(notePath, extname(notePath)).toLowerCase();
    this.unindexTitle(fileName, notePath);
    this.unindexAliases(notePath, node.frontmatter as Record<string, unknown>);
  }

  /**
   * Record a name that a wikilink may resolve through.
   *
   * Routed through here so the epoch can be bumped, which is what tells a
   * single-note update whether it is allowed to take the cheap path: while the
   * set of resolvable names is unchanged, no *other* note's links can have
   * started or stopped resolving, so only the edited note's own links need
   * revisiting.
   */
  private indexTitle(key: string, notePath: string): void {
    if (this.titleIndex.get(key) === notePath) return;
    this.titleIndex.set(key, notePath);
    this._namesDirty = true;
  }

  /** Drop a name, if this note is the one currently claiming it. */
  private unindexTitle(key: string, notePath: string): void {
    if (this.titleIndex.get(key) !== notePath) return;
    this.titleIndex.delete(key);
    // Another note may answer to this name and be waiting to inherit it.
    this.orphanedNames.add(key);
    this._namesDirty = true;
  }

  /**
   * Give away names that a removal or a retitle left unclaimed but which other
   * live notes still answer to.
   *
   * Only one note can own a name, so the index stores the claimant and nothing
   * else. That makes losing the claimant indistinguishable from the name never
   * having existed, and strands every link pointing at it: a rebuild resolves
   * them to the surviving note, while the live index resolved them nowhere and
   * never recovered, because no later edit revisits a name it does not hold.
   *
   * One pass over the vault per batch rather than a search per removal, so a
   * bulk delete costs what a single one does. Notes are visited in insertion
   * order and the last match wins, which is the rule a build from scratch uses;
   * where insertion order has itself drifted from disk order, so does the pick,
   * but only between notes that are equally valid answers to the name.
   */
  private reclaimOrphanedNames(): void {
    const unclaimed = new Set(
      [...this.orphanedNames].filter((name) => !this.titleIndex.has(name)),
    );
    const unclaimedAliases = new Set(
      [...this.orphanedAliases].filter((name) => !this.aliasIndex.has(name)),
    );
    this.orphanedNames.clear();
    this.orphanedAliases.clear();
    if (unclaimed.size === 0 && unclaimedAliases.size === 0) return;

    for (const [notePath, node] of this.nodes) {
      if (unclaimed.size > 0) {
        const title = node.title.toLowerCase();
        if (unclaimed.has(title)) this.indexTitle(title, notePath);
        const fileName = basename(notePath, extname(notePath)).toLowerCase();
        if (fileName !== title && unclaimed.has(fileName)) this.indexTitle(fileName, notePath);
      }
      if (unclaimedAliases.size > 0) {
        for (const alias of readAliases(node.frontmatter as Record<string, unknown>)) {
          const key = alias.toLowerCase();
          if (unclaimedAliases.has(key)) this.aliasIndex.set(key, notePath);
        }
      }
    }
  }

  /** Run the whole-vault resolve an outstanding name change requires. */
  private settleNameChanges(): void {
    if (this._namesDirty) this.resolveAllBacklinks();
  }

  /**
   * Recompute all backlinks from scratch (used after incremental updates).
   */
  private resolveAllBacklinks(): void {
    // Names first: a link cannot resolve through a name no note claims, so
    // re-homing has to happen before anything is resolved against the index.
    this.reclaimOrphanedNames();
    // Clear all backlinks
    for (const node of this.nodes.values()) {
      node.inLinks.clear();
    }
    // Recompute
    this.resolveLinks();
    this._namesDirty = false;
  }

  // ─── Persistence ─────────────────────────────────────────────────────

  /**
   * Save the graph index to disk for fast restart.
   */
  async saveToDisk(graphIndexFile: string): Promise<void> {
    if (this._unloaded) {
      console.error("[OIL] Graph index not saved: the graph is unloaded.");
      return;
    }
    // A change landing while the file is written is not in it, so it must
    // leave the graph dirty for the next flush.
    const savedVersion = this._version;
    const persistedNodes: PersistedGraphNode[] = [];
    for (const [path, node] of this.nodes) {
      persistedNodes.push({
        path,
        title: node.title,
        tags: node.tags,
        headings: node.headings,
        bodySnippet: node.bodySnippet,
        frontmatter: node.frontmatter,
        rawOutLinks: this.rawOutLinks.get(path) ?? [],
        lastModified: this.fileMtimes.get(path) ?? 0,
      });
    }

    const data: PersistedGraph = {
      version: 2,
      builtAt: this._lastIndexed.toISOString(),
      nodes: persistedNodes,
    };

    // Write-then-rename: a plain writeFile truncates the file first, so a
    // second OIL instance reading concurrently sees partial JSON and discards
    // the index, forcing a full rebuild. Rename is atomic for readers.
    const fullPath = join(this.vaultPath, graphIndexFile);
    const tmpPath = `${fullPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(data), "utf-8");
      // Windows fails the rename with EPERM while another instance has the
      // index open for reading; that clears in milliseconds.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(tmpPath, fullPath);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if ((code !== "EPERM" && code !== "EACCES") || attempt >= 4) throw err;
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        }
      }
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    await sweepStaleTemps(fullPath);
    await this.removeConflictCopies(graphIndexFile);
    if (this._version === savedVersion) this._dirty = false;
    console.error(`[OIL] Graph index saved: ${persistedNodes.length} nodes.`);
  }

  /**
   * Delete sync-conflict copies of the persisted graph.
   *
   * The graph is derived entirely from the notes and revalidated against them
   * on every start, so a forked copy holds nothing the canonical file cannot
   * recover — it is only bloat. A candidate is removed only once it parses as a
   * graph index, so a user file that merely shares the name is left alone.
   */
  async removeConflictCopies(graphIndexFile: string): Promise<number> {
    const copies = await findConflictCopies(join(this.vaultPath, graphIndexFile));
    const ours: string[] = [];
    for (const copy of copies) {
      try {
        const data = JSON.parse(await readFile(copy, "utf-8")) as Partial<PersistedGraph>;
        if (typeof data.version === "number" && Array.isArray(data.nodes)) ours.push(copy);
      } catch {
        // Not ours, or unreadable — leave it.
      }
    }
    const removed = await removeFiles(ours);
    if (removed > 0) {
      console.error(`[OIL] Removed ${removed} sync-conflict cop${removed === 1 ? "y" : "ies"} of the graph index.`);
    }
    return removed;
  }

  /**
   * Load the graph index from disk. Returns true if loaded successfully.
   */
  async loadFromDisk(graphIndexFile: string): Promise<boolean> {
    try {
      const fullPath = join(this.vaultPath, graphIndexFile);
      const raw = await readFile(fullPath, "utf-8");
      const data: PersistedGraph = JSON.parse(raw);

      if (data.version !== 1 && data.version !== 2) {
        console.error("[OIL] Graph index version mismatch, will rebuild.");
        return false;
      }

      // Validate persisted shape before trusting it
      if (!Array.isArray(data.nodes)) {
        console.error("[OIL] Graph index corrupt: nodes is not an array, will rebuild.");
        return false;
      }
      for (const pn of data.nodes) {
        if (typeof pn.path !== "string" || typeof pn.title !== "string" || !Array.isArray(pn.tags)) {
          console.error("[OIL] Graph index corrupt: invalid node shape, will rebuild.");
          return false;
        }
      }

      this._version++;
      this._unloaded = false;
      this.nodes.clear();
      this.tagIndex.clear();
      this.titleIndex.clear();
      this.aliasIndex.clear();
      this.rawOutLinks.clear();
      this.fileMtimes.clear();
      this.resetMutationLog();

      for (const pn of data.nodes) {
        // Re-normalize: an index saved by an older release may hold targets
        // the current parser no longer produces (e.g. a table link's `\`).
        const rawLinks = Array.isArray(pn.rawOutLinks)
          ? [...new Set(pn.rawOutLinks.map(normalizeWikilinkTarget).filter(Boolean))]
          : pn.rawOutLinks;
        const node: GraphNode = {
          path: pn.path,
          title: pn.title,
          tags: pn.tags,
          headings: pn.headings ?? [],
          bodySnippet: pn.bodySnippet ?? "",
          frontmatter: pn.frontmatter,
          outLinks: new Set(rawLinks), // Will be resolved below
          inLinks: new Set(),
        };

        this.nodes.set(pn.path, node);
        this.rawOutLinks.set(pn.path, rawLinks);
        this.fileMtimes.set(pn.path, pn.lastModified);
        this.titleIndex.set(pn.title.toLowerCase(), pn.path);
        const fileName = basename(pn.path, extname(pn.path));
        this.titleIndex.set(fileName.toLowerCase(), pn.path);
        this.indexAliases(pn.path, pn.frontmatter as Record<string, unknown>);

        for (const tag of pn.tags) {
          let paths = this.tagIndex.get(tag);
          if (!paths) {
            paths = new Set();
            this.tagIndex.set(tag, paths);
          }
          paths.add(pn.path);
        }
      }

      // Resolve wikilinks → paths and compute backlinks
      this.resolveLinks();
      this.orphanedNames.clear();
      this.orphanedAliases.clear();
      this._namesDirty = false;

      this._lastIndexed = new Date(data.builtAt);
      console.error(`[OIL] Graph index loaded from disk: ${this.nodes.size} nodes.`);
      // Startup is the reliable moment to clear temp files from a killed save;
      // a read-only session may never write.
      await sweepStaleTemps(fullPath);
      return true;
    } catch (err) {
      // A missing index is the normal first-run case; anything else is a
      // silent downgrade to a full rebuild and worth naming.
      //
      // This says "corrupt" and "rebuild" because its three siblings above do,
      // and an operator scanning startup logs for a discarded index should not
      // have to know which of four failure modes they hit to find the line. A
      // truncated file lands here rather than on the shape checks, and the
      // earlier wording ("unreadable ... falling back to full build") shared no
      // vocabulary with them — enough to convince a reader the case logged
      // nothing at all.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        console.error(
          `[OIL] Graph index corrupt or unreadable (${code ?? (err as Error).message}) — will rebuild.`,
        );
      }
      return false;
    }
  }

  /**
   * Incremental rebuild: re-index only notes whose mtime has changed, plus any
   * new notes. Removes deleted notes. Loads from disk only when the index is
   * not already in memory.
   * Returns the number of notes that were re-indexed.
   */
  async buildIncremental(graphIndexFile: string): Promise<number> {
    this._building = true;

    try {
      // Startup loads the index before calling this. Re-reading it would parse
      // the whole file a second time and discard any note the watcher or a
      // write tool has already updated in memory.
      if (this.nodes.size === 0) {
        const loaded = await this.loadFromDisk(graphIndexFile);
        if (!loaded) {
          // No persisted index — do a full build
          await this.build();
          await this.saveToDisk(graphIndexFile);
          return this.nodes.size;
        }
      }

      // Write tools and the watcher keep updating notes while this pass waits
      // on the disk. Whatever they touched is newer than what the pass read, so
      // the pass must neither remove nor overwrite it.
      const walkStart = this._version;
      const vaultNotes = await listAllNotes(this.vaultPath);
      const present = new Set(vaultNotes);
      let reindexed = 0;

      // Remove notes that no longer exist in the vault. A note written during
      // the walk is kept, since the walk may have listed its folder first. If
      // the change log no longer reaches back to the walk's start, which notes
      // moved is unknown, so removals wait for the next pass.
      const movedDuringWalk = this.changesSince(walkStart);
      if (movedDuringWalk) {
        const moved = new Set(movedDuringWalk);
        for (const path of [...this.nodes.keys()]) {
          if (!present.has(path) && !moved.has(path)) {
            this.removeNoteDeferred(path);
            reindexed++;
          }
        }
      }

      // Revalidate against disk. One stat per note, but issued in parallel:
      // sequentially this is the single most expensive thing a warm start does,
      // and on a synced or network vault each stat carries real latency.
      const mtimes = await mapWithConcurrency(vaultNotes, IO_CONCURRENCY, async (notePath) => {
        try {
          return (await stat(join(this.vaultPath, notePath))).mtimeMs;
        } catch {
          return null; // file disappeared
        }
      });

      const changed = vaultNotes.filter((notePath, i) => {
        const currentMtime = mtimes[i];
        if (currentMtime === null) return false;
        const cachedMtime = this.fileMtimes.get(notePath);
        return cachedMtime === undefined || !sameMtime(currentMtime, cachedMtime);
      });

      // Re-read changed notes in batches, persisting as we go. A mass
      // invalidation — a sync, a restore, a `git pull`, any of which rewrites
      // mtimes wholesale — can take longer than the session that discovered it.
      // Without checkpoints that work is lost on disconnect and repeated in
      // full next time, so a short-session client never converges.
      //
      // Checkpoints are triggered by elapsed time as well as note count,
      // because count alone assumes a rebuild rate. A vault of large notes on a
      // slow or scanned disk can spend an entire short session without reaching
      // the note threshold, save nothing, and so repeat that work forever.
      let sinceCheckpoint = 0;
      let lastCheckpoint = Date.now();
      for (let offset = 0; offset < changed.length; offset += BATCH_SIZE) {
        const batch = changed.slice(offset, offset + BATCH_SIZE);
        const batchStart = this._version;
        const parsed = await mapWithConcurrency(batch, IO_CONCURRENCY, (notePath) =>
          this.readNote(notePath),
        );
        // A note updated while the batch was read already holds a copy at least
        // as new as this one. If the log can't say which notes those were, the
        // whole batch waits for the next pass rather than risk overwriting one.
        const movedDuringRead = this.changesSince(batchStart);
        if (!movedDuringRead) continue;
        const moved = new Set(movedDuringRead);
        for (let i = 0; i < batch.length; i++) {
          if (moved.has(batch[i])) continue;
          this.removeNoteDeferred(batch[i]);
          const note = parsed[i];
          if (note) this.applyNote(note);
          reindexed++;
          sinceCheckpoint++;
        }

        const isLastBatch = offset + BATCH_SIZE >= changed.length;
        const due =
          sinceCheckpoint >= CHECKPOINT_EVERY ||
          Date.now() - lastCheckpoint >= CHECKPOINT_INTERVAL_MS;
        if (!isLastBatch && due) {
          this.resolveAllBacklinks();
          await this.saveToDisk(graphIndexFile).catch((err) =>
            console.error("[OIL] Index checkpoint failed (continuing):", err),
          );
          sinceCheckpoint = 0;
          lastCheckpoint = Date.now();
          console.error(
            `[OIL] Re-indexing ${offset + batch.length}/${changed.length} — progress saved.`,
          );
        }
      }

      if (reindexed > 0) {
        // Re-resolve all links since graph topology may have changed
        this.resolveAllBacklinks();
        this._lastIndexed = new Date();
        await this.saveToDisk(graphIndexFile);
        console.error(`[OIL] Incremental rebuild: ${reindexed} note(s) updated.`);
      } else {
        console.error("[OIL] Graph index up to date — no changes detected.");
        await this.removeConflictCopies(graphIndexFile);
      }

      return reindexed;
    } finally {
      this._building = false;
    }
  }

  // ─── Graph Queries ──────────────────────────────────────────────────────

  /**
   * Get all notes that link TO a given note (backlinks).
   */
  getBacklinks(notePath: string): NoteRef[] {
    const node = this.nodes.get(normalizeNotePath(notePath));
    if (!node) return [];
    return [...node.inLinks]
      .map((p) => this.toNoteRef(p))
      .filter((r): r is NoteRef => r !== null);
  }

  /**
   * Get all notes linked FROM a given note (forward links).
   */
  getForwardLinks(notePath: string): NoteRef[] {
    const node = this.nodes.get(normalizeNotePath(notePath));
    if (!node) return [];
    return [...node.outLinks]
      .map((p) => this.toNoteRef(p))
      .filter((r): r is NoteRef => r !== null);
  }

  /**
   * Get graph neighbours up to N hops, with optional filters.
   */
  getRelatedNotes(
    notePath: string,
    hops: number = 2,
    filter?: {
      tags?: string[];
      folder?: string;
      frontmatter?: Record<string, unknown>;
    },
  ): RelatedNoteRef[] {
    const visited = new Set<string>();
    visited.add(notePath);

    // Distance and direction are what let a caller rank a traversal result;
    // without them every hop looks equally relevant.
    const hopOf = new Map<string, number>();
    const directionOf = new Map<string, "out" | "in" | "both">();

    let frontier = new Set<string>([notePath]);

    for (let hop = 0; hop < hops; hop++) {
      const nextFrontier = new Set<string>();
      for (const current of frontier) {
        const node = this.nodes.get(current);
        if (!node) continue;

        for (const [linked, direction] of [
          ...[...node.outLinks].map((p) => [p, "out"] as const),
          ...[...node.inLinks].map((p) => [p, "in"] as const),
        ]) {
          if (visited.has(linked)) {
            if (hopOf.get(linked) === hop + 1 && directionOf.get(linked) !== direction) {
              directionOf.set(linked, "both");
            }
            continue;
          }
          visited.add(linked);
          hopOf.set(linked, hop + 1);
          directionOf.set(linked, direction);
          nextFrontier.add(linked);
        }
      }
      frontier = nextFrontier;
    }

    // Remove the origin note
    visited.delete(notePath);

    // Apply filters
    let results = [...visited]
      .map((p) => this.nodes.get(p))
      .filter((n): n is GraphNode => n !== undefined);

    if (filter?.tags?.length) {
      results = results.filter((n) =>
        filter.tags!.some((t) => n.tags.includes(t)),
      );
    }
    if (filter?.folder) {
      results = results.filter((n) => n.path.startsWith(filter.folder!));
    }
    if (filter?.frontmatter) {
      results = results.filter((n) =>
        Object.entries(filter.frontmatter!).every(
          ([k, v]) => n.frontmatter[k] === v,
        ),
      );
    }

    return results
      .map((n) => ({
        path: n.path,
        title: n.title,
        tags: n.tags,
        hops: hopOf.get(n.path) ?? hops,
        via: directionOf.get(n.path) ?? "out",
      }))
      .sort((a, b) => a.hops - b.hops || a.path.localeCompare(b.path));
  }

  /**
   * Get notes by tag.
   */
  getNotesByTag(tag: string): NoteRef[] {
    const paths = this.tagIndex.get(tag);
    if (!paths) return [];
    return [...paths]
      .map((p) => this.toNoteRef(p))
      .filter((r): r is NoteRef => r !== null);
  }

  /**
   * Get notes in a specific folder (prefix match).
   */
  getNotesByFolder(folder: string): NoteRef[] {
    const results: NoteRef[] = [];
    for (const [path, node] of this.nodes) {
      if (path.startsWith(folder)) {
        results.push({ path: node.path, title: node.title, tags: node.tags });
      }
    }
    return results;
  }

  /**
   * Get the GraphNode for a path (or undefined).
   */
  getNode(notePath: string): GraphNode | undefined {
    return this.nodes.get(normalizeNotePath(notePath));
  }

  /**
   * Look up a note path by title or filename.
   */
  resolveTitle(title: string): string | undefined {
    return this.titleIndex.get(title.toLowerCase());
  }

  /**
   * Wikilink targets that resolve to no note, paired with the note that wrote
   * them. Runs the graph's own resolver, so anything reported here is exactly a
   * link the graph could not follow — the report cannot drift from reality.
   *
   * Attachment embeds (`![[chart.png]]`) are skipped: the graph only indexes
   * markdown, so a non-markdown target is a file reference, not a broken link.
   */
  getBrokenLinks(): BrokenLink[] {
    const broken: BrokenLink[] = [];
    for (const [path, targets] of this.rawOutLinks) {
      for (const target of targets) {
        if (isAttachmentTarget(target)) continue;
        if (this.resolveWikilink(target)) continue;
        broken.push({ path, target });
      }
    }
    return broken;
  }

  /**
   * Get overall graph statistics.
   */
  getStats(): GraphStats {
    let linkCount = 0;
    for (const node of this.nodes.values()) {
      linkCount += node.outLinks.size;
    }

    return {
      noteCount: this.nodes.size,
      linkCount,
      tagCount: this.tagIndex.size,
      topTags: this.getTopTags(20),
      mostLinkedNotes: this.getMostLinkedNotes(10),
    };
  }

  /**
   * Get the top N tags by usage count.
   */
  getTopTags(n: number): TagCount[] {
    const tagCounts: TagCount[] = [];
    for (const [tag, paths] of this.tagIndex) {
      tagCounts.push({ tag, count: paths.size });
    }
    return tagCounts.sort((a, b) => b.count - a.count).slice(0, n);
  }

  /**
   * Get the N most-linked notes (highest in-degree).
   */
  getMostLinkedNotes(n: number): NoteRef[] {
    const entries = [...this.nodes.values()]
      .sort((a, b) => b.inLinks.size - a.inLinks.size)
      .slice(0, n);

    return entries.map((node) => ({
      path: node.path,
      title: node.title,
      tags: node.tags,
    }));
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  private extractTitle(notePath: string, content: string): string {
    const h1Match = content.match(/^#\s+(.+)$/m);
    if (h1Match) return h1Match[1].trim();
    return basename(notePath, extname(notePath));
  }

  private extractTags(
    frontmatter: Record<string, unknown>,
    content: string,
  ): string[] {
    const tags = new Set<string>();

    const fmTags = frontmatter.tags;
    if (Array.isArray(fmTags)) {
      for (const t of fmTags) {
        if (typeof t === "string") tags.add(t);
      }
    } else if (typeof fmTags === "string") {
      tags.add(fmTags);
    }

    const inlineTagRegex = /(?:^|\s)#([a-zA-Z][\w-/]*)/g;
    let match;
    while ((match = inlineTagRegex.exec(content)) !== null) {
      tags.add(match[1]);
    }

    return [...tags];
  }

  /**
   * Extract markdown headings (## and ###) from content for search indexing.
   * Skips the H1 (used as title) and stops at depth 3 to avoid noise.
   */
  private extractHeadings(content: string): string[] {
    const headings: string[] = [];
    const headingRegex = /^#{2,3}\s+(.+)$/gm;
    let match;
    while ((match = headingRegex.exec(content)) !== null) {
      headings.push(match[1].trim());
    }
    return headings;
  }

  private toNoteRef(path: string): NoteRef | null {
    const node = this.nodes.get(path);
    if (!node) return null;
    return { path: node.path, title: node.title, tags: node.tags };
  }
}
