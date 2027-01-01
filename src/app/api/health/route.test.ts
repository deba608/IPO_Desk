import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/services/admin-auth", () => ({ isAdminRequest: () => false }));

import { GET } from "./route";

function req(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/health", { headers });
}

describe("/api/health", () => {
  beforeEach(() => vi.stubEnv("CRON_SECRET", "s3cret"));
  afterEach(() => vi.unstubAllEnvs());

  it("shows only liveness and commit to the public", async () => {
    const body = await (await GET(req())).json();
    expect(Object.keys(body).sort()).toEqual(["checkedAt", "commit", "status"]);
  });

  it("shows config flags to an operator with the cron secret", async () => {
    const body = await (await GET(req({ authorization: "Bearer s3cret" }))).json();
    expect(body.databaseConfigured).toBeTypeOf("boolean");
    expect(body.node).toBe(process.version);
  });

  it("rejects a wrong secret", async () => {
    const body = await (await GET(req({ authorization: "Bearer nope" }))).json();
    expect(body.node).toBeUndefined();
  });
});
