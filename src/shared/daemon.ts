/**
 * OIL — Shared-mode daemon
 *
 * One process holds the vault — graph, watcher, caches, semantic index and the
 * write queue — and serves every client session that connects over the local
 * endpoint. Each session gets its own MCP protocol state; nothing else is
 * duplicated, so N sessions cost one vault load, one watcher and one set of
 * indexes, and writes from different sessions queue on the same per-note lock.
 *
 * The daemon lives as long as it has sessions, plus `OIL_SHARED_IDLE_SECONDS`
 * after the last one leaves, so a host that restarts or a chat that reopens
 * within that window reuses the loaded vault.
 */

import { createServer, connect, type Server, type Socket } from "node:net";
import { readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CreateOilServerOptions, OilCore, createOilSession } from "../server.js";
import type { SharingSnapshot } from "../tools/core.js";
import { SERVER_VERSION } from "../version.js";
import {
  handshakeNonce,
  handshakeProof,
  proofMatches,
  readHandshakeLine,
  resolveSharedEndpoint,
  sharedIdleMsFromEnv,
  type SharedEndpoint,
} from "./endpoint.js";
import { SocketServerTransport } from "./socket-transport.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * Before any session has connected, the daemon waits at least this long: the
 * stub that started it is still connecting, even when the idle window is 0.
 */
const FIRST_SESSION_GRACE_MS = 15_000;

const NONCE_PATTERN = /^[0-9a-f]{32}$/;

export interface SharedDaemonOptions {
  vaultPath: string;
  endpoint: SharedEndpoint;
  /** How long to outlive the last session. */
  idleMs: number;
  core?: CreateOilServerOptions;
  /** Load the vault at startup instead of on first use. */
  eager?: boolean;
  handshakeTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface SharedDaemon {
  pid: number;
  /** Sessions currently connected. */
  readonly sessions: number;
  /** Resolves once the core exists; tests use it to inspect shared state. */
  core: Promise<OilCore>;
  /** Resolves after the daemon has stopped and persisted its index. */
  closed: Promise<void>;
  stop(reason?: string): Promise<void>;
}

interface Session {
  mcp: McpServer;
  socket: Socket;
}

interface Loaded {
  createOilSession: typeof createOilSession;
  core: Promise<OilCore>;
}

/**
 * Listen on the endpoint and serve the vault.
 *
 * Resolves to null when another daemon already owns the endpoint: two stubs
 * that both found nothing listening may each start one, and the loser simply
 * leaves the vault to the winner.
 */
export async function startSharedDaemon(options: SharedDaemonOptions): Promise<SharedDaemon | null> {
  const { vaultPath, endpoint, idleMs } = options;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const log = options.log ?? ((line: string) => console.error(`[OIL shared] ${line}`));

  const sessions = new Map<number, Session>();
  const handshaking = new Set<Socket>();
  const startedAt = new Date().toISOString();
  let nextSessionId = 0;
  let served = 0;
  let stopping: Promise<void> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolveFn) => (resolveClosed = resolveFn));

  // Sessions that connect while the server module is still loading wait on
  // this rather than going unanswered until their handshake times out.
  let resolveLoaded!: (value: Loaded) => void;
  let rejectLoaded!: (err: unknown) => void;
  const loaded = new Promise<Loaded>((resolveFn, rejectFn) => {
    resolveLoaded = resolveFn;
    rejectLoaded = rejectFn;
  });
  // Connections wait on this; a failed load is reported once, by stop().
  loaded.catch(() => {});

  const server = createServer({ pauseOnConnect: true });
  const snapshot = (sessionId: number): SharingSnapshot => ({
    mode: "shared",
    daemon_pid: process.pid,
    session_id: sessionId,
    sessions: sessions.size,
    sessions_served: served,
    started_at: startedAt,
    idle_exit_seconds: Math.round(idleMs / 1_000),
  });

  const clearIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const scheduleIdle = (): void => {
    if (stopping || sessions.size > 0 || handshaking.size > 0) return;
    clearIdle();
    const wait = served === 0 ? Math.max(idleMs, FIRST_SESSION_GRACE_MS) : idleMs;
    idleTimer = setTimeout(() => void stop(served === 0 ? "no session connected" : "idle"), wait);
  };

  const handshake = async (socket: Socket): Promise<Buffer> => {
    const nonce = handshakeNonce();
    socket.write(`${JSON.stringify({ oil_shared: "hello", v: 1, nonce })}\n`);
    const { message, rest } = await readHandshakeLine(socket, handshakeTimeoutMs);
    const clientNonce = message.nonce;
    if (
      message.oil_shared !== "auth" ||
      typeof clientNonce !== "string" ||
      !NONCE_PATTERN.test(clientNonce) ||
      !proofMatches(handshakeProof(endpoint.secret, "client", nonce), message.proof)
    ) {
      throw new Error("Handshake rejected: peer does not hold the shared secret");
    }
    socket.write(
      `${JSON.stringify({
        oil_shared: "ok",
        proof: handshakeProof(endpoint.secret, "daemon", clientNonce),
        pid: process.pid,
        version: SERVER_VERSION,
        sessions: sessions.size + 1,
      })}\n`,
    );
    return rest;
  };

  const accept = async (socket: Socket): Promise<void> => {
    let rest: Buffer;
    try {
      rest = await handshake(socket);
    } catch (err) {
      log(`Connection refused: ${(err as Error).message}`);
      socket.destroy();
      return;
    }

    let core: OilCore;
    let openSession: Loaded["createOilSession"];
    try {
      const ready = await loaded;
      openSession = ready.createOilSession;
      core = await ready.core;
    } catch {
      socket.destroy();
      return;
    }
    if (stopping || socket.destroyed) {
      socket.destroy();
      return;
    }

    const id = ++nextSessionId;
    served++;
    const mcp = openSession(core, { sharing: () => snapshot(id) });
    const transport = new SocketServerTransport(socket, rest);
    sessions.set(id, { mcp, socket });
    // Chained before the session's own handler by Protocol.connect.
    transport.onclose = () => {
      if (!sessions.delete(id)) return;
      log(`Session ${id} closed (${sessions.size} remaining).`);
      void mcp.close().catch(() => {});
      scheduleIdle();
    };
    try {
      await mcp.connect(transport);
      log(`Session ${id} connected (${sessions.size} active).`);
    } catch (err) {
      log(`Session ${id} failed to start: ${(err as Error).message}`);
      sessions.delete(id);
      socket.destroy();
    }
  };

  server.on("connection", (socket: Socket) => {
    // A socket error with no listener would throw; the close that follows is
    // what ends the session.
    socket.on("error", () => {});
    if (stopping) {
      socket.destroy();
      return;
    }
    clearIdle();
    handshaking.add(socket);
    void accept(socket).finally(() => {
      handshaking.delete(socket);
      scheduleIdle();
    });
  });

  const stop = (reason = "stopped"): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      clearIdle();
      log(`Stopping (${reason}).`);
      server.close();
      for (const socket of handshaking) socket.destroy();
      const open = [...sessions.values()];
      sessions.clear();
      for (const { socket } of open) socket.destroy();
      await Promise.allSettled(open.map(({ mcp }) => mcp.close()));
      try {
        const core = await (await loaded).core;
        await core.shutdown();
      } catch (err) {
        log(`Vault shutdown failed: ${(err as Error).message}`);
      }
      removePidFile(endpoint.pidFile);
      resolveClosed();
    })();
    return stopping;
  };

  // Listen before loading anything heavy: two stubs that both found nothing
  // listening may each start a daemon, and the loser should cost next to nothing.
  if (!(await listen(server, endpoint.path, log))) return null;

  let corePromise: Promise<OilCore>;
  try {
    const serverModule = await import("../server.js");
    corePromise = serverModule.createOilCore(vaultPath, options.core ?? {});
    corePromise.catch(() => {});
    resolveLoaded({ createOilSession: serverModule.createOilSession, core: corePromise });
  } catch (err) {
    rejectLoaded(err);
    log(`Could not start: ${(err as Error).message}`);
    await stop("startup failed");
    return null;
  }

  try {
    const core = await corePromise;
    if (options.eager) core.hydration.begin();
    else void core.hydration.prime();
  } catch (err) {
    log(`Could not start: ${(err as Error).message}`);
    await stop("startup failed");
    return null;
  }

  writePidFile(endpoint.pidFile, startedAt);
  log(
    `Daemon ${process.pid} serving the vault (idle exit ${Math.round(idleMs / 1_000)}s, ${options.eager ? "eager" : "lazy"} hydration).`,
  );
  scheduleIdle();

  return {
    pid: process.pid,
    get sessions() {
      return sessions.size;
    },
    core: corePromise,
    closed,
    stop,
  };
}

/**
 * Bind the endpoint, or report that a live daemon already has it.
 *
 * A Unix socket file outlives a daemon that crashed. Only a socket that
 * refuses connections is removed; one that answers belongs to a live daemon.
 */
async function listen(server: Server, path: string, log: (line: string) => void): Promise<boolean> {
  const attempt = (): Promise<NodeJS.ErrnoException | null> =>
    new Promise((resolveFn) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        resolveFn(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveFn(null);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(path);
    });

  let err = await attempt();
  if (err?.code === "EADDRINUSE" && process.platform !== "win32" && !(await answers(path))) {
    err = await takeOverStaleSocket(path, attempt, log);
  }
  if (!err) return true;
  if (err.code === "EADDRINUSE") return false;
  throw err;
}

/** A takeover marker older than this was left by a daemon that died mid-takeover. */
const TAKEOVER_STALE_MS = 10_000;

/**
 * Replace a dead daemon's socket, one daemon at a time.
 *
 * Two daemons can both find the socket dead. Without the marker the second
 * would unlink the socket the first has just bound and listen too, leaving two
 * daemons on one vault. The holder re-probes before unlinking; anyone who
 * cannot take the marker leaves the endpoint to the one who did.
 */
async function takeOverStaleSocket(
  path: string,
  attempt: () => Promise<NodeJS.ErrnoException | null>,
  log: (line: string) => void,
): Promise<NodeJS.ErrnoException | null> {
  const marker = `${path}.takeover`;
  const busy = Object.assign(new Error("Another daemon is taking over the endpoint"), {
    code: "EADDRINUSE",
  }) as NodeJS.ErrnoException;
  if (!claimMarker(marker)) return busy;
  try {
    if (await answers(path)) return busy;
    log("Removing a stale socket left by a daemon that is no longer running.");
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
    return await attempt();
  } finally {
    rmSync(marker, { force: true });
  }
}

/** Create the takeover marker, clearing one a dead daemon left behind. */
function claimMarker(marker: string): boolean {
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(marker, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch {
      try {
        if (Date.now() - statSync(marker).mtimeMs <= TAKEOVER_STALE_MS) return false;
        rmSync(marker, { force: true });
      } catch {
        // Removed by its holder in the meantime; try again.
      }
    }
  }
  return false;
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolveFn) => {
    const probe = connect(path);
    const done = (alive: boolean) => {
      probe.destroy();
      resolveFn(alive);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(1_000, () => done(false));
  });
}

function writePidFile(file: string, startedAt: string): void {
  try {
    writeFileSync(
      file,
      JSON.stringify({ pid: process.pid, version: SERVER_VERSION, started_at: startedAt }),
      { mode: 0o600 },
    );
  } catch {
    // Diagnostics only.
  }
}

function removePidFile(file: string): void {
  try {
    const recorded = JSON.parse(readFileSync(file, "utf-8")) as { pid?: number };
    if (recorded.pid === process.pid) rmSync(file, { force: true });
  } catch {
    // Missing or replaced by a newer daemon.
  }
}

/** Entry point for `OIL_SHARED_ROLE=daemon`, started by the launcher. */
export async function runSharedDaemon(vaultPath: string): Promise<void> {
  const endpoint = resolveSharedEndpoint(vaultPath);
  const daemon = await startSharedDaemon({
    vaultPath,
    endpoint,
    idleMs: sharedIdleMsFromEnv(),
    core: { resourceBudget: true },
    eager: process.env.OIL_HYDRATE?.trim().toLowerCase() === "eager",
  });
  if (!daemon) {
    console.error("[OIL shared] Another daemon already serves this vault — exiting.");
    process.exit(0);
  }

  const onSignal = (signal: NodeJS.Signals) => void daemon.stop(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await daemon.closed;
  process.exit(0);
}
