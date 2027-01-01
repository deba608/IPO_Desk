import { describe, expect, it } from "vitest";
import { CalendarIPO } from "@/types/calendar.types";
import { mergeGmp, nameKey } from "./gmp-merge";

const base = (over: Partial<CalendarIPO>): CalendarIPO => ({
  id: "x",
  name: "X",
  board: "mainboard",
  registrar: "kfintech",
  leadManagers: [],
  issueSizeCr: 0,
  priceBand: { min: 0, max: 0 },
  lotSize: 0,
  openDate: "2026-12-20",
  closeDate: "2026-12-22",
  exchanges: ["NSE", "BSE"],
  ...over,
});

describe("nameKey", () => {
  it("ignores case, punctuation and company suffixes", () => {
    expect(nameKey({ name: "Acme Steels Ltd.", board: "sme" })).toBe(nameKey({ name: "ACME STEELS LIMITED IPO", board: "sme" }));
  });
  it("keeps boards apart", () => {
    expect(nameKey({ name: "Acme", board: "sme" })).not.toBe(nameKey({ name: "Acme", board: "mainboard" }));
  });
});

describe("mergeGmp", () => {
  it("copies GMP by id", () => {
    const [out] = mergeGmp(
      [base({ id: "mainboard-acme-2026", name: "Acme" })],
      [base({ id: "mainboard-acme-2026", name: "Acme", gmp: 25, gmpPercent: 10, igId: 7, gmpUpdatedAt: "t" })]
    );
    expect(out).toMatchObject({ gmp: 25, gmpPercent: 10, igId: 7, gmpUpdatedAt: "t" });
  });

  it("falls back to a loose name match", () => {
    const [out] = mergeGmp(
      [base({ id: "mainboard-acme-steels-limited-2026", name: "Acme Steels Limited" })],
      [base({ id: "mainboard-acme-steels-2026", name: "Acme Steels", gmp: 0 })]
    );
    expect(out.gmp).toBe(0);
  });

  it("skips ambiguous names and unmatched rows", () => {
    const out = mergeGmp(
      [base({ id: "a", name: "Acme" }), base({ id: "b", name: "Other" })],
      [base({ id: "c", name: "Acme Ltd", gmp: 1 }), base({ id: "d", name: "Acme Limited", gmp: 2 })]
    );
    expect(out.map((r) => r.gmp)).toEqual([undefined, undefined]);
  });

  it("keeps IPO Guru facts over InvestorGain's", () => {
    const [out] = mergeGmp(
      [base({ id: "i", priceBand: { min: 10, max: 12 } })],
      [base({ id: "i", priceBand: { min: 1, max: 2 }, gmp: 3 })]
    );
    expect(out.priceBand).toEqual({ min: 10, max: 12 });
  });
});
