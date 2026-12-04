/**
 * OIL — Shared-mode launcher
 *
 * A one-hop process between a stub and the daemon it needs. The daemon must
 * not be the stub's child: hosts end a session by killing its server's process
 * tree, and a daemon in that tree would take every other session with it. The
 * launcher starts the daemon detached, reports its pid and exits, so the daemon
 * is left without a living parent in any session's tree.
 */

import { spawn } from "node:child_process";
import { closeSync, openSync, renameSync, statSync } from "node:fs";
import { resolveSharedEndpoint, sharedChildArgs, sharedChildEnv } from "./endpoint.js";

/** The daemon log is kept to two generations of this size. */
const MAX_LOG_BYTES = 2 * 1024 * 1024;

export function runSharedLauncher(vaultPath: string): void {
  const endpoint = resolveSharedEndpoint(vaultPath);
  rotateLog(endpoint.logFile);
  const log = openSync(endpoint.logFile, "a", 0o600);

  let pid: number | null = null;
  try {
    const child = spawn(process.execPath, sharedChildArgs(), {
      cwd: endpoint.directory,
      env: sharedChildEnv("daemon", endpoint, vaultPath),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", log],
    });
    child.on("error", () => {});
    child.unref();
    pid = child.pid ?? null;
  } finally {
    closeSync(log);
  }

  process.stdout.write(`${JSON.stringify({ daemon_pid: pid })}\n`, () =>
    process.exit(pid === null ? 1 : 0),
  );
}

function rotateLog(file: string): void {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // No log yet, or another launcher rotated it first.
  }
}
