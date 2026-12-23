/**
 * OIL — Write execution and audit logging
 * Concurrency is enforced by the mtime checks in tools/write.ts; this module
 * only performs the write and records it to _agent-log/.
 */

import { readFile, writeFile, appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { OilConfig } from "./types.js";
import { securePath, noteExists, detectLineEnding, normalizeLineEndings } from "./vault.js";
import { bodyOffset } from "./frontmatter.js";
import {
  describeOccurrences,
  findSections,
  type NoteSection,
  type SectionOccurrence,
} from "./sections.js";

// ─── Write Execution ──────────────────────────────────────────────────────────

/**
 * Execute a write operation — actually writes to the vault filesystem.
 */
export async function executeWrite(
  vaultPath: string,
  path: string,
  content: string,
  mode: "create" | "overwrite" | "append",
): Promise<void> {
  const fullPath = securePath(vaultPath, path);
  const dir = dirname(fullPath);
  await mkdir(dir, { recursive: true });

  if (mode === "append") {
    await appendFile(fullPath, content, "utf-8");
  } else {
    await writeFile(fullPath, content, "utf-8");
  }
}

/**
 * Outcome of a write aimed at one section. Anything but `written` left the file
 * untouched.
 */
export type SectionWriteResult =
  | { status: "written" }
  | { status: "missing" }
  /** The heading repeats and the caller did not say which one it meant. */
  | { status: "ambiguous"; occurrences: SectionOccurrence[] };

/**
 * Append content under a specific heading section in a note.
 * If the heading doesn't exist, creates it at the end of the file.
 */
export async function appendToSection(
  vaultPath: string,
  path: string,
  heading: string,
  content: string,
  operation: "append" | "prepend" = "append",
  occurrence?: number,
): Promise<SectionWriteResult> {
  const body = normalizeLineEndings(content);
  return editSection(vaultPath, path, heading, occurrence, (raw, section) => {
    if (!section) {
      // Asking for the third "Notes" in a note without any is a mistake, not a
      // request to create the first.
      if (occurrence !== undefined && occurrence !== 1) return null;
      return raw.trimEnd() + "\n\n## " + heading + "\n\n" + body + "\n";
    }
    if (operation === "prepend") {
      return raw.slice(0, section.bodyStart) + "\n" + body + "\n" + raw.slice(section.bodyStart);
    }
    return raw.slice(0, section.bodyEnd).trimEnd() + "\n" + body + "\n" + raw.slice(section.bodyEnd);
  });
}

/**
 * Replace the body of one heading section, leaving the heading line and the
 * rest of the note untouched.
 */
export async function replaceSection(
  vaultPath: string,
  path: string,
  heading: string,
  content: string,
  occurrence?: number,
): Promise<SectionWriteResult> {
  const body = normalizeLineEndings(content).trim();
  return editSection(vaultPath, path, heading, occurrence, (raw, section) => {
    if (!section) return null;
    const tail = raw.slice(section.bodyEnd);
    return raw.slice(0, section.bodyStart) + "\n\n" + body + (tail ? "\n\n" + tail : "\n");
  });
}

/**
 * Locate one section and rewrite the note around it.
 *
 * `edit` receives the note with LF endings and returns its new text, or null to
 * leave it alone. Boundaries come from findSections, so what is written is
 * exactly what read_note_section reports for the same heading and occurrence.
 */
async function editSection(
  vaultPath: string,
  path: string,
  heading: string,
  occurrence: number | undefined,
  edit: (raw: string, section: NoteSection | undefined) => string | null,
): Promise<SectionWriteResult> {
  const fullPath = securePath(vaultPath, path);
  const original = await readFile(fullPath, "utf-8");

  // Work in LF, then restore the document's own convention so a CRLF note
  // never ends up with mixed line endings (which breaks naive line parsers).
  const eol = detectLineEnding(original);
  const raw = normalizeLineEndings(original);

  const wanted = heading.trim();
  const matches = findSections(raw, bodyOffset(raw)).filter((s) => s.heading === wanted);
  if (matches.length > 1 && occurrence === undefined) {
    return { status: "ambiguous", occurrences: describeOccurrences(raw, matches) };
  }
  const section = matches[(occurrence ?? 1) - 1];
  if (!section && matches.length > 0) return { status: "missing" };

  const result = edit(raw, section);
  if (result === null) return { status: "missing" };
  await writeFile(fullPath, eol === "\r\n" ? result.replace(/\n/g, "\r\n") : result, "utf-8");
  return { status: "written" };
}

// ─── Audit Logging ────────────────────────────────────────────────────────────

/**
 * Log a write operation to _agent-log/YYYY-MM-DD.md
 */
export async function logWrite(
  vaultPath: string,
  config: OilConfig,
  entry: {
    operation: string;
    path: string;
    detail?: string;
  },
): Promise<void> {
  if (!config.audit.logAllWrites) return;

  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toISOString().slice(11, 19);
  const logPath = `${config.schema.agentLog}${dateStr}.md`;
  const fullPath = securePath(vaultPath, logPath);

  const dir = dirname(fullPath);
  await mkdir(dir, { recursive: true });

  const logEntry = [
    "",
    // The [auto] marker is retained so previously written logs stay parseable.
    `### ${timeStr} — ${entry.operation} [auto]`,
    `- **Path:** \`${entry.path}\``,
  ];
  if (entry.detail) {
    logEntry.push(`- **Detail:** ${entry.detail}`);
  }
  logEntry.push("");

  // Check if log file exists to add header
  const exists = await noteExists(vaultPath, logPath);
  if (!exists) {
    const header = `---\ndate: ${dateStr}\ntags: [agent-log]\n---\n\n# Agent Log — ${dateStr}\n`;
    await writeFile(fullPath, header + logEntry.join("\n"), "utf-8");
  } else {
    await appendFile(fullPath, logEntry.join("\n"), "utf-8");
  }
}
