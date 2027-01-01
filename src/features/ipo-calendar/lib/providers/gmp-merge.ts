// src/features/ipo-calendar/lib/providers/gmp-merge.ts
// IPO Guru API v3 carries no GMP. When IPO Guru serves the catalogue, the
// GMP fields (and InvestorGain's join keys for GMP history) are copied over
// from the InvestorGain catalogue, matched by id first, then by a loose name.

import { CalendarIPO } from "@/types/calendar.types";

const NAME_NOISE = /\b(limited|ltd|pvt|private|india|ipo|sme|nse|bse|the)\b/g;

/** Loose match key: board + name without punctuation or company suffixes. */
export function nameKey(ipo: Pick<CalendarIPO, "name" | "board">): string {
  const core = ipo.name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(NAME_NOISE, " ")
    .replace(/\s+/g, "");
  return `${ipo.board}:${core}`;
}

/** Copy GMP data from `gmpRows` onto matching `primary` rows. */
export function mergeGmp(primary: CalendarIPO[], gmpRows: CalendarIPO[]): CalendarIPO[] {
  const byId = new Map(gmpRows.map((r) => [r.id, r]));
  const byName = new Map<string, CalendarIPO>();
  const ambiguous = new Set<string>();
  for (const r of gmpRows) {
    const k = nameKey(r);
    if (byName.has(k)) ambiguous.add(k);
    else byName.set(k, r);
  }

  return primary.map((ipo) => {
    const k = nameKey(ipo);
    // Ambiguous names are skipped rather than risk a wrong GMP.
    const src = byId.get(ipo.id) ?? (ambiguous.has(k) ? undefined : byName.get(k));
    if (!src) return ipo;
    return {
      ...ipo,
      gmp: src.gmp,
      gmpMin: src.gmpMin,
      gmpMax: src.gmpMax,
      gmpUpdatedAt: src.gmpUpdatedAt,
      gmpPercent: src.gmpPercent,
      rating: ipo.rating ?? src.rating,
      igId: ipo.igId ?? src.igId,
      sourceUrl: ipo.sourceUrl ?? src.sourceUrl,
    };
  });
}
