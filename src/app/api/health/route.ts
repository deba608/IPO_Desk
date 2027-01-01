// src/app/api/health/route.ts
// Deployment diagnostic: lets anyone verify in seconds which code is live
// and whether required server config is present — without exposing secrets.
// Compare `commit` here against origin/main HEAD to rule out stale deploys.

import { NextResponse } from "next/server";
import { getBigshareRetryAfterSec, isBigshareRateLimited } from "@/registrars/bigshare";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    status: "ok",
    // Vercel auto-sets this; undefined locally or on other hosts.
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "unknown",
    environment: process.env.VERCEL_ENV ?? "unknown",
    node: process.version,
    // Presence flags only — never the values.
    bigshareRateLimited: isBigshareRateLimited(),
    bigshareRetryAfterSec: getBigshareRetryAfterSec(),
    databaseConfigured: Boolean(process.env.DATABASE_URL?.trim()),
    cronSecretConfigured: Boolean(process.env.CRON_SECRET?.trim()),
    authSecretConfigured: Boolean(process.env.AUTH_SECRET?.trim()),
    googleConfigured: Boolean(
      process.env.GOOGLE_CLIENT_ID?.trim() &&
        process.env.GOOGLE_CLIENT_SECRET?.trim()
    ),
    resendConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
    adminAllowlistSet:
      Boolean(process.env.ADMIN_EMAILS?.trim()) ||
      Boolean(process.env.ADMIN_PHONES?.trim()),
    checkedAt: new Date().toISOString(),
  });
}
