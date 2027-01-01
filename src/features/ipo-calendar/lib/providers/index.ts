import { unstable_cache } from "next/cache";
import { CalendarIPO, DataSource, ProviderCredit } from "@/types/calendar.types";
import { CalendarProvider } from "./types";
import { seedProvider } from "./seed.provider";
import { createIpoGuruProvider } from "./ipoguru.provider";
import { createNseProvider } from "./nse.provider";
import { createInvestorGainProvider } from "./investorgain.provider";
import { mergeGmp } from "./gmp-merge";
import { checkDbAvailability, getPrisma } from "@/services/db.service";
import { istDate } from "@/lib/ist-date";

type Board = "mainboard" | "sme";
type Registrar =
  | "kfintech"
  | "linkintime"
  | "bigshare"
  | "mufg"
  | "integratedregistry"
  | "skyline"
  | "purva"
  | "maashitla";

export interface CatalogueResult {
  ipos: CalendarIPO[];
  source: DataSource;
  credit?: ProviderCredit;
}

const TTL_MS = 60 * 1000;

// Shared across serverless instances, so one scrape (and one round of DB
// upserts) serves all of them instead of one per instance per minute.
const SHARED_TTL_S = 120;
// The shared cache serves an expired copy while it refreshes, however old it
// is. Past this age, scrape now rather than show old GMP after a quiet spell.
const SHARED_MAX_AGE_MS = 4 * 60 * 1000;

// globalThis so the cache survives module duplication across route bundles
// and warm serverless instances (a module-local `let` re-scrapes on every
// cold start and per-bundle).
const globalStore = globalThis as unknown as {
  __calendarCatalogueCache?: { at: number; result: CatalogueResult } | null;
};
if (globalStore.__calendarCatalogueCache === undefined) {
  globalStore.__calendarCatalogueCache = null;
}

function getCache(): { at: number; result: CatalogueResult } | null {
  return globalStore.__calendarCatalogueCache ?? null;
}

function setCache(result: CatalogueResult): void {
  globalStore.__calendarCatalogueCache = { at: Date.now(), result };
}

function liveProviders(): CalendarProvider[] {
  const key = process.env.IPOGURU_API_KEY?.trim();
  const investorGain = createInvestorGainProvider();
  const chain: CalendarProvider[] = [];
  if (key) chain.push(withInvestorGainGmp(createIpoGuruProvider(key), investorGain));
  chain.push(investorGain);
  chain.push(createNseProvider());
  return chain;
}

/**
 * IPO Guru API v3 has no GMP, so its rows take GMP from InvestorGain.
 * Best-effort: if InvestorGain fails, IPO Guru rows are served without GMP.
 */
function withInvestorGainGmp(primary: CalendarProvider, gmpSource: CalendarProvider): CalendarProvider {
  return {
    source: primary.source,
    credit: primary.credit,
    async fetchCatalogue() {
      const [rows, gmp] = await Promise.allSettled([primary.fetchCatalogue(), gmpSource.fetchCatalogue()]);
      if (rows.status === "rejected") throw rows.reason;
      if (gmp.status === "rejected") {
        console.error("[calendar] InvestorGain GMP unavailable, serving IPO Guru rows without GMP:", gmp.reason);
        return rows.value;
      }
      return mergeGmp(rows.value, gmp.value);
    },
  };
}

function mapBoard(b: string): Board {
  return b === "sme" ? "sme" : "mainboard";
}

function mapRegistrar(r: string): Registrar {
  if (
    r === "kfintech" ||
    r === "mufg" ||
    r === "bigshare" ||
    r === "linkintime" ||
    r === "integratedregistry" ||
    r === "skyline" ||
    r === "purva" ||
    r === "maashitla"
  )
    return r;
  return "kfintech";
}

// GMP always comes from InvestorGain: IPO Guru API v3 has no GMP.
const GMP_SOURCE = "investorgain";

/** `yyyy-mm-dd` → UTC-midnight Date; null when missing or unparseable. */
function parseDay(day: string | undefined): Date | null {
  if (!day) return null;
  const date = new Date(day + "T00:00:00Z");
  return Number.isNaN(date.getTime()) ? null : date;
}

type PersistClient = Awaited<ReturnType<typeof getPrisma>>;

type DbStatus = "pending" | "open" | "closed" | "listed";

/**
 * DB status from the IPO's dates on the IST day `today` (yyyy-mm-dd), same
 * rules as the calendar's lifecycle. Rows used to be created "open" and
 * never updated.
 */
export function statusForDay(ipo: Pick<CalendarIPO, "openDate" | "closeDate" | "listingDate">, today: string): DbStatus {
  if (ipo.listingDate && today >= ipo.listingDate) return "listed";
  if (today < ipo.openDate) return "pending";
  if (today > ipo.closeDate) return "closed";
  return "open";
}

async function persistOne(
  prisma: PersistClient,
  ipo: CalendarIPO,
  today: string
): Promise<void> {
  const openDate = parseDay(ipo.openDate);
  const closeDate = parseDay(ipo.closeDate);
  // Both are required columns — a row without them can't be stored.
  if (!openDate || !closeDate) {
    throw new Error(`invalid open/close date (${ipo.openDate} / ${ipo.closeDate})`);
  }
  const fields = {
    name: ipo.name,
    symbol: ipo.symbol,
    board: mapBoard(ipo.board),
    registrar: mapRegistrar(ipo.registrar),
    issueSizeCr: ipo.issueSizeCr,
    priceBandMin: ipo.priceBand.min,
    priceBandMax: ipo.priceBand.max,
    lotSize: ipo.lotSize,
    minInvestment: ipo.lotSize * ipo.priceBand.max,
    openDate,
    closeDate,
    allotmentDate: parseDay(ipo.allotmentDate),
    listingDate: parseDay(ipo.listingDate),
    exchanges: ipo.exchanges,
    leadManagers: ipo.leadManagers,
    status: statusForDay(ipo, today),
  };
  const dbIpo = await prisma.ipo.upsert({
    where: { slug: ipo.id },
    update: fields,
    create: { slug: ipo.id, ...fields },
  });

  // One snapshot row per IPO per IST calendar day: create the day's row
  // when missing, otherwise UPDATE it when the value moved — so intraday
  // GMP moves are recorded without exploding the table into dozens of
  // same-hour points.
  if (ipo.gmp === undefined) return;
  const source = GMP_SOURCE;
  const latest = await prisma.gmpSnapshot.findFirst({
    where: { ipoId: dbIpo.id },
    orderBy: { date: "desc" },
  });
  // Compare IST day to IST day. Slicing the stored UTC timestamp disagreed
  // with the IST "today" between 00:00 and 05:30 IST, so every scrape in
  // that window inserted a fresh row.
  const sameDay = latest !== null && istDate(latest.date) === today;
  if (!sameDay) {
    await prisma.gmpSnapshot.create({
      data: { ipoId: dbIpo.id, gmp: ipo.gmp, source },
    });
  } else if (latest.gmp !== ipo.gmp) {
    await prisma.gmpSnapshot.update({
      where: { id: latest.id },
      data: { gmp: ipo.gmp, source },
    });
  }
}

export async function persistToDb(ipos: CalendarIPO[], source: DataSource): Promise<void> {
  if (!checkDbAvailability() || source === "sample") return;
  let prisma: PersistClient;
  try {
    prisma = await getPrisma();
  } catch (err) {
    console.error("[calendar] DB persist failed (non-fatal):", err);
    return;
  }
  const today = istDate();
  let failed = 0;
  for (const ipo of ipos) {
    // Per-IPO isolation: one bad row (e.g. a missing date) must not skip
    // every IPO after it.
    try {
      await persistOne(prisma, ipo, today);
    } catch (err) {
      failed++;
      console.error(`[calendar] DB persist failed for ${ipo.id} (non-fatal):`, err);
    }
  }
  if (failed > 0) {
    console.error(`[calendar] DB persist: ${failed}/${ipos.length} IPOs failed`);
  }
}

/** Scrape the live providers in order. Undefined when all of them fail. */
async function scrapeCatalogue(): Promise<CatalogueResult | undefined> {
  for (const provider of liveProviders()) {
    try {
      const ipos = await provider.fetchCatalogue();
      if (ipos.length === 0 && provider.credit?.name !== "IPO Guru") continue;
      const result: CatalogueResult = {
        ipos,
        source: provider.source,
        credit: provider.credit,
      };
      // Awaited: on serverless the function can freeze right after the
      // response, silently dropping fire-and-forget GMP snapshot writes.
      await persistToDb(ipos, provider.source);
      return result;
    } catch (err) {
      console.error("[calendar] live provider failed, trying next source:", err);
    }
  }

  return undefined;
}

const readSharedCatalogue = unstable_cache(
  async () => {
    const result = await scrapeCatalogue();
    // Throwing keeps a failed scrape out of the shared cache.
    if (!result) throw new Error("All live IPO providers failed");
    return { at: Date.now(), result };
  },
  ["ipo-catalogue"],
  { revalidate: SHARED_TTL_S }
);

export async function loadCatalogue(forceRefresh = false): Promise<CatalogueResult> {
  const cached = getCache();
  if (!forceRefresh && cached && Date.now() - cached.at < TTL_MS) {
    return cached.result;
  }

  let expired: CatalogueResult | undefined;
  let result: CatalogueResult | undefined;
  if (forceRefresh) {
    result = await scrapeCatalogue();
  } else {
    try {
      const shared = await readSharedCatalogue();
      if (Date.now() - shared.at < SHARED_MAX_AGE_MS) {
        setCache(shared.result);
        return shared.result;
      }
      expired = shared.result;
      result = await scrapeCatalogue();
    } catch (err) {
      console.error("[calendar] shared catalogue unavailable:", err);
    }
  }
  if (result) {
    setCache(result);
    return result;
  }

  const stale = getCache()?.result ?? expired;
  if (stale) return stale;
  return { ipos: await seedProvider.fetchCatalogue(), source: "sample" };
}
