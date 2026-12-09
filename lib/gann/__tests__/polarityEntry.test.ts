/**
 * Polarity: an old top price has come back down to is a buy, and the mirror
 * is a sell (ref: SRC-004 pp.13-14, 24; ref: SRC-007 Rule 1, pp.39-40).
 * Before 2026-12-09 an old top was only a line to cross or lose, never a buy
 * on the decline back to it (MSTR at its December 2023 top, 2026-12).
 */

import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { computeGannLevelHoldEntry, computeGannPolarityEntry, selectGannEntry, type OlderGannLevel } from "@/lib/gann/entryTrigger";
import { threePoints } from "@/lib/gann/pointScale";
import { preferOlderLevel, preferWithTrend } from "@/lib/scan/entrySelection";
import type { GannEntryTrigger } from "@/lib/gann/entryTrigger";

function bars(closes: number[]): Bar[] {
  return closes.map((c, i) => ({
    t: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    o: c,
    h: c + 0.2,
    l: c - 0.2,
    c,
    v: 1_000,
  })) as Bar[];
}

/** A previous year's top at 50, which the chart opens above. */
const OLD_TOP: OlderGannLevel = { price: 50, kind: "top", source: "priorYear", year: 2024, formedAt: "2024-03-01T05:00:00Z", crossFrom: "2025-01-01" };

/** Rally from 60 to 80, then a decline toward the old top at 50 that has not reached it. */
const DECLINE = bars([60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 78, 76, 74, 72, 70, 68, 66, 64, 62, 60, 59, 58, 57]);

describe("computeGannPolarityEntry", () => {
  it("rests a buy at an old top the price is coming back down to, stop 3 points under", () => {
    const t = computeGannPolarityEntry(DECLINE, "bullish", [OLD_TOP]);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe("oldLevel");
    expect(t!.polarity).toBe(true);
    expect(t!.level).toBe(50);
    expect(t!.reactionEntry).toBe(50);
    expect(t!.stopPrice).toBeCloseTo(50 - threePoints(50), 10);
    expect(t!.source).toBe("priorYear");
    expect(t!.levelYear).toBe(2024);
  });

  it("is no buy once a close has gone 3 points under the level", () => {
    const broken = bars([...DECLINE.map((b) => b.c), 52, 50, 46]);
    expect(46).toBeLessThan(50 - threePoints(50));
    expect(computeGannPolarityEntry(broken, "bullish", [OLD_TOP])).toBeNull();
  });

  it("is no buy while the price stands under the level", () => {
    const under = bars([40, 41, 42, 43, 44, 45, 46, 45, 44, 43, 42]);
    expect(computeGannPolarityEntry(under, "bullish", [OLD_TOP])).toBeNull();
  });

  it("mirrors for a sell: an old bottom a rally has come up to from below", () => {
    const oldBottom: OlderGannLevel = { ...OLD_TOP, price: 80, kind: "bottom" };
    const rally = bars([70, 68, 66, 64, 62, 60, 58, 56, 54, 56, 58, 60, 62, 64, 66, 68, 70, 72]);
    const t = computeGannPolarityEntry(rally, "bearish", [oldBottom]);
    expect(t).not.toBeNull();
    expect(t!.level).toBe(80);
    expect(t!.stopPrice).toBeCloseTo(80 + threePoints(80), 10);
  });

  it("is offered by selectGannEntry only when the polarity switch is on", () => {
    expect(selectGannEntry(DECLINE, "bullish", [OLD_TOP], undefined, true, true, false)?.polarity).toBeUndefined();
    const on = selectGannEntry(DECLINE, "bullish", [OLD_TOP], undefined, true, true, true);
    expect(on).not.toBeNull();
  });

  it("returns finite prices only", () => {
    const t = computeGannPolarityEntry(DECLINE, "bullish", [OLD_TOP])!;
    for (const v of [t.triggerPrice, t.stopPrice, t.reactionEntry, t.reactionStop]) expect(Number.isFinite(v)).toBe(true);
  });
});

describe("preferOlderLevel", () => {
  const trigger = (direction: "bullish" | "bearish", source: GannEntryTrigger["source"], formedAt: string) =>
    ({ direction, source, formedAt }) as GannEntryTrigger;

  it("takes the point against the trend when it stands at an older campaign's level", () => {
    const armed = [
      { setupKind: "reversion" as const, trigger: trigger("bullish", "priorYear", "2023-12-01") },
      { setupKind: "continuation" as const, trigger: trigger("bearish", "swing", "2026-11-04") },
    ];
    expect(preferOlderLevel(armed)!.trigger.direction).toBe("bullish");
    expect(preferWithTrend(armed)!.trigger.direction).toBe("bearish");
  });

  it("keeps the trend when the point against it is a swing level or younger", () => {
    const swing = [
      { setupKind: "reversion" as const, trigger: trigger("bullish", "swing", "2023-12-01") },
      { setupKind: "continuation" as const, trigger: trigger("bearish", "swing", "2026-11-04") },
    ];
    expect(preferOlderLevel(swing)!.trigger.direction).toBe("bearish");
    const younger = [
      { setupKind: "reversion" as const, trigger: trigger("bullish", "priorYear", "2026-12-01") },
      { setupKind: "continuation" as const, trigger: trigger("bearish", "priorYear", "2023-12-01") },
    ];
    expect(preferOlderLevel(younger)!.trigger.direction).toBe("bearish");
  });
});

describe("computeGannLevelHoldEntry", () => {
  // Price comes down to the old top at 50 and holds near it for three weeks.
  const holding = bars([60, 58, 56, 54, 52, 51, 50.5, 51, 50.2, 50.8, 51.2, 50.4, 50.9, 51.1, 50.6, 50.3, 50.8, 51, 50.7, 50.9, 51.3, 50.8, 51]);
  it("buys an old level that has held two weeks, stop 3 points under it", () => {
    const t = computeGannLevelHoldEntry(holding, "bullish", [OLD_TOP]);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe("hold");
    expect(t!.level).toBe(50);
    expect(t!.reactionEntry).toBe(51);
    expect(t!.stopPrice).toBeCloseTo(50 - threePoints(50), 10);
    expect(t!.polarity).toBe(true);
  });
  it("is no buy after a close 3 points under the level", () => {
    const broken = bars([...holding.map((b) => b.c).slice(0, 12), 46.5, 50.5, 50.8, 51, 50.9, 51, 50.8, 51, 50.9, 51, 51]);
    expect(46.5).toBeLessThan(50 - threePoints(50));
    expect(computeGannLevelHoldEntry(broken, "bullish", [OLD_TOP])).toBeNull();
  });
  it("is no buy before the level has held a week", () => {
    expect(computeGannLevelHoldEntry(bars([60, 58, 56, 54, 52, 51, 50.5, 51]), "bullish", [OLD_TOP])).toBeNull();
  });
});
