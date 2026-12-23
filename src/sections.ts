/**
 * OIL — Section boundaries
 *
 * The one definition of where a heading's section starts and ends, shared by
 * the read tools and the write tools. They used to decide separately, and
 * disagreed on repeated headings: a read returned the last one while a write
 * replaced the first, so editing what had just been read destroyed another
 * section and reported success.
 *
 * A section runs from its heading line to the next heading of any level.
 */

export interface NoteSection {
  heading: string;
  /** 1-based position among the sections that share this heading. */
  occurrence: number;
  /** Nearest enclosing heading, or null at the top level. */
  parent: string | null;
  /** Offset just past the heading line's text, before its newline. */
  bodyStart: number;
  /** Offset of the next heading line, or the end of the text. */
  bodyEnd: number;
}

/**
 * List every section of a note in document order.
 *
 * Expects LF line endings. `from` skips a leading frontmatter block, whose YAML
 * comments would otherwise read as headings.
 */
export function findSections(text: string, from = 0): NoteSection[] {
  const lines = text.slice(from).split("\n");
  const fenced = findFencedLines(lines);
  const sections: NoteSection[] = [];
  const counts = new Map<string, number>();
  const enclosing: Array<{ level: number; heading: string }> = [];

  let offset = from;
  lines.forEach((line, i) => {
    const match = fenced[i] ? null : /^(#{1,6})\s+(.+)$/.exec(line);
    if (match) {
      const level = match[1].length;
      const heading = match[2].trim();
      while (enclosing.length > 0 && enclosing[enclosing.length - 1].level >= level) enclosing.pop();

      const previous = sections.at(-1);
      if (previous) previous.bodyEnd = offset;

      const occurrence = (counts.get(heading) ?? 0) + 1;
      counts.set(heading, occurrence);
      sections.push({
        heading,
        occurrence,
        parent: enclosing.at(-1)?.heading ?? null,
        bodyStart: offset + line.length,
        bodyEnd: text.length,
      });
      enclosing.push({ level, heading });
    }
    offset += line.length + 1;
  });
  return sections;
}

/**
 * Mark the lines inside fenced code blocks, where `# install deps` is a comment
 * rather than a heading.
 *
 * A fence that never closes is ignored. Markdown would treat the rest of the
 * note as code, but then one stray fence would hide every later section.
 */
function findFencedLines(lines: readonly string[]): boolean[] {
  const fenced = new Array<boolean>(lines.length).fill(false);
  // Shortest fence of each kind known to have no closing line below. A longer
  // one has none either, so a run of unclosed fences is not searched repeatedly.
  const unclosed: Record<string, number> = { "`": Infinity, "~": Infinity };
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(lines[i])?.[1];
    if (!open || open.length >= unclosed[open[0]]) continue;
    const close = new RegExp(`^ {0,3}${open[0]}{${open.length},}\\s*$`);
    let end = i + 1;
    while (end < lines.length && !close.test(lines[end])) end++;
    if (end === lines.length) {
      unclosed[open[0]] = open.length;
      continue;
    }
    fenced.fill(true, i, end + 1);
    i = end;
  }
  return fenced;
}

/** What a caller needs to tell same-named sections apart. */
export interface SectionOccurrence {
  occurrence: number;
  under: string | null;
  preview: string;
}

const PREVIEW_CHARS = 60;

export function describeOccurrences(
  text: string,
  matches: readonly NoteSection[],
): SectionOccurrence[] {
  return matches.map(({ occurrence, parent, bodyStart, bodyEnd }) => ({
    occurrence,
    under: parent,
    preview: text.slice(bodyStart, bodyEnd).replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS),
  }));
}
