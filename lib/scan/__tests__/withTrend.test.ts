/**
 * Never too high to buy while the trend is up, nor too low to sell while it is
 * down (A-TREND-09, W006 pp.22, 38-39), PLAN.md item 6 step 11, fork F1 (b):
 * the with-trend buying point arms on the trend alone, read over the monthly,
 * weekly and daily charts with the power ratio (A-TREND-01, W004), with no
 * momentum, breadth or quota gate. With no trend on any of them, both sides
 * arm and the nearer buying point is the one (fork F4 a).
 */
import { describe, expect, it } from "vitest";
import type { TrendReading } from "@/lib/types";
import type { GannEntryTrigger } from "@/lib/gann/entryTrigger";
import { armSessionEntries, chooseSessionEntry, gannMacroDirection, reversionEntry, twoSidedDoubt } from "@/lib/scan/entrySelection";

const trend = (timeframe: TrendReading["timeframe"], direction: TrendReading["direction"]): TrendReading =>
  ({ timeframe, direction, support: [], resistance: [] }) as unknown as TrendReading;
const fake = (direction: "bullish" | "bearish", level: number): GannEntryTrigger =>
  ({ kind: "crossing", direction, level, reactionEntry: level, triggerPrice: level, stopPrice: level, reactionStop: level, armed: true }) as unknown as GannEntryTrigger;

describe("the trend the with-trend buying point follows", () => {
  it("weighs the monthly over the weekly and daily", () => {
    expect(gannMacroDirection([trend("1Month", "bullish"), trend("1Week", "bearish"), trend("1Day", "bearish")])).toBe("bullish");
  });

  it("follows the daily alone when the monthly and weekly show none", () => {
    expect(gannMacroDirection([trend("1Month", "sideways"), trend("1Week", "sideways"), trend("1Day", "bearish")])).toBe("bearish");
  });

  it("does not count the hourly", () => {
    expect(gannMacroDirection([trend("1Month", "sideways"), trend("1Week", "sideways"), trend("1Day", "sideways"), trend("1Hour", "bullish")])).toBeNull();
  });
});

describe("the buying points a session arms", () => {
  const up = [trend("1Month", "bullish"), trend("1Week", "bullish"), trend("1Day", "sideways")];
  const none = [trend("1Month", "sideways"), trend("1Week", "sideways"), trend("1Day", "sideways")];
  const entryOf = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 104) : fake("bearish", 97));

  it("arms with the trend on the trend alone, and against it as a reversion", () => {
    const armed = armSessionEntries(up, entryOf, 100);
    expect(armed.map((a) => [a.setupKind, a.trigger.direction])).toEqual([
      ["reversion", "bearish"],
      ["continuation", "bullish"],
    ]);
  });

  it("with no trend, arms the nearer of the two sides", () => {
    expect(reversionEntry(none, entryOf, 100)?.direction).toBe("bearish");
    expect(reversionEntry(none, entryOf, 102)?.direction).toBe("bullish");
    expect(armSessionEntries(none, entryOf, 102).map((a) => [a.setupKind, a.trigger.direction])).toEqual([["reversion", "bullish"]]);
  });

  it("with no trend, arms the side that has a buying point when the other has none", () => {
    expect(reversionEntry(none, (d) => (d === "bullish" ? fake("bullish", 130) : null), 100)?.direction).toBe("bullish");
  });
});

describe("the setup a scan with no direction asked of it shows", () => {
  const up = [trend("1Month", "bullish"), trend("1Week", "bullish"), trend("1Day", "bullish")];

  it("shows the with-trend buying point when the reversion armed nothing", () => {
    const only = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 96.49) : null);
    const chosen = chooseSessionEntry(up, only, 106.67);
    expect(chosen?.setupKind).toBe("continuation");
    expect(chosen?.trigger.direction).toBe("bullish");
  });

  it("shows the with-trend buying point when both sides armed, however near the reversion (never buck the trend)", () => {
    const both = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 104) : fake("bearish", 97));
    expect(chooseSessionEntry(up, both, 98)?.setupKind).toBe("continuation");
    expect(chooseSessionEntry(up, both, 103)?.setupKind).toBe("continuation");
  });

  it("records the reversion it set aside when both sides armed (D-06), and none when one side did", () => {
    const both = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 104) : fake("bearish", 97));
    expect(chooseSessionEntry(up, both, 98)?.setAside).toEqual({ setupKind: "reversion", direction: "bearish" });
    const only = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 104) : null);
    expect(chooseSessionEntry(up, only, 98)?.setAside).toBeNull();
  });

  it("shows the reversion when it is the only one that armed", () => {
    const only = (d: "bullish" | "bearish") => (d === "bearish" ? fake("bearish", 97) : null);
    expect(chooseSessionEntry(up, only, 98)?.setupKind).toBe("reversion");
  });

  it("shows nothing when neither side armed", () => {
    expect(chooseSessionEntry(up, () => null, 100)).toBeNull();
  });
});

// BKR, 2026-11-11: every chart sideways, a sell armed at the price beside a
// buy above the tops. The nearer was shown and scored alone. Gann: "wait until
// it shows a definite change in trend" (MC p. 251); "when in doubt, keep out"
// (Commodities p. 255; never-failing rule 6).
describe("a session in doubt: no trend on any chart, both sides armed", () => {
  const none = [trend("1Month", "sideways"), trend("1Week", "sideways"), trend("1Day", "sideways")];
  const up = [trend("1Month", "bullish"), trend("1Week", "bullish"), trend("1Day", "sideways")];
  const both = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 67.38) : fake("bearish", 49.81));

  it("is in doubt only with no trend and both sides armed", () => {
    expect(twoSidedDoubt(none, both)).toBe(true);
    expect(twoSidedDoubt(up, both)).toBe(false);
    expect(twoSidedDoubt(none, (d) => (d === "bearish" ? fake("bearish", 49.81) : null))).toBe(false);
    expect(twoSidedDoubt(none, () => null)).toBe(false);
  });

  it("shows the buy, flags the doubt and records the sale (2026-12-10; the nearer side before)", () => {
    const chosen = chooseSessionEntry(none, both, 49.8);
    expect(chosen?.trigger.direction).toBe("bullish");
    expect(chosen?.inDoubt).toBe(true);
    expect(chosen?.setAside).toEqual({ setupKind: "reversion", direction: "bearish", inDoubt: true });
    const nearer = chooseSessionEntry(none, both, 49.8, { buyWhenBoth: false });
    expect(nearer?.trigger.direction).toBe("bearish");
    expect(nearer?.inDoubt).toBe(true);
    expect(nearer?.setAside).toEqual({ setupKind: "reversion", direction: "bullish", inDoubt: true });
  });

  it("is not in doubt when a trend picks the side", () => {
    const chosen = chooseSessionEntry(up, both, 49.8);
    expect(chosen?.inDoubt).toBe(false);
    expect(chosen?.setAside).toEqual({ setupKind: "reversion", direction: "bearish" });
  });
});

// 2026-12-10, the two-sided reading (the MSTR case): each side's buying point
// stands on its own, and when both stand the buy is the setup.
describe("buyWhenBoth", () => {
  const down = [trend("1Month", "bearish"), trend("1Week", "bearish"), trend("1Day", "sideways")];
  const none = [trend("1Month", "sideways"), trend("1Week", "sideways"), trend("1Day", "sideways")];
  const both = (d: "bullish" | "bearish") => (d === "bullish" ? fake("bullish", 104) : fake("bearish", 97));
  const on = { buyWhenBoth: true };

  it("shows the buy when both armed against a down trend, and sets the with-trend sale aside", () => {
    expect(chooseSessionEntry(down, both, 98, { buyWhenBoth: false })?.trigger.direction).toBe("bearish");
    const chosen = chooseSessionEntry(down, both, 98, on);
    expect(chosen?.trigger.direction).toBe("bullish");
    expect(chosen?.setupKind).toBe("reversion");
    expect(chosen?.setAside).toEqual({ setupKind: "continuation", direction: "bearish" });
    expect(chosen?.inDoubt).toBe(false);
  });

  it("shows the buy with no trend however near the sale, and is in doubt", () => {
    const chosen = chooseSessionEntry(none, both, 97.5, on);
    expect(chosen?.trigger.direction).toBe("bullish");
    expect(chosen?.inDoubt).toBe(twoSidedDoubt(none, both));
  });

  it("still shows the sale when the buy has no buying point", () => {
    const sellOnly = (d: "bullish" | "bearish") => (d === "bearish" ? fake("bearish", 97) : null);
    expect(chooseSessionEntry(down, sellOnly, 98, on)?.trigger.direction).toBe("bearish");
  });
});
