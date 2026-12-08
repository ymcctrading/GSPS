import { describe, expect, it } from "vitest";
import { DAY_TRADE_LIMIT_ACTIVE } from "../day-trade-rule";
import { dayTradeBlocked } from "../paper-mirror";
import { planEntryHold } from "../option-plan";

describe("the retired day-trade limit", () => {
  it("is off by default", () => {
    expect(DAY_TRADE_LIMIT_ACTIVE).toBe(false);
  });
  it("never blocks a same-day sell, even with the count missing or used up", () => {
    expect(dayTradeBlocked(Number.NaN, 30)).toBe(false);
    expect(dayTradeBlocked(5, 30)).toBe(false);
  });
  it("does not hold an options entry for want of a free day trade when the broker reports none", () => {
    // `free` becomes Infinity in the plan when the limit is off; the gate then passes.
    const hold = planEntryHold({
      minutes: 600, toClose: 300, weekday: 2, today: "2026-12-08", marketOpen: true, halted: false,
      equity: 50, lastEquity: 50, openContracts: 0, dayTradesFree: Number.POSITIVE_INFINITY,
      lossStreakDate: null, sameDay: false, optionsLevel: 3,
    });
    expect(hold).toBeNull();
  });
});
