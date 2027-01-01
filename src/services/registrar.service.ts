// src/services/registrar.service.ts
// Registrar-agnostic allotment check pipeline. The caller never knows which
// registrar serves an IPO: the IPO is resolved from the catalogue, the
// matching adapter is selected from the registry, and every adapter returns
// the same AllotmentResult shape.

import { getAdapter } from "@/registrars/registry";
import {
  AllotmentResult,
  CheckRequest,
  CheckResponse,
  ScanIPOResult,
  ScanRequest,
  ScanResponse,
} from "@/types/allotment.types";
import { findIPO, getActiveIPOs } from "./ipo.service";

/** The requested IPO id is not in the catalogue (maps to HTTP 404). */
export class IPONotFoundError extends Error {
  constructor(id: string) {
    super(`IPO not found for id: ${id}`);
    this.name = "IPONotFoundError";
  }
}

/** Runs `task` over `items` with at most `limit` in flight at once. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function summarize(results: AllotmentResult[]) {
  return {
    total: results.length,
    allotted: results.filter((r) => r.status === "allotted").length,
    notAllotted: results.filter((r) => r.status === "not_allotted").length,
    notFound: results.filter((r) => r.status === "not_found").length,
    errors: results.filter((r) => r.status === "error").length,
  };
}

/** Bigshare sequential bulk must fit the 50s /api/check budget: 10 PANs max per request. */
export const BIGSHARE_MAX_BATCH = 10;

export async function checkAllotment(request: CheckRequest): Promise<CheckResponse> {
  const { pans, ipoClientId } = request;

  const ipo = await findIPO(ipoClientId);
  if (!ipo) {
    throw new IPONotFoundError(ipoClientId);
  }

  if (ipo.registrar === "bigshare" && pans.length > BIGSHARE_MAX_BATCH) {
    throw new Error(
      `BIGSHARE_BATCH_TOO_LARGE: Bigshare allows ${BIGSHARE_MAX_BATCH} PANs per request — split into smaller batches.`
    );
  }

  const adapter = getAdapter(ipo.registrar);
  // Adapters always receive the registrar-native clientId, even when the
  // caller sent the namespaced id.
  const results: AllotmentResult[] = await adapter.checkBulkAllotment(pans, ipo.clientId);

  return {
    results,
    summary: summarize(results),
    ipoName: ipo.name,
    ipoClientId: ipo.clientId,
    checkedAt: new Date().toISOString(),
  };
}

/** Concurrent registrar fan-out: limits IPOs checked in parallel. */
const SCAN_CONCURRENCY = 5;

/**
 * Checks the same PAN set against every active IPO (optionally one registrar).
 * Returns only the IPOs a PAN actually applied to — i.e. at least one result is
 * "allotted" or "not_allotted"; pure "not_found" IPOs are dropped as noise.
 * Per-IPO failures are isolated: an adapter error marks that IPO's PANs as
 * "error" rather than aborting the whole scan.
 */
/** Marker for an IPO check that ran out of scan time. */
const SCAN_TIMED_OUT = Symbol("scan-timed-out");

/** Resolve `promise`, or SCAN_TIMED_OUT once `deadlineAt` passes. */
async function beforeDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number | undefined
): Promise<T | typeof SCAN_TIMED_OUT> {
  if (deadlineAt === undefined) return promise;
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof SCAN_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(SCAN_TIMED_OUT), Math.max(0, deadlineAt - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function scanAllotment(request: ScanRequest): Promise<ScanResponse> {
  const { pans, registrar, deadlineAt } = request;
  let incomplete = 0;

  const { ipos: active } = await getActiveIPOs();
  const targets = registrar
    ? active.filter((ipo) => ipo.registrar === registrar)
    : active;

  const perIPO = await mapWithConcurrency(
    targets,
    SCAN_CONCURRENCY,
    async (ipo): Promise<ScanIPOResult> => {
      const adapter = getAdapter(ipo.registrar);
      let results: AllotmentResult[];
      const timedOut = (): AllotmentResult[] => {
        incomplete++;
        return pans.map((pan) => ({
          pan,
          status: "error" as const,
          error: "Scan ran out of time before this IPO finished",
        }));
      };
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        // Out of time before this IPO started — don't start new upstream work.
        results = timedOut();
      } else {
        try {
          const outcome = await beforeDeadline(
            adapter.checkBulkAllotment(pans, ipo.clientId),
            deadlineAt
          );
          results = outcome === SCAN_TIMED_OUT ? timedOut() : outcome;
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : "Check failed";
          results = pans.map((pan) => ({ pan, status: "error" as const, error: msg }));
        }
      }
      return {
        ipoId: ipo.id,
        ipoName: ipo.name,
        registrar: ipo.registrar,
        results,
        summary: summarize(results),
      };
    }
  );

  // Keep only IPOs the PAN(s) applied to; rank most allotments first.
  const hits = perIPO
    .filter((r) => r.summary.allotted > 0 || r.summary.notAllotted > 0)
    .sort((a, b) => b.summary.allotted - a.summary.allotted);

  return {
    ipos: hits,
    scanned: targets.length,
    pansChecked: pans.length,
    iposWithAllotment: hits.filter((r) => r.summary.allotted > 0).length,
    totalAllotted: hits.reduce((sum, r) => sum + r.summary.allotted, 0),
    errors: perIPO.reduce((sum, r) => sum + r.summary.errors, 0),
    incomplete,
    checkedAt: new Date().toISOString(),
  };
}
