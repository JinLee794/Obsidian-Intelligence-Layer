/**
 * OIL — Frontmatter parsing and flattening
 *
 * `parseMarkdown` is how the rest of the server reads a note's frontmatter, so
 * every consumer sees the same types whether a note was just parsed or came back
 * from the persisted index. `matter.ts` decides what it is allowed to contain.
 *
 * `flattenFrontmatter` turns nested frontmatter into flat `key.path` → value pairs so custom
 * structures are queryable. A vault that records opportunities as
 *
 *   opportunities:
 *     - name: Cloud Foundation
 *       guid: aabbccdd-…
 *
 * yields `opportunities.name` and `opportunities.guid` as first-class keys.
 * Array indices are deliberately omitted from the path so every element of a
 * collection aggregates under one queryable key.
 */

import parseFrontmatter from "./matter.js";

export interface ParsedMarkdown {
  data: Record<string, unknown>;
  /** Everything after the frontmatter block. */
  content: string;
}

/** Split a note into frontmatter and body. Throws when the frontmatter is malformed. */
export function parseMarkdown(text: string): ParsedMarkdown {
  const { data, content } = parseFrontmatter(text);
  return { data: normalizeFrontmatter(data), content };
}

/** Offset at which the body starts, 0 when there is no closed frontmatter block. */
export function bodyOffset(text: string): number {
  const start = text.startsWith("\uFEFF") ? 1 : 0;
  if (!text.startsWith("---", start) || text[start + 3] === "-") return 0;
  const close = text.indexOf("\n---", start + 3);
  if (close === -1) return 0;
  const end = close + 4;
  return text[end] === "\n" ? end + 1 : end;
}

const ISO_MIDNIGHT = /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/;

/**
 * Give dates one representation: `YYYY-MM-DD`, or a full ISO string when the
 * value carries a time.
 *
 * YAML reads an unquoted `date: 2026-12-01` as a Date, which the persisted index
 * then stores as `2026-12-01T00:00:00.000Z`. Consumers saw a Date after a build
 * and that string after a restart. The string form is folded too, so an index
 * saved by an older version reads the same as a fresh parse.
 *
 * Mutates in place: YAML aliases can share or even nest a node inside itself,
 * and copying would expand those without bound.
 */
export function normalizeFrontmatter(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  normalizeDates(data as Record<string, unknown>, new WeakSet());
  return data as Record<string, unknown>;
}

function normalizeDates(node: Record<string, unknown> | unknown[], seen: WeakSet<object>): void {
  if (seen.has(node)) return;
  seen.add(node);
  const container = node as Record<string, unknown>;
  for (const key of Object.keys(container)) {
    const value = container[key];
    if (value instanceof Date) {
      container[key] = Number.isNaN(value.getTime()) ? null : foldMidnight(value.toISOString());
    } else if (typeof value === "string") {
      container[key] = foldMidnight(value);
    } else if (value && typeof value === "object") {
      normalizeDates(value as Record<string, unknown>, seen);
    }
  }
}

function foldMidnight(value: string): string {
  return ISO_MIDNIGHT.test(value) ? value.slice(0, 10) : value;
}

/**
 * A frontmatter scalar as text. Identifiers are often written without quotes,
 * and YAML then hands back `tpid: 12345678` as a number.
 */
export function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

export interface FlatField {
  /** Dotted path, e.g. "opportunities.guid". Always lowercase. */
  key: string;
  /** Original value, casing preserved for display. */
  value: string;
}

const MAX_DEPTH = 5;
/** Ceiling on fields per note, so one pathological file cannot bloat the index. */
const MAX_FIELDS = 250;
/** Values longer than this are prose, not identifiers; body indexing covers them. */
const MAX_VALUE_CHARS = 400;

function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  );
}

/**
 * Flatten a frontmatter object into dotted key/value pairs.
 * Returns an empty array for anything that is not a plain object.
 */
export function flattenFrontmatter(frontmatter: unknown): FlatField[] {
  const out: FlatField[] = [];
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    return out;
  }

  const walk = (node: unknown, path: string, depth: number): void => {
    if (out.length >= MAX_FIELDS || depth > MAX_DEPTH) return;

    if (isScalar(node)) {
      const value = String(node).trim();
      if (value && value.length <= MAX_VALUE_CHARS) out.push({ key: path, value });
      return;
    }

    if (node instanceof Date) {
      out.push({ key: path, value: node.toISOString().slice(0, 10) });
      return;
    }

    if (Array.isArray(node)) {
      // No index in the path: every element aggregates under one key.
      for (const item of node) walk(item, path, depth + 1);
      return;
    }

    if (node && typeof node === "object") {
      for (const [childKey, childValue] of Object.entries(node)) {
        const nextPath = path ? `${path}.${childKey.toLowerCase()}` : childKey.toLowerCase();
        walk(childValue, nextPath, depth + 1);
      }
    }
  };

  for (const [key, value] of Object.entries(frontmatter as Record<string, unknown>)) {
    walk(value, key.toLowerCase(), 0);
  }

  return out;
}

/** Case-insensitive form used for exact-value lookups. */
export function normalizeValue(value: string): string {
  return value.trim().toLowerCase();
}
