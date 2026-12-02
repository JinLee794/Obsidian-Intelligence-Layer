/**
 * OIL — Cross-process note write lease
 *
 * The write tools check `expected_mtime` and then rewrite the note in place.
 * The queue in tools/write.ts orders those steps within one process only, so
 * two OIL processes (one per MCP session) could both pass the check against the
 * same version, both report success, and the later write silently erased the
 * earlier one. Observed with three servers appending to one note: 32 of 89
 * acknowledged appends lost.
 *
 * This lease makes check → write → read-back exclusive per note across
 * processes, so the slower writer sees the new mtime and gets the ordinary
 * retryable CONFLICT. Writes to different notes never contend: there is one
 * lease file per note path. The lease covers a single write, so it has no
 * heartbeat: a lease whose pid is gone, or that has outlived `staleMs`, is
 * taken over.
 *
 * Leases live beside the index locks in the OS temp directory, not the vault.
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { lockDirectory, pidAlive } from "./index-lock.js";

export interface NoteLockOptions {
  /** Give up after this long; the write then fails as a retryable conflict. */
  timeoutMs?: number;
  /** A lease older than this is abandoned whatever its pid says. */
  staleMs?: number;
  log?: (message: string) => void;
}

interface NoteLeaseOwner {
  pid: number;
  host: string;
  token: string;
  note: string;
  acquiredAt: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 30_000;
/** A holder that died between create and write leaves an empty, unparsable file. */
const UNPARSABLE_GRACE_MS = 2_000;
const MIN_POLL_MS = 5;
const MAX_POLL_MS = 25;
/** Consecutive refusals with no lease present before the directory is judged unwritable. */
const MAX_REFUSALS = 3;
/** A reaper that has held its marker this long died mid-way; the marker is cleared. */
const REAP_STALE_MS = 5_000;

export class NoteLockTimeoutError extends Error {
  constructor(
    readonly notePath: string,
    readonly holder: string | null,
    readonly waitedMs: number,
  ) {
    super(
      `Another OIL process is writing this note${holder ? ` (${holder})` : ""}; gave up after ${waitedMs} ms`,
    );
    this.name = "NoteLockTimeoutError";
  }
}

/** `OIL_WRITE_LOCK=off` serializes writes within each process only, as before. */
export function writeLockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OIL_WRITE_LOCK?.trim().toLowerCase();
  return !(raw === "off" || raw === "false" || raw === "0" || raw === "no");
}

/** One lease per absolute note path. Case-folded on Windows, where paths are. */
export function noteLockPath(fullPath: string, env: NodeJS.ProcessEnv = process.env): string {
  let key = resolve(fullPath);
  if (process.platform === "win32") key = key.toLowerCase();
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return join(lockDirectory(env), `write-${digest}.lock`);
}

interface LeaseFile {
  owner: NoteLeaseOwner | null;
  raw: string;
  mtimeMs: number;
}

/** Null when the lease is gone or cannot be read right now (e.g. mid-delete). */
async function readLease(path: string): Promise<LeaseFile | null> {
  try {
    const [raw, info] = await Promise.all([readFile(path, "utf-8"), stat(path)]);
    let owner: NoteLeaseOwner | null = null;
    try {
      owner = JSON.parse(raw) as NoteLeaseOwner;
    } catch {
      // Empty or partial: the holder is between create and write, or died there.
    }
    return { owner, raw, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

function isStale(lease: LeaseFile, staleMs: number): boolean {
  const age = Date.now() - lease.mtimeMs;
  if (age > staleMs) return true;
  if (!lease.owner) return age > UNPARSABLE_GRACE_MS;
  // A pid from another host cannot be probed; rely on age alone.
  if (lease.owner.host !== hostname()) return false;
  return !pidAlive(lease.owner.pid);
}

function describeOwner(owner: NoteLeaseOwner | null): string {
  if (!owner) return "an unknown process";
  return owner.host === hostname() ? `pid ${owner.pid}` : `pid ${owner.pid} on ${owner.host}`;
}

/** Leases this process holds, removed synchronously if it exits mid-write. */
const heldLeases = new Map<string, string>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const [path, token] of heldLeases) {
      try {
        const owner = JSON.parse(readFileSync(path, "utf-8")) as NoteLeaseOwner;
        if (owner.token === token) unlinkSync(path);
      } catch {
        // Already gone, or someone else's now.
      }
    }
  });
}

async function tryCreate(path: string, body: string): Promise<"created" | "busy" | "refused"> {
  let handle;
  try {
    handle = await open(path, "wx");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return "busy";
    // Windows reports a lease that is mid-delete as EPERM/EACCES/EBUSY. With no
    // lease there at all, the directory itself refused the file.
    if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
      const present = await stat(path).then(
        () => true,
        (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
      );
      return present ? "busy" : "refused";
    }
    throw err;
  }
  try {
    await handle.writeFile(body, "utf-8");
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw err;
  }
  await handle.close();
  return "created";
}

/**
 * Remove a stale lease, but only while holding its reap marker.
 *
 * Without the marker, two waiters could both judge the same lease stale; the
 * first removes it and takes the lock, then the second removes the first's
 * live lease. Under the marker the re-read and the unlink are one step, so a
 * lease that changed since `observed` is left alone. True if it was removed.
 */
async function reapStale(path: string, observed: LeaseFile): Promise<boolean> {
  const marker = `${path}.reap`;
  try {
    const handle = await open(marker, "wx");
    await handle.close().catch(() => {});
  } catch {
    const info = await stat(marker).catch(() => null);
    if (info && Date.now() - info.mtimeMs > REAP_STALE_MS) await unlink(marker).catch(() => {});
    return false;
  }
  try {
    const again = await readLease(path);
    if (!again || again.raw !== observed.raw) return false;
    return await unlink(path).then(
      () => true,
      () => false,
    );
  } finally {
    await unlink(marker).catch(() => {});
  }
}

export interface NoteLease {
  release(): Promise<void>;
}

const NO_LEASE: NoteLease = { release: async () => {} };

let degradedWarned = false;
function degrade(log: (message: string) => void, reason: string): NoteLease {
  if (!degradedWarned) {
    degradedWarned = true;
    log(`[OIL] Note write lock unavailable (${reason}) — writes are serialized within this process only.`);
  }
  return NO_LEASE;
}

function hold(path: string, token: string): NoteLease {
  installExitHook();
  heldLeases.set(path, token);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      heldLeases.delete(path);
      const current = await readLease(path);
      if (current?.owner?.token === token) await unlink(path).catch(() => {});
    },
  };
}

/**
 * Take the write lease for one note, waiting for any other holder.
 *
 * Throws NoteLockTimeoutError if a live holder keeps it past `timeoutMs`; the
 * holder's lease is left alone. If the lock directory cannot be used, returns a
 * no-op lease: coordination must never be the reason a write cannot happen.
 */
export async function acquireNoteLock(
  fullPath: string,
  options: NoteLockOptions = {},
): Promise<NoteLease> {
  const log = options.log ?? ((message: string) => console.error(message));
  if (!writeLockEnabled()) return NO_LEASE;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const path = noteLockPath(fullPath);
  const token = randomBytes(8).toString("hex");
  const body = JSON.stringify({
    pid: process.pid,
    host: hostname(),
    token,
    note: resolve(fullPath),
    acquiredAt: new Date().toISOString(),
  } satisfies NoteLeaseOwner);

  try {
    await mkdir(lockDirectory(), { recursive: true });
  } catch (err) {
    return degrade(log, (err as Error).message);
  }

  const started = Date.now();
  let refusals = 0;
  for (;;) {
    let outcome: "created" | "busy" | "refused";
    try {
      outcome = await tryCreate(path, body);
    } catch (err) {
      return degrade(log, (err as Error).message);
    }
    if (outcome === "created") return hold(path, token);

    let holder: string | null = null;
    if (outcome === "refused") {
      if (++refusals >= MAX_REFUSALS) {
        return degrade(log, "the lock directory refused the lease file");
      }
    } else {
      refusals = 0;
      // Unreadable (gone, or mid-delete on Windows): wait briefly and retry.
      const current = await readLease(path);
      if (current && isStale(current, staleMs)) {
        // On failure (another reaper, a changed lease, or Windows
        // delete-pending) fall through and wait.
        if (await reapStale(path, current)) {
          log(`[OIL] Note write lock held by ${describeOwner(current.owner)} was stale — took over.`);
          continue;
        }
      }
      holder = current ? describeOwner(current.owner) : null;
    }

    const waited = Date.now() - started;
    if (waited >= timeoutMs) throw new NoteLockTimeoutError(fullPath, holder, waited);
    await new Promise((r) => setTimeout(r, MIN_POLL_MS + Math.random() * (MAX_POLL_MS - MIN_POLL_MS)));
  }
}

/** Run `work` while holding the note's write lease. */
export async function withNoteLock<T>(
  fullPath: string,
  work: () => Promise<T>,
  options?: NoteLockOptions,
): Promise<T> {
  const lease = await acquireNoteLock(fullPath, options);
  try {
    return await work();
  } finally {
    await lease.release();
  }
}
