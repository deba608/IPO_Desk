import { beforeEach, describe, expect, it, vi } from "vitest";

const upsert = vi.fn(async () => ({ id: "user-1" }));
vi.mock("./db.service", () => ({
  checkDbAvailability: () => true,
  getPrisma: async () => ({ user: { upsert } }),
}));
vi.mock("@/auth", () => ({ auth: async () => null }));

import { ensureUser } from "./alert-owner";

describe("ensureUser", () => {
  beforeEach(() => {
    upsert.mockClear();
    (globalThis as { __alertOwnerUsers?: Map<string, unknown> }).__alertOwnerUsers?.clear();
  });

  it("writes once, then serves repeat lookups from memory", async () => {
    expect(await ensureUser("a@example.com", "A", null)).toBe("user-1");
    expect(await ensureUser("a@example.com", "A", null)).toBe("user-1");
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("writes again when the profile changed", async () => {
    await ensureUser("a@example.com", "A", null);
    await ensureUser("a@example.com", "A New Name", null);
    expect(upsert).toHaveBeenCalledTimes(2);
  });
});
