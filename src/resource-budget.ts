/**
 * OIL — Shared memory budget
 *
 * Every chat starts its own OIL process, and each one that has loaded the vault
 * holds its own copy of the index. Idle release bounds one process over time;
 * this bounds the sum across processes at any moment, so a dozen open chats
 * cannot add up to a machine that stops responding.
 *
 * Each process publishes a small record to a shared directory on a heartbeat.
 * When the loaded processes together go over budget, or the machine runs low on
 * free memory, the least recently used idle one releases its vault and reloads
 * on its next tool call. A process only ever releases itself: nothing here
 * signals or kills another process, so a wrong reading costs a reload, never a
 * lost session. The most recently used process and any process mid-call are
 * never chosen, so the chat the user is working in keeps its vault.
 *
 * The directory lives beside the index locks in the OS temp directory and is
 * per machine rather than per vault: memory is a machine-wide resource.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import { freemem, platform, totalmem } from "node:os";
import { join } from "node:path";
import { lockDirectory, pidAlive } from "./index-lock.js";

const MB = 1024 * 1024;
const DEFAULT_HEARTBEAT_MS = 30_000;
/** A process must have been idle this long before the budget may release it. */
const DEFAULT_MIN_IDLE_MS = 60_000;
/** A record not refreshed for this long is ignored, whatever its pid says. */
const RECORD_STALE_MS = 10 * 60_000;
const DEFAULT_BUDGET_CAP_MB = 2048;
const DEFAULT_BUDGET_SHARE = 0.15;
const DEFAULT_FLOOR_MIN_MB = 1024;
const DEFAULT_FLOOR_SHARE = 0.1;

export interface ServerRecord {
  pid: number;
  id: string;
  rss_mb: number;
  /** Holds a loaded vault. Only loaded processes count against the budget. */
  loaded: boolean;
  active_calls: number;
  /** Epoch ms of the last tool call or load. */
  last_activity_at: number;
  updated_at: number;
}

export interface BudgetLimits {
  /** Ceiling on the summed RSS of loaded processes. 0 disables the ceiling. */
  budgetMb: number;
  /** Release idle processes while free memory is below this. 0 disables it. */
  freeFloorMb: number;
}

export interface BudgetMember {
  loaded(): boolean;
  activeCalls(): number;
  lastActivityAt(): number;
  /** Release the vault if still idle for `minIdleMs`; true when it did. */
  release(minIdleMs: number, cause: string): Promise<boolean>;
}

export interface BudgetSnapshot {
  enabled: boolean;
  budget_mb: number;
  free_floor_mb: number;
  free_mb: number | null;
  /** Summed RSS of every loaded OIL process, this one included. */
  loaded_total_mb: number | null;
  /** Other live OIL processes on this machine, and how many hold a vault. */
  peers: number;
  loaded_peers: number;
  evictions: number;
  last_check_at: string | null;
}

export interface ResourceBudgetOptions {
  dir?: string;
  limits?: BudgetLimits;
  heartbeatMs?: number;
  minIdleMs?: number;
  /** Injectable for tests. */
  now?: () => number;
  rssBytes?: () => number;
  freeBytes?: () => number;
  isAlive?: (pid: number) => boolean;
  pid?: number;
  log?: (message: string) => void;
}

/**
 * Limits from the environment.
 *
 * `OIL_MEMORY_BUDGET_MB` sets the ceiling (`0` or `off` disables it); it
 * defaults to 15% of RAM, capped at 2 GB. `OIL_MEMORY_FREE_FLOOR_MB` sets the
 * free-memory floor; it defaults to 10% of RAM with a 1 GB minimum, except on
 * macOS, where free memory excludes reclaimable cache and reads low on a
 * healthy machine, so the floor is off unless set.
 */
export function budgetLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  totalBytes: number = totalmem(),
  os: NodeJS.Platform = platform(),
): BudgetLimits {
  const totalMb = totalBytes / MB;
  const budgetDefault = Math.min(DEFAULT_BUDGET_CAP_MB, Math.round(totalMb * DEFAULT_BUDGET_SHARE));
  const floorDefault =
    os === "darwin" ? 0 : Math.max(DEFAULT_FLOOR_MIN_MB, Math.round(totalMb * DEFAULT_FLOOR_SHARE));
  return {
    budgetMb: megabytes(env.OIL_MEMORY_BUDGET_MB, budgetDefault),
    freeFloorMb: megabytes(env.OIL_MEMORY_FREE_FLOOR_MB, floorDefault),
  };
}

function megabytes(raw: string | undefined, fallback: number): number {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "off" || value === "false" || value === "no") return 0;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
}

/**
 * Decide whether `self` should release its vault.
 *
 * Deterministic, so every process reading the same records picks the same one:
 * at most one releases per round, and the next heartbeat re-judges.
 */
export function chooseRelease(
  self: ServerRecord,
  peers: ServerRecord[],
  limits: BudgetLimits,
  freeMb: number,
  now: number,
  minIdleMs = DEFAULT_MIN_IDLE_MS,
): { release: boolean; reason: string | null; loadedTotalMb: number } {
  const loaded = [self, ...peers].filter((r) => r.loaded);
  const loadedTotalMb = loaded.reduce((sum, r) => sum + r.rss_mb, 0);
  const over = limits.budgetMb > 0 && loadedTotalMb > limits.budgetMb;
  const low = limits.freeFloorMb > 0 && freeMb < limits.freeFloorMb;
  if (!self.loaded || (!over && !low) || loaded.length < 2) {
    return { release: false, reason: null, loadedTotalMb };
  }

  const byRecency = [...loaded].sort(
    (a, b) => b.last_activity_at - a.last_activity_at || compareIds(a, b),
  );
  const candidates = byRecency
    .slice(1)
    .filter((r) => r.active_calls === 0 && now - r.last_activity_at >= minIdleMs);
  const victim = candidates[candidates.length - 1];
  if (!victim || victim.id !== self.id || victim.pid !== self.pid) {
    return { release: false, reason: null, loadedTotalMb };
  }
  const reason = over
    ? `memory budget: ${Math.round(loadedTotalMb)} MB loaded across ${loaded.length} OIL processes, budget ${limits.budgetMb} MB`
    : `low memory: ${Math.round(freeMb)} MB free, floor ${limits.freeFloorMb} MB`;
  return { release: true, reason, loadedTotalMb };
}

function compareIds(a: ServerRecord, b: ServerRecord): number {
  return a.pid - b.pid || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export class ResourceBudget {
  private readonly member: BudgetMember;
  private readonly dir: string;
  private readonly limits: BudgetLimits;
  private readonly heartbeatMs: number;
  private readonly minIdleMs: number;
  private readonly now: () => number;
  private readonly rssBytes: () => number;
  private readonly freeBytes: () => number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly pid: number;
  private readonly id = randomBytes(4).toString("hex");
  private readonly log: (message: string) => void;

  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private stopped = false;
  private evictions = 0;
  private lastCheckAt: number | null = null;
  private lastFreeMb: number | null = null;
  private lastLoadedTotalMb: number | null = null;
  private peerCount = 0;
  private loadedPeerCount = 0;
  private readonly removeOnExit = (): void => {
    try {
      unlinkSync(this.recordPath);
    } catch {
      // Already gone, or the directory was never created.
    }
  };

  constructor(member: BudgetMember, options: ResourceBudgetOptions = {}) {
    this.member = member;
    this.dir = options.dir ?? join(lockDirectory(), "servers");
    this.limits = options.limits ?? budgetLimitsFromEnv();
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.minIdleMs = options.minIdleMs ?? DEFAULT_MIN_IDLE_MS;
    this.now = options.now ?? Date.now;
    this.rssBytes = options.rssBytes ?? (() => process.memoryUsage.rss());
    this.freeBytes = options.freeBytes ?? freemem;
    this.isAlive = options.isAlive ?? pidAlive;
    this.pid = options.pid ?? process.pid;
    this.log = options.log ?? ((message) => console.error(message));
  }

  get enabled(): boolean {
    return this.limits.budgetMb > 0 || this.limits.freeFloorMb > 0;
  }

  private get recordPath(): string {
    return join(this.dir, `server-${this.pid}-${this.id}.json`);
  }

  get snapshot(): BudgetSnapshot {
    return {
      enabled: this.enabled,
      budget_mb: this.limits.budgetMb,
      free_floor_mb: this.limits.freeFloorMb,
      free_mb: this.lastFreeMb === null ? null : Math.round(this.lastFreeMb),
      loaded_total_mb: this.lastLoadedTotalMb === null ? null : Math.round(this.lastLoadedTotalMb),
      peers: this.peerCount,
      loaded_peers: this.loadedPeerCount,
      evictions: this.evictions,
      last_check_at: this.lastCheckAt === null ? null : new Date(this.lastCheckAt).toISOString(),
    };
  }

  /** Publish on a heartbeat. A no-op when both limits are off. */
  start(): void {
    if (!this.enabled || this.timer || this.stopped) return;
    process.once("exit", this.removeOnExit);
    this.timer = setInterval(() => void this.tick(), this.heartbeatMs);
    this.timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    process.removeListener("exit", this.removeOnExit);
    await this.ticking?.catch(() => undefined);
    await unlink(this.recordPath).catch(() => undefined);
  }

  /** Publish this process's record, read its peers, and release if chosen. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick()
      .catch((err) => {
        // Budget bookkeeping is advisory: a failure must never reach a tool call.
        this.log(`[OIL] Memory budget check skipped: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.ticking = null;
      });
    return this.ticking;
  }

  private async runTick(): Promise<void> {
    const now = this.now();
    let self = this.record(now);
    await this.publish(self);
    const peers = await this.readPeers(now);
    const freeMb = this.freeBytes() / MB;

    const decision = chooseRelease(self, peers, this.limits, freeMb, now, this.minIdleMs);
    this.lastCheckAt = now;
    this.lastFreeMb = freeMb;
    this.lastLoadedTotalMb = decision.loadedTotalMb;
    this.peerCount = peers.length;
    this.loadedPeerCount = peers.filter((p) => p.loaded).length;
    if (!decision.release || this.stopped) return;

    if (await this.member.release(this.minIdleMs, decision.reason ?? "memory budget")) {
      this.evictions++;
      this.log(`[OIL] Released this session's vault: ${decision.reason}.`);
      self = this.record(this.now());
      if (!this.stopped) await this.publish(self);
    }
  }

  private record(now: number): ServerRecord {
    return {
      pid: this.pid,
      id: this.id,
      rss_mb: Math.round((this.rssBytes() / MB) * 10) / 10,
      loaded: this.member.loaded(),
      active_calls: this.member.activeCalls(),
      last_activity_at: this.member.lastActivityAt(),
      updated_at: now,
    };
  }

  private async publish(record: ServerRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.recordPath}.${randomBytes(3).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify(record), "utf-8");
    try {
      await rename(tmp, this.recordPath);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  private async readPeers(now: number): Promise<ServerRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const own = `server-${this.pid}-${this.id}.json`;
    const peers: ServerRecord[] = [];
    for (const name of names) {
      if (name === own || !name.startsWith("server-") || !name.endsWith(".json")) continue;
      const path = join(this.dir, name);
      let record: ServerRecord;
      try {
        record = JSON.parse(await readFile(path, "utf-8")) as ServerRecord;
      } catch {
        continue;
      }
      if (!this.isAlive(record.pid)) {
        // A process that was killed outright never removed its own record.
        await unlink(path).catch(() => undefined);
        continue;
      }
      if (!Number.isFinite(record.updated_at) || now - record.updated_at > RECORD_STALE_MS) continue;
      peers.push(record);
    }
    return peers;
  }
}
