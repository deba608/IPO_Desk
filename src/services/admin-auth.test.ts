import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory challenge store only (no DATABASE_URL in tests).
vi.mock("./db.service", () => ({
  checkDbAvailability: () => false,
  getPrisma: async () => {
    throw new Error("no db in tests");
  },
}));

async function loadAuth() {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  delete g.__adminOtp;
  delete g.__adminOtpRate;
  process.env.AUTH_SECRET = "test-secret";
  return import("./admin-auth");
}

function wrongCode(code: string): string {
  return code === "000000" ? "111111" : "000000";
}

describe("admin OTP", () => {
  beforeEach(() => {
    delete process.env.AUTH_SECRET;
  });

  it("accepts the right code once", async () => {
    const a = await loadAuth();
    const created = await a.createChallenge("admin@example.com", "email");
    if (!created.ok) throw new Error("challenge not created");
    expect((await a.verifyChallenge("admin@example.com", "email", created.code)).ok).toBe(true);
    expect((await a.verifyChallenge("admin@example.com", "email", created.code)).ok).toBe(false);
  });

  it("treats case variants of an email as the same challenge", async () => {
    const a = await loadAuth();
    const created = await a.createChallenge("Admin@Example.com", "email");
    if (!created.ok) throw new Error("challenge not created");
    // Resend cooldown is shared, so a variant can't open a second challenge.
    expect((await a.createChallenge("admin@example.COM", "email")).ok).toBe(false);
    // And the code verifies under a different casing.
    expect((await a.verifyChallenge("ADMIN@example.com", "email", created.code)).ok).toBe(true);
  });

  it("caps guesses at 5 even when they arrive in parallel", async () => {
    const a = await loadAuth();
    const created = await a.createChallenge("admin@example.com", "email");
    if (!created.ok) throw new Error("challenge not created");
    const bad = wrongCode(created.code);
    await Promise.all(
      Array.from({ length: 20 }, () => a.verifyChallenge("admin@example.com", "email", bad))
    );
    // The budget is spent: even the right code is refused now.
    expect((await a.verifyChallenge("admin@example.com", "email", created.code)).ok).toBe(false);
  });

  it("lets only one of several parallel correct submissions succeed", async () => {
    const a = await loadAuth();
    const created = await a.createChallenge("admin@example.com", "email");
    if (!created.ok) throw new Error("challenge not created");
    const results = await Promise.all(
      Array.from({ length: 3 }, () => a.verifyChallenge("admin@example.com", "email", created.code))
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
});
