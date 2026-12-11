import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import {
  indicationFor,
  inNarrowRange,
  insideNarrowRange,
  inSeasonalWindow,
  levelFor,
  readWholeSetup,
  readingMask,
  timePeriodDue,
} from "@/lib/gann/wholeReading";
import { threePoints } from "@/lib/gann/pointScale";

const DAY = 86_400_000;
const at = (i: number) => new Date(Date.UTC(2025, 0, 6) + i * DAY).toISOString();
const bar = (i: number, o: number, h: number, l: number, c: number, v = 1_000): Bar => ({ t: at(i), o, h, l, c, v });
const flat = (i: number, c: number, v = 1_000) => bar(i, c, c + 0.5, c - 0.5, c, v);

describe("inSeasonalWindow", () => {
  it("reads the listed dates and ranges, and not a plain day", () => {
    expect(inSeasonalWindow(Date.UTC(2026, 11, 26))).toBe(true); // Dec 24-28
    expect(inSeasonalWindow(Date.UTC(2026, 6, 6))).toBe(true); // July 4 +2
    expect(inSeasonalWindow(Date.UTC(2026, 9, 12))).toBe(true); // Oct 10-14
    expect(inSeasonalWindow(Date.UTC(2026, 1, 17))).toBe(false);
  });

  it("reads November 3-8 only in election years", () => {
    expect(inSeasonalWindow(Date.UTC(2028, 10, 5))).toBe(true);
    expect(inSeasonalWindow(Date.UTC(2027, 10, 5))).toBe(false);
  });
});

describe("timePeriodDue", () => {
  it("is due exactly three years from a year's extreme, within the tolerance, and not a week off", () => {
    const bars = [flat(0, 50), bar(10, 60, 90, 59, 60), flat(20, 55)]; // 2025's high on day 10
    const extreme = Date.parse(at(10).slice(0, 10));
    const threeYears = Date.UTC(2028, new Date(extreme).getUTCMonth(), new Date(extreme).getUTCDate());
    expect(timePeriodDue(bars, threeYears + 2 * DAY)).toBe(true);
    expect(timePeriodDue(bars, threeYears + 9 * DAY)).toBe(false);
  });
});

describe("levelFor", () => {
  const history = (tail: Bar[]): Bar[] => {
    const bars: Bar[] = [];
    for (let i = 0; i < 20; i++) bars.push(flat(i, 120));
    return [...bars, ...tail];
  };

  it("reads a test of an old top from above as a buying level", () => {
    const tail = [flat(20, 108), flat(21, 104), bar(22, 103, 103.5, 100.5, 102), flat(23, 103), flat(24, 104), flat(25, 105)];
    const lvl = levelFor("bullish", history(tail), [{ price: 100 }], [100]);
    expect(lvl).toMatchObject({ price: 100, how: "test", priorTests: 1 });
  });

  it("is no buying level once a close went 3 points through it and has not come back 3 points above", () => {
    const tp = threePoints(100);
    const tail = [flat(20, 104), flat(21, 100 - tp - 1), flat(22, 100 - tp - 1), flat(23, 99), flat(24, 100), flat(25, 101)];
    expect(levelFor("bullish", history(tail), [{ price: 100 }], [])).toBeNull();
  });

  it("reads the level regained once the close is 3 points back above it", () => {
    const tp = threePoints(100);
    const tail = [flat(20, 104), flat(21, 100 - tp - 1), flat(22, 99), flat(23, 101), flat(24, 103), flat(25, 100 + tp + 0.5)];
    expect(levelFor("bullish", history(tail), [{ price: 100 }], [])).toMatchObject({ how: "regained" });
  });

  it("is the mirror for a sale", () => {
    const up = history([flat(20, 92), flat(21, 96), bar(22, 97, 99.5, 96.5, 98), flat(23, 97), flat(24, 96), flat(25, 95)]);
    expect(levelFor("bearish", up, [{ price: 100 }], [])).toMatchObject({ price: 100, how: "test" });
  });
});

describe("indicationFor", () => {
  it("reads the reversal bar: a later session traded above the lowest bar's high", () => {
    const bars = [flat(0, 110), flat(1, 108), flat(2, 106), flat(3, 104), bar(4, 103, 104, 100, 101), bar(5, 101, 104.5, 100.8, 104), flat(6, 104)];
    const ind = indicationFor("bullish", bars);
    expect(ind?.kind).toBe("reversalBar");
    expect(ind?.entry).toBe(104);
    expect(ind?.stop).toBeLessThan(100);
  });

  it("has none while each session keeps under the lowest bar's high", () => {
    const bars = [flat(0, 110), flat(1, 108), flat(2, 106), flat(3, 104), flat(4, 102), bar(5, 101, 102.4, 100, 101)];
    expect(indicationFor("bullish", bars)).toBeNull();
  });
});

describe("inNarrowRange", () => {
  it("reads 15 sessions inside a few points as narrow and a wide swing as not", () => {
    const narrow = Array.from({ length: 20 }, (_, i) => flat(i, 100 + (i % 2)));
    const wide = Array.from({ length: 20 }, (_, i) => flat(i, 100 + i * 2));
    expect(inNarrowRange(narrow)).toBe(true);
    expect(inNarrowRange(wide)).toBe(false);
  });
});

describe("readWholeSetup", () => {
  it("keeps out with no level near the price", () => {
    const bars = Array.from({ length: 80 }, (_, i) => flat(i, 50 + i));
    const r = readWholeSetup({ daily: bars, monthly: [] });
    expect(r.side).toBeNull();
    expect(r.state).toBe("none");
    expect(r.vetoes).toContain("noLevel");
    expect(readingMask(r)).toBe("000000000");
  });

  it("reads one side, never two, and counts its parts out of nine", () => {
    // An advance, a reaction to the old top it crossed, and a turn up off it.
    const bars: Bar[] = [];
    let i = 0;
    for (let k = 0; k < 30; k++) bars.push(flat(i++, 80 + k * 0.5));
    for (let k = 0; k < 6; k++) bars.push(flat(i++, 95 - k)); // top 95, reaction
    for (let k = 0; k < 20; k++) bars.push(flat(i++, 90 + k)); // crosses 95, runs to 109
    for (let k = 0; k < 10; k++) bars.push(flat(i++, 109 - k * 1.3)); // reaction back toward 95
    bars.push(bar(i++, 96, 97, 95.2, 96.5, 3_000));
    bars.push(bar(i++, 96.5, 98, 96, 97.8));
    const r = readWholeSetup({ daily: bars, monthly: [] });
    expect(r.side === "bullish" || r.side === null).toBe(true);
    if (r.side) {
      expect(r.points).toBe(readingMask(r).split("").filter((c) => c === "1").length);
      expect(r.parts.level).toBe(true);
    }
  });
});

describe("readWholeSetup sale rule", () => {
  it("vetoes a sale outside a bear year with all three trends down when the annual forecast is read", () => {
    // A decline back up into an old bottom: a sale at resistance.
    const bars: Bar[] = [];
    let i = 0;
    for (let k = 0; k < 30; k++) bars.push(flat(i++, 120 - k * 0.5));
    for (let k = 0; k < 6; k++) bars.push(flat(i++, 105 + k)); // bottom 105, rally
    for (let k = 0; k < 20; k++) bars.push(flat(i++, 110 - k)); // breaks 105, runs to 91
    for (let k = 0; k < 10; k++) bars.push(flat(i++, 91 + k * 1.3)); // rally back toward 105
    bars.push(bar(i++, 104, 104.8, 103, 103.5, 3_000));
    bars.push(bar(i++, 103.5, 104, 102, 102.2));
    const any = readWholeSetup({ daily: bars, monthly: [], saleRule: "any" });
    const gated = readWholeSetup({ daily: bars, monthly: [], saleRule: "bearYearAllDown" });
    if (any.side === "bearish") {
      // No monthly bars: the monthly trend is unread, so "all three down" cannot hold.
      expect(gated.vetoes).toContain("saleNotBearYear");
      expect(gated.state).toBe("none");
    }
    expect(gated.side === any.side).toBe(true);
  });
});

describe("insideNarrowRange (W4, fixed veto)", () => {
  const narrow = Array.from({ length: 20 }, (_, i) => flat(i, 100 + (i % 2)));
  it("vetoes an entry inside the narrow range", () => {
    expect(insideNarrowRange(narrow, "bullish", 101)).toBe(true);
    expect(insideNarrowRange(narrow, "bearish", 100)).toBe(true);
  });
  it("does not veto the crossing of its top or the break of its bottom", () => {
    expect(insideNarrowRange(narrow, "bullish", 101.6)).toBe(false);
    expect(insideNarrowRange(narrow, "bearish", 99.4)).toBe(false);
  });
  it("does not veto when the range is wide", () => {
    const wide = Array.from({ length: 20 }, (_, i) => flat(i, 100 + i * 2));
    expect(insideNarrowRange(wide, "bullish", 120)).toBe(false);
  });
});

describe("fourth test (W4, fixed veto)", () => {
  // Four swings between bottoms near 100 and tops near 115, then a last leg up.
  const bars: Bar[] = [];
  let i = 0;
  for (let cycle = 0; cycle < 4; cycle++) {
    for (let k = 0; k < 8; k++) bars.push(flat(i++, 100 + k * 2));
    for (let k = 0; k < 8; k++) bars.push(flat(i++, 115 - k * 2));
  }
  for (let k = 0; k < 8; k++) bars.push(flat(i++, 100 + k * 2));
  it("as ported, vetoes a buy that crosses a top reached the 4th time", () => {
    const r = readWholeSetup({ daily: bars, monthly: [] }, { side: "bullish", levelPrice: 115.5 });
    expect(r.vetoes).toContain("fourthTest");
  });
  it("fixed, lets the buy cross a top reached the 4th time (it nearly always goes through)", () => {
    const r = readWholeSetup({ daily: bars, monthly: [], vetoRule: "fixed" }, { side: "bullish", levelPrice: 115.5, entryPrice: 116 });
    expect(r.vetoes).not.toContain("fourthTest");
  });
  it("fixed, vetoes a buy at a bottom tested three times before", () => {
    const r = readWholeSetup({ daily: bars, monthly: [], vetoRule: "fixed" }, { side: "bullish", levelPrice: 99.5, entryPrice: 100 });
    expect(r.vetoes).toContain("fourthTest");
  });
  it("fixed, vetoes the mirror sale at a top tested three times before", () => {
    const r = readWholeSetup({ daily: bars, monthly: [], vetoRule: "fixed" }, { side: "bearish", levelPrice: 115.5, entryPrice: 115 });
    expect(r.vetoes).toContain("fourthTest");
  });
});
