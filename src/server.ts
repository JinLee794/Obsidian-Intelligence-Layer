/**
 * OIL — Server assembly
 *
 * Separated from the process entry point so the startup contract can be tested
 * over an in-memory transport, without spawning a process or a real client.
 *
 * The ordering here is the contract: everything the MCP handshake needs is
 * cheap and bounded, and everything that touches the vault at scale runs behind
 * the hydration gate. `createOilServer` returns as soon as the tool surface
 * exists, so the caller can connect a transport immediately.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { stat } from "node:fs/promises";
import { loadConfig, DEFAULT_CONFIG, applyEnvOverrides } from "./config.js";
import { GraphIndex } from "./graph.js";
import { SessionCache } from "./cache.js";
import { VaultWatcher } from "./watcher.js";
import { SemanticIndex, attachSemanticIndex } from "./semantic.js";
import { invalidateSearchIndex, setExcludedFolders } from "./search.js";
import { applyArchivePolicy, startArchiveScheduler } from "./archive.js";
import { Hydration, type HydrationOptions } from "./hydration.js";
import { acquireIndexLock } from "./index-lock.js";
import { ResourceBudget, type ResourceBudgetOptions } from "./resource-budget.js";
import { registerCoreTools, type SharingSnapshot } from "./tools/core.js";
import { registerRetrieveTools } from "./tools/retrieve.js";
import { registerWriteTools } from "./tools/write.js";
import { registerDomainTools } from "./tools/domain.js";
import { registerArchiveTools } from "./tools/archive.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";
import type { OilConfig } from "./types.js";

/**
 * Tools that must answer while the vault is still warming.
 *
 * `get_health` is how a caller — human or agent — finds out *why* the other
 * tools are waiting. Gating it behind the same promise would make the one
 * diagnostic that matters unavailable exactly when it is needed.
 */
const UNGATED_TOOLS = new Set(["get_health"]);

/** Ceiling on the one vault read that happens before the handshake. */
const CONFIG_READ_DEADLINE_MS = 3_000;

/**
 * Everything that holds the vault: one per process, whatever the number of
 * sessions. In shared mode many sessions are served from a single core.
 */
export interface OilCore {
  vaultPath: string;
  hydration: Hydration;
  config: OilConfig;
  graph: GraphIndex;
  cache: SessionCache;
  watcher: VaultWatcher;
  semantic: SemanticIndex;
  /** Null unless the shared memory budget was enabled. */
  budget: ResourceBudget | null;
  /** Stops background work and persists the index. Does not close any session. */
  shutdown: () => Promise<void>;
}

export interface OilServer extends OilCore {
  server: McpServer;
  /** Shuts the core down, then closes the session. */
  shutdown: () => Promise<void>;
}

export interface OilSessionOptions {
  /** What `get_health` reports about how this process is shared. */
  sharing?: () => SharingSnapshot;
}

export interface CreateOilServerOptions {
  /** Overrides for the hydration gate — tests use this to shorten backoff. */
  hydration?: HydrationOptions;
  /** Skip the background watcher. Tests that assert on hydration alone use this. */
  watch?: boolean;
  /**
   * Join the machine-wide memory budget shared by every OIL process. Off unless
   * set, so tests and embedders never publish records; the CLI entry enables it.
   */
  resourceBudget?: boolean | ResourceBudgetOptions;
}

/** Counts background jobs so the vault is never released out from under one. */
class BackgroundWork {
  private count = 0;
  private waiters: (() => void)[] = [];

  get active(): number {
    return this.count;
  }

  /** Counted from the moment it is scheduled, not from when it starts. */
  enter(): () => void {
    this.count++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.count--;
      if (this.count > 0) return;
      const waiters = this.waiters;
      this.waiters = [];
      for (const wake of waiters) wake();
    };
  }

  /** Resolves once no job is running. */
  idle(): Promise<void> {
    if (this.count === 0) return Promise.resolve();
    return new Promise((resolveFn) => this.waiters.push(resolveFn));
  }

  async track<T>(work: () => Promise<T>): Promise<T> {
    const leave = this.enter();
    try {
      return await work();
    } finally {
      leave();
    }
  }
}

export async function createOilServer(
  vaultPath: string,
  options: CreateOilServerOptions = {},
): Promise<OilServer> {
  const core = await createOilCore(vaultPath, options);
  const server = createOilSession(core);
  return {
    ...core,
    server,
    shutdown: async () => {
      await core.shutdown();
      await server.close();
    },
  };
}

/**
 * One MCP session over an existing core: its own protocol state and tool
 * registrations, sharing the core's graph, cache, watcher and write queue.
 *
 * Tool modules keep no per-registration state, so any number of sessions can
 * be registered against one core.
 */
export function createOilSession(core: OilCore, options: OilSessionOptions = {}): McpServer {
  const { vaultPath, graph, cache, watcher, config, hydration, budget } = core;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const gated = gateToolsOnHydration(server, hydration);

  registerCoreTools(
    gated,
    vaultPath,
    graph,
    cache,
    watcher,
    config,
    hydration,
    () => budget?.snapshot ?? null,
    options.sharing,
  );
  registerRetrieveTools(gated, vaultPath, graph, cache, config);
  registerWriteTools(gated, vaultPath, graph, cache, config);
  registerDomainTools(gated, vaultPath, graph, cache, config);
  registerArchiveTools(gated, vaultPath, graph, cache, config);
  return server;
}

/**
 * Assemble everything that holds the vault, without any MCP session.
 *
 * Returns as soon as the components exist; vault I/O waits for hydration.
 */
export async function createOilCore(
  vaultPath: string,
  options: CreateOilServerOptions = {},
): Promise<OilCore> {
  // ── Configuration ───────────────────────────────────────────────────────
  // One small read of the vault root, bounded: a hung network mount must not
  // be able to hold the handshake open, and defaults are always serviceable.
  const config = await withDeadline(
    loadConfig(vaultPath),
    CONFIG_READ_DEADLINE_MS,
    () => {
      console.error(
        `[OIL] Config read exceeded ${CONFIG_READ_DEADLINE_MS}ms — starting on defaults.`,
      );
      return applyEnvOverrides({ ...DEFAULT_CONFIG });
    },
  );
  setExcludedFolders(config.search.excludeFolders);
  if (config.search.excludeFolders.length > 0) {
    console.error(`[OIL] Search excludes: ${config.search.excludeFolders.join(", ")}`);
  }
  applyArchivePolicy(config);
  if (config.archive.enabled) {
    console.error(
      `[OIL] Archive: ${config.archive.mode} mode, root '${config.archive.root}', ${config.archive.rules.length} rule(s), run '${config.archive.run}', search '${config.archive.index.search}'.`,
    );
  }

  // ── In-memory components (construction only — no vault I/O) ─────────────
  const graph = new GraphIndex(vaultPath);
  const cache = new SessionCache();
  const semantic = new SemanticIndex(
    vaultPath,
    config.semantic,
    config.provenance.semantic.enabled,
  );
  attachSemanticIndex(graph, semantic);
  const watcher = new VaultWatcher(vaultPath, graph, cache);

  // ── Hydration: everything that scales with the vault ────────────────────
  const background = new BackgroundWork();
  let stopArchive: () => void = () => {};
  const graphFile = config.search.graphIndexFile;

  /**
   * Hand back everything `hydrate` loaded. The next gated call runs `hydrate`
   * again, which reloads the persisted index and catches up on changes made in
   * the meantime, the same way a new session does.
   */
  const release = async (): Promise<void> => {
    // `canRelease` held when this was called, but a timer or a daily check
    // already past its own guard can still start work. Stop every producer and
    // let what is running finish before anything it writes to is dropped.
    stopArchive();
    stopArchive = () => {};
    semantic.stop();
    await watcher.stop();
    await background.idle();
    // Progress first: a release must never cost the next load a rebuild.
    await graph
      .flush(graphFile)
      .catch((err) => console.error("[OIL] Could not save index before release:", err));
    // A semantic refresh started in the meantime sees the unload and stops
    // without saving; see SemanticIndex.unload.
    semantic.unload();
    graph.unload();
    invalidateSearchIndex();
    cache.clear();
    (globalThis as { gc?: () => void }).gc?.();
  };

  const hydration = new Hydration(
    () =>
      hydrate(vaultPath, config, graph, semantic, watcher, options.watch !== false, background, () => {
        stopArchive();
        // Semantic refresh is otherwise lazy (next search). A scheduled run may
        // happen with no search to follow, so drop archived vectors now — after
        // any refresh already in flight against the pre-archive graph.
        stopArchive = startArchiveScheduler(
          vaultPath,
          graph,
          config,
          cache,
          () => {
            void semantic
              .refresh(graph)
              .then(() => semantic.ensureFresh(graph))
              .catch(() => {});
          },
          (run) => background.track(run),
        );
      }),
    {
      probe: () => preflightVault(vaultPath),
      release,
      // Background work holds the graph it started on; releasing under it
      // would either waste the work or persist a half-empty index.
      canRelease: () =>
        !graph.building && !semantic.busy && watcher.idle && background.active === 0,
      ...options.hydration,
    },
  );

  const budget = options.resourceBudget
    ? new ResourceBudget(
        {
          loaded: () => hydration.ready,
          activeCalls: () => hydration.activeCallCount,
          lastActivityAt: () => hydration.lastActivityAt,
          release: (minIdleMs, cause) => hydration.releaseIfIdle(minIdleMs, cause),
        },
        options.resourceBudget === true ? {} : options.resourceBudget,
      )
    : null;
  budget?.start();

  return {
    vaultPath,
    hydration,
    config,
    graph,
    cache,
    watcher,
    semantic,
    budget,
    shutdown: async () => {
      hydration.stop();
      await budget?.stop();
      semantic.stop();
      stopArchive();
      await watcher.stop();
      // Indexing that is not persisted is indexing the next session repeats.
      // A session that ends mid-rebuild used to discard everything it had just
      // read, so a client whose sessions are shorter than a full re-index never
      // converged — it paid the same cost on every connect.
      await graph
        .flush(config.search.graphIndexFile)
        .then((saved) => {
          if (saved) console.error("[OIL] Index progress saved on shutdown.");
        })
        .catch((err) => console.error("[OIL] Could not save index on shutdown:", err));
    },
  };
}

/**
 * Bring the vault online.
 *
 * Ordered so a failure is attributable: the preflight names a bad path before
 * a directory walk turns it into a bare ENOENT stack, and the watcher only
 * starts once there is a graph for it to invalidate.
 */
async function hydrate(
  vaultPath: string,
  config: OilConfig,
  graph: GraphIndex,
  semantic: SemanticIndex,
  watcher: VaultWatcher,
  watch: boolean,
  background: BackgroundWork,
  onGraphCurrent: () => void = () => {},
): Promise<void> {
  const deferred = (task: () => Promise<unknown>, label: string): void =>
    runDeferred(task, label, background);
  await preflightVault(vaultPath);

  const graphFile = config.search.graphIndexFile;
  let loaded = await graph.loadFromDisk(graphFile);

  if (loaded) {
    const stats = graph.getStats();
    console.error(
      `[OIL] Graph loaded from disk — ${stats.noteCount} notes. Incremental update in background.`,
    );
  } else {
    // Parallel sessions on a fresh vault would each walk and parse every note.
    // One builds; the others wait and load what it saves.
    const lease = await acquireIndexLock(vaultPath, "graph", { wait: true });
    let saving = false;
    try {
      if (lease?.waited) loaded = await graph.loadFromDisk(graphFile);
      if (!loaded) {
        console.error("[OIL] No persisted graph index — full build...");
        const startTime = Date.now();
        await graph.build();
        const stats = graph.getStats();
        console.error(
          `[OIL] Graph index built in ${Date.now() - startTime}ms — ${stats.noteCount} notes, ${stats.linkCount} links, ${stats.tagCount} tags.`,
        );
        // Persistence is a startup optimisation for the *next* run, never a reason
        // to fail this one — and never a reason to make callers wait for it either.
        // The lease is held until the file lands so waiters load it, not rebuild.
        saving = true;
        deferred(async () => {
          try {
            await graph.saveToDisk(graphFile);
          } finally {
            await lease?.release();
          }
        }, "Graph index save");
      }
    } finally {
      if (!saving) await lease?.release();
    }
  }

  // Vectors come from the sidecar; embedding anything new is deferred so a cold
  // vault — or a model that still has to be pulled — never delays readiness.
  // Until it catches up, search runs on the lexical tiers.
  await semantic.load();
  if (config.semantic.enabled) {
    console.error(
      `[OIL] Semantic tier: ${semantic.stats.note_count} cached vector(s), model '${config.semantic.model}'. Refreshing in background.`,
    );
    deferred(() => semantic.refresh(graph), "Semantic refresh");
  }

  const startWatcher = (): void => {
    if (!watch) return;
    watcher.start();
    console.error("[OIL] File watcher started.");
    void watcher
      .whenReady()
      .then(() => console.error("[OIL] File watcher ready — vault changes are now observed."))
      .catch((err) => console.error("[OIL] File watcher never became ready:", err));
  };

  if (loaded) {
    // Revalidation is deferred past readiness — the loaded index already serves
    // — but it runs *before* the watcher's recursive scan, not after it. Both
    // traverse the whole vault, so they are kept apart; the order matters
    // because only one of them is load-bearing. Revalidation is what lets a
    // stale index converge, and it checkpoints as it goes, so a session shorter
    // than the walk still makes permanent progress. Gating it behind the
    // watcher meant any session shorter than the watcher's scan did no index
    // work whatsoever — such a client never converged, however often it
    // reconnected. Live changes during the rebuild are the smaller loss: the
    // rebuild is itself re-reading the vault, and the watcher follows directly.
    deferred(async () => {
      // Revalidation re-reads every changed note; after a sync touches the whole
      // vault, N sessions doing it at once is N full re-reads. Take turns, and
      // a session that waited reloads the result rather than repeating it.
      const lease = await acquireIndexLock(vaultPath, "graph", { wait: true });
      try {
        if (lease?.waited) await graph.loadFromDisk(graphFile);
        await graph.buildIncremental(graphFile);
      } finally {
        await lease?.release();
      }
      // Archive rules judge notes by the graph, so they wait for it to be current.
      onGraphCurrent();
      startWatcher();
    }, "Background incremental rebuild");
  } else {
    onGraphCurrent();
    startWatcher();
  }
}

/**
 * Fail a bad vault path by name.
 *
 * Without this the first symptom is `ENOENT: scandir` from deep inside the
 * directory walk — which reads as a crashed server rather than "that path is
 * not there yet", the common case for a cloud-synced or network vault on a
 * machine that just woke up.
 */
async function preflightVault(vaultPath: string): Promise<void> {
  let info;
  try {
    info = await stat(vaultPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      code === "ENOENT"
        ? `Vault path does not exist: ${vaultPath}. If it is on a synced or network drive it may not be mounted yet — OIL will keep retrying.`
        : `Vault path is unreadable (${code ?? "unknown error"}): ${vaultPath}`,
    );
  }
  if (!info.isDirectory()) {
    throw new Error(`Vault path is not a directory: ${vaultPath}`);
  }
}

/**
 * Wrap every registered tool so it waits for a usable vault.
 *
 * Done here rather than in each tool module so the guarantee cannot be
 * forgotten when a tool is added: registration is the only way onto the
 * surface, and everything that goes through it is gated by construction.
 */
function gateToolsOnHydration(server: McpServer, hydration: Hydration): McpServer {
  type RegisterTool = McpServer["registerTool"];
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => ReturnType<RegisterTool>;

  const proxy = Object.create(server) as McpServer;
  (proxy as unknown as { registerTool: unknown }).registerTool = (...args: unknown[]) => {
    const [name, config, handler] = args as [string, unknown, (...a: unknown[]) => unknown];
    if (UNGATED_TOOLS.has(name)) return register(name, config, handler);

    return register(name, config, (...callArgs: unknown[]) =>
      hydration.use(() => handler(...callArgs)),
    );
  };
  return proxy;
}

/**
 * Run background work without letting its failure reach the process.
 *
 * A bare `void promise` here would be an unhandled rejection, and Node 20+
 * exits the process on those — turning a failed background refresh into a dead
 * MCP server.
 *
 * Counted as background work from the moment it is scheduled, so an idle
 * release cannot slip in between scheduling and the first await.
 */
function runDeferred(
  task: () => Promise<unknown>,
  label: string,
  background: BackgroundWork,
): void {
  const leave = background.enter();
  setImmediate(() => {
    void (async () => {
      try {
        await task();
      } catch (err) {
        console.error(`[OIL] ${label} failed:`, err);
      } finally {
        leave();
      }
    })();
  });
}

async function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => T,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
