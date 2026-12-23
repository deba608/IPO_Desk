import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchCatalogue: vi.fn(),
  nseFetch: vi.fn(),
  shared: { value: undefined as unknown },
}));

// Stands in for Next's shared data cache: serves the stored value until cleared.
vi.mock("next/cache", () => ({
  unstable_cache: (fn: () => Promise<unknown>) => async () => {
    if (mocks.shared.value === undefined) mocks.shared.value = await fn();
    return mocks.shared.value;
  },
}));
vi.mock("./investorgain.provider", () => ({
  createInvestorGainProvider: () => ({ source: "live", fetchCatalogue: mocks.fetchCatalogue }),
}));
vi.mock("./nse.provider", () => ({
  createNseProvider: () => ({ source: "live", fetchCatalogue: mocks.nseFetch }),
}));
vi.mock("./seed.provider", () => ({
  seedProvider: { fetchCatalogue: async () => [{ id: "sample" }] },
}));
vi.mock("@/services/db.service", () => ({
  checkDbAvailability: () => false,
  getPrisma: vi.fn(),
}));

import { loadCatalogue } from "./index";

/** A new serverless instance: empty memory, same shared cache. */
function newInstance() {
  (globalThis as { __calendarCatalogueCache?: unknown }).__calendarCatalogueCache = null;
}

describe("loadCatalogue shared cache", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-23T06:00:00Z") });
    vi.stubEnv("IPOGURU_API_KEY", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    newInstance();
    mocks.shared.value = undefined;
    mocks.fetchCatalogue.mockReset().mockResolvedValue([{ id: "a" }]);
    mocks.nseFetch.mockReset().mockRejectedValue(new Error("down"));
  });

  it("scrapes once for several instances", async () => {
    await loadCatalogue();
    newInstance();
    const second = await loadCatalogue();
    expect(second.ipos).toEqual([{ id: "a" }]);
    expect(mocks.fetchCatalogue).toHaveBeenCalledTimes(1);
  });

  it("scrapes again on a forced refresh", async () => {
    await loadCatalogue();
    await loadCatalogue(true);
    expect(mocks.fetchCatalogue).toHaveBeenCalledTimes(2);
  });

  it("does not serve a shared copy past the age limit", async () => {
    await loadCatalogue();
    newInstance();
    vi.advanceTimersByTime(5 * 60 * 1000);
    mocks.fetchCatalogue.mockResolvedValue([{ id: "b" }]);
    expect((await loadCatalogue()).ipos).toEqual([{ id: "b" }]);
  });

  it("prefers an old real copy over sample data when every provider is down", async () => {
    await loadCatalogue();
    newInstance();
    vi.advanceTimersByTime(60 * 60 * 1000);
    mocks.fetchCatalogue.mockRejectedValue(new Error("down"));
    const result = await loadCatalogue();
    expect(result.source).toBe("live");
    expect(result.ipos).toEqual([{ id: "a" }]);
  });

  it("never stores sample data in the shared cache", async () => {
    mocks.fetchCatalogue.mockRejectedValue(new Error("down"));
    expect((await loadCatalogue()).source).toBe("sample");
    expect(mocks.shared.value).toBeUndefined();
  });
});
