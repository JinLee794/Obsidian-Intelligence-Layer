/**
 * Shared mode — one daemon serving many sessions.
 *
 * The daemon runs in-process here and each "session" is an SDK client on its
 * own socket, speaking the same handshake a stub does. The spawned-process
 * behaviour (launcher, stub relay, reconnect) is exercised end to end outside
 * this suite; what is pinned here is the contract every session relies on:
 * one vault load, per-session protocol state, writes that queue on one lock,
 * and an endpoint no one without the secret can use.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  endpointIdentity,
  handshakeNonce,
  handshakeProof,
  proofMatches,
  readHandshakeLine,
  resolveSharedEndpoint,
  sharedChildArgs,
  sharedRole,
  type SharedEndpoint,
} from "../shared/endpoint.js";
import { startSharedDaemon, type SharedDaemon } from "../shared/daemon.js";
import { SocketServerTransport } from "../shared/socket-transport.js";

let tempDir: string;
let vaultRoot: string;
let lockDir: string;
let previousLockDir: string | undefined;
const daemons: SharedDaemon[] = [];
const clients: Client[] = [];

const NOTE_COUNT = 40;
const TARGET = "Shared/Target.md";

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "oil-shared-"));
  vaultRoot = join(tempDir, "vault");
  lockDir = join(tempDir, "locks");
  previousLockDir = process.env.OIL_LOCK_DIR;
  process.env.OIL_LOCK_DIR = lockDir;

  await mkdir(join(vaultRoot, "Notes"), { recursive: true });
  await mkdir(join(vaultRoot, "Shared"), { recursive: true });
  await Promise.all(
    Array.from({ length: NOTE_COUNT }, (_, i) =>
      writeFile(
        join(vaultRoot, "Notes", `Note ${i}.md`),
        `# Note ${i}\n\n[[Note ${(i + 1) % NOTE_COUNT}]]\n`,
        "utf-8",
      ),
    ),
  );
  await writeFile(join(vaultRoot, TARGET), "# Target\n\n## Log\n", "utf-8");
});

afterEach(async () => {
  while (clients.length > 0) await clients.pop()?.close().catch(() => undefined);
  while (daemons.length > 0) await daemons.pop()?.stop("test").catch(() => undefined);
});

afterAll(async () => {
  if (previousLockDir === undefined) delete process.env.OIL_LOCK_DIR;
  else process.env.OIL_LOCK_DIR = previousLockDir;
  await rm(tempDir, { recursive: true, force: true });
});

function endpointFor(vaultPath: string, extra: NodeJS.ProcessEnv = {}): SharedEndpoint {
  return resolveSharedEndpoint(vaultPath, { OIL_LOCK_DIR: lockDir, ...extra }, "oil-test-entry");
}

async function startDaemon(endpoint: SharedEndpoint, idleMs = 60_000): Promise<SharedDaemon> {
  const daemon = await startSharedDaemon({
    vaultPath: vaultRoot,
    endpoint,
    idleMs,
    core: { watch: false, hydration: { retryDelaysMs: [50], gateTimeoutMs: 60_000 } },
    log: () => {},
  });
  if (!daemon) throw new Error("daemon did not start");
  daemons.push(daemon);
  return daemon;
}

/** The client half of the handshake, as a stub performs it. */
async function openSession(endpoint: SharedEndpoint, secret = endpoint.secret): Promise<{ socket: Socket; rest: Buffer }> {
  const socket = netConnect(endpoint.path);
  socket.on("error", () => {});
  await new Promise<void>((resolveFn, reject) => {
    socket.once("connect", resolveFn);
    socket.once("error", reject);
  });
  try {
    const hello = await readHandshakeLine(socket, 5_000);
    const nonce = handshakeNonce();
    socket.write(
      `${JSON.stringify({
        oil_shared: "auth",
        proof: handshakeProof(secret, "client", String(hello.message.nonce)),
        nonce,
      })}\n`,
    );
    const ok = await readHandshakeLine(socket, 5_000);
    if (!proofMatches(handshakeProof(endpoint.secret, "daemon", nonce), ok.message.proof)) {
      throw new Error("daemon proof mismatch");
    }
    return { socket, rest: ok.rest };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function connectClient(endpoint: SharedEndpoint, name: string): Promise<Client> {
  const { socket, rest } = await openSession(endpoint);
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(new SocketServerTransport(socket, rest));
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  return JSON.parse(result.content[0].text);
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolveFn) => setTimeout(resolveFn, 20));
  }
}

describe("shared mode — role and endpoint", () => {
  it("is off unless OIL_SHARED is set, and only the spawned children take other roles", () => {
    expect(sharedRole({})).toBe("standalone");
    expect(sharedRole({ OIL_SHARED_ROLE: "daemon" })).toBe("standalone");
    expect(sharedRole({ OIL_SHARED: "1" })).toBe("stub");
    expect(sharedRole({ OIL_SHARED: "true", OIL_SHARED_ROLE: "daemon" })).toBe("daemon");
    expect(sharedRole({ OIL_SHARED: "1", OIL_SHARED_ROLE: "launcher" })).toBe("launcher");
    expect(sharedRole({ OIL_SHARED: "1", OIL_SHARED_ROLE: "bogus" })).toBe("stub");
  });

  it("never lets differently configured sessions share a daemon", () => {
    const base = endpointFor(vaultRoot);
    expect(endpointFor(vaultRoot).key).toBe(base.key);
    expect(endpointFor(join(tempDir, "other-vault")).key).not.toBe(base.key);
    expect(endpointFor(vaultRoot, { OIL_HYDRATE: "eager" }).key).not.toBe(base.key);
    expect(endpointFor(vaultRoot, { NODE_OPTIONS: "--max-old-space-size=512" }).key).not.toBe(base.key);
    // Role selection is not configuration.
    expect(endpointFor(vaultRoot, { OIL_SHARED: "1", OIL_SHARED_IDLE_SECONDS: "5" }).key).toBe(base.key);
    // A spawned child listens exactly where its stub looks.
    expect(endpointFor(join(tempDir, "elsewhere"), { OIL_SHARED_KEY: base.key }).key).toBe(base.key);
    expect(endpointFor(vaultRoot, { OIL_SHARED_KEY: "not-a-key" }).key).toBe(base.key);
  });

  it.runIf(process.platform === "win32")("folds case the way Windows paths and variables do", () => {
    const env = { OIL_LOCK_DIR: lockDir, OIL_HYDRATE: "lazy" };
    const lower = endpointIdentity(vaultRoot.toLowerCase(), env, "entry");
    const upper = endpointIdentity(vaultRoot.toUpperCase(), { OIL_LOCK_DIR: lockDir, oil_hydrate: "lazy" }, "entry");
    expect(upper).toBe(lower);
  });

  it("hands spawned children an absolute --vault, since they run from another directory", () => {
    const args = sharedChildArgs(
      ["node", "/abs/cli.js", "mcp", "--vault=./My Vault", "--other=./x"],
      ["--inspect=9229", "--max-old-space-size=512"],
    );
    expect(args).toEqual([
      "--max-old-space-size=512",
      "/abs/cli.js",
      "mcp",
      `--vault=${resolve("./My Vault")}`,
      "--other=./x",
    ]);
  });
});

describe("shared mode — daemon", () => {
  it("serves every session from one vault load", async () => {
    const endpoint = endpointFor(vaultRoot);
    const daemon = await startDaemon(endpoint);

    const sessions = await Promise.all(["a", "b", "c"].map((name) => connectClient(endpoint, name)));
    await waitFor(() => daemon.sessions === 3);

    const health = await Promise.all(sessions.map((client) => call(client, "get_health")));
    for (const report of health) {
      expect(report.sharing.mode).toBe("shared");
      expect(report.sharing.daemon_pid).toBe(process.pid);
      expect(report.sharing.sessions).toBe(3);
    }
    expect(new Set(health.map((report) => report.sharing.session_id)).size).toBe(3);

    // Each session's first gated call; the vault still loads exactly once.
    const searches = await Promise.all(
      sessions.map((client) => call(client, "search_vault", { query: "Note 7", limit: 3 })),
    );
    expect(searches).toHaveLength(3);
    const core = await daemon.core;
    expect(core.hydration.snapshot.phase).toBe("ready");
    expect(core.hydration.snapshot.attempts).toBe(1);
    expect(core.graph.getStats().noteCount).toBe(NOTE_COUNT + 1);
  });

  it("queues concurrent appends from different sessions on one lock", async () => {
    const endpoint = endpointFor(vaultRoot);
    await startDaemon(endpoint);
    const sessions = await Promise.all(["w1", "w2", "w3"].map((name) => connectClient(endpoint, name)));

    const acknowledged: string[] = [];
    const writer = async (client: Client, writerId: number) => {
      for (let n = 0; n < 8; n++) {
        const line = `- writer ${writerId} entry ${n}`;
        for (let attempt = 0; attempt < 50; attempt++) {
          const meta = await call(client, "get_note_metadata", { path: TARGET });
          const result = await call(client, "atomic_append", {
            path: TARGET,
            heading: "Log",
            content: line,
            expected_mtime: meta.mtime_ms,
          });
          if (result.status === "executed") {
            acknowledged.push(line);
            break;
          }
        }
      }
    };
    await Promise.all(sessions.map((client, i) => writer(client, i)));

    const body = await readFile(join(vaultRoot, TARGET), "utf-8");
    const lost = acknowledged.filter((line) => !body.includes(line));
    expect(acknowledged.length).toBeGreaterThan(0);
    expect(lost).toEqual([]);
  }, 60_000);

  it("refuses a peer that does not hold the secret", async () => {
    const endpoint = endpointFor(vaultRoot);
    const daemon = await startDaemon(endpoint);

    await expect(openSession(endpoint, Buffer.alloc(32, 7))).rejects.toThrow();
    expect(daemon.sessions).toBe(0);

    // A legitimate session still gets in afterwards.
    const client = await connectClient(endpoint, "legit");
    expect((await call(client, "get_health")).sharing.mode).toBe("shared");
  });

  it("leaves the endpoint to the daemon that already owns it", async () => {
    const endpoint = endpointFor(vaultRoot);
    await startDaemon(endpoint);
    const loser = await startSharedDaemon({
      vaultPath: vaultRoot,
      endpoint,
      idleMs: 60_000,
      core: { watch: false },
      log: () => {},
    });
    expect(loser).toBeNull();
  });

  it("answers a session that connects while the daemon is still starting", async () => {
    const endpoint = endpointFor(vaultRoot);
    const starting = startDaemon(endpoint);

    // Connect the moment the endpoint accepts, before startup has finished.
    const socket = await new Promise<Socket>((resolveFn, reject) => {
      const deadline = Date.now() + 10_000;
      const tryConnect = () => {
        const candidate = netConnect(endpoint.path);
        candidate.once("connect", () => resolveFn(candidate));
        candidate.once("error", () => {
          candidate.destroy();
          if (Date.now() > deadline) reject(new Error("endpoint never accepted"));
          else setTimeout(tryConnect, 1);
        });
      };
      tryConnect();
    });
    socket.on("error", () => {});
    try {
      const hello = await readHandshakeLine(socket, 1_000);
      expect(hello.message.oil_shared).toBe("hello");
    } finally {
      socket.destroy();
      await starting;
    }
  });

  it("drops a session that sends an oversized frame and keeps serving the rest", async () => {
    const endpoint = endpointFor(vaultRoot);
    const daemon = await startDaemon(endpoint);
    const healthy = await connectClient(endpoint, "healthy");

    const { socket } = await openSession(endpoint);
    const closedSocket = new Promise<void>((resolveFn) => socket.once("close", () => resolveFn()));
    socket.write(Buffer.alloc(11 * 1024 * 1024, 0x61));
    await closedSocket;

    expect((await call(healthy, "get_health")).sharing.mode).toBe("shared");
    await waitFor(() => daemon.sessions === 1);
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "lets only one of two daemons replace a dead daemon's socket",
    async () => {
      const endpoint = endpointFor(vaultRoot);
      // Not a live listener: connecting is refused, as with a crashed daemon's socket.
      await writeFile(endpoint.path, "");
      const options = {
        vaultPath: vaultRoot,
        endpoint,
        idleMs: 60_000,
        core: { watch: false },
        log: () => {},
      };
      const started = await Promise.all([startSharedDaemon(options), startSharedDaemon(options)]);
      for (const daemon of started) if (daemon) daemons.push(daemon);

      expect(started.filter((daemon) => daemon !== null)).toHaveLength(1);
      const client = await connectClient(endpoint, "after-takeover");
      expect((await call(client, "get_health")).sharing.mode).toBe("shared");
    },
  );

  it("exits once its last session has been gone for the idle window", async () => {
    const endpoint = endpointFor(vaultRoot);
    const daemon = await startDaemon(endpoint, 200);
    const client = await connectClient(endpoint, "brief");
    await call(client, "get_health");
    await client.close();
    clients.length = 0;

    const outcome = await Promise.race([
      daemon.closed.then(() => "closed"),
      new Promise((resolveFn) => setTimeout(() => resolveFn("still running"), 10_000)),
    ]);
    expect(outcome).toBe("closed");
  }, 20_000);
});
