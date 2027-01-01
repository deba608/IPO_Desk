// src/services/ipo.service.ts
// Unified IPO catalogue across all registrars. No IPO data is hardcoded —
// every adapter discovers its list dynamically (see registrar-sync.ts).

import { IPO, IPOListResponse } from "@/types/ipo.types";
import {
  getAllActiveIPOs,
  getLastSyncedAt,
} from "./registrar-sync";
import { REGISTRAR_REGISTRY } from "@/registrars/registry";

export async function getActiveIPOs(forceRefresh = false): Promise<IPOListResponse> {
  const ipos = await getAllActiveIPOs(forceRefresh);

  return {
    ipos,
    total: ipos.length,
    // Null when no registrar has synced yet: "now" would claim fresh data
    // that may be a stale snapshot or empty.
    lastUpdated: getLastSyncedAt(),
  };
}

// Negative cache: an id that isn't found even after a forced refresh is
// remembered briefly so the same garbage id can't re-trigger a scrape.
const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_MAX = 1000;

// Global floor between miss-driven forced refreshes. The negative cache alone
// is keyed per id, so a caller sending a new id on every request would force
// a full re-scrape of every registrar each time. This caps it at one per
// window no matter how many distinct ids miss.
export const MISS_REFRESH_COOLDOWN_MS = 60 * 1000;

const globalStore = globalThis as unknown as {
  __ipoNegativeCache?: Map<string, number>;
  __ipoLastMissRefreshAt?: number;
};
globalStore.__ipoNegativeCache = globalStore.__ipoNegativeCache ?? new Map();
const negativeCache = globalStore.__ipoNegativeCache;

/** True when a namespaced id names a registrar we have no adapter for. */
function hasUnknownRegistrarPrefix(id: string): boolean {
  const dash = id.lastIndexOf("-");
  if (dash <= 0) return false; // bare clientId — legacy form
  return !(id.slice(0, dash) in REGISTRAR_REGISTRY);
}

/**
 * Resolve an IPO by its namespaced id (`${registrar}-${clientId}`, preferred)
 * or bare registrar clientId (legacy clients; ambiguous if two registrars
 * reuse the same numeric id, in which case the first match wins).
 */
export async function findIPO(idOrClientId: string): Promise<IPO | undefined> {
  const lookup = (ipos: IPO[]) =>
    ipos.find((ipo) => ipo.id === idOrClientId) ??
    ipos.find((ipo) => ipo.clientId === idOrClientId);

  const found = lookup(await getAllActiveIPOs());
  if (found) {
    negativeCache.delete(idOrClientId);
    return found;
  }

  // An id for a registrar we don't support can never appear after a refresh.
  if (hasUnknownRegistrarPrefix(idOrClientId)) return undefined;

  const missedAt = negativeCache.get(idOrClientId);
  if (missedAt && Date.now() - missedAt < NEGATIVE_TTL_MS) {
    return undefined;
  }

  // IPO may have been added since the last sync — refresh once and retry,
  // but at most once per cooldown window across all ids.
  const now = Date.now();
  const lastRefresh = globalStore.__ipoLastMissRefreshAt ?? 0;
  if (now - lastRefresh < MISS_REFRESH_COOLDOWN_MS) {
    return undefined;
  }
  globalStore.__ipoLastMissRefreshAt = now;

  // Keep the map bounded; it only ever holds misses, so a full reset is fine.
  if (negativeCache.size >= NEGATIVE_CACHE_MAX) negativeCache.clear();
  const refreshed = lookup(await getAllActiveIPOs(true));
  if (!refreshed) negativeCache.set(idOrClientId, Date.now());
  return refreshed;
}
