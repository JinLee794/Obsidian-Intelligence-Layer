/**
 * OIL — Shared-server endpoint identity
 *
 * With `OIL_SHARED=1` every client session still spawns its own OIL process,
 * but that process is a thin relay: the vault is served by one daemon per
 * vault, so N sessions hold one graph, one watcher and one write queue instead
 * of N of each.
 *
 * Which daemon a session may share is decided here. Two sessions share only
 * when everything that shapes the daemon's behaviour matches — the build, the
 * runtime, the vault, the user and every OIL setting — so a session never gets
 * answers from a daemon configured differently from itself. Anything that
 * differs simply produces a different endpoint and therefore its own daemon.
 *
 * The endpoint name is keyed with a per-user secret kept in a private
 * directory. Another local user can neither predict the name nor complete the
 * handshake, which proves knowledge of that secret in both directions.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { lockDirectory } from "../index-lock.js";
import { SERVER_VERSION } from "../version.js";

/**
 * - `standalone`: the default; this process serves the vault itself.
 * - `stub`: relays this session's stdio to the shared daemon.
 * - `launcher`: a short-lived hop that starts the daemon outside the stub's
 *   process tree, so a host that tree-kills one session cannot take the daemon
 *   (and every other session) down with it.
 * - `daemon`: serves the vault to every session over a local socket.
 */
export type SharedRole = "standalone" | "stub" | "launcher" | "daemon";

const TRUTHY = new Set(["1", "true", "on", "yes"]);

export function sharedModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has(env.OIL_SHARED?.trim().toLowerCase() ?? "");
}

export function sharedRole(env: NodeJS.ProcessEnv = process.env): SharedRole {
  if (!sharedModeEnabled(env)) return "standalone";
  const role = env.OIL_SHARED_ROLE?.trim().toLowerCase();
  if (role === "daemon" || role === "launcher") return role;
  return "stub";
}

const DEFAULT_IDLE_SECONDS = 120;

/**
 * How long the daemon outlives its last session, from `OIL_SHARED_IDLE_SECONDS`.
 * A short gap — a host restarting, a new chat opening — reuses the loaded vault
 * instead of paying a fresh load. `0` exits as soon as the last session leaves.
 */
export function sharedIdleMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OIL_SHARED_IDLE_SECONDS?.trim();
  if (!raw) return DEFAULT_IDLE_SECONDS * 1_000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_IDLE_SECONDS * 1_000;
  return Math.round(seconds * 1_000);
}

export interface SharedEndpoint {
  /** Hex digest naming this daemon; also passed to the daemon a stub spawns. */
  key: string;
  /** Named pipe on Windows, Unix domain socket elsewhere. */
  path: string;
  /** Private directory holding the secret, pid file and daemon log. */
  directory: string;
  secret: Buffer;
  pidFile: string;
  logFile: string;
}

const KEY_PATTERN = /^[0-9a-f]{24}$/;

/**
 * Resolve the endpoint this process should serve or connect to.
 *
 * `OIL_SHARED_KEY` is set only on the launcher and daemon a stub spawns, so the
 * daemon listens exactly where its stub is already looking even if the build
 * changed in between.
 */
export function resolveSharedEndpoint(
  vaultPath: string,
  env: NodeJS.ProcessEnv = process.env,
  entry: string | undefined = process.argv[1],
): SharedEndpoint {
  const directory = sharedDirectory(env);
  ensurePrivateDirectory(directory);
  const secret = loadSharedSecret(directory);

  const passed = env.OIL_SHARED_KEY?.trim().toLowerCase();
  const key =
    passed && KEY_PATTERN.test(passed)
      ? passed
      : createHmac("sha256", secret)
          .update(endpointIdentity(vaultPath, env, entry))
          .digest("hex")
          .slice(0, 24);

  return {
    key,
    path: socketPath(directory, key),
    directory,
    secret,
    pidFile: join(directory, `${key}.pid`),
    logFile: join(directory, `${key}.log`),
  };
}

/**
 * Everything a daemon's behaviour depends on, as one canonical string.
 *
 * `OIL_SHARED*` is excluded because it selects the role, not the behaviour;
 * everything else under `OIL_` is configuration the daemon reads, and a session
 * must never share a daemon configured differently from itself.
 */
export function endpointIdentity(
  vaultPath: string,
  env: NodeJS.ProcessEnv = process.env,
  entry: string | undefined = process.argv[1],
): string {
  const fold = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;

  const settings = Object.keys(env)
    .map((name) => ({
      name: process.platform === "win32" ? name.toUpperCase() : name,
      value: env[name],
    }))
    .filter(
      ({ name, value }) =>
        value !== undefined &&
        ((name.startsWith("OIL_") && !name.startsWith("OIL_SHARED")) || name === "NODE_OPTIONS"),
    )
    .map(({ name, value }) => `${name}=${value}`)
    .sort();

  return [
    `version=${SERVER_VERSION}`,
    `build=${buildIdentity(entry)}`,
    `node=${fold(process.execPath)}@${process.version}`,
    `vault=${fold(resolve(vaultPath))}`,
    `user=${currentUser()}`,
    `locks=${fold(resolve(lockDirectory(env)))}`,
    ...settings,
  ].join("\n");
}

/** The entry script and its build, so a rebuilt OIL never reuses an old daemon. */
function buildIdentity(entry: string | undefined): string {
  if (!entry) return "unknown";
  try {
    const real = realpathSync(entry);
    const info = statSync(real);
    return `${real}:${info.size}:${Math.round(info.mtimeMs)}`;
  } catch {
    return resolve(entry);
  }
}

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return String(process.getuid?.() ?? "unknown");
  }
}

/**
 * Per user, because the lock directory may be shared: on Linux `os.tmpdir()`
 * is the world-writable `/tmp`.
 */
export function sharedDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const base = lockDirectory(env);
  if (process.platform === "win32") return join(base, "shared");
  return join(base, `shared-${process.getuid?.() ?? "user"}`);
}

/**
 * Create the directory owner-only, and refuse one someone else controls.
 *
 * On Windows the default lock directory is under the user's own %TEMP%, whose
 * ACL already admits only that user, so there is nothing further to check.
 */
function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;

  const info = lstatSync(directory);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`Shared-mode directory is not owned by this user: ${directory}`);
  }
  if ((info.mode & 0o077) !== 0) chmodSync(directory, 0o700);
}

const SECRET_PATTERN = /^[0-9a-f]{64}$/;

/**
 * One random secret per user and lock directory, created on first use.
 *
 * Concurrent first starts race to create it; `wx` lets exactly one win and the
 * rest read what it wrote, so every session derives the same endpoint.
 */
function loadSharedSecret(directory: string): Buffer {
  const file = join(directory, "secret");
  for (let attempt = 0; attempt < 50; attempt++) {
    const existing = readSecret(file);
    if (existing) return existing;

    const fresh = randomBytes(32).toString("hex");
    try {
      writeFileSync(file, fresh, { flag: "wx", mode: 0o600 });
      return Buffer.from(fresh, "hex");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // Another process created it and may still be writing.
    sleepSync(10);
  }

  // Still unreadable after the winner had ample time: the file is damaged, not
  // in flight. Replace it whole so no reader ever sees a partial secret.
  const fresh = randomBytes(32).toString("hex");
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, fresh, { mode: 0o600 });
  renameSync(temp, file);
  return Buffer.from(fresh, "hex");
}

function readSecret(file: string): Buffer | null {
  try {
    const raw = readFileSync(file, "utf-8").trim();
    return SECRET_PATTERN.test(raw) ? Buffer.from(raw, "hex") : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Unix socket paths are capped near 104 bytes; long lock directories fall back to /tmp. */
const MAX_SOCKET_PATH = 100;

function socketPath(directory: string, key: string): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\oil-${key}`;
  const preferred = join(directory, `${key.slice(0, 16)}.sock`);
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH) return preferred;

  const fallback = join("/tmp", `oil-${process.getuid?.() ?? "user"}`);
  ensurePrivateDirectory(fallback);
  return join(fallback, `${key.slice(0, 16)}.sock`);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Command line for a stub's launcher and the launcher's daemon: this same
 * entry point and subcommand, minus debugger flags whose port the parent holds.
 *
 * `--vault=` is made absolute: children run from the shared directory, and the
 * CLI resolves the flag there, overriding the absolute OBSIDIAN_VAULT_PATH that
 * `sharedChildEnv` passes.
 */
export function sharedChildArgs(
  argv: string[] = process.argv,
  execArgv: string[] = process.execArgv,
): string[] {
  const nodeArgs = execArgv.filter((arg) => !arg.startsWith("--inspect") && !arg.startsWith("--debug"));
  const scriptArgs = argv
    .slice(1)
    .map((arg) => (arg.startsWith("--vault=") ? `--vault=${resolve(arg.slice("--vault=".length))}` : arg));
  return [...nodeArgs, ...scriptArgs];
}

/**
 * Environment for a launcher or daemon. Path settings are made absolute because
 * the daemon runs from the shared directory, not from the first session's cwd —
 * a long-lived process must not pin an arbitrary working directory.
 */
export function sharedChildEnv(
  role: "launcher" | "daemon",
  endpoint: SharedEndpoint,
  vaultPath: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    ...env,
    OIL_SHARED_ROLE: role,
    OIL_SHARED_KEY: endpoint.key,
    OBSIDIAN_VAULT_PATH: resolve(vaultPath),
  };
  if (env.OIL_LOCK_DIR?.trim()) child.OIL_LOCK_DIR = resolve(env.OIL_LOCK_DIR.trim());
  return child;
}

// ── Handshake ────────────────────────────────────────────────────────────
//
// One JSON line each way before any MCP traffic, proving in both directions
// that the peer holds the per-user secret without ever sending it:
//
//   daemon → stub   {"oil_shared":"hello","nonce":Nd}
//   stub   → daemon {"oil_shared":"auth","proof":HMAC("client:"+Nd),"nonce":Nc}
//   daemon → stub   {"oil_shared":"ok","proof":HMAC("daemon:"+Nc),"pid":...}

export function handshakeNonce(): string {
  return randomBytes(16).toString("hex");
}

export function handshakeProof(secret: Buffer, side: "client" | "daemon", nonce: string): string {
  return createHmac("sha256", secret).update(`${side}:${nonce}`).digest("hex");
}

export function proofMatches(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string" || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

/** Largest handshake line accepted; anything bigger is not a peer. */
const MAX_HANDSHAKE_LINE = 4_096;

export interface HandshakeLine {
  message: Record<string, unknown>;
  /** Bytes that arrived after the line — possibly the first MCP message. */
  rest: Buffer;
}

/**
 * Read exactly one line and leave the stream paused, returning whatever arrived
 * after it untouched for the next reader.
 */
export function readHandshakeLine(source: Readable, timeoutMs: number): Promise<HandshakeLine> {
  return new Promise((resolvePromise, reject) => {
    let buffered = Buffer.alloc(0);
    const finish = (err: Error | null, value?: HandshakeLine) => {
      clearTimeout(timer);
      source.off("data", onData);
      source.off("close", onClose);
      source.off("end", onClose);
      source.off("error", onError);
      source.pause();
      if (err) reject(err);
      else resolvePromise(value!);
    };
    const onData = (chunk: Buffer | string) => {
      buffered = Buffer.concat([buffered, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      const newline = buffered.indexOf(0x0a);
      if (newline === -1) {
        if (buffered.length > MAX_HANDSHAKE_LINE) finish(new Error("Handshake line too long"));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffered.subarray(0, newline).toString("utf-8"));
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object") {
        finish(new Error("Handshake line is not a JSON object"));
        return;
      }
      finish(null, { message: parsed as Record<string, unknown>, rest: buffered.subarray(newline + 1) });
    };
    const onClose = () => finish(new Error("Connection closed during handshake"));
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(
      () => finish(new Error(`Handshake timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    source.on("data", onData);
    source.on("close", onClose);
    source.on("end", onClose);
    source.on("error", onError);
    source.resume();
  });
}
