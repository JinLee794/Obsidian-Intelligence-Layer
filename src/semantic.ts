/**
 * OIL — Semantic tier
 *
 * Note-level embeddings served by a local Ollama instance.
 *
 * Deliberately dependency-free: HTTP over loopback through global `fetch`,
 * brute-force cosine over an in-memory `Float32Array` map, and a base64 sidecar
 * for restart. No native module, no build step, no vector database — measured at
 * 768 dimensions, ranking 50k notes costs tens of milliseconds and the whole
 * index fits in a few hundred MB, well below the point where an ANN structure
 * starts paying for its own complexity.
 *
 * The tier is optional by construction. If Ollama is not running, every entry
 * point degrades to a no-op and the cascade falls back to its lexical tiers, so
 * an install that never touches Ollama behaves exactly as it did before.
 */

import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile, rename, unlink, stat } from "node:fs/promises";
import { join } from "node:path";
import type { GraphIndex } from "./graph.js";
import { flattenFrontmatter } from "./frontmatter.js";
import { describeSemanticDisabledBy } from "./config.js";
import { isArchivedNote, shouldEmbedArchived } from "./archive-policy.js";
import { acquireIndexLock, describeHolder, type IndexLease } from "./index-lock.js";
import { findConflictCopies, removeFiles, sweepStaleTemps } from "./sidecar-sync.js";
import type { ConfigSource, NoteFrontmatter, SemanticConfig } from "./types.js";

/** Sidecar format version. Bump to force a full re-embed. */
const INDEX_VERSION = 1;

/**
 * Characters of body text fed to the embedder per note.
 *
 * Embedding models compress a fixed context into one vector, so feeding a whole
 * note dilutes its topic rather than describing it better. The lead of an
 * Obsidian note — frontmatter, title, first headings — is where the topic lives.
 */
const BODY_BUDGET = 1500;

/** Query vectors are cached so a repeated search costs no round trip. */
const QUERY_CACHE_SIZE = 64;

/**
 * While another process holds the embed lock, how often this one re-checks the
 * sidecar for its progress and whether the lock has come free.
 */
const FOLLOWER_POLL_MS = 5_000;

/** The leader persists partial progress this often so followers converge early. */
const CHECKPOINT_INTERVAL_MS = 30_000;

export type SemanticStatus =
  | "disabled"
  | "cold"
  | "indexing"
  | "ready"
  | "unavailable";

export interface SemanticHit {
  path: string;
  /** Cosine similarity in [-1, 1]; normalised vectors make this a dot product. */
  score: number;
}

export interface SemanticStats {
  status: SemanticStatus;
  model: string;
  note_count: number;
  dimensions: number;
  /** Why the tier is not serving, when it isn't. */
  reason: string | null;
  /**
   * What to do about it, when there is something to do.
   *
   * `reason` names the fault; on its own it leaves the caller to know that
   * ECONNREFUSED on port 11434 means "install Ollama". The `doctor` command has
   * carried remedies since it existed, but nothing reached a client over MCP, so
   * an agent could report the tier as down and stop there. Null whenever the
   * tier is healthy or merely warming, so the common response pays nothing.
   */
  remedy: string | null;
}

/**
 * Turn a tier state into an instruction.
 *
 * Deliberately never suggests installing anything itself: the fix for a missing
 * Ollama is a ~1 GB native install, which belongs to the user and their host's
 * shell — with its approval prompts — not to an MCP server acting on an LLM's
 * decision.
 */
export function semanticRemedy(
  status: SemanticStatus,
  reason: string | null,
  model: string,
  endpoint: string,
): string | null {
  if (status === "disabled") {
    return "Meaning-based search is off. Set semantic.enabled: true in oil.config.yaml, or OIL_SEMANTIC=on, then restart the server.";
  }
  if (status !== "unavailable") return null;

  // A reason naming Ollama came back from Ollama, so it is running and the
  // fault is the model or the request — not a missing install.
  if (reason?.includes("Ollama")) {
    return `Ollama answered but could not embed. Check the model: ollama pull ${model}. Search continues on the keyword tiers.`;
  }
  return `Ollama is not reachable at ${endpoint}. Install it from https://ollama.com and leave it running, or set OIL_SEMANTIC=off. Search continues on the keyword tiers either way.`;
}

/**
 * Count of times this process degraded to a lexical answer because the embedder
 * failed, rather than because there was nothing to find.
 *
 * At runtime the two are deliberately indistinguishable — an unreachable Ollama
 * must not break a user's search. But a *measurement* cannot afford that: a
 * timed-out embedding scored as "the semantic tier found nothing" turns an
 * environmental failure into what reads as a quality number. Counting the
 * failures separately is what lets the eval harness tell them apart and refuse
 * to publish a score, while leaving the served behaviour exactly as it was.
 */
export interface SemanticDegradation {
  /** Query embeddings that failed. Each one silently cost a tier. */
  queryFailures: number;
  /** Index refreshes that failed, leaving vectors stale or absent. */
  indexFailures: number;
  /** The most recent failure's description, or null if there has been none. */
  lastReason: string | null;
}

interface Entry {
  /** Hash of the embedded text — the unit of change detection. */
  hash: string;
  vector: Float32Array;
}

interface PersistedIndex {
  version: number;
  model: string;
  dimensions: number;
  entries: Record<string, { hash: string; vector: string }>;
}

// ─── Vector helpers ───────────────────────────────────────────────────────────

/**
 * Scale to unit length so cosine similarity reduces to a dot product, which
 * removes a square root and two accumulations from the inner ranking loop.
 */
function normalize(values: number[]): Float32Array {
  const vector = Float32Array.from(values);
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];
  const magnitude = Math.sqrt(sumSquares);
  if (magnitude > 0) {
    for (let i = 0; i < vector.length; i++) vector[i] /= magnitude;
  }
  return vector;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) sum += a[i] * b[i];
  return sum;
}

function encodeVector(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString(
    "base64",
  );
}

/**
 * Decode through a fresh ArrayBuffer: `Buffer.from(base64)` may land on a
 * pooled, unaligned offset, and `Float32Array` requires 4-byte alignment.
 * The encoding is host-endian. The sidecar is shared by every machine that
 * syncs the vault, which is safe because every host Node supports in practice
 * (x64, arm64) is little-endian — and a mismatch would only cost one re-embed.
 */
function decodeVector(encoded: string): Float32Array {
  const bytes = Buffer.from(encoded, "base64");
  const aligned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(aligned).set(bytes);
  return new Float32Array(aligned);
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("base64url").slice(0, 22);
}

/**
 * Node's fetch reports every transport failure as a bare "fetch failed" and puts
 * the useful part on `cause`. This string reaches users through `get_health` and
 * search responses, so "ECONNREFUSED" versus "ENOTFOUND" is worth keeping.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message;
  return detail && !err.message.includes(detail) ? `${err.message} (${detail})` : err.message;
}

/**
 * Frontmatter values that describe plumbing rather than meaning. Identifiers,
 * links and timestamps are precisely what the lexical tiers are good at, and in
 * vector space they are noise that crowds out the fields a person would search.
 */
const NOISE_VALUE = /^(https?:\/\/|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-|\d{4}-\d{2}-\d{2}(T\d{2}:|$))/i;
const NOISE_KEY = /(^|\.)(id|.*id|timestamp|generated|sources|resource|icon|sticker|.*link|.*sync|last_validated|archived(_.*)?|archive_.*)$/i;
/** Frontmatter share of the budget, so structured notes keep room for prose. */
const FRONTMATTER_BUDGET = 600;

/**
 * Strip generated scaffolding from a note body.
 *
 * Vaults synced from a CRM or driven by dataview carry bodies that are mostly
 * query blocks and HTML comments, identical across every note of a type. Left
 * in, they consume the encoder's budget and make unrelated records look alike:
 * measured on one such vault, every customer note sat at ~0.89 cosine to every
 * other, and paraphrase retrieval found 1 of 5 target notes.
 */
function stripScaffolding(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*\|[-\s|:]+\|\s*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The text that represents a note in vector space.
 *
 * Title and tags lead because they are the note's own statement of what it is
 * about, and a lead-weighted document beats a raw dump when the encoder only
 * sees a couple of thousand characters. Frontmatter follows: in a structured
 * vault, fields like `customer`, `status` and `owner` carry the meaning that
 * prose would otherwise hold, and embedding the body alone misses it entirely.
 */
function embeddingText(node: {
  title: string;
  tags: string[];
  headings: string[];
  bodySnippet: string;
  frontmatter?: NoteFrontmatter;
}): string {
  const parts = [node.title];
  if (node.tags.length > 0) parts.push(node.tags.join(", "));

  const fields: string[] = [];
  let fieldChars = 0;
  for (const field of flattenFrontmatter(node.frontmatter)) {
    if (NOISE_KEY.test(field.key) || NOISE_VALUE.test(field.value)) continue;
    const rendered = `${field.key}: ${field.value}`;
    if (fieldChars + rendered.length > FRONTMATTER_BUDGET) break;
    fields.push(rendered);
    fieldChars += rendered.length;
  }
  if (fields.length > 0) parts.push(fields.join("; "));

  if (node.headings.length > 0) parts.push(node.headings.join(" · "));

  const body = stripScaffolding(node.bodySnippet);
  if (body) parts.push(body.slice(0, BODY_BUDGET));
  return parts.join("\n");
}

// ─── Semantic index ───────────────────────────────────────────────────────────

export class SemanticIndex {
  private readonly vaultPath: string;
  private readonly config: SemanticConfig;
  private readonly endpoint: string;

  private vectors = new Map<string, Entry>();
  private queryCache = new Map<string, Float32Array>();

  private state: SemanticStatus;
  private reason: string | null = null;
  private dimensions = 0;

  /** Failures that were absorbed into a graceful degradation. */
  private queryFailures = 0;
  private indexFailures = 0;
  private lastFailureReason: string | null = null;

  /** Graph version the vectors were last reconciled against. */
  private indexedVersion = -1;
  /** In-flight refresh, so concurrent triggers coalesce instead of stacking. */
  private refreshing: Promise<void> | null = null;
  /**
   * Bumped by `unload()`. A refresh that began before it stops at its next
   * await instead of refilling, or saving, the vectors it just lost.
   */
  private epoch = 0;
  private modelPulled = false;
  /** True once Ollama has actually answered this process. */
  private verified = false;
  /** mtime of the sidecar as this process last read or wrote it. */
  private sidecarMtimeMs = 0;
  /** Pending re-check while another process is embedding. */
  private followerTimer: NodeJS.Timeout | null = null;
  /**
   * Vectors recovered from sync-conflict copies of the sidecar, keyed by the
   * hash of the text they embed. Content-addressed rather than path-addressed
   * because a forked copy may describe an older version of a note: it is only
   * reused where the text still matches exactly.
   */
  private spare = new Map<string, Float32Array>();
  /** Conflict copies read into `spare`, deleted once the canonical file is saved. */
  private conflictCopies: string[] = [];

  constructor(vaultPath: string, config: SemanticConfig, enabledSource?: ConfigSource) {
    this.vaultPath = vaultPath;
    this.config = config;
    this.endpoint = config.endpoint.replace(/\/+$/, "");
    this.state = config.enabled ? "cold" : "disabled";
    // Name the layer that actually turned the tier off. Reporting a file that
    // may not exist sends whoever is debugging this to the wrong place.
    if (!config.enabled) this.reason = describeSemanticDisabledBy(enabledSource);
  }

  get status(): SemanticStatus {
    return this.state;
  }

  get stats(): SemanticStats {
    return {
      status: this.state,
      model: this.config.model,
      note_count: this.vectors.size,
      dimensions: this.dimensions,
      reason: this.reason,
      remedy: semanticRemedy(this.state, this.reason, this.config.model, this.endpoint),
    };
  }

  /**
   * Failures this process swallowed to keep serving.
   *
   * Monotonic for the life of the index, so a caller can snapshot it around a
   * search and know whether that particular answer was a real one.
   */
  get degradation(): SemanticDegradation {
    return {
      queryFailures: this.queryFailures,
      indexFailures: this.indexFailures,
      lastReason: this.lastFailureReason,
    };
  }

  private get indexPath(): string {
    return join(this.vaultPath, this.config.indexFile);
  }

  // ── Persistence ─────────────────────────────────────────────────────────

  /**
   * Load the sidecar written by a previous run.
   *
   * A different model produces a different vector space, so a model change
   * discards everything rather than silently ranking against mixed embeddings.
   */
  async load(): Promise<void> {
    if (this.state === "disabled") return;
    try {
      const [raw, info] = await Promise.all([
        readFile(this.indexPath, "utf-8"),
        stat(this.indexPath),
      ]);
      const parsed = JSON.parse(raw) as PersistedIndex;
      this.sidecarMtimeMs = info.mtimeMs;

      if (
        parsed.version === INDEX_VERSION &&
        parsed.model === this.config.model &&
        parsed.entries
      ) {
        for (const [path, entry] of Object.entries(parsed.entries)) {
          this.vectors.set(path, { hash: entry.hash, vector: decodeVector(entry.vector) });
        }
        this.dimensions = parsed.dimensions;
      }
    } catch {
      // No sidecar, or an unreadable one — the next refresh rebuilds it.
    }
    // Startup is the reliable moment to clear temp files from a killed save;
    // a session with nothing new to embed may never write.
    await sweepStaleTemps(this.indexPath);
    await this.absorbConflictCopies();
  }

  /**
   * Read sync-conflict copies of the sidecar into the spare pool.
   *
   * Every machine shares one sidecar through the vault's sync client, and with
   * one embedding model the vectors are interchangeable between them. When two
   * machines save before the client reconciles, it forks the file per machine;
   * this folds the fork's vectors back in so no machine re-embeds what another
   * already has. Copies written by a different model or format are still ours to
   * delete, but contribute nothing.
   */
  private async absorbConflictCopies(): Promise<void> {
    const known = new Set<string>();
    for (const entry of this.vectors.values()) known.add(entry.hash);

    for (const copy of await findConflictCopies(this.indexPath)) {
      let parsed: Partial<PersistedIndex>;
      try {
        parsed = JSON.parse(await readFile(copy, "utf-8")) as Partial<PersistedIndex>;
      } catch {
        continue;
      }
      if (typeof parsed.model !== "string" || !parsed.entries || typeof parsed.entries !== "object") {
        continue;
      }
      this.conflictCopies.push(copy);
      if (
        parsed.version !== INDEX_VERSION ||
        parsed.model !== this.config.model ||
        (this.dimensions !== 0 && parsed.dimensions !== this.dimensions)
      ) {
        continue;
      }
      if (this.dimensions === 0 && typeof parsed.dimensions === "number") {
        this.dimensions = parsed.dimensions;
      }
      for (const entry of Object.values(parsed.entries)) {
        if (known.has(entry.hash) || this.spare.has(entry.hash)) continue;
        this.spare.set(entry.hash, decodeVector(entry.vector));
      }
    }
    if (this.conflictCopies.length > 0) {
      console.error(
        `[OIL] Semantic: found ${this.conflictCopies.length} sync-conflict cop${this.conflictCopies.length === 1 ? "y" : "ies"} of ${this.config.indexFile} — merging ${this.spare.size} vector(s) back into it.`,
      );
    }
  }

  /** Delete conflict copies once their useful vectors are in the canonical file. */
  private async retireConflictCopies(): Promise<void> {
    if (this.conflictCopies.length === 0) return;
    const removed = await removeFiles(this.conflictCopies);
    if (removed > 0) {
      console.error(
        `[OIL] Semantic: removed ${removed} sync-conflict cop${removed === 1 ? "y" : "ies"} of ${this.config.indexFile}.`,
      );
    }
    this.conflictCopies = [];
    this.spare.clear();
  }

  private async save(): Promise<void> {
    const entries: PersistedIndex["entries"] = {};
    for (const [path, entry] of this.vectors) {
      entries[path] = { hash: entry.hash, vector: encodeVector(entry.vector) };
    }
    const payload: PersistedIndex = {
      version: INDEX_VERSION,
      model: this.config.model,
      dimensions: this.dimensions,
      entries,
    };

    // Unique per save, not just per process: two indexes over the same vault in
    // one process would otherwise race for the same temp path, and the loser's
    // rename fails with ENOENT after the winner has already moved the file.
    const tempPath = `${this.indexPath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tempPath, JSON.stringify(payload), "utf-8");
      try {
        await rename(tempPath, this.indexPath);
      } catch (err) {
        // On Windows a scanner or search indexer can hold the destination open
        // for a moment after it is written, which surfaces as EPERM/EBUSY.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY") throw err;
        await new Promise((resolve) => setTimeout(resolve, 50));
        await rename(tempPath, this.indexPath);
      }
      this.sidecarMtimeMs = (await stat(this.indexPath).catch(() => null))?.mtimeMs ?? 0;
    } catch (err) {
      await unlink(tempPath).catch(() => {});
      console.error("[OIL] Semantic: failed to persist vector index:", err);
      return;
    }
    await sweepStaleTemps(this.indexPath);
    await this.retireConflictCopies();
  }

  /**
   * Take vectors another OIL process has persisted since this one last looked.
   *
   * Only entries whose hash matches the text this process wants are adopted, so
   * an older sidecar can never overwrite a fresher in-memory vector. Skipped
   * entirely while the file's mtime is unchanged, which keeps the common
   * refresh from re-parsing a large JSON file.
   */
  private async adoptFromSidecar(wanted: Map<string, string>, epoch: number): Promise<number> {
    let parsed: PersistedIndex;
    try {
      const info = await stat(this.indexPath);
      if (info.mtimeMs === this.sidecarMtimeMs) return 0;
      parsed = JSON.parse(await readFile(this.indexPath, "utf-8")) as PersistedIndex;
      if (epoch !== this.epoch) return 0;
      this.sidecarMtimeMs = info.mtimeMs;
    } catch {
      return 0;
    }
    if (
      parsed.version !== INDEX_VERSION ||
      parsed.model !== this.config.model ||
      !parsed.entries ||
      (this.dimensions !== 0 && parsed.dimensions !== this.dimensions)
    ) {
      return 0;
    }

    let adopted = 0;
    for (const [path, entry] of Object.entries(parsed.entries)) {
      if (wanted.get(path) !== entry.hash) continue;
      if (this.vectors.get(path)?.hash === entry.hash) continue;
      this.vectors.set(path, { hash: entry.hash, vector: decodeVector(entry.vector) });
      adopted++;
    }
    if (adopted > 0) {
      this.dimensions = parsed.dimensions;
      this.queryCache.clear();
    }
    return adopted;
  }

  /** Persist only when no other process is mid-embed, so its sidecar is not clobbered. */
  private async saveIfUncontended(epoch: number): Promise<void> {
    const lease = await acquireIndexLock(this.vaultPath, "embed");
    if (!lease) return;
    try {
      if (epoch === this.epoch) await this.save();
    } finally {
      await lease.release();
    }
  }

  /**
   * Another process is embedding: serve what we have and re-check shortly.
   *
   * The re-check both adopts whatever the leader has persisted and takes over
   * the job if the leader has finished or died.
   */
  private async follow(graph: GraphIndex): Promise<void> {
    const holder = await describeHolder(this.vaultPath, "embed");
    const reason = `Another OIL process (${holder ?? "unknown"}) is embedding this vault; its vectors are picked up as it saves.`;
    if (this.reason !== reason) {
      console.error(`[OIL] Semantic: ${reason}`);
    }
    if (this.state !== "ready") this.state = "indexing";
    this.reason = reason;
    if (this.followerTimer) return;
    this.followerTimer = setTimeout(() => {
      this.followerTimer = null;
      void this.refresh(graph).catch(() => {});
    }, FOLLOWER_POLL_MS);
    this.followerTimer.unref?.();
  }

  /** Cancel a pending follower re-check. */
  stop(): void {
    if (this.followerTimer) {
      clearTimeout(this.followerTimer);
      this.followerTimer = null;
    }
  }

  /** True while a refresh is running. */
  get busy(): boolean {
    return this.refreshing !== null;
  }

  /**
   * Drop in-memory vectors so an idle session stops holding them.
   *
   * The sidecar is untouched; `load()` reads it back on the next use.
   */
  unload(): void {
    this.epoch++;
    this.stop();
    this.vectors.clear();
    this.queryCache.clear();
    this.indexedVersion = -1;
    this.sidecarMtimeMs = 0;
    if (this.state !== "disabled") this.state = "cold";
  }

  // ── Ollama transport ────────────────────────────────────────────────────

  private async post(path: string, body: unknown, timeoutMs?: number): Promise<Response> {
    return fetch(`${this.endpoint}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  }

  /**
   * Fetch the model on first use so a fresh install needs nothing but Ollama
   * itself. Runs in the background refresh, so the download never blocks a tool
   * call — searches simply skip the tier until it completes.
   */
  private async pullModel(): Promise<void> {
    console.error(
      `[OIL] Semantic: pulling embedding model '${this.config.model}' — first run, this can take a few minutes.`,
    );
    const res = await this.post("/api/pull", { model: this.config.model, stream: false });
    if (!res.ok) {
      throw new Error(`Ollama could not pull '${this.config.model}' (HTTP ${res.status})`);
    }
    await res.text();
    console.error(`[OIL] Semantic: model '${this.config.model}' ready.`);
  }

  private async embed(inputs: string[]): Promise<Float32Array[]> {
    // The budget is per input, not per call: a fixed per-request timeout fails
    // on the largest batch first, which is exactly when it is least deserved.
    // Measured on CPU-only Ollama, sixteen notes take ~27s against what used to
    // be a flat 20s ceiling.
    const timeout = this.config.timeoutMs * Math.max(1, inputs.length);

    let res = await this.post(
      "/api/embed",
      { model: this.config.model, input: inputs },
      timeout,
    );

    // 404 is Ollama's answer for an unknown model. Pull it once, then retry.
    if (res.status === 404 && !this.modelPulled) {
      this.modelPulled = true;
      await this.pullModel();
      res = await this.post(
        "/api/embed",
        { model: this.config.model, input: inputs },
        timeout,
      );
    }

    if (!res.ok) {
      // Ollama explains itself in the body; without it a 400 is undiagnosable.
      const body = await res.text().catch(() => "");
      const reason = body.trim().slice(0, 200);
      throw new Error(
        `Ollama /api/embed returned HTTP ${res.status}${reason ? `: ${reason}` : ""}`,
      );
    }

    const data = (await res.json()) as { embeddings?: number[][] };
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== inputs.length) {
      throw new Error("Ollama returned an unexpected embedding payload");
    }
    return data.embeddings.map(normalize);
  }

  // ── Indexing ────────────────────────────────────────────────────────────

  /**
   * Reconcile vectors with the graph, embedding only notes whose text changed.
   *
   * Safe to call repeatedly: unchanged notes cost a hash comparison, so a
   * no-op refresh over a large vault is microseconds and no HTTP at all.
   */
  async refresh(graph: GraphIndex): Promise<void> {
    if (this.state === "disabled") return;
    // An unloaded graph lists no notes, so every vector would read as orphaned
    // and the next save would empty the sidecar for every session.
    if (graph.unloaded) return;
    if (this.refreshing) return this.refreshing;

    this.refreshing = this.runRefresh(graph).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * Confirm Ollama is actually answering.
   *
   * Skipped once an embedding call has already succeeded this process, so the
   * common path costs nothing. Uses the tag listing rather than an embed so it
   * does not load a model just to answer a health question.
   */
  private async verifyReachable(): Promise<boolean> {
    if (this.verified) return true;
    try {
      const res = await fetch(`${this.endpoint}/api/tags`, {
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (!res.ok) throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
      this.verified = true;
      return true;
    } catch (err) {
      const reason = describeError(err);
      if (this.state !== "unavailable") {
        console.error(
          `[OIL] Semantic tier unavailable (${reason}). Search continues on the lexical tiers.`,
        );
      }
      this.state = "unavailable";
      this.reason = reason;
      return false;
    }
  }

  private async runRefresh(graph: GraphIndex): Promise<void> {
    const version = graph.version;
    const epoch = this.epoch;
    const unloaded = () => epoch !== this.epoch;

    // Snapshot the desired state up front so notes edited mid-refresh are
    // caught by the version check rather than half-applied.
    const wanted = new Map<string, string>();
    const texts = new Map<string, string>();
    for (const ref of graph.getNotesByFolder("")) {
      const node = graph.getNode(ref.path);
      if (!node) continue;
      // Archived notes stay out of vector space unless the vault opts in: the
      // embedding pass is the expensive one, and the archive is meant to cost
      // nothing until someone looks in it.
      if (!shouldEmbedArchived() && isArchivedNote(ref.path, node.frontmatter)) continue;
      const text = embeddingText(node);
      // Ollama rejects an empty input outright, failing the whole batch for one
      // blank note.
      if (!text.trim()) continue;
      wanted.set(ref.path, hashText(text));
      texts.set(ref.path, text);
    }

    // Another process may already have embedded what this one is missing.
    if (await this.adoptFromSidecar(wanted, epoch)) {
      this.queryCache.clear();
    }
    if (unloaded()) return;

    // A note that only moved — archived, or restored — keeps its text, so its
    // vector is carried to the new path instead of being embedded again.
    const orphaned = new Map<string, Entry>();
    for (const [path, entry] of this.vectors) {
      if (!wanted.has(path)) orphaned.set(entry.hash, entry);
    }

    let changed = false;
    for (const path of [...this.vectors.keys()]) {
      if (!wanted.has(path)) {
        this.vectors.delete(path);
        changed = true;
      }
    }
    for (const [path, hash] of wanted) {
      if (this.vectors.has(path)) continue;
      const carried = orphaned.get(hash);
      if (carried) {
        this.vectors.set(path, carried);
        orphaned.delete(hash);
        changed = true;
      }
    }

    // Another machine may have embedded a note before the sync client forked
    // the sidecar; reuse its vector wherever the text is still identical.
    if (this.spare.size > 0) {
      for (const [path, hash] of wanted) {
        if (this.vectors.get(path)?.hash === hash) continue;
        const vector = this.spare.get(hash);
        if (!vector) continue;
        this.vectors.set(path, { hash, vector });
        changed = true;
      }
      if (changed) this.queryCache.clear();
    }

    const pendingNow = () =>
      [...wanted.entries()].filter(([path, hash]) => this.vectors.get(path)?.hash !== hash);
    let pending = pendingNow();

    if (pending.length === 0) {
      this.indexedVersion = version;
      // A complete sidecar is not the same as a working tier: ranking needs the
      // note vectors we already have, but every query still has to be embedded.
      // Reporting `ready` here made `get_health` claim health while searches
      // silently returned nothing.
      const reachable = await this.verifyReachable();
      if (unloaded()) return;
      if (reachable) {
        this.state = "ready";
        this.reason = null;
      }
      if (changed) await this.saveIfUncontended(epoch);
      else await this.retireConflictCopies();
      return;
    }

    // Embedding is the one job that can saturate a machine, and every session
    // would otherwise run it at once against the same notes. One process per
    // vault does it; the rest serve what they have and adopt its output.
    const lease = await acquireIndexLock(this.vaultPath, "embed");
    if (!lease) {
      if (!unloaded()) await this.follow(graph);
      return;
    }

    try {
      if (unloaded()) return;
      // The previous holder may have finished just before we took over.
      if (await this.adoptFromSidecar(wanted, epoch)) {
        pending = pendingNow();
        if (pending.length === 0) {
          const reachable = await this.verifyReachable();
          if (unloaded()) return;
          this.indexedVersion = version;
          if (reachable) {
            this.state = "ready";
            this.reason = null;
          }
          if (changed) await this.save();
          else await this.retireConflictCopies();
          return;
        }
      }
      if (unloaded()) return;
      await this.embedPending(pending, texts, version, changed, lease, epoch);
    } finally {
      await lease.release();
    }
  }

  private async embedPending(
    pending: [string, string][],
    texts: Map<string, string>,
    version: number,
    changed: boolean,
    lease: IndexLease,
    epoch: number,
  ): Promise<void> {
    const previous = this.state;
    this.state = "indexing";
    this.reason = null;

    try {
      let lastCheckpoint = Date.now();
      for (let i = 0; i < pending.length; i += this.config.batchSize) {
        const batch = pending.slice(i, i + this.config.batchSize);
        const vectors = await this.embed(batch.map(([path]) => texts.get(path) ?? ""));
        if (epoch !== this.epoch) return;
        batch.forEach(([path, hash], offset) => {
          this.vectors.set(path, { hash, vector: vectors[offset] });
        });
        this.dimensions = vectors[0]?.length ?? this.dimensions;
        changed = true;

        const isLast = i + this.config.batchSize >= pending.length;
        if (!isLast && Date.now() - lastCheckpoint >= CHECKPOINT_INTERVAL_MS) {
          if (!(await lease.held())) {
            console.error("[OIL] Semantic: embed lock was taken over — stopping this run.");
            return;
          }
          if (epoch !== this.epoch) return;
          await this.save();
          lastCheckpoint = Date.now();
          console.error(
            `[OIL] Semantic: embedded ${i + batch.length}/${pending.length} — progress saved.`,
          );
        }
      }

      this.state = "ready";
      this.reason = null;
      this.verified = true;
      this.indexedVersion = version;
      this.queryCache.clear();
      await this.save();
      console.error(
        `[OIL] Semantic: embedded ${pending.length} note(s) — ${this.vectors.size} vectors ready.`,
      );
    } catch (err) {
      // Unloaded mid-embed: the state below belongs to the next load.
      if (epoch !== this.epoch) return;
      // A missing or broken Ollama is an expected deployment, not an error:
      // hold whatever vectors we already have and let the cascade run lexical.
      this.verified = false;
      this.state = "unavailable";
      this.reason = describeError(err);
      this.indexFailures += 1;
      this.lastFailureReason = this.reason;
      if (previous !== "unavailable") {
        console.error(
          `[OIL] Semantic tier unavailable (${this.reason}). Search continues on the lexical tiers.`,
        );
      }
      if (changed) await this.save();
    }
  }

  /**
   * Kick off a refresh when the graph has moved on, without blocking the caller.
   *
   * This is the only invalidation hook the tier needs: it keys off the same
   * `graph.version` counter as the BM25 and fuzzy indexes, so writes and watcher
   * events re-embed on the next search with no wiring at the call sites.
   */
  ensureFresh(graph: GraphIndex): void {
    if (this.state === "disabled" || this.refreshing || graph.unloaded) return;
    if (this.indexedVersion === graph.version) return;
    void this.refresh(graph).catch(() => {});
  }

  // ── Query ───────────────────────────────────────────────────────────────

  private async embedQuery(query: string): Promise<Float32Array | null> {
    const cached = this.queryCache.get(query);
    if (cached) return cached;

    try {
      const [vector] = await this.embed([query]);
      if (this.queryCache.size >= QUERY_CACHE_SIZE) {
        this.queryCache.delete(this.queryCache.keys().next().value as string);
      }
      this.queryCache.set(query, vector);
      return vector;
    } catch (err) {
      // Ollama answered once but has stopped; the next refresh must re-check
      // rather than trust the earlier success.
      //
      // The caller still gets a graceful empty answer, but the failure is
      // recorded rather than erased: a search that returned nothing because the
      // embedder timed out is not the same event as one that returned nothing
      // because the vault holds nothing similar, and anything measuring quality
      // has to be able to tell them apart.
      this.verified = false;
      this.state = "unavailable";
      this.reason = describeError(err);
      this.queryFailures += 1;
      this.lastFailureReason = this.reason;
      return null;
    }
  }

  /**
   * Rank notes by cosine similarity to the query.
   *
   * Returns nothing rather than throwing when the tier is cold or Ollama is
   * down, so the cascade never has to special-case its availability.
   */
  async search(
    query: string,
    limit: number,
    accept?: (path: string) => boolean,
  ): Promise<SemanticHit[]> {
    if (this.state === "disabled" || this.vectors.size === 0) return [];

    const queryVector = await this.embedQuery(query);
    if (!queryVector) return [];

    const hits: SemanticHit[] = [];
    for (const [path, entry] of this.vectors) {
      if (accept && !accept(path)) continue;
      const score = dot(queryVector, entry.vector);
      // A floor is essential: cosine ranks *everything*, so without it the tier
      // contributes a full page of unrelated notes to the fusion on any query.
      if (score < this.config.minScore) continue;
      hits.push({ path, score });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, Math.max(0, limit));
  }
}

// ─── Per-graph registration ───────────────────────────────────────────────────

/**
 * Keyed by graph instance, matching how `search.ts` scopes its BM25 and fuzzy
 * indexes. Two vaults in one process never share vectors, and a graph that is
 * garbage collected takes its index with it.
 */
const registry = new WeakMap<GraphIndex, SemanticIndex>();

export function attachSemanticIndex(graph: GraphIndex, index: SemanticIndex): void {
  registry.set(graph, index);
}

export function getSemanticIndex(graph: GraphIndex): SemanticIndex | undefined {
  return registry.get(graph);
}

export function detachSemanticIndex(graph: GraphIndex): void {
  registry.delete(graph);
}
