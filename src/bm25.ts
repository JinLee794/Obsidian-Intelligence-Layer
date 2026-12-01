/**
 * OIL — Okapi BM25 ranking
 *
 * Replaces hand-tuned score constants with a real relevance model:
 * term frequency saturation, inverse document frequency, and document length
 * normalisation. Rare terms outrank common ones, a term repeated ten times
 * stops counting like ten separate hits, and a long note no longer wins purely
 * for containing more words.
 *
 * Implemented in-tree rather than pulled from a package: it is a small, stable
 * algorithm, and every BM25 library ships its own tokenizer and index model
 * that would duplicate the graph index this already reads from.
 */

import type { GraphIndex } from "./graph.js";
import type { GraphNode } from "./types.js";
import { flattenFrontmatter, normalizeValue } from "./frontmatter.js";
import {
  archivePolicyGeneration,
  inPartition,
  partitionFor,
  type ArchiveScope,
} from "./archive-policy.js";

// Standard Okapi parameters. k1 controls TF saturation, b length normalisation.
const K1 = 1.2;
const B = 0.75;

/** Field boosts, applied as term-frequency multipliers. */
const FIELD_WEIGHTS = {
  title: 3,
  tags: 2.5,
  headings: 1.5,
  // Frontmatter is structured metadata: worth more than prose, below headings.
  frontmatter: 2,
  body: 1,
} as const;

/** `tags` reaches the index via node.tags; skip it here to avoid double counting. */
const FRONTMATTER_SKIP_KEYS = new Set(["tags"]);

/** A query term absent from the vocabulary expands to at most this many prefixes. */
const MAX_PREFIX_EXPANSIONS = 24;
/** Prefix matches are weaker evidence than an exact term match. */
const PREFIX_PENALTY = 0.6;

/**
 * In an entity-shaped vault a note titled exactly "Contoso" is the canonical
 * answer for the query "Contoso" — a fact term statistics cannot express, since
 * a meeting note mentioning the customer repeatedly can out-score it on TF.
 */
const EXACT_TITLE_BOOST = 4;
const PREFIX_TITLE_BOOST = 1.6;

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has",
  "have", "he", "in", "is", "it", "its", "of", "on", "or", "that", "the", "to",
  "was", "were", "will", "with",
]);

export interface Bm25Hit {
  path: string;
  title: string;
  score: number;
  matchedTerms: string[];
}

/** A note whose frontmatter holds the query as a complete value. */
export interface ExactFieldHit {
  path: string;
  title: string;
  /** Dotted frontmatter path that held the value, e.g. "tpid". */
  key: string;
  value: string;
}

/**
 * Split text into searchable terms.
 *
 * Keeps digits so IDs and dates stay searchable, and keeps single characters
 * out of the index since they carry almost no discriminative signal.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    tokens.push(raw);
  }
  return tokens;
}

interface Bm25Doc {
  path: string;
  title: string;
  length: number;
  /** Normalised title terms, for exact-match detection. */
  titleKey: string;
  /** Vocabulary ids this document contributes to, so removal costs O(its own terms). */
  terms: Uint32Array;
  /** Normalised frontmatter values this document registered. */
  exactKeys: string[];
}

interface ExactEntry {
  doc: number;
  key: string;
  value: string;
}

const NO_DOCS = new Uint32Array(0);
const NO_FREQS = new Float32Array(0);

/** Above this many distinct query terms, matched terms are tracked in sets rather than a bitmask. */
const MASK_TERM_LIMIT = 31;

/**
 * Copy a term into its own string.
 *
 * `tokenize` splits a lowercased copy of the whole note, and V8 represents a
 * long substring as a slice that keeps its parent alive. A vocabulary key that
 * is a slice would pin that note's text for as long as the index lives.
 */
function ownString(term: string): string {
  return (" " + term).slice(1);
}

/**
 * Posting lists are packed into typed arrays rather than a `Map` per term.
 * At a few thousand notes the Map-of-Maps layout held roughly 2x the heap of
 * the data it stored, and every parallel session paid it again.
 *
 * Frequencies are sums of the field weights, which are all multiples of 0.5,
 * so `Float32Array` stores them exactly and scores match the old layout bit
 * for bit.
 */
class Bm25Index {
  /** Documents by integer id. Freed ids are reused. */
  private docs: Array<Bm25Doc | null> = [];
  private docIds = new Map<string, number>();
  private freeDocIds: number[] = [];
  private liveDocs = 0;

  /**
   * term → vocabulary id. Its iteration order is the vocabulary order prefix
   * expansion scans, so a term that empties is deleted and re-appended later,
   * exactly as the earlier per-term Map behaved.
   */
  private termIds = new Map<string, number>();
  private vocab: string[] = [];
  private freeTermIds: number[] = [];
  private postingDocs: Uint32Array[] = [];
  private postingFreqs: Float32Array[] = [];
  /** Growable postings used only during the initial build, then sealed. */
  private staging: { docs: number[][]; freqs: number[][] } | null = null;

  /** normalised whole frontmatter value → the notes and keys carrying it */
  private exactValues = new Map<string, ExactEntry[]>();
  private totalLength = 0;

  /**
   * `include` scopes the index to one partition of the vault — active notes or
   * archived ones — so term statistics describe the notes actually searched.
   * An archive of old meetings would otherwise dilute every IDF weight.
   */
  constructor(
    graph: GraphIndex,
    private readonly include: (node: GraphNode) => boolean = () => true,
  ) {
    this.staging = { docs: [], freqs: [] };
    for (const ref of graph.getNotesByFolder("")) {
      const node = graph.getNode(ref.path);
      if (node && this.include(node)) this.addNote(node);
    }
    const { docs, freqs } = this.staging;
    for (let id = 0; id < docs.length; id++) {
      this.postingDocs[id] = Uint32Array.from(docs[id]);
      this.postingFreqs[id] = Float32Array.from(freqs[id]);
    }
    this.staging = null;
  }

  private get avgLength(): number {
    return this.liveDocs > 0 ? this.totalLength / this.liveDocs : 1;
  }

  private addNote(node: GraphNode): void {
    const termFreqs = new Map<string, number>();
    const add = (text: string, weight: number) => {
      for (const term of tokenize(text)) {
        termFreqs.set(term, (termFreqs.get(term) ?? 0) + weight);
      }
    };

    add(node.title, FIELD_WEIGHTS.title);
    add(node.tags.join(" "), FIELD_WEIGHTS.tags);
    add(node.headings.join(" "), FIELD_WEIGHTS.headings);
    add(node.bodySnippet ?? "", FIELD_WEIGHTS.body);

    // Frontmatter is stripped out of bodySnippet, so without this pass every
    // TPID, account id and custom field is invisible to search.
    const pendingExact: Array<{ normalized: string; key: string; value: string }> = [];
    for (const field of flattenFrontmatter(node.frontmatter)) {
      if (FRONTMATTER_SKIP_KEYS.has(field.key)) continue;
      add(field.value, FIELD_WEIGHTS.frontmatter);

      const normalized = normalizeValue(field.value);
      if (normalized) pendingExact.push({ normalized, key: field.key, value: field.value });
    }

    if (termFreqs.size === 0) return;

    const docId = this.freeDocIds.pop() ?? this.docs.length;

    for (const pending of pendingExact) {
      const bucket = this.exactValues.get(pending.normalized) ?? [];
      bucket.push({ doc: docId, key: pending.key, value: pending.value });
      this.exactValues.set(pending.normalized, bucket);
    }

    let length = 0;
    const terms = new Uint32Array(termFreqs.size);
    let i = 0;
    for (const [term, freq] of termFreqs) {
      length += freq;
      let termId = this.termIds.get(term);
      if (termId === undefined) termId = this.addTerm(term);
      this.appendPosting(termId, docId, freq);
      terms[i++] = termId;
    }

    this.docs[docId] = {
      path: node.path,
      title: node.title,
      length,
      titleKey: tokenize(node.title).join(" "),
      terms,
      exactKeys: pendingExact.map((p) => p.normalized),
    };
    this.docIds.set(node.path, docId);
    this.liveDocs++;
    this.totalLength += length;
  }

  private addTerm(term: string): number {
    const termId = this.freeTermIds.pop() ?? this.vocab.length;
    const own = ownString(term);
    this.termIds.set(own, termId);
    this.vocab[termId] = own;
    if (this.staging) {
      this.staging.docs[termId] = [];
      this.staging.freqs[termId] = [];
    } else {
      this.postingDocs[termId] = NO_DOCS;
      this.postingFreqs[termId] = NO_FREQS;
    }
    return termId;
  }

  private appendPosting(termId: number, docId: number, freq: number): void {
    if (this.staging) {
      this.staging.docs[termId].push(docId);
      this.staging.freqs[termId].push(freq);
      return;
    }
    // Copy-on-write: one note edit touches each of its own terms once, so the
    // O(df) copy is far cheaper than keeping slack in every posting list.
    const docs = this.postingDocs[termId];
    const freqs = this.postingFreqs[termId];
    const nextDocs = new Uint32Array(docs.length + 1);
    const nextFreqs = new Float32Array(freqs.length + 1);
    nextDocs.set(docs);
    nextFreqs.set(freqs);
    nextDocs[docs.length] = docId;
    nextFreqs[freqs.length] = freq;
    this.postingDocs[termId] = nextDocs;
    this.postingFreqs[termId] = nextFreqs;
  }

  private removeNote(path: string): void {
    const docId = this.docIds.get(path);
    if (docId === undefined) return;
    const doc = this.docs[docId];
    if (!doc) return;

    for (const termId of doc.terms) {
      const docs = this.postingDocs[termId];
      const at = docs.indexOf(docId);
      if (at < 0) continue;
      if (docs.length === 1) {
        // Dropping empty posting lists keeps the vocabulary honest, which
        // matters because prefix expansion scans every term still in it.
        this.termIds.delete(this.vocab[termId]);
        this.vocab[termId] = "";
        this.postingDocs[termId] = NO_DOCS;
        this.postingFreqs[termId] = NO_FREQS;
        this.freeTermIds.push(termId);
        continue;
      }
      const freqs = this.postingFreqs[termId];
      const nextDocs = new Uint32Array(docs.length - 1);
      const nextFreqs = new Float32Array(freqs.length - 1);
      nextDocs.set(docs.subarray(0, at));
      nextDocs.set(docs.subarray(at + 1), at);
      nextFreqs.set(freqs.subarray(0, at));
      nextFreqs.set(freqs.subarray(at + 1), at);
      this.postingDocs[termId] = nextDocs;
      this.postingFreqs[termId] = nextFreqs;
    }

    for (const normalized of doc.exactKeys) {
      const bucket = this.exactValues.get(normalized);
      if (!bucket) continue;
      const kept = bucket.filter((entry) => entry.doc !== docId);
      if (kept.length > 0) this.exactValues.set(normalized, kept);
      else this.exactValues.delete(normalized);
    }

    this.totalLength -= doc.length;
    this.docs[docId] = null;
    this.docIds.delete(path);
    this.freeDocIds.push(docId);
    this.liveDocs--;
  }

  /** Bring one note in line with the graph, whether it was edited or deleted. */
  upsert(graph: GraphIndex, path: string): void {
    this.removeNote(path);
    const node = graph.getNode(path);
    // Re-evaluated on every edit: archiving in flag mode is a frontmatter
    // change, which moves a note between partitions without moving the file.
    if (node && this.include(node)) this.addNote(node);
  }

  get size(): number {
    return this.liveDocs;
  }

  /**
   * Expand a query term that is not in the vocabulary to matching prefixes, so
   * a partial word ("custom") still retrieves the notes a substring search
   * would have found ("customer").
   */
  private expand(term: string): Array<{ termId: number; weight: number }> {
    const termId = this.termIds.get(term);
    if (termId !== undefined) return [{ termId, weight: 1 }];
    if (term.length < 3) return [];

    const matches: Array<{ termId: number; weight: number }> = [];
    for (const [candidate, candidateId] of this.termIds) {
      if (candidate.startsWith(term)) {
        matches.push({ termId: candidateId, weight: PREFIX_PENALTY });
        if (matches.length >= MAX_PREFIX_EXPANSIONS) break;
      }
    }
    return matches;
  }

  /**
   * Notes whose frontmatter holds the query as a *complete* value.
   *
   * Term scoring cannot distinguish "ACC-NORTHWIND-001" matching an account id
   * from it merely sharing the token "northwind" with a title, so identifier
   * lookups need whole-value equality to be answered honestly.
   */
  exactFieldMatches(query: string, accept?: (path: string) => boolean): ExactFieldHit[] {
    const normalized = normalizeValue(query);
    if (!normalized) return [];

    const hits: ExactFieldHit[] = [];
    for (const entry of this.exactValues.get(normalized) ?? []) {
      const doc = this.docs[entry.doc];
      if (!doc || (accept && !accept(doc.path))) continue;
      hits.push({ path: doc.path, title: doc.title, key: entry.key, value: entry.value });
    }
    return hits;
  }

  search(query: string, limit: number, accept?: (path: string) => boolean): Bm25Hit[] {
    const queryTerms = tokenize(query);
    if (queryTerms.length === 0 || this.liveDocs === 0) return [];

    const scores = new Map<number, number>();
    const uniqueTerms = [...new Set(queryTerms)];
    const useMask = uniqueTerms.length <= MASK_TERM_LIMIT;
    const masks = new Map<number, number>();
    const matchedSets = new Map<number, Set<string>>();
    const totalDocs = this.liveDocs;
    const avgLength = this.avgLength;

    for (const queryTerm of queryTerms) {
      const bit = useMask ? 1 << uniqueTerms.indexOf(queryTerm) : 0;
      for (const { termId, weight } of this.expand(queryTerm)) {
        const docs = this.postingDocs[termId];
        const freqs = this.postingFreqs[termId];

        // Probabilistic IDF, smoothed so a term present in most documents
        // contributes a small positive weight rather than a negative one.
        const df = docs.length;
        if (df === 0) continue;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));

        for (let k = 0; k < df; k++) {
          const docId = docs[k];
          const doc = this.docs[docId];
          if (!doc) continue;
          const termFreq = freqs[k];
          const norm = 1 - B + B * (doc.length / avgLength);
          const contribution =
            weight * idf * ((termFreq * (K1 + 1)) / (termFreq + K1 * norm));

          scores.set(docId, (scores.get(docId) ?? 0) + contribution);

          if (useMask) {
            masks.set(docId, (masks.get(docId) ?? 0) | bit);
          } else {
            let terms = matchedSets.get(docId);
            if (!terms) {
              terms = new Set();
              matchedSets.set(docId, terms);
            }
            terms.add(queryTerm);
          }
        }
      }
    }

    const hits: Bm25Hit[] = [];
    const queryKey = queryTerms.join(" ");

    for (const [docId, score] of scores) {
      const doc = this.docs[docId];
      if (!doc || (accept && !accept(doc.path))) continue;

      let boost = 1;
      if (doc.titleKey === queryKey) boost = EXACT_TITLE_BOOST;
      else if (doc.titleKey.startsWith(`${queryKey} `)) boost = PREFIX_TITLE_BOOST;

      let matchedTerms: string[];
      if (useMask) {
        const mask = masks.get(docId) ?? 0;
        matchedTerms = uniqueTerms.filter((_, i) => (mask & (1 << i)) !== 0);
      } else {
        matchedTerms = [...(matchedSets.get(docId) ?? [])];
      }

      hits.push({
        path: doc.path,
        title: doc.title,
        score: score * boost,
        matchedTerms,
      });
    }

    // Prefer documents matching more of the query before raw score, so a note
    // hitting every term outranks one that hits a single rare term repeatedly.
    // Path breaks remaining ties: without it the order falls out of posting-list
    // insertion order, so an incrementally updated index could rank equal-scoring
    // notes differently from a freshly built one.
    hits.sort(
      (a, b) =>
        b.matchedTerms.length - a.matchedTerms.length ||
        b.score - a.score ||
        a.path.localeCompare(b.path),
    );
    return hits.slice(0, Math.max(0, limit));
  }
}

/**
 * Keyed by graph instance. On a version change the graph is asked which notes
 * actually moved, so a one-note edit re-indexes one note rather than discarding
 * every posting list — measured at 10k notes, that is the difference between a
 * ~1s stall on the next query and an imperceptible one.
 */
let indexCache = new WeakMap<
  GraphIndex,
  Map<ArchiveScope, { index: Bm25Index; version: number; generation: number }>
>();

/**
 * One index per partition, built lazily: the archive partition costs nothing
 * until someone actually searches the archive.
 */
function getOrBuildIndex(graph: GraphIndex, scope?: ArchiveScope): Bm25Index {
  const partition = partitionFor(scope);
  let partitions = indexCache.get(graph);
  if (!partitions) {
    partitions = new Map();
    indexCache.set(graph, partitions);
  }

  const cached = partitions.get(partition);
  if (cached && cached.generation === archivePolicyGeneration()) {
    if (cached.version === graph.version) return cached.index;

    const changed = graph.changesSince(cached.version);
    if (changed) {
      for (const path of changed) cached.index.upsert(graph, path);
      cached.version = graph.version;
      return cached.index;
    }
  }

  const index = new Bm25Index(graph, (node) =>
    inPartition(partition, node.path, node.frontmatter),
  );
  partitions.set(partition, {
    index,
    version: graph.version,
    generation: archivePolicyGeneration(),
  });
  return index;
}

/** Drop cached indexes. Version tracking covers edits; this is for tests. */
export function invalidateBm25Index(): void {
  indexCache = new WeakMap();
}

export function bm25Search(
  graph: GraphIndex,
  query: string,
  limit: number,
  accept?: (path: string) => boolean,
  scope?: ArchiveScope,
): Bm25Hit[] {
  return getOrBuildIndex(graph, scope).search(query, limit, accept);
}

/** Notes whose frontmatter carries the query as a complete value. */
export function exactFieldSearch(
  graph: GraphIndex,
  query: string,
  accept?: (path: string) => boolean,
  scope?: ArchiveScope,
): ExactFieldHit[] {
  return getOrBuildIndex(graph, scope).exactFieldMatches(query, accept);
}
