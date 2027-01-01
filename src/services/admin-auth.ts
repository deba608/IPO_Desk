// src/services/admin-auth.ts
// Admin authentication: passwordless email OTP, SEPARATE from user Google
// login. No passwords exist anywhere in this flow.
//
// Flow: identifier (email) → allowlist check → 6-digit code (SHA-256 stored,
// 10-min expiry, 5 attempts, 60s resend cooldown) → signed `ipodesk_admin`
// cookie (HMAC-SHA256, 30-min fixed expiry).
//
// Mobile numbers in the allowlist are accepted by the request endpoint but
// SMS delivery is not configured — it answers 501 directing to email.

import { createHash, createHmac, randomInt, timingSafeEqual } from "crypto";
import { checkDbAvailability, getPrisma } from "./db.service";

const OTP_LENGTH = 6;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_REQUESTS_PER_HOUR = 5;

const SESSION_COOKIE = "ipodesk_admin";
const SESSION_TTL_MS = 30 * 60 * 1000;

export function adminSessionCookieName(): string {
  return SESSION_COOKIE;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Session/OTP signing secret. AUTH_SECRET only — never fall back to
 * CRON_SECRET (key separation: one leak must not forge admin sessions).
 * Absent → admin OTP is disabled (fail closed).
 */
function signingSecret(): string | null {
  return process.env.AUTH_SECRET?.trim() || null;
}

export type IdentifierKind = "email" | "phone";

export function classifyIdentifier(raw: string): IdentifierKind | null {
  const v = raw.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return "email";
  const digits = v.replace(/[^\d]/g, "");
  if (digits.length >= 8 && digits.length <= 15) return "phone";
  return null;
}

/** Canonical form for allowlist comparison + challenge keys. */
export function normalizeIdentifier(raw: string, kind: IdentifierKind): string {
  return kind === "email" ? raw.trim().toLowerCase() : raw.replace(/[^\d]/g, "");
}

function allowlist(kind: IdentifierKind): string[] {
  const raw =
    kind === "email" ? process.env.ADMIN_EMAILS : process.env.ADMIN_PHONES;
  return (raw ?? "")
    .split(",")
    .map((s) => normalizeIdentifier(s, kind))
    .filter(Boolean);
}

export function isAllowlisted(raw: string): boolean {
  const kind = classifyIdentifier(raw);
  if (!kind) return false;
  return allowlist(kind).includes(normalizeIdentifier(raw, kind));
}

// ── Challenge store (DB with in-memory dev fallback) ────────────────────

interface Challenge {
  codeHash: string;
  attempts: number;
  resendAfter: number;
  expiresAt: number;
  requestedAt: number[];
}

const memStore = globalThis as unknown as {
  __adminOtp?: Map<string, Challenge>;
  __adminOtpRate?: Map<string, number[]>;
};
memStore.__adminOtp ??= new Map();
memStore.__adminOtpRate ??= new Map();
const memChallenges = memStore.__adminOtp;
/**
 * Hourly request timestamps per identifier. Kept in memory INDEPENDENT of the
 * DB challenge row (the DB schema has no requestedAt column), so the
 * OTP_MAX_REQUESTS_PER_HOUR limit is enforced whether or not DATABASE_URL is
 * set. Best-effort on multi-instance (use Redis for strict enforcement).
 */
const memHourlyRequests = memStore.__adminOtpRate;

function pruneHourly(timestamps: number[], now: number): number[] {
  return timestamps.filter((t) => now - t < 3600 * 1000);
}

async function readChallenge(key: string): Promise<Challenge | null> {
  if (checkDbAvailability()) {
    try {
      const prisma = await getPrisma();
      const row = await prisma.adminOtpChallenge.findUnique({
        where: { identifierHash: key },
      });
      if (!row) return null;
      return {
        codeHash: row.codeHash,
        attempts: row.attempts,
        resendAfter: row.resendAfter.getTime(),
        expiresAt: row.expiresAt.getTime(),
        requestedAt: [],
      };
    } catch {
      return memChallenges.get(key) ?? null;
    }
  }
  return memChallenges.get(key) ?? null;
}

async function writeChallenge(key: string, c: Challenge): Promise<void> {
  memChallenges.set(key, c);
  if (!checkDbAvailability()) return;
  try {
    const prisma = await getPrisma();
    await prisma.adminOtpChallenge.upsert({
      where: { identifierHash: key },
      update: {
        codeHash: c.codeHash,
        attempts: c.attempts,
        resendAfter: new Date(c.resendAfter),
        expiresAt: new Date(c.expiresAt),
      },
      create: {
        identifierHash: key,
        codeHash: c.codeHash,
        attempts: c.attempts,
        resendAfter: new Date(c.resendAfter),
        expiresAt: new Date(c.expiresAt),
      },
    });
  } catch {
    // Memory copy above keeps dev working; DB errors surface in logs.
  }
}

async function clearChallenge(key: string): Promise<void> {
  memChallenges.delete(key);
  if (!checkDbAvailability()) return;
  try {
    const prisma = await getPrisma();
    await prisma.adminOtpChallenge.deleteMany({ where: { identifierHash: key } });
  } catch {
    // ignore
  }
}

/**
 * Challenge key. Always derived from the NORMALIZED identifier so case or
 * formatting variants of one address share a single challenge — otherwise
 * each variant got its own cooldown, hourly cap and attempt budget.
 */
function challengeKey(identifier: string, kind: IdentifierKind): string {
  return sha256Hex(`${kind}:${normalizeIdentifier(identifier, kind)}`);
}

/**
 * Atomically spend one verify attempt. Returns the challenge when an attempt
 * was available (not expired, under OTP_MAX_ATTEMPTS), else null.
 *
 * The increment happens BEFORE the code is compared, in one conditional
 * statement: parallel wrong guesses can no longer all read the same count
 * and each get a "free" try.
 */
async function consumeAttempt(key: string, now: number): Promise<Challenge | null> {
  if (checkDbAvailability()) {
    try {
      const prisma = await getPrisma();
      const spent = await prisma.adminOtpChallenge.updateMany({
        where: {
          identifierHash: key,
          attempts: { lt: OTP_MAX_ATTEMPTS },
          expiresAt: { gt: new Date(now) },
        },
        data: { attempts: { increment: 1 } },
      });
      if (spent.count === 0) return null;
      const row = await prisma.adminOtpChallenge.findUnique({
        where: { identifierHash: key },
      });
      if (!row) return null;
      return {
        codeHash: row.codeHash,
        attempts: row.attempts,
        resendAfter: row.resendAfter.getTime(),
        expiresAt: row.expiresAt.getTime(),
        requestedAt: [],
      };
    } catch {
      // Fall through to the in-memory copy (dev / DB outage).
    }
  }
  // Synchronous check-and-increment: no await between read and write, so
  // concurrent requests on this instance can't interleave.
  const c = memChallenges.get(key);
  if (!c || now > c.expiresAt || c.attempts >= OTP_MAX_ATTEMPTS) return null;
  c.attempts += 1;
  return { ...c };
}

/**
 * Single-use claim after a correct code: only the request that actually
 * deletes the row wins, so one code can't mint two sessions in parallel.
 */
async function claimChallenge(key: string): Promise<boolean> {
  const inMemory = memChallenges.delete(key);
  if (checkDbAvailability()) {
    try {
      const prisma = await getPrisma();
      const deleted = await prisma.adminOtpChallenge.deleteMany({
        where: { identifierHash: key },
      });
      return deleted.count > 0;
    } catch {
      return inMemory;
    }
  }
  return inMemory;
}

function randomCode(): string {
  let code = "";
  for (let i = 0; i < OTP_LENGTH; i++) {
    code += randomInt(0, 10).toString();
  }
  return code;
}

export type OtpRequestResult =
  | { ok: true; code: string; identifier: string; kind: IdentifierKind }
  | { ok: false; reason: "invalid" | "rate_limited" | "unconfigured" };

/**
 * Create (or refresh) an OTP challenge. ALWAYS call isAllowlisted() first and
 * answer generically — this function assumes the caller already decided.
 * Returns the plaintext code ONLY so the caller can deliver it (email);
 * it is never persisted.
 */
export async function createChallenge(
  identifier: string,
  kind: IdentifierKind
): Promise<OtpRequestResult> {
  if (!signingSecret()) return { ok: false, reason: "unconfigured" };
  const now = Date.now();
  const key = challengeKey(identifier, kind);
  const existing = await readChallenge(key);

  if (existing && now < existing.resendAfter) {
    return { ok: false, reason: "rate_limited" };
  }
  // Hourly cap enforced from the in-memory ledger (works with or without DB).
  const hourly = pruneHourly(memHourlyRequests.get(key) ?? [], now);
  if (hourly.length >= OTP_MAX_REQUESTS_PER_HOUR) {
    return { ok: false, reason: "rate_limited" };
  }

  const code = randomCode();
  const prev = pruneHourly(existing?.requestedAt ?? [], now);
  await writeChallenge(key, {
    codeHash: sha256Hex(code),
    attempts: 0,
    resendAfter: now + OTP_RESEND_COOLDOWN_MS,
    expiresAt: now + OTP_TTL_MS,
    requestedAt: [...prev, now],
  });
  memHourlyRequests.set(key, [...hourly, now]);
  return { ok: true, code, identifier, kind };
}

export type OtpVerifyResult =
  | { ok: true }
  | { ok: false; reason: "invalid" | "unconfigured" };

/** Dummy hash compare so miss vs wrong-code timing is indistinguishable. */
function dummyCompare(): void {
  const a = sha256Hex("dummy-a");
  const b = sha256Hex("dummy-b");
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export async function verifyChallenge(
  identifier: string,
  kind: IdentifierKind,
  code: string
): Promise<OtpVerifyResult> {
  if (!signingSecret()) return { ok: false, reason: "unconfigured" };
  const key = challengeKey(identifier, kind);
  const now = Date.now();
  // Spend the attempt first (atomic), then compare. Single generic "invalid"
  // for miss/expired/locked/wrong — no state oracle.
  const challenge = await consumeAttempt(key, now);
  if (!challenge) {
    dummyCompare();
    // Drop dead (expired or locked) challenges; harmless when none exists.
    const stale = await readChallenge(key);
    if (stale && (now > stale.expiresAt || stale.attempts >= OTP_MAX_ATTEMPTS)) {
      await clearChallenge(key);
    }
    return { ok: false, reason: "invalid" };
  }
  const submitted = sha256Hex(code);
  const match =
    challenge.codeHash.length === submitted.length &&
    timingSafeEqual(Buffer.from(challenge.codeHash), Buffer.from(submitted));
  if (!match) {
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) await clearChallenge(key);
    return { ok: false, reason: "invalid" };
  }
  if (!(await claimChallenge(key))) {
    // A parallel request already used this code.
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

// ── Signed admin session (HMAC-SHA256, base64url header.payload.sig) ─────

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function signAdminSession(sub: string): string | null {
  const secret = signingSecret();
  if (!secret) return null;
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "ADM" }));
  const payload = b64url(
    JSON.stringify({
      sub,
      iat: Date.now(),
      exp: Date.now() + SESSION_TTL_MS,
    })
  );
  const sig = createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

export interface AdminSession {
  sub: string;
  expiresAt: number;
}

export function verifyAdminSession(token: string): AdminSession | null {
  const secret = signingSecret();
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest();
  const actual =
    sig.length === expected.toString("base64url").length
      ? Buffer.from(sig, "base64url")
      : null;
  if (!actual || actual.length !== expected.length) return null;
  if (!timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as { sub?: unknown; exp?: unknown };
    if (typeof data.sub !== "string" || typeof data.exp !== "number") return null;
    if (Date.now() > data.exp) return null;
    return { sub: data.sub, expiresAt: data.exp };
  } catch {
    return null;
  }
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

/** True when the request carries a live admin session cookie. */
export function isAdminRequest(request: Request): boolean {
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (!token) return false;
  return verifyAdminSession(token) !== null;
}
