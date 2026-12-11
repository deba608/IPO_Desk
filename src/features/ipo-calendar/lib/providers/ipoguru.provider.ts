// src/features/ipo-calendar/lib/providers/ipoguru.provider.ts
// Live provider backed by the IPO Guru developer API (free, JSON).
//   Docs: https://www.ipoguru.in/ipo-gmp-details-developer-api
//   Auth: X-API-KEY header. Get a free key by emailing the address in the docs
//         and set IPOGURU_API_KEY in the environment.
//
// All normalization is defensive: upstream field formats (e.g. "₹440 - ₹463",
// "2,100.00 Cr") vary, so every parser falls back safely rather than throwing.

import {
  CalendarIPO,
  IPOBoard,
  PriceBand,
  Subscription,
} from "@/types/calendar.types";
import { RegistrarName } from "@/types/ipo.types";
import { CalendarProvider } from "./types";


const BASE_URL = "https://www.ipoguru.in/api/v2";

interface RawGmp {
  price?: number | string;
  percentage?: number | string;
  updated_at?: string;
}
interface RawSubscription {
  qib?: number | string;
  nii?: number | string;
  retail?: number | string;
  total?: number | string;
  updated_at?: string;
}
interface RawIpo {
  name?: string;
  type?: string; // "mainboard" | "sme"
  status?: string;
  open_date?: string;
  close_date?: string;
  allotment_date?: string;
  listing_date?: string;
  listing_price?: number | string;
  price_band?: string;
  price_min?: number | null;
  price_max?: number | null;
  lot_size?: number | string;
  issue_size?: string | number;
  listing_on?: string;
  registrar?: string;
  subscription?: RawSubscription;
  gmp?: RawGmp;
}
interface RawResponse {
  success?: boolean;
  count?: number;
  data?: RawIpo[];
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

/** "₹440 - ₹463" / "440-463" / "118" → { min, max }. */
export function parsePriceBand(raw?: string): PriceBand {
  if (!raw) return { min: 0, max: 0 };
  const nums = raw.match(/\d+(?:\.\d+)?/g)?.map(Number).filter((n) => !Number.isNaN(n)) ?? [];
  if (nums.length === 0) return { min: 0, max: 0 };
  if (nums.length === 1) return { min: nums[0], max: nums[0] };
  return { min: Math.min(...nums), max: Math.max(...nums) };
}

const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

/**
 * Normalise a date string to ISO yyyy-mm-dd, else undefined. Only unambiguous
 * formats are accepted — a bare numeric "12-08-2026" is DD-MM-YYYY in Indian
 * sources but parses as MM-DD-YYYY under `new Date` on most hosts, so it is
 * handled explicitly and the generic Date fallback is limited to strings with
 * a month name.
 */
export function toISODate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  // Already ISO?
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // dd-Mon-yyyy ("12-Aug-2026") / dd Mon yyyy
  let m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s](\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
  }
  // dd-mm-yyyy / dd/mm/yyyy / dd.mm.yyyy (Indian day-first order)
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  // Last resort: only strings with a month name (unambiguous).
  if (!/[A-Za-z]{3,}/.test(s)) return undefined;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function parseBoard(type?: string): IPOBoard {
  return (type ?? "").toLowerCase().includes("sme") ? "sme" : "mainboard";
}

export function parseExchanges(listingOn?: string): ("NSE" | "BSE")[] {
  const up = (listingOn ?? "").toUpperCase();
  const out: ("NSE" | "BSE")[] = [];
  if (up.includes("NSE")) out.push("NSE");
  if (up.includes("BSE")) out.push("BSE");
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

export function parseRegistrar(raw?: string): RegistrarName {
  const hit = REGISTRAR_MAP.find((r) => r.match.test(raw ?? ""));
  return hit?.name ?? "kfintech";
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeSubscription(raw?: RawSubscription): Subscription | undefined {
  if (!raw) return undefined;
  const sub: Subscription = {
    qib: toOptionalNumber(raw.qib),
    nii: toOptionalNumber(raw.nii),
    retail: toOptionalNumber(raw.retail),
    total: toOptionalNumber(raw.total),
    updatedAt: raw.updated_at,
  };
  const hasData =
    sub.qib !== undefined ||
    sub.nii !== undefined ||
    sub.retail !== undefined ||
    sub.total !== undefined;
  return hasData ? sub : undefined;
}

export function normalize(raw: RawIpo): CalendarIPO | null {
  const name = raw.name?.trim();
  const openDate = toISODate(raw.open_date);
  const closeDate = toISODate(raw.close_date);
  if (!name || !openDate || !closeDate) return null; // unusable record

  const board = parseBoard(raw.type);

  return {
    // Year-suffixed so a same-name relist in another year can't collide with
    // (and overwrite) the earlier record.
    id: `${board}-${slugify(name)}-${openDate.slice(0, 4)}`,
    name,
    board,
    registrar: parseRegistrar(raw.registrar),
    leadManagers: [], // not provided by this API
    issueSizeCr: toNumber(raw.issue_size),
    priceBand: raw.price_min != null && raw.price_max != null
      ? { min: raw.price_min, max: raw.price_max }
      : parsePriceBand(raw.price_band),
    lotSize: toNumber(raw.lot_size),
    openDate,
    closeDate,
    allotmentDate: toISODate(raw.allotment_date),
    listingDate: toISODate(raw.listing_date),
    exchanges: parseExchanges(raw.listing_on),
    gmp: toOptionalNumber(raw.gmp?.price),
    gmpUpdatedAt: raw.gmp?.updated_at,
    gmpPercent: toOptionalNumber(raw.gmp?.percentage),
    subscription: normalizeSubscription(raw.subscription),
    listingPrice: toOptionalNumber(raw.listing_price),
  };
}

// Three hours keeps regular polling below the Free plan's 10 calls/day.
// Next's data cache shares successful responses where the deployment supports it;
// the in-process cache also coalesces requests and backs off after failures.
const CACHE_MS = 3 * 60 * 60 * 1000;
const state = globalThis as typeof globalThis & {
  __ipoGuruCache?: { key: string; at: number; data?: CalendarIPO[]; pending?: Promise<CalendarIPO[]>; error?: string };
};

export function createIpoGuruProvider(apiKey: string): CalendarProvider {
  return {
    source: "live",
    credit: { name: "IPO Guru", url: "https://www.ipoguru.in/" },
    async fetchCatalogue(): Promise<CalendarIPO[]> {
      const cached = state.__ipoGuruCache;
      if (cached?.key === apiKey && Date.now() - cached.at < CACHE_MS) {
        if (cached.pending) return cached.pending;
        if (cached.data) return cached.data;
        throw new Error(cached.error ?? "IPO Guru temporarily unavailable");
      }
      const entry: NonNullable<typeof state.__ipoGuruCache> = { key: apiKey, at: Date.now() };
      const pending = (async () => {
        try {
          const res = await fetch(`${BASE_URL}/ipos`, {
            headers: { "X-API-KEY": apiKey, Accept: "application/json" },
            next: { revalidate: CACHE_MS / 1000 },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) throw new Error(`IPO Guru API responded ${res.status}`);
          const json: RawResponse = await res.json();
          if (json.success !== true || !Array.isArray(json.data)) {
            throw new Error("Invalid IPO Guru response");
          }
          const rows = json.data.map(normalize).filter((ipo): ipo is CalendarIPO => ipo !== null);
          entry.data = rows;
          return rows;
        } catch (error) {
          entry.error = error instanceof Error ? error.message : "IPO Guru unavailable";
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
