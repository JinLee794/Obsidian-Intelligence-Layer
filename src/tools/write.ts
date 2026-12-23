/**
 * OIL — Write tools (v2)
 * Atomic writes with strict mtime checks and audit logging.
 */

import { readFile, stat } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { GraphIndex } from "../graph.js";
import type { SessionCache } from "../cache.js";
import type { OilConfig } from "../types.js";
import {
  errorCodeFromUnknown,
  errorResponse,
  jsonResponse,
  refField,
  truncateList,
  truncateText,
  MAX_TEXT_CHARS,
} from "../tool-responses.js";
import { validateVaultPath, validationError } from "../validation.js";
import { securePath, noteExists, readNote } from "../vault.js";
import {
  appendToSection,
  executeWrite,
  logWrite,
  replaceSection,
  type SectionWriteResult,
} from "../gate.js";
import type { SectionOccurrence } from "../sections.js";
import { NoteLockTimeoutError, withNoteLock } from "../note-lock.js";

const occurrenceParam = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe("Which one, from 1, when the heading repeats in the note");

/**
 * Register all Write tools on the MCP server.
 */
export function registerWriteTools(
  server: McpServer,
  vaultPath: string,
  graph: GraphIndex,
  cache: SessionCache,
  config: OilConfig,
): void {
  /**
   * Bring every derived index back in sync with a note that was just written.
   *
   * The file watcher also does this, but only after a debounce (and it can be
   * absent or throttled entirely). Doing it inline makes write→read
   * consistency deterministic: a note created or edited through these tools is
   * immediately visible to graph traversal, frontmatter lookups and search.
   * The resulting mtime is recorded so the watcher can drop its own echo
   * instead of re-indexing the same state a second time.
   *
   * The search indexes are not dropped here: they patch themselves from
   * `graph.changesSince()` on the next query, so a burst of writes costs one
   * patch rather than a full rebuild per write.
   */
  const syncIndexes = async (path: string): Promise<void> => {
    cache.invalidateNote(path);
    try {
      await graph.updateNote(path);
      cache.markSelfWrite(path, await getMtime(vaultPath, path));
    } catch {
      // A failed re-index must never fail an otherwise successful write.
    }
  };

  // ── atomic_append ─────────────────────────────────────────────────────

  server.registerTool(
    "atomic_append",
    {
      description:
        "Append content to a heading section only if the file mtime matches expected_mtime.",
      inputSchema: {
        path: z.string().describe("Note path within the vault"),
        heading: z.string().describe("Heading to append under"),
        content: z.string().describe("Content to append"),
        occurrence: occurrenceParam,
        expected_mtime: z
          .number()
          .describe("Expected file modification timestamp in milliseconds (use get_note_metadata.mtime_ms)"),
      },
    },
    async ({ path, heading, content, occurrence, expected_mtime }) => {
      const pathErr = validateVaultPath(path);
      if (pathErr) {
        return validationError(
          `atomic_append: ${pathErr}`,
          "INVALID_INPUT",
          {
            retryable: true,
            next_step:
              "Use a vault-relative path like Customers/Contoso.md without ../ segments or absolute prefixes, then retry atomic_append.",
          },
        );
      }
      if (!Number.isFinite(expected_mtime)) {
        return validationError(
          "atomic_append: expected_mtime must be a finite number",
          "INVALID_INPUT",
          {
            retryable: true,
            suggested_tools: ["get_note_metadata"],
            next_step:
              "Call get_note_metadata on the target note and retry atomic_append with its mtime_ms as expected_mtime.",
          },
        );
      }

      try {
        return await withWriteLock(vaultPath, path, async () => {
          const before = await getMtime(vaultPath, path);
          if (!mtimeMatches(before, expected_mtime)) {
            return errorResponse(
              "CONFLICT",
              "Stale write rejected: expected_mtime does not match current file state",
              {
                path,
                ...refField(path, heading),
                expected_mtime,
                current_mtime: before,
              },
              {
                retryable: true,
                suggested_tools: ["get_note_metadata"],
                next_step:
                  "Call get_note_metadata on the same path to fetch the latest mtime_ms, then retry atomic_append with that fresh value.",
              },
            );
          }

          const outcome = await appendToSection(
            vaultPath, path, heading, content, "append", occurrence,
          );
          if (outcome.status !== "written") {
            return await sectionNotWritten(vaultPath, path, heading, occurrence, outcome, "atomic_append");
          }
          await syncIndexes(path);

          const after = await getMtime(vaultPath, path);

          // Audit log (fire-and-forget)
          try {
            await logWrite(vaultPath, config, {
              operation: "atomic_append",
              path,
              detail: `append to §${heading} (mtime ${before} → ${after})`,
            });
          } catch {}

          return jsonResponse({
            status: "executed",
            path,
            ...refField(path, heading),
            previous_mtime: before,
            mtime_ms: after,
            version: after,
          });
        });
      } catch (err) {
        return errorResponse(
          errorCodeFromUnknown(err),
          `Failed to append: ${err instanceof Error ? err.message : String(err)}`,
          { path, ...refField(path, heading) },
        );
      }
    },
  );

  // ── atomic_replace ────────────────────────────────────────────────────

  server.registerTool(
    "atomic_replace",
    {
      description:
        "Replace full note content only if the file mtime matches expected_mtime.",
      inputSchema: {
        path: z.string().describe("Note path within the vault"),
        content: z.string().describe("Full replacement content"),
        expected_mtime: z
          .number()
          .describe("Expected file modification timestamp in milliseconds (use get_note_metadata.mtime_ms)"),
      },
    },
    async ({ path, content, expected_mtime }) => {
      const pathErr = validateVaultPath(path);
      if (pathErr) {
        return validationError(
          `atomic_replace: ${pathErr}`,
          "INVALID_INPUT",
          {
            retryable: true,
            next_step:
              "Use a vault-relative path like Customers/Contoso.md without ../ segments or absolute prefixes, then retry atomic_replace.",
          },
        );
      }
      if (!Number.isFinite(expected_mtime)) {
        return validationError(
          "atomic_replace: expected_mtime must be a finite number",
          "INVALID_INPUT",
          {
            retryable: true,
            suggested_tools: ["get_note_metadata"],
            next_step:
              "Call get_note_metadata on the target note and retry atomic_replace with its mtime_ms as expected_mtime.",
          },
        );
      }

      try {
        return await withWriteLock(vaultPath, path, async () => {
          const before = await getMtime(vaultPath, path);
          if (!mtimeMatches(before, expected_mtime)) {
            return errorResponse(
              "CONFLICT",
              "Stale write rejected: expected_mtime does not match current file state",
              {
                path,
                expected_mtime,
                current_mtime: before,
              },
              {
                retryable: true,
                suggested_tools: ["get_note_metadata"],
                next_step:
                  "Call get_note_metadata on the same path to fetch the latest mtime_ms, then retry atomic_replace with that fresh value.",
              },
            );
          }

          await executeWrite(vaultPath, path, content, "overwrite");
          await syncIndexes(path);

          const after = await getMtime(vaultPath, path);

          // Audit log (fire-and-forget)
          try {
            await logWrite(vaultPath, config, {
              operation: "atomic_replace",
              path,
              detail: `full replace (mtime ${before} → ${after})`,
            });
          } catch {}

          return jsonResponse({
            status: "executed",
            path,
            previous_mtime: before,
            mtime_ms: after,
            version: after,
          });
        });
      } catch (err) {
        return errorResponse(
          errorCodeFromUnknown(err),
          `Failed to replace: ${err instanceof Error ? err.message : String(err)}`,
          { path },
        );
      }
    },
  );

  // ── atomic_replace_section ────────────────────────────────────────────

  server.registerTool(
    "atomic_replace_section",
    {
      description:
        "Overwrite the body of one heading section, leaving the rest of the note untouched, only if the file mtime matches expected_mtime. Use this instead of atomic_replace to edit part of a note — atomic_replace requires you to supply the whole file.",
      inputSchema: {
        path: z.string().describe("Note path within the vault"),
        heading: z.string().describe("Heading whose body is replaced (without markdown # markers)"),
        content: z.string().describe("Replacement body for the section, excluding the heading line"),
        occurrence: occurrenceParam,
        expected_mtime: z
          .number()
          .describe("Expected file modification timestamp in milliseconds (use get_note_metadata.mtime_ms)"),
      },
    },
    async ({ path, heading, content, occurrence, expected_mtime }) => {
      const pathErr = validateVaultPath(path);
      if (pathErr) {
        return validationError(
          `atomic_replace_section: ${pathErr}`,
          "INVALID_INPUT",
          {
            retryable: true,
            next_step:
              "Use a vault-relative path like Customers/Contoso.md without ../ segments or absolute prefixes, then retry atomic_replace_section.",
          },
        );
      }
      if (!Number.isFinite(expected_mtime)) {
        return validationError(
          "atomic_replace_section: expected_mtime must be a finite number",
          "INVALID_INPUT",
          {
            retryable: true,
            suggested_tools: ["get_note_metadata"],
            next_step:
              "Call get_note_metadata on the target note and retry atomic_replace_section with its mtime_ms as expected_mtime.",
          },
        );
      }

      try {
        return await withWriteLock(vaultPath, path, async () => {
          const before = await getMtime(vaultPath, path);
          if (!mtimeMatches(before, expected_mtime)) {
            return errorResponse(
              "CONFLICT",
              "Stale write rejected: expected_mtime does not match current file state",
              {
                path,
                ...refField(path, heading),
                expected_mtime,
                current_mtime: before,
              },
              {
                retryable: true,
                suggested_tools: ["get_note_metadata"],
                next_step:
                  "Call get_note_metadata on the same path to fetch the latest mtime_ms, then retry atomic_replace_section with that fresh value.",
              },
            );
          }

          // Unlike atomic_append, a missing heading is an error rather than a
          // new section: replacing something that is not there is never intent.
          const outcome = await replaceSection(vaultPath, path, heading, content, occurrence);
          if (outcome.status !== "written") {
            return await sectionNotWritten(
              vaultPath, path, heading, occurrence, outcome, "atomic_replace_section",
            );
          }

          await syncIndexes(path);
          const after = await getMtime(vaultPath, path);

          try {
            await logWrite(vaultPath, config, {
              operation: "atomic_replace_section",
              path,
              detail: `replace §${heading} (mtime ${before} → ${after})`,
            });
          } catch {}

          return jsonResponse({
            status: "executed",
            path,
            ...refField(path, heading),
            previous_mtime: before,
            mtime_ms: after,
            version: after,
          });
        });
      } catch (err) {
        return errorResponse(
          errorCodeFromUnknown(err),
          `Failed to replace section: ${err instanceof Error ? err.message : String(err)}`,
          { path, ...refField(path, heading) },
        );
      }
    },
  );

  // ── create_note ───────────────────────────────────────────────────────

  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note in the vault. Fails if the note already exists — use atomic_replace to update existing notes.",
      inputSchema: {
        path: z.string().describe("Note path within the vault (e.g. Daily/2026-03-19.md)"),
        content: z.string().describe("Full content for the new note"),
      },
    },
    async ({ path, content }) => {
      const pathErr = validateVaultPath(path);
      if (pathErr) {
        return validationError(
          `create_note: ${pathErr}`,
          "INVALID_INPUT",
          {
            retryable: true,
            next_step:
              "Use a vault-relative path like Daily/2026-03-19.md without ../ segments or absolute prefixes, then retry create_note.",
          },
        );
      }

      try {
        return await withWriteLock(vaultPath, path, async () => {
          const exists = await noteExists(vaultPath, path);
          if (exists) {
            return errorResponse(
              "CONFLICT",
              "Note already exists — use atomic_replace to update it",
              { path },
              {
                retryable: false,
                suggested_tools: ["get_note_metadata", "atomic_replace"],
                next_step:
                  "If you intended to update this note, call get_note_metadata for the current mtime_ms and then use atomic_replace instead of create_note.",
              },
            );
          }

          await executeWrite(vaultPath, path, content, "create");
          await syncIndexes(path);

          try {
            await logWrite(vaultPath, config, {
              operation: "create_note",
              path,
              detail: "created new note",
            });
          } catch {}

          // Wait for mtime to stabilize — Obsidian may touch new files
          // within ~1-2s (indexing, metadata injection). Returning before
          // it settles would give the agent a stale mtime.
          const after = await getStableMtime(vaultPath, path);
          return jsonResponse({
            status: "created",
            path,
            mtime_ms: after,
            version: after,
          });
        });
      } catch (err) {
        return errorResponse(
          errorCodeFromUnknown(err),
          `Failed to create: ${err instanceof Error ? err.message : String(err)}`,
          { path },
        );
      }
    },
  );

  // ── get_agent_log ───────────────────────────────────────────────────

  server.registerTool(
    "get_agent_log",
    {
      description:
        "Read the agent audit log for a given date. Returns all logged write operations with timestamps, paths, and details.",
      inputSchema: {
        date: z
          .string()
          .optional()
          .describe("Date in YYYY-MM-DD format (default: today)"),
      },
    },
    async ({ date }) => {
      const dateStr = date ?? new Date().toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return validationError("get_agent_log: date must be YYYY-MM-DD format");
      }

      const logPath = `${config.schema.agentLog}${dateStr}.md`;
      try {
        const fullPath = securePath(vaultPath, logPath);
        const content = await readFile(fullPath, "utf-8");
        // Tail, not head: a busy day's log is append-only and the recent
        // entries are the ones worth spending context on.
        const body = truncateText(content, MAX_TEXT_CHARS, "tail");
        return jsonResponse({
          date: dateStr,
          path: logPath,
          log: body.text,
          ...(body.truncated
            ? { truncated: true, total_chars: body.total_chars, showing: "most recent entries" }
            : {}),
        });
      } catch {
        return jsonResponse({
          date: dateStr,
          path: logPath,
          log: null,
          message: "No log entries for this date.",
        });
      }
    },
  );
}

/** Explain why a section write did not happen. The file is unchanged. */
async function sectionNotWritten(
  vaultPath: string,
  path: string,
  heading: string,
  occurrence: number | undefined,
  outcome: Exclude<SectionWriteResult, { status: "written" }>,
  tool: string,
): Promise<ToolResponse> {
  if (outcome.status === "ambiguous") {
    const listed = truncateList<SectionOccurrence>(outcome.occurrences);
    return errorResponse(
      "CONFLICT",
      `Heading "${heading}" appears ${listed.total_count} times in ${path}; nothing was written`,
      { path, heading, occurrence_count: listed.total_count, occurrences: listed.items },
      {
        retryable: true,
        suggested_tools: ["read_note_section", tool],
        next_step: `Pick the section from occurrences and retry ${tool} with its occurrence number and the same expected_mtime.`,
      },
    );
  }

  const parsed = await readNote(vaultPath, path);
  const headings = truncateList([...parsed.sections.keys()]);
  return errorResponse(
    "NOT_FOUND",
    `Section "${heading}"${occurrence ? ` (occurrence ${occurrence})` : ""} not found in ${path}`,
    {
      path,
      available_headings: headings.items,
      ...(headings.truncated ? { heading_count: headings.total_count } : {}),
    },
    {
      retryable: true,
      suggested_tools: ["atomic_append", "atomic_replace_section"],
      next_step:
        "Pick a heading from available_headings, or use atomic_append which creates the section when it is missing.",
    },
  );
}

async function getMtime(vaultPath: string, path: string): Promise<number> {
  const fullPath = securePath(vaultPath, path);
  const fileStats = await stat(fullPath);
  return fileStats.mtimeMs;
}

/**
 * Wait for the file mtime to stabilize (stop changing).
 * Obsidian's file watcher can touch newly created/written files within ~1-2s
 * (indexing, metadata injection). If we return the mtime before it settles,
 * the agent's next atomic write will fail with "Stale write rejected".
 *
 * Strategy: wait `settleDelayMs` (default 1s) to let Obsidian's watcher fire,
 * then poll in `intervalMs` steps until two consecutive reads match or
 * `maxWaitMs` is exhausted.
 */
async function getStableMtime(
  vaultPath: string,
  path: string,
  maxWaitMs = 4000,
  settleDelayMs = 1000,
  intervalMs = 300,
): Promise<number> {
  // Let Obsidian's file-watcher debounce fire before we start checking
  await new Promise((r) => setTimeout(r, settleDelayMs));

  let prev = await getMtime(vaultPath, path);
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const cur = await getMtime(vaultPath, path);
    if (mtimeMatches(cur, prev)) return cur;
    prev = cur;
  }
  return prev;
}

function mtimeMatches(current: number, expected: number): boolean {
  // File systems can vary by sub-millisecond precision.
  return Math.abs(current - expected) <= 1;
}

const writeLocks = new Map<string, Promise<void>>();

type ToolResponse = ReturnType<typeof jsonResponse>;

/**
 * Serialize writes to one note: in-process through a promise queue, and across
 * OIL processes through a per-note lease. Writes to different notes never wait
 * on each other.
 */
async function withWriteLock<T>(
  vaultPath: string,
  path: string,
  work: () => Promise<T>,
): Promise<T | ToolResponse> {
  const key = path.replace(/\\/g, "/");
  const prior = writeLocks.get(key) ?? Promise.resolve();

  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prior.then(() => current);

  writeLocks.set(key, queued);
  await prior;

  try {
    return await withNoteLock(securePath(vaultPath, path), work);
  } catch (err) {
    if (!(err instanceof NoteLockTimeoutError)) throw err;
    return errorResponse(
      "CONFLICT",
      err.message,
      { path, holder: err.holder, waited_ms: err.waitedMs },
      {
        retryable: true,
        suggested_tools: ["get_note_metadata"],
        next_step:
          "Another session is writing this note. Call get_note_metadata for the latest mtime_ms, re-read the note if needed, then retry.",
      },
    );
  } finally {
    release?.();
    if (writeLocks.get(key) === queued) {
      writeLocks.delete(key);
    }
  }
}
