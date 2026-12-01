import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GraphIndex } from "../graph.js";
import type { SessionCache } from "../cache.js";
import type { VaultWatcher } from "../watcher.js";
import type { OilConfig } from "../types.js";
import { getSemanticIndex, semanticRemedy } from "../semantic.js";
import type { Hydration } from "../hydration.js";
import type { BudgetSnapshot } from "../resource-budget.js";
import { jsonResponse } from "../tool-responses.js";
import { SERVER_NAME, SERVER_VERSION } from "../version.js";
import { archiveStatus } from "../archive.js";

/**
 * How this process is shared between client sessions. `standalone` is one
 * process per session; `shared` is one daemon serving every session.
 */
export interface SharingSnapshot {
  mode: "standalone" | "shared";
  [detail: string]: unknown;
}

export function registerCoreTools(
  server: McpServer,
  vaultPath: string,
  graph: GraphIndex,
  cache: SessionCache,
  watcher: VaultWatcher,
  config: OilConfig,
  hydration?: Hydration,
  budget: () => BudgetSnapshot | null = () => null,
  sharing: () => SharingSnapshot = () => ({ mode: "standalone" }),
): void {
  server.registerTool(
    "get_health",
    {
      description:
        "Summary-level runtime visibility for OIL. Returns server identity, startup state, index freshness, cache stats, watcher status, and audit availability without loading full logs.",
      inputSchema: {},
    },
    async () => {
      if (hydration) {
        // Report the reachability check rather than race it, then count this
        // call as demand: a caller asking about the vault is about to use it.
        await hydration.primed();
        hydration.warm();
      }
      const audit = await getAuditSummary(vaultPath, config);
      const graphStats = graph.getStats();
      const startup = hydration?.snapshot ?? {
        phase: "ready" as const,
        attempts: 0,
        reason: null,
        duration_ms: null,
      };
      const semantic = getSemanticIndex(graph)?.stats;
      if (semantic && semantic.status === "cold" && !semantic.reason && startup.phase !== "ready") {
        semantic.reason = "The semantic tier starts once the vault has loaded.";
      }

      return jsonResponse({
        server: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          runtime_profile: "current-client-optimized",
        },
        sharing: sharing(),
        // Never gated: this is how a caller learns why the other tools are
        // waiting, so it has to answer while the vault is still warming.
        startup,
        index: {
          note_count: graphStats.noteCount,
          link_count: graphStats.linkCount,
          tag_count: graphStats.tagCount,
          last_indexed: graph.lastIndexed.toISOString(),
          building: graph.building,
        },
        semantic: semantic ?? {
          status: "disabled",
          model: config.semantic.model,
          note_count: 0,
          dimensions: 0,
          reason: "Semantic tier not attached",
          remedy: semanticRemedy(
            "disabled",
            "Semantic tier not attached",
            config.semantic.model,
            config.semantic.endpoint,
          ),
        },
        cache: cache.getStats(),
        watcher: watcher.getStatus(),
        memory: memoryReport(graph, hydration, budget()),
        audit,
        archive: config.archive.enabled
          ? await archiveStatus(vaultPath, graph, config).catch(() => ({ enabled: true }))
          : { enabled: false },
        config: {
          meetings_root: config.schema.meetingsRoot,
          customers_root: config.schema.customersRoot,
          agent_log: config.schema.agentLog,
        },
      });
    },
  );
}

/**
 * What this process holds, and whether it will give it back.
 *
 * RSS is the figure the OS charges for; heap is what the index itself uses.
 * After a release RSS lags heap until V8 returns freed pages, so both are shown.
 */
function memoryReport(
  graph: GraphIndex,
  hydration: Hydration | undefined,
  budget: BudgetSnapshot | null,
): Record<string, unknown> {
  const usage = process.memoryUsage();
  const mb = (bytes: number): number => Math.round((bytes / (1024 * 1024)) * 10) / 10;
  const idleMs = hydration?.idleReleaseMs ?? 0;
  return {
    rss_mb: mb(usage.rss),
    heap_used_mb: mb(usage.heapUsed),
    external_mb: mb(usage.external + usage.arrayBuffers),
    vault_loaded: !graph.unloaded && (hydration?.ready ?? true),
    idle_release_minutes: idleMs > 0 ? Math.round((idleMs / 60_000) * 10) / 10 : null,
    unloads: hydration?.snapshot.unloads ?? 0,
    last_used_at: hydration?.snapshot.last_used_at ?? null,
    budget: budget ?? { enabled: false },
  };
}

async function getAuditSummary(vaultPath: string, config: OilConfig): Promise<{
  enabled: boolean;
  path: string;
  last_log_date: string | null;
  last_write_at: string | null;
}> {
  const logDir = join(vaultPath, config.schema.agentLog);

  try {
    const entries = await readdir(logDir, { withFileTypes: true });
    const candidates = entries
      .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();

    if (candidates.length === 0) {
      return {
        enabled: config.audit.logAllWrites,
        path: config.schema.agentLog,
        last_log_date: null,
        last_write_at: null,
      };
    }

    const latest = candidates[candidates.length - 1];
    const latestPath = join(logDir, latest);
    const fileStats = await stat(latestPath);

    return {
      enabled: config.audit.logAllWrites,
      path: config.schema.agentLog,
      last_log_date: latest.replace(/\.md$/, ""),
      last_write_at: fileStats.mtime.toISOString(),
    };
  } catch {
    return {
      enabled: config.audit.logAllWrites,
      path: config.schema.agentLog,
      last_log_date: null,
      last_write_at: null,
    };
  }
}