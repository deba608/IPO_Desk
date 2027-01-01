// src/features/ipo-calendar/lib/providers/ipoguru.provider.ts
// Live provider backed by the IPO Guru developer API v3 (JSON).
//   Docs: https://www.ipoguru.in/ipo-api/docs
//   Auth: Authorization: Bearer <key> (header only; ?api_key= is refused).
//         Set IPOGURU_API_KEY in the environment.
//
// v3 has no GMP: GMP is merged in from InvestorGain (see gmp-merge.ts).
// Attribution is required on every plan except Business: show
// "IPO Data By IPO Guru" linked to https://www.ipoguru.in wherever the data
// appears.
//
// v3 sends numbers as numbers, dates as YYYY-MM-DD and empty values as null,
// but the parsers stay defensive so one odd row cannot break the catalogue.

import { CalendarIPO, IPOBoard, Subscription } from "@/types/calendar.types";
import { RegistrarName } from "@/types/ipo.types";
import { CalendarProvider } from "./types";

const BASE_URL = "https://www.ipoguru.in/api/v3";

const BOARDS: { board: IPOBoard; path: string; maxPages: number }[] = [
  { board: "mainboard", path: "/mainboard-ipos", maxPages: 1 },
  // SME issues are more frequent, so allow a second page of 20 rows.
  { board: "sme", path: "/sme-ipos", maxPages: 2 },
];

/** Only IPOs that opened in this window (or later) are fetched. */
const LOOKBACK_DAYS = 45;
const STATUSES = "upcoming,open,closed,listed";

/** One row of /mainboard-ipos or /sme-ipos (only the fields used here). */
export interface RawIpoV3 {
  slug?: string | null;
  name?: string | null;
  board?: string | null;
  status?: string | null;
  nse_symbol?: string | null;
  open_date?: string | null;
  close_date?: string | null;
  allotment_date?: string | null;
  listing_date?: string | null;
  price_min?: number | string | null;
  price_max?: number | string | null;
  issue_price?: number | string | null;
  lot_size?: number | string | null;
  issue_size_cr?: number | string | null;
  on_nse?: boolean | null;
  on_bse?: boolean | null;
  registrar?: string | null;
  listing_price?: number | string | null;
  pe?: number | string | null;
  anchor_count?: number | null;
  total_times?: number | string | null;
  qib_times?: number | string | null;
  nii_times?: number | string | null;
  retail_times?: number | string | null;
  updated_at?: string | null;
}

interface ListResponse {
  data?: RawIpoV3[];
  meta?: { next_url?: string | null; request_id?: string };
}

interface ProblemResponse {
  code?: string;
  detail?: string;
  request_id?: string;
}

/** "₹2,100.00" / "2100 Cr" / 2100 → 2100 (number). NaN-safe → 0. */
export function toNumber(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const n = parseFloat(v.replace(/[^0-9.\-]/g, ""));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function toOptionalNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "string" && !/[0-9]/.test(v)) return undefined;
  return toNumber(v);
}

/** Keep an ISO yyyy-mm-dd date (v3 sends only this form), else undefined. */
export function toISODate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : undefined;
}

export function parseBoard(board?: string | null, fallback: IPOBoard = "mainboard"): IPOBoard {
  const b = (board ?? "").toLowerCase();
  if (b.includes("sme")) return "sme";
  if (b.includes("main")) return "mainboard";
  return fallback;
}

export function parseExchanges(onNse?: boolean | null, onBse?: boolean | null): ("NSE" | "BSE")[] {
  const out: ("NSE" | "BSE")[] = [];
  if (onNse) out.push("NSE");
  if (onBse) out.push("BSE");
  return out.length ? out : ["NSE", "BSE"];
}

const REGISTRAR_MAP: { match: RegExp; name: RegistrarName }[] = [
  { match: /kfin|karvy/i, name: "kfintech" },
  { match: /bigshare/i, name: "bigshare" },
  { match: /link\s*intime|linkintime/i, name: "linkintime" },
  { match: /mufg|intime/i, name: "mufg" },
  { match: /skyline/i, name: "skyline" },
  { match: /purva/i, name: "purva" },
  { match: /maashitla/i, name: "maashitla" },
];

export function parseRegistrar(raw?: string | null): RegistrarName {
  const hit = REGISTRAR_MAP.find((r) => r.match.test(raw ?? ""));
  return hit?.name ?? "kfintech";
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeSubscription(raw: RawIpoV3): Subscription | undefined {
  const sub: Subscription = {
    qib: toOptionalNumber(raw.qib_times),
    nii: toOptionalNumber(raw.nii_times),
    retail: toOptionalNumber(raw.retail_times),
    total: toOptionalNumber(raw.total_times),
  };
  const hasData =
    sub.qib !== undefined ||
    sub.nii !== undefined ||
    sub.retail !== undefined ||
    sub.total !== undefined;
  if (!hasData) return undefined;
  // v3 has no subscription timestamp; updated_at covers the whole IPO.
  if (raw.updated_at) sub.updatedAt = raw.updated_at;
  return sub;
}

export function normalize(raw: RawIpoV3, boardHint: IPOBoard = "mainboard"): CalendarIPO | null {
  const name = raw.name?.trim();
  const openDate = toISODate(raw.open_date);
  const closeDate = toISODate(raw.close_date);
  if (!name || !openDate || !closeDate) return null; // unusable record

  const board = parseBoard(raw.board, boardHint);
  const priceMax = toNumber(raw.price_max) || toNumber(raw.issue_price);
  const priceMin = toNumber(raw.price_min) || priceMax;

  return {
    // Same id formula as v2 and InvestorGain, so DB rows and the GMP merge
    // line up. Year-suffixed so a same-name relist cannot collide.
    id: `${board}-${slugify(name)}-${openDate.slice(0, 4)}`,
    name,
    symbol: raw.nse_symbol?.trim() || undefined,
    board,
    registrar: parseRegistrar(raw.registrar),
    leadManagers: [], // not in the Free plan's list fields
    issueSizeCr: toNumber(raw.issue_size_cr),
    priceBand: { min: Math.min(priceMin, priceMax), max: Math.max(priceMin, priceMax) },
    lotSize: toNumber(raw.lot_size),
    openDate,
    closeDate,
    allotmentDate: toISODate(raw.allotment_date),
    listingDate: toISODate(raw.listing_date),
    exchanges: parseExchanges(raw.on_nse, raw.on_bse),
    subscription: normalizeSubscription(raw),
    listingPrice: toOptionalNumber(raw.listing_price),
    peRatio: toOptionalNumber(raw.pe),
    anchorListed: raw.anchor_count != null ? raw.anchor_count > 0 : undefined,
  };
}

/** List address for one board: recent IPOs only, 20 rows (the Free maximum). */
export function listUrl(path: string, now = Date.now()): string {
  const since = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now - LOOKBACK_DAYS * 24 * 60 * 60 * 1000));
  const q = new URLSearchParams({ status: STATUSES, open_date_gte: since, limit: "20" });
  return `${BASE_URL}${path}?${q.toString()}`;
}

/** Error carrying how long to wait before the next try, when the API says. */
export class IpoGuruError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "IpoGuruError";
  }
}

async function getPage(url: string, apiKey: string): Promise<ListResponse> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    next: { revalidate: CACHE_MS / 1000 },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    let problem: ProblemResponse = {};
    try {
      problem = await res.json();
    } catch {
      // non-JSON error body
    }
    const retryAfter = Number(res.headers.get("Retry-After"));
    const code = problem.code ?? "unknown";
    const reqId = problem.request_id ?? res.headers.get("X-Request-Id") ?? "n/a";
    throw new IpoGuruError(
      `IPO Guru API ${res.status} ${code}: ${problem.detail ?? res.statusText} (request_id ${reqId})`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined
    );
  }
  const json: ListResponse = await res.json();
  if (!Array.isArray(json.data)) throw new IpoGuruError("Invalid IPO Guru response: no data array");
  return json;
}

/** Fetch one board, following meta.next_url up to maxPages. */
async function fetchBoard(
  apiKey: string,
  spec: (typeof BOARDS)[number]
): Promise<CalendarIPO[]> {
  const rows: CalendarIPO[] = [];
  let url: string | null | undefined = listUrl(spec.path);
  for (let page = 0; url && page < spec.maxPages; page++) {
    let json: ListResponse;
    try {
      json = await getPage(url, apiKey);
    } catch (err) {
      if (page === 0) throw err;
      // Keep the rows already fetched rather than waste the calls spent.
      console.error(`[ipoguru] ${spec.board} page ${page + 1} failed, keeping earlier pages:`, err);
      break;
    }
    for (const raw of json.data ?? []) {
      const ipo = normalize(raw, spec.board);
      if (ipo) rows.push(ipo);
    }
    url = json.meta?.next_url;
  }
  return rows;
}

// Free plan: 300 calls a month, 5 a minute. One refresh costs 2-3 calls
// (mainboard page + up to 2 SME pages), so every 8 hours is at most
// 3 x 3 x 31 = 279 calls a month. Next's data cache shares responses across
// instances where the deployment supports it; the in-process cache also
// coalesces requests and backs off after failures.
const CACHE_MS = 8 * 60 * 60 * 1000;
const state = globalThis as typeof globalThis & {
  __ipoGuruCache?: {
    key: string;
    until: number;
    data?: CalendarIPO[];
    pending?: Promise<CalendarIPO[]>;
    error?: string;
  };
};

export function createIpoGuruProvider(apiKey: string): CalendarProvider {
  return {
    source: "live",
    credit: { name: "IPO Guru", url: "https://www.ipoguru.in" },
    async fetchCatalogue(): Promise<CalendarIPO[]> {
      const cached = state.__ipoGuruCache;
      if (cached?.key === apiKey && Date.now() < cached.until) {
        if (cached.pending) return cached.pending;
        if (cached.data) return cached.data;
        throw new Error(cached.error ?? "IPO Guru temporarily unavailable");
      }
      const entry: NonNullable<typeof state.__ipoGuruCache> = {
        key: apiKey,
        until: Date.now() + CACHE_MS,
      };
      const pending = (async () => {
        try {
          // Sequential, to stay inside 5 calls a minute.
          const rows: CalendarIPO[] = [];
          for (const spec of BOARDS) rows.push(...(await fetchBoard(apiKey, spec)));
          entry.data = rows;
          return rows;
        } catch (error) {
          entry.error = error instanceof Error ? error.message : "IPO Guru unavailable";
          // A per-minute 429 or a 503 says when to retry; otherwise back off
          // for the full cache period so failures do not burn the quota.
          if (error instanceof IpoGuruError && error.retryAfterMs !== undefined) {
            entry.until = Date.now() + error.retryAfterMs;
          }
          throw error;
        } finally {
          entry.pending = undefined;
        }
      })();
      entry.pending = pending;
      state.__ipoGuruCache = entry;
      return pending;
    },
  };
}
