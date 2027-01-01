import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IPO } from "@/types/ipo.types";

const getAllActiveIPOs = vi.fn<(force?: boolean) => Promise<IPO[]>>();
vi.mock("./registrar-sync", () => ({
  getAllActiveIPOs: (force?: boolean) => getAllActiveIPOs(force),
  getLastSyncedAt: () => null,
}));

const known: IPO = {
  id: "mufg-11908",
  clientId: "11908",
  name: "Known IPO",
  registrar: "mufg",
  status: "ACTIVE",
  lastSyncedAt: "2027-01-01T00:00:00Z",
};

async function loadService() {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  delete g.__ipoNegativeCache;
  delete g.__ipoLastMissRefreshAt;
  return import("./ipo.service");
}

const forcedRefreshes = () =>
  getAllActiveIPOs.mock.calls.filter(([force]) => force === true).length;

describe("findIPO miss handling", () => {
  beforeEach(() => {
    getAllActiveIPOs.mockReset();
    getAllActiveIPOs.mockResolvedValue([known]);
  });

  it("finds a known IPO without forcing a refresh", async () => {
    const { findIPO } = await loadService();
    expect(await findIPO("mufg-11908")).toEqual(known);
    expect(forcedRefreshes()).toBe(0);
  });

  it("forces at most one refresh per window across many distinct garbage ids", async () => {
    const { findIPO } = await loadService();
    for (let i = 0; i < 20; i++) {
      expect(await findIPO(`mufg-9${i}`)).toBeUndefined();
    }
    expect(forcedRefreshes()).toBe(1);
  });

  it("refreshes again once the cooldown has passed", async () => {
    vi.useFakeTimers();
    try {
      const { findIPO, MISS_REFRESH_COOLDOWN_MS } = await loadService();
      await findIPO("mufg-901");
      vi.advanceTimersByTime(MISS_REFRESH_COOLDOWN_MS + 1);
      await findIPO("mufg-902");
      expect(forcedRefreshes()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never refreshes for an unknown registrar prefix", async () => {
    const { findIPO } = await loadService();
    expect(await findIPO("nosuchregistrar-123")).toBeUndefined();
    expect(forcedRefreshes()).toBe(0);
  });

  it("still picks up a newly added IPO on the first miss", async () => {
    const fresh: IPO = { ...known, id: "mufg-555", clientId: "555" };
    getAllActiveIPOs.mockImplementation(async (force) => (force ? [known, fresh] : [known]));
    const { findIPO } = await loadService();
    expect(await findIPO("mufg-555")).toEqual(fresh);
  });
});
