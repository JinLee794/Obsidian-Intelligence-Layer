/**
 * OIL — Startup hydration gate
 *
 * The MCP handshake must not wait on the vault. A stdio server that indexes
 * before it connects makes its own availability a function of vault size and
 * filesystem latency, so a cold index or a not-yet-mounted vault reads to the
 * client as "the server failed" rather than "the server is still warming".
 *
 * This gate inverts that: the transport connects immediately and the expensive
 * work runs behind a promise that tool calls await. A failed attempt is
 * retried in the background, so a vault that appears late (cloud sync, network
 * share, machine wake) heals without the client reconnecting.
 *
 * Loading can also wait for demand. A host may keep one server per chat alive
 * for days, and most of those chats never call a vault tool, so `prime()` only
 * checks that the vault is reachable and leaves the gate `idle` until a caller
 * actually wants it.
 *
 * The same reasoning runs in reverse once a chat goes quiet: a loaded vault held
 * by a session nobody is using is memory taken from the user's machine for
 * nothing. After a stretch with no tool call the gate releases what it loaded
 * and returns to `idle`, and the next call reloads it like a first use.
 */

export type HydrationPhase = "idle" | "warming" | "ready" | "failed";

export interface HydrationSnapshot {
  phase: HydrationPhase;
  attempts: number;
  reason: string | null;
  /** Milliseconds the successful attempt took, or null while it has not succeeded. */
  duration_ms: number | null;
  /** Times the loaded vault has been released for being idle or over budget. */
  unloads: number;
  /** When the last gated tool call finished (or started, if still running). */
  last_used_at: string | null;
}

export interface HydrationOptions {
  /**
   * Backoff schedule between background retries. The last entry repeats, so an
   * absent vault keeps being re-checked rather than giving up permanently.
   */
  retryDelaysMs?: number[];
  /**
   * How long a gated tool call waits before answering with a diagnosis.
   * Below the MCP SDK's 60s request timeout on purpose: a caller should get a
   * named reason, not a client-side timeout with no explanation.
   */
  gateTimeoutMs?: number;
  /**
   * Cheap reachability check run by `prime()`. It should throw the same error a
   * full attempt would, so an unreachable vault is named before anything loads.
   */
  probe?: () => Promise<void>;
  /**
   * Free everything the task loaded. Never called while a gated tool call is
   * running. If it throws, the gate still returns to `idle`: reloading is
   * always correct, whereas serving from a half-released vault is not.
   */
  release?: () => Promise<void>;
  /** Veto a release while background work still needs what was loaded. */
  canRelease?: () => boolean;
  /**
   * Release the vault after this long without a gated tool call. 0 disables.
   * Defaults to `OIL_IDLE_UNLOAD_MINUTES` (10 minutes). Has no effect without
   * `release`.
   */
  idleUnloadMs?: number;
  /** Injectable for tests. */
  now?: () => number;
  log?: (message: string) => void;
}

const DEFAULT_RETRY_DELAYS = [1_000, 2_000, 5_000, 15_000, 30_000];
const DEFAULT_IDLE_UNLOAD_MINUTES = 10;
/** How soon to look again when background work vetoed an idle release. */
const IDLE_RECHECK_MS = 30_000;

/**
 * Idle window from `OIL_IDLE_UNLOAD_MINUTES`. `0` or `off` turns idle release
 * off; an unparseable value falls back to the default rather than disabling it.
 */
export function idleUnloadMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OIL_IDLE_UNLOAD_MINUTES?.trim().toLowerCase();
  if (!raw) return DEFAULT_IDLE_UNLOAD_MINUTES * 60_000;
  if (raw === "off" || raw === "false" || raw === "no") return 0;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_IDLE_UNLOAD_MINUTES * 60_000;
  return Math.round(minutes * 60_000);
}

export class Hydration {
  private readonly task: () => Promise<void>;
  private readonly retryDelaysMs: number[];
  private readonly gateTimeoutMs: number;
  private readonly probe: (() => Promise<void>) | null;
  private readonly release: (() => Promise<void>) | null;
  private readonly canRelease: () => boolean;
  private readonly idleUnloadMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private phase: HydrationPhase = "idle";
  private priming: Promise<void> | null = null;
  private reason: string | null = null;
  private attempts = 0;
  private durationMs: number | null = null;

  private inFlight: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private activeCalls = 0;
  private lastUsedAt: number | null = null;
  private readyAt = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private releasing: Promise<void> | null = null;
  /** Set by a release, cleared by the next successful load. */
  private released = false;
  private unloads = 0;

  constructor(task: () => Promise<void>, options: HydrationOptions = {}) {
    this.task = task;
    this.retryDelaysMs =
      options.retryDelaysMs && options.retryDelaysMs.length > 0
        ? options.retryDelaysMs
        : DEFAULT_RETRY_DELAYS;
    this.gateTimeoutMs = options.gateTimeoutMs ?? 55_000;
    this.probe = options.probe ?? null;
    this.release = options.release ?? null;
    this.canRelease = options.canRelease ?? (() => true);
    this.idleUnloadMs = Math.max(0, options.idleUnloadMs ?? idleUnloadMsFromEnv());
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.error(message));
  }

  get snapshot(): HydrationSnapshot {
    return {
      phase: this.phase,
      attempts: this.attempts,
      reason: this.reason,
      duration_ms: this.durationMs,
      unloads: this.unloads,
      last_used_at: this.lastUsedAt === null ? null : new Date(this.lastUsedAt).toISOString(),
    };
  }

  get ready(): boolean {
    return this.phase === "ready";
  }

  /** Gated tool calls currently running. */
  get activeCallCount(): number {
    return this.activeCalls;
  }

  /** Idle time after which the vault is released; 0 when idle release is off. */
  get idleReleaseMs(): number {
    return this.release ? this.idleUnloadMs : 0;
  }

  /** When the vault was last used — a gated call, or the load itself. 0 if never. */
  get lastActivityAt(): number {
    return Math.max(this.lastUsedAt ?? 0, this.readyAt);
  }

  /** Kick off the first attempt. Never throws — failures become state. */
  begin(): void {
    if (this.stopped || this.phase === "ready" || this.inFlight || this.releasing) return;
    void this.attempt().catch(() => undefined);
  }

  /**
   * Start loading unless an attempt is already running or scheduled. Never waits.
   *
   * For callers that signal interest without needing the vault yet, such as a
   * health check. A pending backoff is left alone so frequent polling cannot
   * turn it into a retry loop, and a vault released for being idle stays
   * released: a health poll is not use, and must not undo the release.
   */
  warm(): void {
    if (this.retryTimer || this.released) return;
    this.begin();
  }

  /**
   * Run one gated tool call: wait for the vault, then keep it loaded until the
   * call settles. The idle window restarts when the call ends.
   */
  async use<T>(call: () => T | Promise<T>): Promise<T> {
    this.activeCalls++;
    this.lastUsedAt = this.now();
    try {
      await this.whenReady();
      return await call();
    } finally {
      this.activeCalls--;
      this.lastUsedAt = this.now();
      this.scheduleIdleRelease();
    }
  }

  /**
   * Release the loaded vault if nothing is using it.
   *
   * Refused while a call is running, a load is in flight, the vault has been
   * used within `minIdleMs`, or `canRelease` vetoes it. Resolves true only when
   * a release actually ran.
   */
  async releaseIfIdle(minIdleMs: number = this.idleUnloadMs, cause = "idle"): Promise<boolean> {
    if (!this.release || this.stopped || this.phase !== "ready") return false;
    if (this.inFlight || this.releasing || this.activeCalls > 0) return false;
    if (this.now() - this.lastActivityAt < minIdleMs) return false;
    if (!this.canRelease()) return false;

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const release = this.release;
    this.releasing = (async () => {
      try {
        await release();
        this.unloads++;
        this.reason = `Released (${cause}); it reloads on the next vault tool call.`;
        this.log(`[OIL] Vault released (${cause}). It reloads on the next tool call.`);
      } catch (err) {
        this.reason = `Release failed (${describe(err)}); it reloads on the next vault tool call.`;
        this.log(`[OIL] Could not release the vault cleanly (${describe(err)}). It reloads on the next tool call.`);
      } finally {
        // Idle either way: after a partial release, reloading is the only safe path.
        this.phase = "idle";
        this.durationMs = null;
        this.released = true;
      }
    })();
    try {
      await this.releasing;
    } finally {
      this.releasing = null;
    }
    return true;
  }

  /**
   * Check that the vault is reachable without loading it.
   *
   * An unreachable vault is reported as `failed` with its reason, exactly as a
   * full attempt would report it, but nothing is retried in the background:
   * nothing has asked for the vault yet. The first caller that does drives a
   * real attempt. Never rejects.
   */
  prime(): Promise<void> {
    if (this.stopped || this.phase !== "idle" || this.inFlight || !this.probe) {
      return this.priming ?? Promise.resolve();
    }
    if (this.priming) return this.priming;
    const probe = this.probe;
    this.priming = (async () => {
      try {
        await probe();
      } catch (err) {
        // A caller may have started a real attempt meanwhile; its outcome wins.
        if (this.phase !== "idle" || this.inFlight) return;
        this.phase = "failed";
        this.reason = describe(err);
        this.log(`[OIL] Vault not reachable (${this.reason}). It is retried on the next tool call.`);
      }
    })();
    return this.priming;
  }

  /**
   * Wait briefly for a `prime()` in flight, so a health check made right after
   * connecting reports its result instead of racing it. Bounded because the
   * probe touches the filesystem, and a hung mount must not hang a health check.
   */
  async primed(timeoutMs = 2_000): Promise<void> {
    if (!this.priming) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.priming,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Await a usable vault.
   *
   * Resolves immediately once hydrated. While warming it waits for the attempt
   * in flight; if hydration has failed it triggers a fresh attempt rather than
   * replaying a stale error, so the first call after a vault appears succeeds.
   */
  async whenReady(): Promise<void> {
    // A call landing mid-release waits for it, then reloads below.
    if (this.releasing) await this.releasing;
    if (this.phase === "ready") return;
    if (this.stopped) throw new Error("OIL is shutting down.");

    // A failed attempt leaves no promise behind. Rather than replaying a stale
    // error, the first call after the vault appears drives a new attempt — the
    // pending backoff is collapsed into it so the caller does not wait for it.
    if (this.phase === "failed" && this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const attempt = this.attempt();

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        attempt,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `OIL is still indexing the vault after ${Math.round(this.gateTimeoutMs / 1000)}s. ` +
                  "Retry shortly, or call get_health for startup detail.",
              ),
            );
          }, this.gateTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!this.ready) {
      throw new Error(this.reason ?? "OIL could not index the vault.");
    }
  }

  /** Stop retrying. Called on shutdown so a pending backoff cannot hold the process open. */
  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** (Re)arm the idle timer for the remainder of the idle window. */
  private scheduleIdleRelease(delayMs?: number): void {
    if (!this.release || this.idleUnloadMs <= 0 || this.stopped || this.phase !== "ready") return;
    if (this.activeCalls > 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const remaining = this.idleUnloadMs - (this.now() - this.lastActivityAt);
    const delay = Math.max(1_000, delayMs ?? remaining);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.onIdleTimer();
    }, delay);
    // An idle timer must never be the thing keeping the process alive.
    this.idleTimer.unref?.();
  }

  private async onIdleTimer(): Promise<void> {
    if (this.stopped || this.phase !== "ready" || this.activeCalls > 0) return;
    const idleFor = this.now() - this.lastActivityAt;
    if (idleFor < this.idleUnloadMs) {
      this.scheduleIdleRelease();
      return;
    }
    if (!this.canRelease()) {
      // Background work still needs the vault; look again shortly.
      this.scheduleIdleRelease(IDLE_RECHECK_MS);
      return;
    }
    await this.releaseIfIdle(this.idleUnloadMs, "idle").catch(() => false);
  }

  /**
   * Run one hydration attempt, coalescing onto one already in flight.
   *
   * The retained promise deliberately never rejects: an attempt with no waiting
   * caller must not surface as an unhandled rejection, which on Node 20+ tears
   * the whole server down. Callers observe the outcome through `phase` instead.
   */
  private attempt(): Promise<void> {
    if (this.inFlight) return this.settle(this.inFlight);

    const started = this.now();
    const token = ++this.attempts;
    if (this.phase === "idle") this.phase = "warming";

    const run = (async () => {
      try {
        await this.task();
        this.phase = "ready";
        this.reason = null;
        this.durationMs = this.now() - started;
        this.readyAt = this.now();
        this.released = false;
        this.log(`[OIL] Vault ready in ${this.durationMs}ms (attempt ${token}).`);
        this.scheduleIdleRelease();
      } catch (err) {
        this.phase = "failed";
        this.reason = describe(err);
        this.log(
          `[OIL] Vault not ready (${this.reason}). Tools will report this until it clears.`,
        );
        this.scheduleRetry();
      } finally {
        // Cleared so `inFlight` means "pending", never "the last one finished".
        if (this.attempts === token) this.inFlight = null;
      }
    })();

    this.inFlight = run;
    return this.settle(run);
  }

  private settle(attempt: Promise<void>): Promise<void> {
    return attempt.then(() => {
      if (!this.ready) throw new Error(this.reason ?? "Vault unavailable.");
    });
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const index = Math.min(this.attempts - 1, this.retryDelaysMs.length - 1);
    const delay = this.retryDelaysMs[index];

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.inFlight = null;
      if (this.stopped || this.phase === "ready") return;
      void this.attempt().catch(() => undefined);
    }, delay);
    // Never keep the process alive purely to retry.
    this.retryTimer.unref?.();
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}
