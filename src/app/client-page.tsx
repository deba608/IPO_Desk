"use client";

import { currentYear } from "@/lib/siteConfig";
import { useState, useCallback, useRef } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  ScanSearch,
  Target,
  SearchCode,
  Calendar,
} from "lucide-react";
import { IPOSelector } from "@/features/ipo-checker/components/IPOSelector";
import { CheckerTabs } from "@/features/ipo-checker/components/CheckerTabs";
import { ResultsDashboard } from "@/features/ipo-checker/components/ResultsDashboard";
import { ScanResultsDashboard } from "@/features/ipo-checker/components/ScanResultsDashboard";
import { RecentIPOsFeed } from "@/features/ipo-checker/components/RecentIPOsFeed";
import { AllotmentResult, CheckResponse, ScanResponse } from "@/types/allotment.types";
import { IPO } from "@/types/ipo.types";
import { Header } from "@/components/common/Header";
import { useCheckHistory } from "@/hooks/useCheckHistory";

/* ------------------------------------------------------------------ */
/*  Bulk batching                                                         */
/* ------------------------------------------------------------------ */

// One giant /api/check call for hundreds of PANs would exceed serverless
// time budgets, so large single-IPO checks are split into small requests.
// Run ONE batch at a time (concurrency=1) for Bigshare: multiple parallel
// invocations from the same Vercel IP multiply POST pressure and trigger
// Bigshare's per-IP rate limit even when server-side processing is sequential.
const BULK_BATCH_SIZE = 10;
const BULK_BATCH_CONCURRENCY = 1;

function summarizeResults(results: AllotmentResult[]): CheckResponse["summary"] {
  return {
    total: results.length,
    allotted: results.filter((r) => r.status === "allotted").length,
    notAllotted: results.filter((r) => r.status === "not_allotted").length,
    notFound: results.filter((r) => r.status === "not_found").length,
    errors: results.filter((r) => r.status === "error").length,
  };
}

/**
 * Parse a JSON API response. A platform error page (e.g. an HTML 504 from
 * the host) is not JSON: turn it into a readable error instead of a raw
 * "Unexpected token <" parse failure.
 */
async function readJson<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    if (response.status === 504 || response.status === 502) {
      throw new Error("The server took too long. Try again with fewer PANs.");
    }
    throw new Error(`Unexpected server response (HTTP ${response.status}). Please try again.`);
  }
}

/** Seconds from a registrar hint like "Please wait ~42s"; undefined if absent. */
function waitHintSeconds(results: AllotmentResult[]): number | undefined {
  for (const r of results) {
    const m = r.error?.match(/wait ~(\d+)s/i);
    if (m) return Number(m[1]);
  }
  return undefined;
}

async function fetchCheckInBatches(
  pans: string[],
  ipoClientId: string,
  onBatchDone: (done: number, total: number) => void,
  onPartial?: (partial: CheckResponse) => void
): Promise<CheckResponse> {
  const batches: string[][] = [];
  for (let i = 0; i < pans.length; i += BULK_BATCH_SIZE) {
    batches.push(pans.slice(i, i + BULK_BATCH_SIZE));
  }
  const merged: AllotmentResult[] = [];
  let ipoName = "";
  let resolvedClientId = ipoClientId;
  let completed = 0;

  const runBatch = async (batch: string[]): Promise<void> => {
    // Retry once, but only when waiting can help:
    // - 504 / network blips: a quick retry usually succeeds.
    // - Registrar rate limit (e.g. Bigshare's 60s cooldown): wait out the
    //   cooldown the server reports, then retry.
    // Our own API's 429 is a per-minute window — a quick retry would just
    // be refused again, so it fails the batch with a clear message instead.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const isRateLimitResults = (rs: AllotmentResult[]) =>
      rs.length > 0 && rs.every((r) => r.status === "error" && /rate limit/i.test(r.error ?? ""));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch("/api/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pans: batch, ipoClientId }),
        });
        if (!response.ok) {
          const errBody = await readJson<{ error?: string }>(response).catch(() => null);
          if (response.status === 429) {
            throw new Error("Too many requests. Wait a minute, then retry the failed PANs.");
          }
          const msg = errBody?.error ?? "Check failed";
          if (attempt === 0 && (response.status === 504 || /timed out/i.test(msg))) {
            toast.message("Server busy — retrying batch…", { id: "batch-retry" });
            await sleep(1500);
            continue;
          }
          throw new Error(msg);
        }
        const data = await readJson<CheckResponse>(response);
        if (attempt === 0 && isRateLimitResults(data.results)) {
          // Wait out the registrar's cooldown (capped), then retry once.
          const waitSec = Math.min(waitHintSeconds(data.results) ?? 30, 65);
          toast.message(`Registrar rate limit — retrying in ${waitSec}s…`, {
            id: "batch-retry",
            duration: waitSec * 1000,
          });
          await sleep(waitSec * 1000 + 500);
          continue;
        }
        merged.push(...data.results);
        if (!ipoName) ipoName = data.ipoName;
        if (data.ipoClientId) resolvedClientId = data.ipoClientId;
        break;
      } catch (error: unknown) {
        if (attempt === 0) {
          const msg0 = error instanceof Error ? error.message : "Check failed";
          if (/timed out|took too long|failed to fetch|network/i.test(msg0)) {
            await sleep(1500);
            continue;
          }
        }
        // A failed batch must not discard the rest — record per-PAN errors
        // and keep going so the user gets partial results plus a retry list.
        const msg = error instanceof Error ? error.message : "Check failed";
        merged.push(
          ...batch.map(
            (pan): AllotmentResult => ({ pan, status: "error", error: msg })
          )
        );
        break;
      }
    }
    completed += 1;
    onBatchDone(
      Math.min(completed * BULK_BATCH_SIZE, pans.length),
      pans.length
    );
    // Progressive rendering: show what we have so far after every batch.
    onPartial?.({
      results: [...merged],
      summary: summarizeResults(merged),
      ipoName,
      ipoClientId: resolvedClientId,
      checkedAt: new Date().toISOString(),
    });
  };

  // Limited-parallelism fan-out over batch indexes (order-independent merge).
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(BULK_BATCH_CONCURRENCY, batches.length) },
    async () => {
      while (cursor < batches.length) {
        const index = cursor++;
        await runBatch(batches[index]);
      }
    }
  );
  await Promise.all(workers);

  return {
    results: merged,
    summary: summarizeResults(merged),
    ipoName,
    ipoClientId: resolvedClientId,
    checkedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/*  Home Page                                                           */
/* ------------------------------------------------------------------ */

export default function Home() {
  const [selectedIPO, setSelectedIPO] = useState<IPO | null>(null);
  const [scanMode, setScanMode] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [results, setResults] = useState<CheckResponse | null>(null);
  const [scanResults, setScanResults] = useState<ScanResponse | null>(null);
  const [progress, setProgress] = useState(0);
  const resultsRef = useRef<HTMLDivElement>(null);
  const checkerRef = useRef<HTMLDivElement>(null);
  const { add: addHistory } = useCheckHistory();

  const handleCheck = useCallback(
    async (pans: string[]) => {
      if (!scanMode && !selectedIPO) {
        toast.error("Please select an IPO first");
        return;
      }

      if (pans.length === 0) {
        toast.error("Please enter at least one PAN");
        return;
      }

      if (scanMode && pans.length > 50) {
        toast.error("Scan mode supports up to 50 PANs at a time.");
        return;
      }

      setIsLoading(true);
      setProgress(10);

      // Simulate progress (scans across many IPOs are slower — ramp gently).
      // Hoisted so the finally block can always clear it — a leaked interval
      // here re-rendered the page every 300ms forever.
      let progressInterval: ReturnType<typeof setInterval> | undefined;
      try {
        progressInterval = setInterval(() => {
          setProgress((p) => Math.min(p + (scanMode ? 2 : 5), 85));
        }, 300);

        let data: CheckResponse | ScanResponse;
        if (!scanMode && pans.length > BULK_BATCH_SIZE) {
          // Large bulk upload: parallel small requests with a real progress
          // bar. Stop the simulated interval first so the two don't fight.
          // Partial merges render live — first rows appear in seconds.
          if (progressInterval !== undefined) clearInterval(progressInterval);
          setScanResults(null);
          data = await fetchCheckInBatches(
            pans,
            selectedIPO!.id,
            (done, total) => setProgress(10 + Math.round((done / total) * 80)),
            (partial) => setResults(partial)
          );
          setProgress(100);
        } else {
          const response = await fetch(scanMode ? "/api/scan" : "/api/check", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              scanMode
                ? { pans }
                : {
                    pans,
                    // Namespaced id so the backend resolves the right registrar even
                    // when two registrars reuse the same numeric clientId
                    ipoClientId: selectedIPO!.id,
                  }
            ),
          });

          clearInterval(progressInterval);
          setProgress(100);

          if (!response.ok) {
            const err = await readJson<{ error?: string }>(response);
            throw new Error(err.error ?? "Check failed");
          }

          data = await readJson<CheckResponse | ScanResponse>(response);
        }

        if (scanMode) {
          const scan = data as ScanResponse;
          setScanResults(scan);
          setResults(null);

          addHistory({
            type: "scan",
            label: `${scan.scanned} IPOs`,
            pansChecked: scan.pansChecked,
            allotted: scan.iposWithAllotment,
            total: scan.scanned,
            appliedTo: scan.ipos.length,
          });

          if (scan.iposWithAllotment > 0) {
            toast.success(
              `Allotment found in ${scan.iposWithAllotment} IPO${
                scan.iposWithAllotment === 1 ? "" : "s"
              }! Scanned ${scan.scanned} active IPOs.`,
              { duration: 5000 }
            );
          } else if (scan.ipos.length > 0) {
            toast.info(
              `Applied to ${scan.ipos.length} IPO${
                scan.ipos.length === 1 ? "" : "s"
              }, no allotments yet.`,
              { duration: 4000 }
            );
          } else {
            toast.info(
              `Scan complete: no applications found across ${scan.scanned} IPOs.`,
              { duration: 4000 }
            );
          }
        } else {
          const check = data as CheckResponse;
          setScanResults(null);
          setResults(check);

          addHistory({
            type: "check",
            label: check.ipoName,
            registrar: selectedIPO?.registrar,
            pansChecked: check.summary.total,
            allotted: check.summary.allotted,
            total: check.summary.total,
          });

          if (check.summary.allotted > 0) {
            toast.success(
              `Allotment confirmed: ${check.summary.allotted} of ${check.summary.total} PANs were allotted.`,
              { duration: 5000 }
            );
          } else if (check.summary.notAllotted > 0) {
            toast.info(
              `Check complete: ${check.summary.notAllotted} of ${check.summary.total} PANs were not allotted.`,
              { duration: 4000 }
            );
          } else if (check.summary.notFound > 0) {
            toast.info(
              `Check complete: ${check.summary.notFound === 1 ? "This PAN was not applied" : `${check.summary.notFound} PANs were not applied`} for ${check.ipoName}.`,
              { duration: 4000 }
            );
          } else {
            toast.info(
              `Check complete: ${check.summary.total} PANs checked.`,
              { duration: 4000 }
            );
          }
        }

        setTimeout(() => {
          resultsRef.current?.scrollIntoView({ behavior: "smooth" });
        }, 100);
      } catch (error: unknown) {
        const msg =
          error instanceof Error ? error.message : "Something went wrong";
        toast.error(msg);
      } finally {
        if (progressInterval !== undefined) clearInterval(progressInterval);
        setIsLoading(false);
        setTimeout(() => setProgress(0), 1000);
      }
    },
    [selectedIPO, scanMode, addHistory]
  );

  const scrollToChecker = useCallback(() => {
    checkerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />

      <main className="flex-1">
        {/* Hero Section */}
        <section className="relative overflow-hidden px-4 pt-16 pb-14 sm:pt-20 sm:pb-16">
          {/* Glow blobs */}
          <div className="pointer-events-none absolute left-1/4 top-0 h-[400px] w-[400px] -translate-x-1/2 rounded-full bg-primary/10 blur-[120px] animate-blob" />
          <div className="pointer-events-none absolute right-1/4 top-8 h-[300px] w-[300px] rounded-full bg-blue-500/8 blur-[100px] animate-blob-2" />
          {/* Fade edges */}
          <div className="absolute inset-0 bg-gradient-to-b from-background/50 via-transparent to-background" />
          <div className="absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-background to-transparent" />

          <div className="relative container mx-auto max-w-5xl text-center">


            {/* Single server-rendered <h1> lives in page.tsx (sr-only).
                This hero heading is an <h2> styled identically to avoid
                duplicate-H1 dilution after hydration. */}
            <h2 className="animate-fade-up delay-100 text-3xl font-bold tracking-tight sm:text-5xl lg:text-6xl">
              Check IPO Allotment
              <span className="block gradient-text mt-2 sm:mt-3">in Seconds</span>
            </h2>

            <p className="animate-fade-up delay-200 mx-auto mt-4 max-w-2xl text-sm text-muted-foreground sm:text-base">
              Enter your PAN and instantly check allotment status across every Indian registrar.
              No sign-ups, no fees.
            </p>

            {/* CTA */}
            <div className="animate-fade-up delay-300 mt-8 flex flex-col items-center gap-3 sm:flex-row sm:justify-center">
              <button
                type="button"
                onClick={scrollToChecker}
                className="inline-flex h-11 items-center gap-2 rounded-xl bg-primary px-6 text-sm font-semibold text-primary-foreground shadow-lg shadow-primary/25 transition-all hover:bg-primary/90 hover:shadow-primary/30 active:scale-[0.97]"
              >
                <SearchCode className="h-4 w-4" />
                Check Your Allotment
              </button>
              <Link
                href="/calendar"
                className="inline-flex h-11 items-center gap-2 rounded-xl border border-border bg-card px-6 text-sm font-medium text-muted-foreground transition-all hover:bg-muted hover:text-foreground active:scale-[0.97]"
              >
                <Calendar className="h-4 w-4" />
                Browse IPO Calendar
              </Link>
            </div>
          </div>
        </section>

        {/* Recent IPOs Feed */}
        <section className="container mx-auto max-w-4xl px-4 py-5">
          <RecentIPOsFeed
            onSelect={(ipo) => {
              setSelectedIPO(ipo);
              setScanMode(false);
              setTimeout(() => {
                checkerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
              }, 100);
            }}
          />
        </section>

        {/* Main Checker Card */}
        <section
          ref={checkerRef}
          className="container mx-auto max-w-4xl px-4 pb-8"
        >
          <div className="rounded-2xl border border-border bg-card shadow-2xl shadow-primary/5">
            {/* Card Header */}
            <div className="flex flex-col gap-3 border-b border-border px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-xl font-semibold">Check Allotment Status</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Select an IPO, enter PAN number(s), and check your allotment status
                </p>
              </div>

              {/* Mode toggle: single IPO vs scan all — one control, swiping highlight */}
              <div className="relative grid w-full grid-cols-2 rounded-xl border border-border bg-muted/30 p-0.5 sm:w-auto shrink-0">
                {/* Swiping highlight */}
                <span
                  aria-hidden
                  className={`absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-lg border border-primary/60 bg-primary/10 shadow-md shadow-primary/10 transition-transform duration-500 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)] ${
                    scanMode ? "translate-x-full" : "translate-x-0"
                  }`}
                />
                {[
                  { active: !scanMode, onClick: () => setScanMode(false), Icon: Target, label: "Single IPO" },
                  { active: scanMode, onClick: () => setScanMode(true), Icon: ScanSearch, label: "Scan All IPOs" },
                ].map(({ active, onClick, Icon, label }) => (
                  <button
                    key={label}
                    type="button"
                    onClick={onClick}
                    className={`relative z-10 flex items-center justify-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-medium transition-colors duration-300 sm:px-5 ${
                      active ? "text-primary" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 transition-transform duration-300 ${
                        active ? "scale-110" : "scale-100"
                      }`}
                    />
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* IPO Selector — hidden in scan mode */}
            {!scanMode && (
              <div className="px-6 py-4 border-b border-border">
                <IPOSelector value={selectedIPO} onChange={setSelectedIPO} />
              </div>
            )}

            {/* Input Tabs */}
            <div className="px-6 py-4">
              <CheckerTabs
                onCheck={handleCheck}
                isLoading={isLoading}
                progress={progress}
                selectedIPO={selectedIPO}
                scanMode={scanMode}
              />
            </div>
          </div>
        </section>

        {/* Results Section */}
        {(results || scanResults) && (
          <section
            ref={resultsRef}
            className="container mx-auto max-w-6xl px-4 pb-4"
          >
            {scanResults ? (
              <ScanResultsDashboard results={scanResults} onCheckAgain={scrollToChecker} />
            ) : (
              results && <ResultsDashboard results={results} onCheckAgain={scrollToChecker} />
            )}
          </section>
        )}
      </main>

      <footer className="border-t border-border py-3">
        <div className="container mx-auto flex flex-col items-center px-4 sm:flex-row">
          <div className="hidden flex-1 sm:block" />
          <p className="text-xs text-muted-foreground sm:text-sm">
            Crafted with ❤️ by Dev
          </p>
          <div className="flex-1 text-center sm:text-right">
            <p className="text-xs text-muted-foreground sm:text-sm">
              © {currentYear} IPO Desk. All rights reserved.
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
