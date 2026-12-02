/**
 * Cross-process index lock — the lease that keeps parallel sessions from all
 * indexing the same vault at once.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, utimes, readFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { acquireIndexLock, lockPath } from "../index-lock.js";
import { acquireNoteLock, noteLockPath, NoteLockTimeoutError, withNoteLock } from "../note-lock.js";

let tempDir: string;
const quiet = { log: () => {} };

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "oil-lock-"));
  process.env.OIL_LOCK_DIR = join(tempDir, "locks");
});

afterAll(async () => {
  delete process.env.OIL_LOCK_DIR;
  delete process.env.OIL_INDEX_LOCK;
  delete process.env.OIL_WRITE_LOCK;
  await rm(tempDir, { recursive: true, force: true });
});

describe("acquireIndexLock", () => {
  it("lets exactly one holder in and turns the rest away without waiting", async () => {
    const vault = join(tempDir, "v1");
    const first = await acquireIndexLock(vault, "embed", quiet);
    const second = await acquireIndexLock(vault, "embed", quiet);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    await first!.release();

    const third = await acquireIndexLock(vault, "embed", quiet);
    expect(third).not.toBeNull();
    await third!.release();
  });

  it("scopes leases by vault and by job", async () => {
    const a = await acquireIndexLock(join(tempDir, "va"), "graph", quiet);
    const b = await acquireIndexLock(join(tempDir, "vb"), "graph", quiet);
    const c = await acquireIndexLock(join(tempDir, "va"), "embed", quiet);
    expect([a, b, c].every(Boolean)).toBe(true);
    await Promise.all([a!.release(), b!.release(), c!.release()]);
  });

  it("queues a waiter behind the holder and reports that it waited", async () => {
    const vault = join(tempDir, "v2");
    const holder = await acquireIndexLock(vault, "graph", quiet);
    const waiting = acquireIndexLock(vault, "graph", { ...quiet, wait: true, pollMs: 20 });

    await new Promise((r) => setTimeout(r, 80));
    await holder!.release();

    const lease = await waiting;
    expect(lease).not.toBeNull();
    expect(lease!.waited).toBe(true);
    await lease!.release();
  });

  it("stops waiting after maxWaitMs rather than stranding the session", async () => {
    const vault = join(tempDir, "v3");
    const holder = await acquireIndexLock(vault, "graph", quiet);
    const lease = await acquireIndexLock(vault, "graph", {
      ...quiet,
      wait: true,
      pollMs: 10,
      maxWaitMs: 50,
    });
    expect(lease).not.toBeNull();
    expect(lease!.waited).toBe(true);
    await lease!.release();
    // Giving up never deletes the real holder's lease.
    expect(await holder!.held()).toBe(true);
    await holder!.release();
  });

  it("reclaims a lease whose heartbeat stopped, even from a live pid", async () => {
    const vault = join(tempDir, "v4");
    const path = lockPath(vault, "embed");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({ pid: process.pid, host: hostname(), token: "old", job: "embed" }),
    );
    const past = new Date(Date.now() - 5 * 60_000);
    await utimes(path, past, past);

    const lease = await acquireIndexLock(vault, "embed", quiet);
    expect(lease).not.toBeNull();
    await lease!.release();
  });

  it("is a no-op when OIL_INDEX_LOCK=off", async () => {
    process.env.OIL_INDEX_LOCK = "off";
    try {
      const vault = join(tempDir, "v5");
      const a = await acquireIndexLock(vault, "embed", quiet);
      const b = await acquireIndexLock(vault, "embed", quiet);
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
    } finally {
      delete process.env.OIL_INDEX_LOCK;
    }
  });
});

describe("note write lock", () => {
  const exists = (path: string) => access(path).then(() => true, () => false);

  async function plantLease(note: string, owner: object, ageMs = 0): Promise<string> {
    const path = noteLockPath(note);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(owner));
    if (ageMs > 0) {
      const past = new Date(Date.now() - ageMs);
      await utimes(path, past, past);
    }
    return path;
  }

  it("loses no read-modify-write update when writers race on one note", async () => {
    const note = join(tempDir, "n1", "counter.md");
    await mkdir(dirname(note), { recursive: true });
    await writeFile(note, "0");

    await Promise.all(
      Array.from({ length: 12 }, () =>
        withNoteLock(
          note,
          async () => {
            const value = Number(await readFile(note, "utf-8"));
            await new Promise((r) => setTimeout(r, 2));
            await writeFile(note, String(value + 1));
          },
          quiet,
        ),
      ),
    );

    expect(await readFile(note, "utf-8")).toBe("12");
    expect(await exists(noteLockPath(note))).toBe(false);
  });

  it("does not make writes to different notes wait on each other", async () => {
    const a = await acquireNoteLock(join(tempDir, "n2", "a.md"), { ...quiet, timeoutMs: 100 });
    const b = await acquireNoteLock(join(tempDir, "n2", "b.md"), { ...quiet, timeoutMs: 100 });
    await Promise.all([a.release(), b.release()]);
  });

  it("times out with a retryable error and leaves the live holder's lease alone", async () => {
    const note = join(tempDir, "n3", "busy.md");
    const holder = await acquireNoteLock(note, quiet);

    const err = await acquireNoteLock(note, { ...quiet, timeoutMs: 60 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoteLockTimeoutError);
    expect((err as NoteLockTimeoutError).holder).toBe(`pid ${process.pid}`);
    expect(await exists(noteLockPath(note))).toBe(true);

    await holder.release();
    const next = await acquireNoteLock(note, { ...quiet, timeoutMs: 100 });
    await next.release();
  });

  it("takes over a lease left by a process that has exited", async () => {
    const note = join(tempDir, "n4", "orphan.md");
    await plantLease(note, { pid: 999_999_999, host: hostname(), token: "dead", note });

    const lease = await acquireNoteLock(note, { ...quiet, timeoutMs: 200 });
    await lease.release();
    expect(await exists(noteLockPath(note))).toBe(false);
  });

  it("takes over a lease that outlived staleMs, even from a live pid", async () => {
    const note = join(tempDir, "n5", "old.md");
    await plantLease(note, { pid: process.pid, host: hostname(), token: "old", note }, 60_000);

    const lease = await acquireNoteLock(note, { ...quiet, timeoutMs: 200, staleMs: 30_000 });
    await lease.release();
  });

  it("lets only one of many waiters take over a stale lease", async () => {
    const note = join(tempDir, "n7", "contended.md");
    await plantLease(note, { pid: 999_999_999, host: hostname(), token: "dead", note });

    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 16 }, () =>
        withNoteLock(
          note,
          async () => {
            peak = Math.max(peak, ++active);
            await new Promise((r) => setTimeout(r, 3));
            active--;
          },
          { ...quiet, timeoutMs: 5_000 },
        ),
      ),
    );

    expect(peak).toBe(1);
    expect(await exists(noteLockPath(note))).toBe(false);
    expect(await exists(`${noteLockPath(note)}.reap`)).toBe(false);
  });

  it("is a no-op when OIL_WRITE_LOCK=off", async () => {
    process.env.OIL_WRITE_LOCK = "off";
    try {
      const note = join(tempDir, "n6", "free.md");
      const a = await acquireNoteLock(note, { ...quiet, timeoutMs: 50 });
      const b = await acquireNoteLock(note, { ...quiet, timeoutMs: 50 });
      expect(await exists(noteLockPath(note))).toBe(false);
      await Promise.all([a.release(), b.release()]);
    } finally {
      delete process.env.OIL_WRITE_LOCK;
    }
  });
});
