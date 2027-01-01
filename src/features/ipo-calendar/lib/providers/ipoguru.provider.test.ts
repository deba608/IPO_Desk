// Unit tests for the IPO Guru API v3 provider's normalizers and fetch loop.
// Field names follow the v3 docs (https://www.ipoguru.in/ipo-api/docs):
// numbers as numbers, dates as YYYY-MM-DD, empty values as null.

import { afterEach, describe, it, expect, vi } from "vitest";
import {
  toNumber,
  toOptionalNumber,
  toISODate,
  parseBoard,
  parseExchanges,
  parseRegistrar,
  slugify,
  normalizeSubscription,
  normalize,
  listUrl,
  createIpoGuruProvider,
} from "./ipoguru.provider";

describe("toNumber", () => {
  it("strips ₹ and Cr suffixes", () => {
    expect(toNumber("₹24.03 Cr")).toBe(24.03);
    expect(toNumber("2,100.00 Cr")).toBe(2100);
    expect(toNumber("₹2,100.00")).toBe(2100);
  });
  it("passes finite numbers through", () => {
    expect(toNumber(2100)).toBe(2100);
    expect(toNumber(0)).toBe(0);
  });
  it("is NaN-safe → 0", () => {
    expect(toNumber("N/A")).toBe(0);
    expect(toNumber(undefined)).toBe(0);
    expect(toNumber(null)).toBe(0);
    expect(toNumber(Infinity)).toBe(0);
  });
});

describe("toOptionalNumber", () => {
  it("treats empty/null/undefined as undefined", () => {
    expect(toOptionalNumber("")).toBeUndefined();
    expect(toOptionalNumber(null)).toBeUndefined();
    expect(toOptionalNumber(undefined)).toBeUndefined();
  });
  it("returns undefined for unparseable strings, not 0", () => {
    expect(toOptionalNumber("N/A")).toBeUndefined();
  });
  it("preserves a real numeric 0", () => {
    expect(toOptionalNumber(0)).toBe(0);
  });
  it("parses numeric strings", () => {
    expect(toOptionalNumber("95")).toBe(95);
  });
});

describe("toISODate", () => {
  it("keeps an ISO date", () => {
    expect(toISODate("2026-07-27")).toBe("2026-07-27");
    expect(toISODate("2026-07-27T00:00:00+05:30")).toBe("2026-07-27");
  });
  it("returns undefined for null, empty or non-ISO", () => {
    expect(toISODate(undefined)).toBeUndefined();
    expect(toISODate(null)).toBeUndefined();
    expect(toISODate("27 Jul 2026")).toBeUndefined();
  });
});

describe("parseBoard", () => {
  it("reads the v3 board field", () => {
    expect(parseBoard("sme")).toBe("sme");
    expect(parseBoard("mainboard")).toBe("mainboard");
  });
  it("falls back to the board of the list it came from", () => {
    expect(parseBoard(null, "sme")).toBe("sme");
    expect(parseBoard(undefined)).toBe("mainboard");
  });
});

describe("parseExchanges", () => {
  it("maps on_nse / on_bse", () => {
    expect(parseExchanges(true, true)).toEqual(["NSE", "BSE"]);
    expect(parseExchanges(false, true)).toEqual(["BSE"]);
    expect(parseExchanges(true, null)).toEqual(["NSE"]);
  });
  it("defaults to both when unknown", () => {
    expect(parseExchanges(null, null)).toEqual(["NSE", "BSE"]);
  });
});

describe("parseRegistrar", () => {
  it("matches known registrars case-insensitively", () => {
    expect(parseRegistrar("KFin Technologies")).toBe("kfintech");
    expect(parseRegistrar("Karvy")).toBe("kfintech");
    expect(parseRegistrar("Bigshare Services")).toBe("bigshare");
    expect(parseRegistrar("Link Intime")).toBe("linkintime");
    expect(parseRegistrar("MUFG Intime")).toBe("mufg");
  });
  it("defaults to kfintech for null/unknown", () => {
    expect(parseRegistrar(null)).toBe("kfintech");
    expect(parseRegistrar("Some Unknown Co")).toBe("kfintech");
  });
});

describe("slugify", () => {
  it("kebab-cases and trims", () => {
    expect(slugify("Advance Technoforge")).toBe("advance-technoforge");
    expect(slugify("Gulf Lloyds (India)")).toBe("gulf-lloyds-india");
  });
});

describe("normalizeSubscription", () => {
  it("returns undefined when every multiple is null", () => {
    expect(normalizeSubscription({})).toBeUndefined();
    expect(normalizeSubscription({ total_times: null, qib_times: null })).toBeUndefined();
  });
  it("keeps a partial subscription, timestamped by updated_at", () => {
    expect(normalizeSubscription({ total_times: 3.78, updated_at: "2026-07-20T17:00:00+05:30" })).toEqual({
      qib: undefined,
      nii: undefined,
      retail: undefined,
      total: 3.78,
      updatedAt: "2026-07-20T17:00:00+05:30",
    });
  });
});

describe("normalize (v3 row)", () => {
  const row = {
    slug: "advance-technoforge",
    name: "Advance Technoforge",
    board: "sme",
    nse_symbol: "ADVTECH",
    open_date: "2026-07-27",
    close_date: "2026-07-29",
    allotment_date: "2026-07-30",
    listing_date: "2026-08-03",
    price_min: 90,
    price_max: 95,
    lot_size: 1200,
    issue_size_cr: 24.03,
    on_nse: true,
    on_bse: false,
    registrar: "Bigshare Services",
    listing_price: null,
    pe: 18.2,
    anchor_count: 4,
    total_times: 12.5,
    qib_times: 20.1,
    nii_times: 30.2,
    retail_times: 8.4,
    updated_at: "2026-07-29T18:00:00+05:30",
  };

  it("maps every field", () => {
    expect(normalize(row)).toEqual({
      id: "sme-advance-technoforge-2026",
      name: "Advance Technoforge",
      symbol: "ADVTECH",
      board: "sme",
      registrar: "bigshare",
      leadManagers: [],
      issueSizeCr: 24.03,
      priceBand: { min: 90, max: 95 },
      lotSize: 1200,
      openDate: "2026-07-27",
      closeDate: "2026-07-29",
      allotmentDate: "2026-07-30",
      listingDate: "2026-08-03",
      exchanges: ["NSE"],
      subscription: { qib: 20.1, nii: 30.2, retail: 8.4, total: 12.5, updatedAt: "2026-07-29T18:00:00+05:30" },
      listingPrice: undefined,
      peRatio: 18.2,
      anchorListed: true,
    });
  });

  it("never carries GMP (v3 has none)", () => {
    expect(normalize(row)?.gmp).toBeUndefined();
  });

  it("uses issue_price when the band is null", () => {
    const out = normalize({ ...row, price_min: null, price_max: null, issue_price: 118 });
    expect(out?.priceBand).toEqual({ min: 118, max: 118 });
  });

  it("returns null for unusable records (missing name or dates)", () => {
    expect(normalize({ board: "sme", open_date: "2026-07-16", close_date: "2026-07-20" })).toBeNull();
    expect(normalize({ name: "No Dates" })).toBeNull();
    expect(normalize({ name: "Open Only", open_date: "2026-07-16" })).toBeNull();
  });
});

describe("listUrl", () => {
  it("asks for recent IPOs, 20 rows, with a plain comma list", () => {
    const url = new URL(listUrl("/sme-ipos", Date.parse("2027-01-01T06:00:00Z")));
    expect(url.origin + url.pathname).toBe("https://www.ipoguru.in/api/v3/sme-ipos");
    expect(url.searchParams.get("status")).toBe("upcoming,open,closed,listed");
    expect(url.searchParams.get("open_date_gte")).toBe("2026-11-17");
    expect(url.searchParams.get("limit")).toBe("20");
    expect(url.searchParams.has("api_key")).toBe(false);
  });
});

describe("createIpoGuruProvider", () => {
  const ok = (data: unknown[], next_url: string | null = null) =>
    new Response(JSON.stringify({ data, meta: { next_url, request_id: "req_1" } }), { status: 200 });
  const ipo = (name: string, board: string) => ({
    name,
    board,
    open_date: "2026-12-20",
    close_date: "2026-12-22",
    price_min: 10,
    price_max: 12,
    lot_size: 100,
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as { __ipoGuruCache?: unknown }).__ipoGuruCache;
  });

  it("calls both boards with a Bearer header and follows next_url for SME", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok([ipo("Main One", "mainboard")], "https://www.ipoguru.in/api/v3/mainboard-ipos?cursor=x"))
      .mockResolvedValueOnce(ok([ipo("Sme One", "sme")], "https://www.ipoguru.in/api/v3/sme-ipos?cursor=y"))
      .mockResolvedValueOnce(ok([ipo("Sme Two", "sme")], "https://www.ipoguru.in/api/v3/sme-ipos?cursor=z"));
    vi.stubGlobal("fetch", fetchMock);

    const rows = await createIpoGuruProvider("k1").fetchCatalogue();

    expect(rows.map((r) => r.id)).toEqual(["mainboard-main-one-2026", "sme-sme-one-2026", "sme-sme-two-2026"]);
    // Mainboard: 1 page; SME: 2 pages. No third SME page.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/v3/mainboard-ipos?");
    expect(fetchMock.mock.calls[2][0]).toBe("https://www.ipoguru.in/api/v3/sme-ipos?cursor=y");
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer k1" });
  });

  it("serves the cache without calling again", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => ok([]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = createIpoGuruProvider("k2");
    await provider.fetchCatalogue();
    await provider.fetchCatalogue();
    expect(fetchMock).toHaveBeenCalledTimes(2); // one per board, once
  });

  it("reports the problem code and retries after Retry-After on 429", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T06:00:00Z") });
    const problem = new Response(
      JSON.stringify({ status: 429, code: "rate_limited", detail: "Too many calls", request_id: "req_9" }),
      { status: 429, headers: { "Retry-After": "30", "Content-Type": "application/problem+json" } }
    );
    const fetchMock = vi.fn().mockResolvedValueOnce(problem).mockImplementation(async () => ok([]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = createIpoGuruProvider("k3");

    await expect(provider.fetchCatalogue()).rejects.toThrow("429 rate_limited: Too many calls (request_id req_9)");
    await expect(provider.fetchCatalogue()).rejects.toThrow(); // still backing off
    vi.advanceTimersByTime(31_000);
    await expect(provider.fetchCatalogue()).resolves.toEqual([]);
    vi.useRealTimers();
  });

  it("keeps earlier pages when a later page fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([ipo("Sme One", "sme")], "https://www.ipoguru.in/api/v3/sme-ipos?cursor=y"))
      .mockResolvedValueOnce(new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const rows = await createIpoGuruProvider("k4").fetchCatalogue();
    expect(rows.map((r) => r.name)).toEqual(["Sme One"]);
  });
});
