-- Shared fixed-window rate-limit counters (see src/lib/rate-limit.ts).
-- UNLOGGED: the counters are disposable (lost on a crash, which only resets
-- the windows) and skipping the WAL keeps the per-request upsert cheap.
CREATE UNLOGGED TABLE "RateLimitBucket" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "resetAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("key")
);
