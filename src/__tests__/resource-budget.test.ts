import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ResourceBudget,
  budgetLimitsFromEnv,
  chooseRelease,
  type BudgetMember,
  type ServerRecord,
} from "../resource-budget.js";

const MB = 1024 * 1024;
const NOW = 10_000_000;
const LIMITS = { budgetMb: 500, freeFloorMb: 0 };

function record(overrides: Partial<ServerRecord> & Pick<ServerRecord, "pid">): ServerRecord {
  return {
    id: "a",
    rss_mb: 200,
    loaded: true,
    active_calls: 0,
    last_activity_at: NOW - 5 * 60_000,
    updated_at: NOW,
    ...overrides,
  };
}

describe("chooseRelease", () => {
  const oldest = record({ pid: 1, last_activity_at: NOW - 30 * 60_000 });
  const middle = record({ pid: 2, last_activity_at: NOW - 10 * 60_000 });
  const newest = record({ pid: 3, last_activity_at: NOW - 2 * 60_000 });
  const others = (self: ServerRecord) => [oldest, middle, newest].filter((r) => r !== self);

  it("does nothing while the loaded processes fit the budget", () => {
    const decision = chooseRelease(oldest, [middle], LIMITS, 8_000, NOW);
    expect(decision).toMatchObject({ release: false, loadedTotalMb: 400 });
  });

  it("over budget, releases only the least recently used process, and only from itself", () => {
    expect(chooseRelease(oldest, others(oldest), LIMITS, 8_000, NOW)).toMatchObject({
      release: true,
      loadedTotalMb: 600,
    });
    expect(chooseRelease(middle, others(middle), LIMITS, 8_000, NOW).release).toBe(false);
    expect(chooseRelease(newest, others(newest), LIMITS, 8_000, NOW).release).toBe(false);
  });

  it("never releases the process the user worked in last, even when it is the only idle one", () => {
    const busy = { ...oldest, active_calls: 1 };
    const decision = chooseRelease(newest, [busy, { ...middle, active_calls: 2 }], LIMITS, 8_000, NOW);
    expect(decision.release).toBe(false);
  });

  it("skips a process that is mid-call or used within the idle window", () => {
    const busy = { ...oldest, active_calls: 1 };
    expect(chooseRelease(busy, [middle, newest], LIMITS, 8_000, NOW).release).toBe(false);
    expect(chooseRelease(middle, [busy, newest], LIMITS, 8_000, NOW).release).toBe(true);

    const recent = { ...oldest, last_activity_at: NOW - 30_000 };
    const fresh = { ...middle, last_activity_at: NOW - 20_000 };
    const decision = chooseRelease(recent, [fresh, { ...newest, last_activity_at: NOW - 1_000 }], LIMITS, 8_000, NOW);
    expect(decision.release).toBe(false);
  });

  it("counts only loaded processes, and needs two of them", () => {
    const released = { ...middle, loaded: false };
    expect(chooseRelease(oldest, [released], { budgetMb: 100, freeFloorMb: 0 }, 8_000, NOW).release).toBe(false);
    expect(chooseRelease(released, [oldest, newest], LIMITS, 8_000, NOW).release).toBe(false);
  });

  it("releases under the free-memory floor even inside the budget", () => {
    const limits = { budgetMb: 0, freeFloorMb: 1_024 };
    expect(chooseRelease(oldest, [newest], limits, 2_000, NOW).release).toBe(false);
    const decision = chooseRelease(oldest, [newest], limits, 600, NOW);
    expect(decision.release).toBe(true);
    expect(decision.reason).toMatch(/low memory/);
  });

  it("breaks a tie the same way in every process", () => {
    const a = record({ pid: 7, id: "x", last_activity_at: NOW - 20 * 60_000 });
    const b = record({ pid: 9, id: "y", last_activity_at: NOW - 20 * 60_000 });
    const decisions = [chooseRelease(a, [b, newest], LIMITS, 8_000, NOW), chooseRelease(b, [a, newest], LIMITS, 8_000, NOW)];
    expect(decisions.filter((d) => d.release)).toHaveLength(1);
  });
});

describe("budgetLimitsFromEnv", () => {
  it("defaults to 15% of RAM capped at 2 GB, with a 10% free floor of at least 1 GB", () => {
    expect(budgetLimitsFromEnv({}, 8 * 1024 * MB, "win32")).toEqual({ budgetMb: 1229, freeFloorMb: 1024 });
    expect(budgetLimitsFromEnv({}, 64 * 1024 * MB, "linux")).toEqual({ budgetMb: 2048, freeFloorMb: 6554 });
  });

  it("turns the free floor off on macOS unless it is set", () => {
    expect(budgetLimitsFromEnv({}, 16 * 1024 * MB, "darwin").freeFloorMb).toBe(0);
    expect(budgetLimitsFromEnv({ OIL_MEMORY_FREE_FLOOR_MB: "512" }, 16 * 1024 * MB, "darwin").freeFloorMb).toBe(512);
  });

  it("honours explicit values and off, and ignores nonsense", () => {
    const env = { OIL_MEMORY_BUDGET_MB: "off", OIL_MEMORY_FREE_FLOOR_MB: "0" };
    expect(budgetLimitsFromEnv(env, 16 * 1024 * MB, "win32")).toEqual({ budgetMb: 0, freeFloorMb: 0 });
    expect(budgetLimitsFromEnv({ OIL_MEMORY_BUDGET_MB: "768" }, 16 * 1024 * MB, "win32").budgetMb).toBe(768);
    expect(budgetLimitsFromEnv({ OIL_MEMORY_BUDGET_MB: "lots" }, 16 * 1024 * MB, "win32").budgetMb).toBe(2048);
  });
});

describe("ResourceBudget", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oil-budget-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function member(lastActivityAt: number) {
    const calls: string[] = [];
    let loaded = true;
    const m: BudgetMember = {
      loaded: () => loaded,
      activeCalls: () => 0,
      lastActivityAt: () => lastActivityAt,
      release: async (_minIdleMs, cause) => {
        calls.push(cause);
        loaded = false;
        return true;
      },
    };
    return { member: m, calls };
  }

  it("publishes its record, prunes dead peers, and releases itself when it is the idle one over budget", async () => {
    await writeFile(
      join(dir, "server-200-live.json"),
      JSON.stringify(record({ pid: 200, id: "live", rss_mb: 300, last_activity_at: NOW - 60_000 })),
    );
    await writeFile(join(dir, "server-300-dead.json"), JSON.stringify(record({ pid: 300, id: "dead" })));

    const logs: string[] = [];
    const { member: self, calls } = member(NOW - 20 * 60_000);
    const budget = new ResourceBudget(self, {
      dir,
      limits: LIMITS,
      now: () => NOW,
      rssBytes: () => 250 * MB,
      freeBytes: () => 8_000 * MB,
      isAlive: (pid) => pid !== 300,
      pid: 100,
      minIdleMs: 60_000,
      log: (message) => logs.push(message),
    });

    await budget.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/memory budget: 550 MB/);
    expect(budget.snapshot).toMatchObject({ enabled: true, peers: 1, loaded_peers: 1, evictions: 1, loaded_total_mb: 550 });

    const names = await readdir(dir);
    expect(names).not.toContain("server-300-dead.json");
    const own = names.find((n) => n.startsWith("server-100-"));
    expect(own).toBeDefined();
    expect(JSON.parse(await readFile(join(dir, own!), "utf-8"))).toMatchObject({ pid: 100, loaded: false });

    await budget.stop();
    expect((await readdir(dir)).filter((n) => n.startsWith("server-100-"))).toHaveLength(0);
  });

  it("stays out of the way when both limits are off", async () => {
    const { member: self } = member(NOW);
    const budget = new ResourceBudget(self, { dir, limits: { budgetMb: 0, freeFloorMb: 0 } });
    budget.start();
    expect(budget.enabled).toBe(false);
    expect(await readdir(dir)).toHaveLength(0);
    await budget.stop();
  });
});
