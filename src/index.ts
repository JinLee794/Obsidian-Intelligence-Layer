/**
 * OIL — MCP Server
 * Obsidian Intelligence Layer server entry point.
 *
 * Startup sequence: config → tools → transport connected → vault hydrates in
 * the background. The handshake deliberately precedes all vault work: a stdio
 * server that indexes before it connects makes its own availability a function
 * of vault size and filesystem latency, and a client that times out waiting
 * cannot tell "slow" from "broken".
 */

import { sharedRole } from "./shared/endpoint.js";

async function main(): Promise<void> {
  // Before the first log line: every console.error below may hit a dead pipe.
  installStderrGuard();

  // ── Resolve vault path ─────────────────────────────────────────────────
  const vaultPath = process.env.OBSIDIAN_VAULT_PATH;
  if (!vaultPath) {
    console.error(
      "Error: OBSIDIAN_VAULT_PATH environment variable is required.\n" +
        "Set it to the absolute path of your Obsidian vault.",
    );
    process.exit(1);
  }

  console.error(`[OIL] Starting — vault: ${vaultPath}`);

  installProcessGuards();

  // ── Shared mode (OIL_SHARED=1): one daemon serves every session ────────
  // Heavy modules load only on the path that needs them, so a session's stub
  // stays a few megabytes and the vault is held once, by the daemon.
  const role = sharedRole();
  if (role === "launcher") {
    const { runSharedLauncher } = await import("./shared/launcher.js");
    runSharedLauncher(vaultPath);
    return;
  }
  if (role === "daemon") {
    const { runSharedDaemon } = await import("./shared/daemon.js");
    await runSharedDaemon(vaultPath);
    return;
  }
  if (role === "stub") {
    const { runSharedStub } = await import("./shared/stub.js");
    if ((await runSharedStub(vaultPath)) === "relaying") return;
  }

  const [{ createOilServer }, { StdioServerTransport }] = await Promise.all([
    import("./server.js"),
    import("@modelcontextprotocol/sdk/server/stdio.js"),
  ]);
  const oil = await createOilServer(vaultPath, { resourceBudget: true });
  console.error("[OIL] Tools registered.");

  // ── Connect transport before touching the vault ────────────────────────
  const transport = new StdioServerTransport();
  await oil.server.connect(transport);

  // Hosts keep one server per chat alive, and most chats never touch the vault,
  // so by default only its reachability is checked here. The first vault tool
  // call (or get_health) loads it. OIL_HYDRATE=eager restores loading at startup.
  const eager = process.env.OIL_HYDRATE?.trim().toLowerCase() === "eager";
  if (eager) {
    console.error("[OIL] MCP server ready — indexing vault in background.");
    oil.hydration.begin();
  } else {
    console.error("[OIL] MCP server ready — vault loads on first use (OIL_HYDRATE=eager to preload).");
    void oil.hydration.prime();
  }

  // ── Graceful shutdown ──────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error("[OIL] Shutting down...");
    await oil.shutdown().catch((err) => console.error("[OIL] Shutdown error:", err));
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // The ordinary end of an MCP session is the client closing stdin, and nothing
  // else notices it: StdioServerTransport subscribes only to `data` and
  // `error`, so its `onclose` never fires for a disconnect, and on Windows a
  // client's SIGTERM is a TerminateProcess that runs no handler at all. Left
  // alone the server simply hung on EOF until the client escalated to SIGKILL.
  // Watching stdin directly is the only signal that actually arrives.
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());

  // A client can also vanish without closing our stdin: its process dies while
  // the host still holds the other end, or the host tears the pipe down from
  // its side. The next response then fails with EPIPE on stdout. The transport
  // has no listener for that, so it surfaced as an uncaught exception, the
  // guard below logged it, and the server lived on with nobody to answer.
  const onPipeError = (stream: string) => (err: NodeJS.ErrnoException) => {
    if (err?.code && CLIENT_GONE_CODES.has(err.code)) {
      console.error(`[OIL] Client connection lost (${stream} ${err.code}).`);
      void shutdown();
      return;
    }
    console.error(`[OIL] ${stream} error — server continues:`, err);
  };
  process.stdout.on("error", onPipeError("stdout"));
  process.stdin.on("error", onPipeError("stdin"));
}

/** Pipe errors that mean the client on the other end is gone for good. */
const CLIENT_GONE_CODES = new Set(["EPIPE", "EOF", "ECONNRESET", "ERR_STREAM_DESTROYED"]);

/**
 * Survive a host that closes our stderr while still talking to us on stdio.
 *
 * Without an `error` listener, Node's console protects only the first failed
 * write. process.stderr "undestroys" itself after each failure but leaves its
 * error-emitted flag set, so the second failed log line's error goes uncaught.
 * The uncaught-exception guard then logs it — to the same dead stderr — which
 * fails again, forever: a server spinning above one core while still answering
 * on stdout. A listener ends that, and once stderr is known dead, logging stops
 * rather than paying a failing write per line. Lifetime is left to stdin and
 * stdout: a closed log pipe alone does not mean the client is gone.
 */
function installStderrGuard(): void {
  let muted = false;
  process.stderr.on("error", () => {
    if (muted) return;
    muted = true;
    const silent = (): void => {};
    console.error = silent;
    console.warn = silent;
    console.trace = silent;
  });
}

/**
 * Keep the server alive through faults that are not its business to die on.
 *
 * chokidar emits `error` for EMFILE, ENOSPC and permission failures — routine
 * on a synced or virus-scanned vault — and an EventEmitter with no `error`
 * listener throws. Node 20+ likewise exits on an unhandled rejection. Either
 * would take down a server that is otherwise perfectly able to answer, so both
 * are logged loudly and survived instead.
 */
function installProcessGuards(): void {
  process.on("uncaughtException", (err) => {
    console.error("[OIL] Uncaught exception — server continues:", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[OIL] Unhandled rejection — server continues:", reason);
  });
}

main().catch((err) => {
  console.error("[OIL] Fatal error:", err);
  process.exit(1);
});
