/**
 * OIL — Frontmatter parser
 *
 * The only module that imports gray-matter (enforced by check:code-safety).
 * Notes are data from outside this process: they arrive by sync, by sharing and
 * from agents saving what they read. A block that is not plain, bounded data is
 * malformed, like any other block that fails to parse.
 */

import matter from "gray-matter";

const { engines } = matter as unknown as { engines: Record<string, unknown> };

// Set on the library's shared engine table rather than passed per call, so no
// call site can leave it out.
engines.javascript = {
  parse(): never {
    throw new Error("JavaScript frontmatter is not supported");
  },
};

/**
 * Most values one note's frontmatter may expand to. The largest in a real
 * 1,610-note vault holds 231.
 */
const MAX_VALUES = 10_000;
/** gray-matter scans blank runs in quadratic time; 200 KB of them took over 8 s. */
const MAX_BLANK_RUN = 1_000;

/** Split a note into frontmatter and body. Throws when the frontmatter is malformed. */
export default function parseFrontmatter(text: string): {
  data: Record<string, unknown>;
  content: string;
} {
  if (hasLongBlankRun(frontmatterBlock(text))) {
    throw new Error("Frontmatter contains an unreasonably long blank run");
  }
  // Without an options argument, gray-matter keeps the full text of every note
  // version it has ever parsed.
  const { data, content } = matter(text, {});
  if (expandsBeyond(data, MAX_VALUES)) {
    throw new Error(`Frontmatter expands to more than ${MAX_VALUES} values`);
  }
  return { data, content };
}

/** The text gray-matter will treat as frontmatter: all of it when never closed. */
function frontmatterBlock(text: string): string {
  if (!/^\uFEFF?---/.test(text)) return "";
  const close = text.indexOf("\n---", 3);
  return close === -1 ? text : text.slice(0, close);
}

function hasLongBlankRun(block: string): boolean {
  for (const [run] of block.matchAll(/\s+/g)) {
    if (run.length > MAX_BLANK_RUN) return true;
  }
  return false;
}

/**
 * YAML aliases let a few lines stand for billions of values, or contain
 * themselves. Either makes the whole index impossible to save as JSON, so one
 * such note cost every session a full rebuild.
 */
function expandsBeyond(data: unknown, limit: number): boolean {
  const pending: unknown[] = [data];
  let count = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    for (const child of Object.values(value)) {
      if (++count > limit) return true;
      pending.push(child);
    }
  }
  return false;
}
