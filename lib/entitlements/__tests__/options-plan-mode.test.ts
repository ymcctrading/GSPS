import { describe, expect, it } from "vitest";
import { getEntitlementPolicy } from "../policy";
const TIER_POLICIES = { PRACTICE: getEntitlementPolicy("PRACTICE"), STANDARD: getEntitlementPolicy("STANDARD"), INVESTOR_MODE: getEntitlementPolicy("INVESTOR_MODE"), SYSTEM_MASTERY: getEntitlementPolicy("SYSTEM_MASTERY") };

describe("optionsPlanMode by tier (owner, 2026-12-08)", () => {
  it("is strict for Novice, paper same-day for Pro, live same-day for Expert and Wall Street", () => {
    expect(TIER_POLICIES.PRACTICE.optionsPlanMode).toBe("strict");
    expect(TIER_POLICIES.STANDARD.optionsPlanMode).toBe("same_day_paper");
    expect(TIER_POLICIES.INVESTOR_MODE.optionsPlanMode).toBe("same_day_live");
    expect(TIER_POLICIES.SYSTEM_MASTERY.optionsPlanMode).toBe("same_day_live");
  });
});
