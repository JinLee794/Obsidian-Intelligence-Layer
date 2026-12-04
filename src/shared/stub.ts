/**
 * OIL — Shared-mode stub
 *
 * What a client session actually launches when `OIL_SHARED=1`: a small process
 * that relays the session's stdio to the daemon serving the vault, starting
 * that daemon if none is running. It holds no vault state, so each extra
 * session costs one small Node process instead of a full vault load.
 *
 * The relay is transparent to the client with two exceptions, both on the
 * daemon going away mid-session (a crash, or a stop while sessions were open):
 * requests that were in flight are answered with an error asking the client to
 * retry, and the stub replays the session's `initialize` to a fresh daemon so
 * the client can carry on without reconnecting.
 *
 * If no daemon can be reached at startup, the stub reports that and the
 * process serves the session itself, exactly as without the flag.
 */

import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { pidAlive } from "../index-lock.js";
import { SERVER_VERSION } from "../version.js";
import {
  handshakeNonce,
  handshakeProof,
  proofMatches,
  readHandshakeLine,
  resolveSharedEndpoint,
  sharedChildArgs,
  sharedChildEnv,
  type SharedEndpoint,
} from "./endpoint.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const LAUNCHER_TIMEOUT_MS = 10_000;
/** Daemon starts attempted per connect before giving up on shared mode. */
const MAX_SPAWNS_PER_CONNECT = 3;
/** A daemon that keeps dying is not worth chasing; serve nothing rather than loop. */
const MAX_RECONNECTS = 5;
const RECONNECT_WINDOW_MS = 60_000;
/** JSON-RPC server error: the request reached a daemon that then went away. */
const RESTARTED_ERROR_CODE = -32000;
const NONCE_PATTERN = /^[0-9a-f]{32}$/;
const NEWLINE = Buffer.from("\n");

export type StubOutcome = "relaying" | "fallback";

interface Connection {
  socket: Socket;
  rest: Buffer;
  daemonPid: number | null;
}

type JsonRpcId = string | number;

interface ParsedLine {
  id?: JsonRpcId;
  method?: string;
  isRequest: boolean;
  isResponse: boolean;
  message: Record<string, unknown> | null;
}

function connectTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.OIL_SHARED_CONNECT_TIMEOUT_MS?.trim());
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CONNECT_TIMEOUT_MS;
}

const log = (line: string): void => console.error(`[OIL shared] ${line}`);

/**
 * Relay this process's stdio to the shared daemon.
 *
 * Resolves `"fallback"` without having read stdin when no daemon could be
 * reached, so the caller can serve the session standalone with nothing lost.
 */
export async function runSharedStub(vaultPath: string): Promise<StubOutcome> {
  let endpoint: SharedEndpoint;
  try {
    endpoint = resolveSharedEndpoint(vaultPath);
  } catch (err) {
    log(`Shared mode unavailable (${(err as Error).message}) — serving this session directly.`);
    return "fallback";
  }

  const timeoutMs = connectTimeoutFromEnv();
  const first = await connectOrSpawn(endpoint, vaultPath, timeoutMs);
  if (!first) {
    log(`No shared daemon reachable within ${timeoutMs}ms — serving this session directly.`);
    return "fallback";
  }
  log(`Relaying to shared daemon ${first.daemonPid ?? "?"}.`);
  new Relay(endpoint, vaultPath, timeoutMs).start(first);
  return "relaying";
}

class Relay {
  private socket: Socket | null = null;
  private reconnecting = false;
  private exiting = false;
  /** Lines from the client that arrived while no daemon was connected. */
  private readonly queued: Array<{ line: Buffer; parsed: ParsedLine }> = [];
  /** Client requests the current daemon has not answered yet. */
  private readonly pending = new Map<string, JsonRpcId>();
  /** Replayed `initialize` requests whose answers the client must not see. */
  private readonly replays = new Set<string>();
  private initializeRequest: Record<string, unknown> | null = null;
  private initializedNotification: Buffer | null = null;
  private replayCount = 0;
  private awaitingDrain = false;
  private readonly restarts: number[] = [];

  private readonly readClient = lineReader((line) => this.onClientLine(line));
  private readDaemon = lineReader((line) => this.onDaemonLine(line));

  constructor(
    private readonly endpoint: SharedEndpoint,
    private readonly vaultPath: string,
    private readonly timeoutMs: number,
  ) {}

  start(connection: Connection): void {
    this.attach(connection);

    process.stdin.on("data", (chunk: Buffer) => this.readClient(chunk));
    process.stdin.on("end", () => void this.exit(0));
    process.stdin.on("close", () => void this.exit(0));
    process.stdin.on("error", () => void this.exit(0));
    process.stdout.on("error", () => void this.exit(0));
    process.on("SIGINT", () => void this.exit(0));
    process.on("SIGTERM", () => void this.exit(0));
    process.stdin.resume();
  }

  private attach({ socket, rest }: Connection): void {
    this.socket = socket;
    this.readDaemon = lineReader((line) => this.onDaemonLine(line));
    socket.on("data", (chunk: Buffer) => this.readDaemon(chunk));
    socket.on("drain", () => {
      if (!this.reconnecting) process.stdin.resume();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (!this.exiting) void this.reconnect();
    });
    if (rest.length > 0) this.readDaemon(rest);
    socket.resume();
  }

  private onClientLine(line: Buffer): void {
    const parsed = parseLine(line);
    if (parsed.method === "initialize" && parsed.isRequest && parsed.message) {
      this.initializeRequest = parsed.message;
    } else if (parsed.method === "notifications/initialized" && !parsed.isRequest) {
      this.initializedNotification = line;
    }

    if (this.reconnecting || !this.socket) {
      this.queued.push({ line, parsed });
      return;
    }
    this.toDaemon(line, parsed);
  }

  private toDaemon(line: Buffer, parsed: ParsedLine): void {
    const socket = this.socket;
    if (!socket) return;
    if (parsed.isRequest && parsed.id !== undefined) {
      this.pending.set(idKey(parsed.id), parsed.id);
    } else if (parsed.method === "notifications/cancelled") {
      // A cancelled request is never answered, so it must not be failed later
      // as "restarted" if the daemon goes away.
      const requestId = (parsed.message?.params as { requestId?: unknown } | undefined)?.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        this.pending.delete(idKey(requestId));
      }
    }
    if (!socket.write(Buffer.concat([line, NEWLINE]))) process.stdin.pause();
  }

  private onDaemonLine(line: Buffer): void {
    const parsed = parseLine(line);
    if (parsed.isResponse && parsed.id !== undefined) {
      const key = idKey(parsed.id);
      if (this.replays.delete(key)) return;
      this.pending.delete(key);
    }
    this.toClient(line);
  }

  private toClient(line: Buffer): void {
    process.stdout.write(line);
    if (process.stdout.write(NEWLINE) || this.awaitingDrain) return;
    const socket = this.socket;
    this.awaitingDrain = true;
    socket?.pause();
    process.stdout.once("drain", () => {
      this.awaitingDrain = false;
      socket?.resume();
    });
  }

  private async reconnect(): Promise<void> {
    if (this.reconnecting || this.exiting) return;
    this.reconnecting = true;
    process.stdin.pause();

    const now = Date.now();
    this.restarts.push(now);
    while (this.restarts.length > 0 && now - this.restarts[0] > RECONNECT_WINDOW_MS) this.restarts.shift();
    if (this.restarts.length > MAX_RECONNECTS) {
      log(`Shared daemon lost ${this.restarts.length} times in a minute — giving up.`);
      this.failPending();
      await this.exit(1);
      return;
    }

    log("Shared daemon connection lost — reconnecting.");
    this.failPending();
    this.replays.clear();

    const connection = await connectOrSpawn(this.endpoint, this.vaultPath, this.timeoutMs);
    if (this.exiting) {
      connection?.socket.destroy();
      return;
    }
    if (!connection) {
      log("Could not reach a shared daemon again — ending the session.");
      await this.exit(1);
      return;
    }

    log(`Reconnected to shared daemon ${connection.daemonPid ?? "?"}.`);
    this.attach(connection);
    this.replayInitialize();
    this.reconnecting = false;
    for (const { line, parsed } of this.queued.splice(0)) this.toDaemon(line, parsed);
    process.stdin.resume();
  }

  /**
   * Bring the new daemon's session to where the client believes it is. Its
   * reply is swallowed: the client already has one from the first daemon.
   */
  private replayInitialize(): void {
    if (!this.initializeRequest || !this.socket) return;
    const id = `oil-shared-replay-${++this.replayCount}`;
    this.replays.add(idKey(id));
    this.socket.write(`${JSON.stringify({ ...this.initializeRequest, id })}\n`);
    if (this.initializedNotification) {
      this.socket.write(Buffer.concat([this.initializedNotification, NEWLINE]));
    }
  }

  /** In-flight requests died with their daemon; say so rather than leave the client waiting. */
  private failPending(): void {
    for (const id of this.pending.values()) {
      this.toClient(
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: RESTARTED_ERROR_CODE,
              message: "The shared OIL server restarted before answering. Please retry.",
            },
          }),
        ),
      );
    }
    this.pending.clear();
  }

  private async exit(code: number): Promise<void> {
    if (this.exiting) return;
    this.exiting = true;
    const socket = this.socket;
    if (socket && !socket.destroyed) {
      await new Promise<void>((resolveFn) => {
        const timer = setTimeout(resolveFn, 1_000);
        socket.once("close", () => {
          clearTimeout(timer);
          resolveFn();
        });
        socket.end();
      });
    }
    process.exit(code);
  }
}

/**
 * Connect to the daemon, starting one if nothing answers.
 *
 * Several stubs may start at once; each may launch a daemon, the first to bind
 * the endpoint serves and the rest exit, and every stub connects to the winner.
 */
async function connectOrSpawn(
  endpoint: SharedEndpoint,
  vaultPath: string,
  timeoutMs: number,
): Promise<Connection | null> {
  const deadline = Date.now() + timeoutMs;
  let launched: number | null = null;
  let spawns = 0;
  let lastSpawnAt = 0;
  let delay = 50;

  for (;;) {
    try {
      return await connectOnce(endpoint);
    } catch {
      // Not listening yet, or a daemon that is shutting down.
    }
    if (Date.now() >= deadline) return null;

    const daemonGone = launched === null || !pidAlive(launched);
    if (daemonGone && spawns < MAX_SPAWNS_PER_CONNECT && Date.now() - lastSpawnAt >= 1_000) {
      spawns++;
      lastSpawnAt = Date.now();
      launched = await spawnDaemon(endpoint, vaultPath);
    }

    await sleep(Math.max(0, Math.min(delay, deadline - Date.now())));
    delay = Math.min(delay * 2, 500);
  }
}

async function connectOnce(endpoint: SharedEndpoint): Promise<Connection> {
  const socket = connect(endpoint.path);
  socket.on("error", () => {});
  try {
    await new Promise<void>((resolveFn, reject) => {
      const timer = setTimeout(() => reject(new Error("connect timed out")), HANDSHAKE_TIMEOUT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolveFn();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const hello = await readHandshakeLine(socket, HANDSHAKE_TIMEOUT_MS);
    const daemonNonce = hello.message.nonce;
    if (
      hello.message.oil_shared !== "hello" ||
      typeof daemonNonce !== "string" ||
      !NONCE_PATTERN.test(daemonNonce) ||
      hello.rest.length > 0
    ) {
      throw new Error("Unexpected greeting from shared endpoint");
    }

    const nonce = handshakeNonce();
    socket.write(
      `${JSON.stringify({
        oil_shared: "auth",
        proof: handshakeProof(endpoint.secret, "client", daemonNonce),
        nonce,
        pid: process.pid,
        version: SERVER_VERSION,
      })}\n`,
    );

    const ok = await readHandshakeLine(socket, HANDSHAKE_TIMEOUT_MS);
    if (
      ok.message.oil_shared !== "ok" ||
      !proofMatches(handshakeProof(endpoint.secret, "daemon", nonce), ok.message.proof)
    ) {
      throw new Error("Shared endpoint failed to prove it holds the shared secret");
    }
    const pid = ok.message.pid;
    return { socket, rest: ok.rest, daemonPid: typeof pid === "number" ? pid : null };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

/** Start a daemon through the launcher; resolves to its pid once known. */
function spawnDaemon(endpoint: SharedEndpoint, vaultPath: string): Promise<number | null> {
  return new Promise((resolveFn) => {
    let child;
    try {
      child = spawn(process.execPath, sharedChildArgs(), {
        cwd: endpoint.directory,
        env: sharedChildEnv("launcher", endpoint, vaultPath),
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolveFn(null);
      return;
    }

    let output = "";
    let settled = false;
    const settle = (pid: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveFn(pid);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(null);
    }, LAUNCHER_TIMEOUT_MS);

    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => (output += chunk));
    child.once("error", () => settle(null));
    child.once("close", () => {
      try {
        const pid = (JSON.parse(output.trim()) as { daemon_pid?: unknown }).daemon_pid;
        settle(typeof pid === "number" ? pid : null);
      } catch {
        settle(null);
      }
    });
  });
}

/** Split a byte stream into lines without re-copying long lines chunk by chunk. */
function lineReader(onLine: (line: Buffer) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        if (start < chunk.length) parts.push(chunk.subarray(start));
        return;
      }
      let end = newline;
      if (end > start && chunk[end - 1] === 0x0d) end--;
      const piece = chunk.subarray(start, end);
      const line = parts.length > 0 ? Buffer.concat([...parts, piece]) : piece;
      parts = [];
      if (line.length > 0) onLine(line);
      start = newline + 1;
    }
  };
}

function parseLine(line: Buffer): ParsedLine {
  let message: unknown;
  try {
    message = JSON.parse(line.toString("utf-8"));
  } catch {
    return { isRequest: false, isResponse: false, message: null };
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return { isRequest: false, isResponse: false, message: null };
  }
  const record = message as Record<string, unknown>;
  const id =
    typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;
  const method = typeof record.method === "string" ? record.method : undefined;
  return {
    id,
    method,
    isRequest: method !== undefined && id !== undefined,
    isResponse: method === undefined && id !== undefined,
    message: record,
  };
}

function idKey(id: JsonRpcId): string {
  return `${typeof id}:${id}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}
