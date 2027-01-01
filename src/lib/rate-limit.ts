// src/lib/rate-limit.ts
// Fixed-window rate limiter shared across every app instance via Postgres
// (table "RateLimitBucket"). On serverless each instance has its own memory,
// so the old in-memory Map let a client multiply every limit by the number
// of warm instances. The in-memory limiter remains as the fallback when no
// database is configured or the database is failing.
//
// Callers MUST namespace keys per route (e.g. `otp-request:<ip>`) so
// unrelated endpoints never share a bucket, and MUST await the result.

import { checkDbAvailability, getPrisma } from "@/services/db.service";

// ── In-memory fallback ───────────────────────────────────────────────────

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

// Expired keys are deleted lazily on access, plus a periodic sweep so IPs
// that stop sending requests don't leak memory forever.
const SWEEP_INTERVAL_MS = 60 * 1000;
let lastSweepAt = 0;

function sweepExpired(now: number) {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now > bucket.resetAt) buckets.delete(key);
  }
}

/** Per-instance limiter: used when Postgres is absent or unavailable. */
export function isRateLimitedInMemory(
  key: string,
  limit: number,
  windowMs = 60 * 1000
): boolean {
  const now = Date.now();
  sweepExpired(now);

  const bucket = buckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }

  if (bucket.count >= limit) return true;

  bucket.count++;
  return false;
}

// ── Shared (Postgres) limiter ────────────────────────────────────────────

// After a database error, skip Postgres for a while instead of adding a
// failing round trip (or a pool timeout) to every request.
const DB_BACKOFF_MS = 30 * 1000;
let dbFailedAt = 0;

/**
 * Count one hit for `key` and return the hit number within the current
 * window. One atomic statement: a new or expired bucket restarts at 1 with a
 * fresh window; a live one increments. Concurrent hits from any number of
 * instances serialize on the primary-key row, so none are lost.
 */
async function hitShared(key: string, windowMs: number): Promise<number> {
  const prisma = await getPrisma();
  const windowSecs = windowMs / 1000;
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitBucket" ("key", "count", "resetAt")
    VALUES (${key}, 1, now() + make_interval(secs => ${windowSecs}::double precision))
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN "RateLimitBucket"."resetAt" <= now() THEN 1
        ELSE "RateLimitBucket"."count" + 1
      END,
      "resetAt" = CASE
        WHEN "RateLimitBucket"."resetAt" <= now() THEN EXCLUDED."resetAt"
        ELSE "RateLimitBucket"."resetAt"
      END
    RETURNING "count"`;
  const count = Number(rows[0]?.count);
  if (!Number.isFinite(count)) throw new Error("rate-limit upsert returned no count");
  return count;
}

/**
 * True when `key` has exceeded `limit` hits in the current `windowMs`
 * window. Uses the shared Postgres counter when a database is configured;
 * falls back to the per-instance limiter otherwise or while the database is
 * failing (best-effort: a broken database must not take the API down).
 */
export async function isRateLimited(
  key: string,
  limit: number,
  windowMs = 60 * 1000
): Promise<boolean> {
  if (checkDbAvailability() && Date.now() - dbFailedAt >= DB_BACKOFF_MS) {
    try {
      return (await hitShared(key, windowMs)) > limit;
    } catch (error) {
      dbFailedAt = Date.now();
      console.error(
        `[rate-limit] shared limiter failed; using in-memory limits for ${DB_BACKOFF_MS / 1000}s:`,
        error
      );
    }
  }
  return isRateLimitedInMemory(key, limit, windowMs);
}

/** Delete expired buckets (run from the cron). Returns rows removed. */
export async function pruneRateLimitBuckets(): Promise<number> {
  if (!checkDbAvailability()) return 0;
  const prisma = await getPrisma();
  const deleted = await prisma.rateLimitBucket.deleteMany({
    where: { resetAt: { lt: new Date() } },
  });
  return deleted.count;
}

/**
 * Best-effort client key. Trust platform-set headers first
 * (cf-connecting-ip, true-client-ip, x-real-ip, x-vercel-forwarded-for);
 * x-forwarded-for leftmost is client-spoofable unless every proxy in front
 * sanitizes it, so it is only a last resort. Returns "unknown" when no IP
 * is present — callers must still namespace keys per route.
 */
export function getClientKey(request: Request): string {
  const direct =
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("true-client-ip")?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-vercel-forwarded-for")?.trim();
  if (direct) return direct;
  const forwarded = request.headers
    .get("x-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  return forwarded || "unknown";
}
