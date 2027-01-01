// src/app/api/health/route.ts
// Deployment diagnostic. Public callers get liveness plus the deployed commit
// (compare it against origin/main HEAD to rule out stale deploys). The
// config-presence flags, runtime version and Bigshare cooldown state are
// only for operators: CRON_SECRET Bearer or an admin session cookie, the
// same gate as /api/logs. They reveal which features are configured, which
// is useful reconnaissance and not something visitors need.

import { NextRequest, NextResponse } from "next/server";
import { getBigshareRetryAfterSec, isBigshareRateLimited } from "@/registrars/bigshare";
import { bearerToken, secretsMatch } from "@/lib/server-secret";
import { isAdminRequest } from "@/services/admin-auth";

export const dynamic = "force-dynamic";

function isOperator(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const bearerOk = secret
    ? secretsMatch(bearerToken(request.headers.get("authorization")), secret)
    : false;
  return bearerOk || isAdminRequest(request);
}

export async function GET(request: NextRequest) {
  const base = {
    status: "ok",
    // Vercel auto-sets this; undefined locally or on other hosts.
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "unknown",
    checkedAt: new Date().toISOString(),
  };
  if (!isOperator(request)) {
    return NextResponse.json(base);
  }

  return NextResponse.json({
    ...base,
    environment: process.env.VERCEL_ENV ?? "unknown",
    node: process.version,
    bigshareRateLimited: isBigshareRateLimited(),
    bigshareRetryAfterSec: getBigshareRetryAfterSec(),
    // Presence flags only — never the values.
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
  });
}
