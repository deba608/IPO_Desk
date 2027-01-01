import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarIPO } from "@/types/calendar.types";

type Snap = { id: string; ipoId: string; gmp: number; date: Date };

const db = vi.hoisted(() => ({
  snaps: [] as Snap[],
  upserts: [] as Array<{ slug: string; registrar: string }>,
}));

const prisma = {
  ipo: {
    upsert: vi.fn(async (args: { where: { slug: string }; create: { registrar: string } }) => {
      db.upserts.push({ slug: args.where.slug, registrar: args.create.registrar });
      return { id: `db-${args.where.slug}` };
    }),
  },
  gmpSnapshot: {
    findFirst: vi.fn(async ({ where }: { where: { ipoId: string } }) => {
      const rows = db.snaps.filter((s) => s.ipoId === where.ipoId);
      rows.sort((a, b) => b.date.getTime() - a.date.getTime());
      return rows[0] ?? null;
    }),
    create: vi.fn(async ({ data }: { data: { ipoId: string; gmp: number } }) => {
      db.snaps.push({ id: `s${db.snaps.length}`, ipoId: data.ipoId, gmp: data.gmp, date: new Date() });
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: { gmp: number } }) => {
      const row = db.snaps.find((s) => s.id === where.id);
      if (row) row.gmp = data.gmp;
    }),
  },
};

vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("@/services/db.service", () => ({
  checkDbAvailability: () => true,
  getPrisma: async () => prisma,
}));

import { persistToDb, statusForDay } from "./index";

function ipo(over: Partial<CalendarIPO>): CalendarIPO {
  return {
    id: "acme",
    name: "Acme",
    board: "mainboard",
    registrar: "kfintech",
    issueSizeCr: 100,
    priceBand: { min: 100, max: 110 },
    lotSize: 100,
    openDate: "2027-01-05",
    closeDate: "2027-01-07",
    exchanges: ["NSE"],
    leadManagers: [],
    gmp: 10,
    ...over,
  } as CalendarIPO;
}

describe("persistToDb", () => {
  beforeEach(() => {
    db.snaps.length = 0;
    db.upserts.length = 0;
    vi.clearAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it("keeps one GMP row per IST day during 00:00–05:30 IST", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T19:00:00Z") }); // 00:30 IST Jan 2
    await persistToDb([ipo({ gmp: 10 })], "live");
    vi.setSystemTime(new Date("2027-01-01T21:00:00Z")); // 02:30 IST Jan 2
    await persistToDb([ipo({ gmp: 12 })], "live");
    vi.setSystemTime(new Date("2027-01-01T23:00:00Z")); // 04:30 IST Jan 2
    await persistToDb([ipo({ gmp: 15 })], "live");
    expect(db.snaps).toHaveLength(1);
    expect(db.snaps[0].gmp).toBe(15);
  });

  it("starts a new row on the next IST day", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T10:00:00Z") }); // 15:30 IST Jan 1
    await persistToDb([ipo({ gmp: 10 })], "live");
    vi.setSystemTime(new Date("2027-01-01T19:00:00Z")); // 00:30 IST Jan 2
    await persistToDb([ipo({ gmp: 11 })], "live");
    expect(db.snaps).toHaveLength(2);
  });

  it("skips a row with a bad date but still saves the rest", async () => {
    await persistToDb(
      [ipo({ id: "bad", openDate: "" }), ipo({ id: "good" })],
      "live"
    );
    expect(db.upserts.map((u) => u.slug)).toEqual(["good"]);
  });

  it("stores Integrated Registry IPOs under their own registrar", async () => {
    await persistToDb([ipo({ registrar: "integratedregistry" })], "live");
    expect(db.upserts[0].registrar).toBe("integratedregistry");
  });
});

describe("statusForDay", () => {
  const dates = { openDate: "2027-01-05", closeDate: "2027-01-07", listingDate: "2027-01-10" };
  it.each([
    ["2027-01-04", "pending"],
    ["2027-01-05", "open"],
    ["2027-01-07", "open"],
    ["2027-01-08", "closed"],
    ["2027-01-10", "listed"],
  ])("%s → %s", (today, expected) => {
    expect(statusForDay(dates, today)).toBe(expected);
  });
});
