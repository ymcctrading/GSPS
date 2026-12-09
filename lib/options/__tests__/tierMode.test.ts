import { describe, expect, it } from "vitest";
import { GANN_OPTION_DAYS } from "@/lib/options/gannOptionPlan";
import { getEntitlementPolicy } from "@/lib/entitlements/policy";
import { STRICT_OPTION_DAYS, daysToExpiration, optionExpirationOpen, optionTermHold } from "@/lib/options/tierMode";

// 10:00 AM ET, Wednesday 2026-12-09.
const NOW = Date.parse("2026-12-09T15:00:00Z");
const hold = (mode: "strict" | "same_day_paper" | "same_day_live", account: "paper" | "live", expiration: string, owner = false) =>
  optionTermHold({ mode, account, expiration, now: NOW, owner })?.code ?? null;

describe("the tier's option term", () => {
  it("is the cited 30-day term", () => {
    expect(STRICT_OPTION_DAYS).toBe(GANN_OPTION_DAYS);
  });

  it("counts New York calendar days", () => {
    expect(daysToExpiration("2027-01-08", "2026-12-09")).toBe(30);
    expect(daysToExpiration("2026-12-09", "2026-12-09")).toBe(0);
    expect(daysToExpiration("2026-12-08", "2026-12-09")).toBe(-1);
    expect(daysToExpiration("bad", "2026-12-09")).toBeNaN();
    // Across the March DST change the count is still whole days.
    expect(daysToExpiration("2027-03-20", "2027-03-10")).toBe(10);
  });

  it("reads the New York date, not UTC, late in the evening", () => {
    // 11 PM ET on Dec 9 is Dec 10 in UTC: a Dec 9 contract is still "today".
    const late = Date.parse("2026-12-10T04:00:00Z");
    expect(optionTermHold({ mode: "same_day_paper", account: "paper", expiration: "2026-12-09", now: late })).toBeNull();
  });

  it("strict (Novice): 30 days or more, never same-day, paper or live", () => {
    expect(hold("strict", "paper", "2027-01-08")).toBeNull();
    expect(hold("strict", "paper", "2027-01-07")).toBe("option_short_term");
    expect(hold("strict", "paper", "2026-12-09")).toBe("option_same_day");
    expect(hold("strict", "live", "2026-12-09")).toBe("option_same_day");
    expect(hold("strict", "paper", "2026-12-18")).toBe("option_short_term");
  });

  it("same_day_paper (Pro): the 30-day term, and same-day only on paper", () => {
    expect(hold("same_day_paper", "paper", "2026-12-09")).toBeNull();
    expect(hold("same_day_paper", "live", "2026-12-09")).toBe("option_same_day");
    expect(hold("same_day_paper", "paper", "2026-12-11")).toBe("option_short_term");
    expect(hold("same_day_paper", "live", "2027-02-19")).toBeNull();
  });

  it("same_day_live (Expert, Wall Street): any listed expiration", () => {
    expect(hold("same_day_live", "live", "2026-12-09")).toBeNull();
    expect(hold("same_day_live", "paper", "2026-12-11")).toBeNull();
  });

  it("holds an expired or unreadable contract on every tier, the owner's too", () => {
    expect(hold("same_day_live", "paper", "2026-12-08")).toBe("option_expired");
    expect(hold("same_day_live", "paper", "")).toBe("option_expired");
    expect(hold("strict", "paper", "2026-12-08", true)).toBe("option_expired");
  });

  it("does not hold the owner's own accounts on the term", () => {
    expect(hold("strict", "paper", "2026-12-09", true)).toBeNull();
    expect(hold("strict", "live", "2026-12-11", true)).toBeNull();
  });

  it("says what to do and names no source", () => {
    const h = optionTermHold({ mode: "strict", account: "paper", expiration: "2026-12-18", now: NOW });
    expect(h?.message).toMatch(/at least 30 days left; this one has 9/);
    expect(h?.message).not.toMatch(/gann|jensen|dewey|cycle/i);
    expect(optionExpirationOpen({ mode: "strict", account: "paper", expiration: "2027-01-08", now: NOW })).toBe(true);
  });

  it("matches each tier's policy", () => {
    expect(getEntitlementPolicy("PRACTICE").optionsPlanMode).toBe("strict");
    expect(getEntitlementPolicy("STANDARD").optionsPlanMode).toBe("same_day_paper");
    expect(getEntitlementPolicy("SYSTEM_MASTERY").optionsPlanMode).toBe("same_day_live");
  });
});
