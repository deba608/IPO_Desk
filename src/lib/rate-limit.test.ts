import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  available: true,
  counts: new Map<string, number>(),
  fail: false,
  calls: 0,
}));

vi.mock("@/services/db.service", () => ({
  checkDbAvailability: () => db.available,
  getPrisma: async () => ({
    // Stand-in for the atomic upsert: count hits per key.
    $queryRaw: async (_sql: TemplateStringsArray, key: string) => {
      db.calls++;
      if (db.fail) throw new Error("connection refused");
      const next = (db.counts.get(key) ?? 0) + 1;
      db.counts.set(key, next);
      return [{ count: next }];
    },
  }),
}));

async function load() {
  vi.resetModules();
  return import("./rate-limit");
}

describe("isRateLimited", () => {
  beforeEach(() => {
    db.available = true;
    db.counts.clear();
    db.fail = false;
    db.calls = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("allows `limit` hits then blocks, using the shared counter", async () => {
    const { isRateLimited } = await load();
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await isRateLimited("t:1.2.3.4", 3));
    expect(results).toEqual([false, false, false, true]);
    expect(db.calls).toBe(4);
  });

  it("shares one count across instances (module reloads)", async () => {
    const a = await load();
    await a.isRateLimited("t:ip", 2);
    await a.isRateLimited("t:ip", 2);
    const b = await load(); // a fresh instance with empty memory
    expect(await b.isRateLimited("t:ip", 2)).toBe(true);
  });

  it("falls back to memory without a database", async () => {
    db.available = false;
    const { isRateLimited } = await load();
    expect(await isRateLimited("t:ip", 1)).toBe(false);
    expect(await isRateLimited("t:ip", 1)).toBe(true);
    expect(db.calls).toBe(0);
  });

  it("falls back to memory on a DB error and backs off for 30s", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.fail = true;
    const { isRateLimited } = await load();
    expect(await isRateLimited("t:ip", 1)).toBe(false); // DB fails → memory
    expect(await isRateLimited("t:ip", 1)).toBe(true); // memory, DB skipped
    expect(db.calls).toBe(1);

    db.fail = false;
    vi.advanceTimersByTime(30_001);
    await isRateLimited("t:other", 1);
    expect(db.calls).toBe(2); // DB retried after the backoff
  });
});
