// src/services/alert-owner.ts
// Alert ownership: a signed-in Google user owns by userId (takes precedence),
// anonymous clients own by x-device-id (as before). Device rows are migrated
// to the user on first login via /api/alerts/link.

import { auth } from "@/auth";
import { checkDbAvailability, getPrisma } from "./db.service";

export type AlertOwner = { userId: string } | { deviceId: string };

// Per-instance memo of resolved users. Without it every alerts GET did a
// user.upsert (a DB write) just to learn an id that never changes. Keyed on
// the profile fields too, so a changed name/avatar is still written through.
const USER_CACHE_TTL_MS = 10 * 60 * 1000;
const USER_CACHE_MAX = 5000;
const userStore = globalThis as unknown as {
  __alertOwnerUsers?: Map<string, { id: string; at: number }>;
};
userStore.__alertOwnerUsers ??= new Map();
const userCache = userStore.__alertOwnerUsers;

/** Create the user row on first authenticated use. Null when DB is absent. */
export async function ensureUser(
  email: string,
  name?: string | null,
  avatarUrl?: string | null
): Promise<string | null> {
  if (!checkDbAvailability()) return null;
  const cacheKey = JSON.stringify([email, name ?? null, avatarUrl ?? null]);
  const hit = userCache.get(cacheKey);
  if (hit && Date.now() - hit.at < USER_CACHE_TTL_MS) return hit.id;
  try {
    const prisma = await getPrisma();
    const user = await prisma.user.upsert({
      where: { email },
      update: { name: name ?? undefined, avatarUrl: avatarUrl ?? undefined },
      create: { email, name: name ?? undefined, avatarUrl: avatarUrl ?? undefined },
      select: { id: true },
    });
    if (userCache.size >= USER_CACHE_MAX) userCache.clear();
    userCache.set(cacheKey, { id: user.id, at: Date.now() });
    return user.id;
  } catch {
    return null;
  }
}

/**
 * Resolve who owns this request's alerts. Returns null when neither a
 * session nor a valid device id is present (callers answer 401).
 */
export async function resolveAlertOwner(
  deviceId: string | null
): Promise<AlertOwner | null> {
  try {
    const session = await auth();
    const email = session?.user?.email;
    if (email) {
      const userId = await ensureUser(
        email,
        session?.user?.name,
        session?.user?.image
      );
      if (userId) return { userId };
    }
  } catch {
    // Session unreadable — fall through to device scoping.
  }
  return deviceId ? { deviceId } : null;
}

/** Spreadable Prisma where/data fragment for the resolved owner. */
export function ownerFilter(owner: AlertOwner): { userId: string } | { deviceId: string } {
  return "userId" in owner ? { userId: owner.userId } : { deviceId: owner.deviceId };
}
