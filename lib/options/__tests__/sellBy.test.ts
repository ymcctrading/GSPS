import { describe, expect, it } from "vitest";
import { optionSellBy } from "@/lib/options/sellBy";

describe("optionSellBy", () => {
  const monday = "SPY270104C00500000"; // expires Monday, January 4, 2027

  it("is the last trading day before expiry, across a weekend and a holiday", () => {
    expect(optionSellBy(monday, new Date("2026-12-28T15:00:00Z"))).toBe("2026-12-31");
  });

  it("shows none on the expiration day, when the contract may have been bought that day", () => {
    // 11:59 PM Sunday in New York, then midnight.
    expect(optionSellBy(monday, new Date("2027-01-04T04:59:00Z"))).toBe("2026-12-31");
    expect(optionSellBy(monday, new Date("2027-01-04T05:00:00Z"))).toBeNull();
    expect(optionSellBy(monday, new Date("2027-01-05T15:00:00Z"))).toBeNull();
  });

  it("reads no share", () => {
    expect(optionSellBy("SPY")).toBeNull();
  });
});
