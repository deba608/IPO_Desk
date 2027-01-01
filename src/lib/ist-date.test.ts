import { describe, expect, it } from "vitest";
import { istDate } from "./ist-date";

describe("istDate", () => {
  it("uses the IST day, not the UTC day, between 00:00 and 05:30 IST", () => {
    // 20:30 UTC on Jan 1 is 02:00 IST on Jan 2.
    expect(istDate(new Date("2027-01-01T20:30:00Z"))).toBe("2027-01-02");
  });

  it("agrees with UTC later in the IST day", () => {
    expect(istDate(new Date("2027-01-02T06:00:00Z"))).toBe("2027-01-02");
  });
});
