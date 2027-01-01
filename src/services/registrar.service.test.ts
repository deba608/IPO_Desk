import { afterEach, describe, expect, it, vi } from "vitest";
import type { AllotmentResult } from "@/types/allotment.types";
import type { IPO } from "@/types/ipo.types";

const mocks = vi.hoisted(() => ({
  ipos: [] as IPO[],
  check: new Map<string, (pans: string[]) => Promise<AllotmentResult[]>>(),
}));

vi.mock("./ipo.service", () => ({
  getActiveIPOs: async () => ({ ipos: mocks.ipos, total: mocks.ipos.length, lastUpdated: "" }),
  findIPO: async (id: string) => mocks.ipos.find((i) => i.id === id),
}));
vi.mock("@/registrars/registry", () => ({
  getAdapter: (name: string) => ({
    checkBulkAllotment: (pans: string[]) => {
      const fn = mocks.check.get(name);
      if (!fn) throw new Error(`Company not found at ${name}`);
      return fn(pans);
    },
  }),
}));

import { checkAllotment, IPONotFoundError, scanAllotment } from "./registrar.service";

function ipo(registrar: string, clientId: string): IPO {
  return {
    id: `${registrar}-${clientId}`,
    clientId,
    name: `${registrar} IPO`,
    registrar: registrar as IPO["registrar"],
    status: "ACTIVE",
    lastSyncedAt: "",
  };
}

const allotted = async (pans: string[]): Promise<AllotmentResult[]> =>
  pans.map((pan) => ({ pan, status: "allotted", allottedShares: 10 }));

describe("scanAllotment deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    mocks.check.clear();
  });

  it("keeps finished IPOs and counts the slow one as incomplete", async () => {
    vi.useFakeTimers();
    mocks.ipos = [ipo("kfintech", "1"), ipo("bigshare", "2")];
    mocks.check.set("kfintech", allotted);
    mocks.check.set("bigshare", () => new Promise(() => {})); // never answers

    const pending = scanAllotment({ pans: ["ABCDE1234F"], deadlineAt: Date.now() + 1000 });
    await vi.advanceTimersByTimeAsync(1001);
    const res = await pending;

    expect(res.incomplete).toBe(1);
    expect(res.ipos.map((r) => r.ipoId)).toEqual(["kfintech-1"]);
    expect(res.totalAllotted).toBe(1); // allotted PANs, not shares
  });

  it("reports a complete scan as incomplete: 0", async () => {
    mocks.ipos = [ipo("kfintech", "1")];
    mocks.check.set("kfintech", allotted);
    const res = await scanAllotment({ pans: ["ABCDE1234F"], deadlineAt: Date.now() + 5000 });
    expect(res.incomplete).toBe(0);
  });
});

describe("checkAllotment errors", () => {
  it("throws IPONotFoundError for an unknown IPO", async () => {
    mocks.ipos = [];
    await expect(
      checkAllotment({ pans: ["ABCDE1234F"], ipoClientId: "kfintech-9" })
    ).rejects.toBeInstanceOf(IPONotFoundError);
  });

  it("does not turn an adapter 'not found' message into IPONotFoundError", async () => {
    mocks.ipos = [ipo("purva", "3")]; // no check fn → adapter throws "Company not found"
    const err = await checkAllotment({ pans: ["ABCDE1234F"], ipoClientId: "purva-3" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(IPONotFoundError);
  });
});
