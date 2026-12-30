import { describe, expect, it } from "vitest";
import { threePoints } from "@/lib/gann/pointScale";
import { readOptionTiming, type OptionTimingRule } from "@/lib/options/optionTiming";
import type { Bar } from "@/lib/types";

/** Weekday sessions through `points` ([sessions, price] legs), highs and lows 0.2 either side. */
function path(start: number, legs: [number, number][], half = 0.2): Bar[] {
  const closes = [start];
  for (const [n, to] of legs) {
    const from = closes[closes.length - 1];
    for (let i = 1; i <= n; i++) closes.push(from + ((to - from) * i) / n);
  }
  const d = new Date("2026-01-05T05:00:00Z");
  return closes.map((c) => {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    const t = d.toISOString();
    d.setUTCDate(d.getUTCDate() + 1);
    return { t, o: c, h: c + half, l: c - half, c, v: 1000 };
  });
}
const rules = (b: Bar[], type: "call" | "put", trend: "bullish" | "bearish" | null = null): OptionTimingRule[] => readOptionTiming(b, type, trend).map((s) => s.rule);

/** The same path upside down about $100, for the mirror. Scaled points differ a little at the flipped price, so near misses leave room. */
const flip = (b: Bar[]): Bar[] => b.map((x) => ({ ...x, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));

const both = (name: string, rule: OptionTimingRule, bars: Bar[], fires: boolean, trend: "bullish" | null = null) =>
  it(name, () => {
    expect(rules(bars, "call", trend).includes(rule)).toBe(fires);
    expect(rules(flip(bars), "put", trend && "bearish").includes(rule)).toBe(fires);
  });

describe("repeated level (rule 5)", () => {
  both("buys the second test 4 weeks after the first", "repeated_level", path(110, [[8, 100], [12, 112], [12, 100.5], [4, 102.5]]), true);
  both("waits when the tests are under 4 weeks apart", "repeated_level", path(110, [[8, 100], [6, 112], [6, 100.5], [4, 102.5]]), false);
  both("buys the third test", "repeated_level", path(110, [[8, 100], [10, 112], [10, 100.5], [10, 112], [10, 100.2], [4, 102.5]]), true);
  both("never buys the fourth test", "repeated_level", path(110, [[8, 100], [10, 112], [10, 100.5], [10, 112], [10, 100.2], [10, 112], [10, 100.4], [4, 102.5]]), false);
  both("is stale once the turn is more than 5 sessions old", "repeated_level", path(110, [[8, 100], [12, 112], [12, 100.5], [12, 106]]), false);
});

describe("old level crossed (rule 6)", () => {
  const base = (n: number): [number, number][] => Array.from({ length: n }, (_, i): [number, number] => [1, i % 2 ? 100.5 : 100]);
  const line = 100.7 + threePoints(100.7);
  both("buys the first close 3 points over a 4-week range", "old_level_crossed", path(100, [...base(25), [1, line + 0.1]]), true);
  both("waits for the full 3 points", "old_level_crossed", path(100, [...base(25), [1, line - 0.1]]), false);
  both("needs 4 weeks of range", "old_level_crossed", path(100, [...base(14), [1, line + 0.1]]), false);
  both("reads a crossing that took several sessions", "old_level_crossed", path(100, [...base(25), [3, line + 0.3]]), true);
});

describe("third turn (rule 7)", () => {
  it("buys a put on a third, lower top that turns down, and no call on the turn alone", () => {
    const bars = path(112, [[8, 100], [8, 110], [8, 101], [8, 110], [5, 104], [4, 106]]);
    expect(rules(flip(bars), "put")).toContain("third_turn");
    expect(rules(bars, "call")).not.toContain("third_turn");
  });
  both("does not buy a third bottom that is lower", "third_turn", path(112, [[8, 100], [8, 110], [8, 101], [8, 110], [8, 99], [4, 101]]), false);
  both("buys the close over the last top after a second higher bottom", "third_turn", path(112, [[8, 100], [14, 110], [10, 103], [8, 111.5]]), true);
  both("waits while the last top still stands", "third_turn", path(112, [[8, 100], [14, 110], [10, 103], [6, 108]]), false);
});

describe("months at one level (rule 8)", () => {
  const swings = (n: number): [number, number][] => Array.from({ length: n }, (_, i): [number, number] => [8, i % 2 ? 101 : 107]);
  both("buys the close outside a range held 2 months", "months_at_level", path(110, [[6, 100], [8, 108], [8, 101], ...swings(4), [6, 109]]), true);
  both("needs the 2 months", "months_at_level", path(110, [[6, 100], [8, 108], [8, 101], [6, 109]]), false);
});

describe("pullback to the old level (rule 9)", () => {
  both("buys the pullback that holds", "pullback_to_level", path(95, [[6, 100], [12, 92], [16, 112], [8, 101]]), true);
  both("not when the top was under 4 weeks old at the crossing", "pullback_to_level", path(95, [[6, 100], [6, 92], [6, 112], [8, 106], [4, 112], [6, 101]]), false);
  both("not while price is still above it", "pullback_to_level", path(95, [[6, 100], [12, 92], [16, 112], [5, 106]]), false);
  both("not once a close goes under it", "pullback_to_level", path(95, [[6, 100], [12, 92], [16, 112], [9, 99]]), false);
});

describe("with the main trend only (rules 10 and 11)", () => {
  const five = (5 * threePoints(110.2)) / 3;
  both("buys a 5-point reaction", "reaction_in_trend", path(90, [[3, 85], [16, 110], [2, 110.2 - five - 0.05]]), true, "bullish");
  both("waits for the 5 points", "reaction_in_trend", path(90, [[3, 85], [16, 110], [2, 110.2 - five + 1.6]]), false, "bullish");
  both("buys at 45% given back", "half_giveback", path(90, [[3, 85], [16, 110], [3, 98.86]]), true, "bullish");
  both("not at 35%", "half_giveback", path(90, [[3, 85], [16, 110], [3, 101.4]]), false, "bullish");
  both("not at 55%", "half_giveback", path(90, [[3, 85], [16, 110], [3, 96.3]]), false, "bullish");
  it("needs the main trend on its side", () => {
    const bars = path(90, [[3, 85], [16, 110], [3, 98.86]]);
    for (const t of ["bearish", null] as const) expect(rules(bars, "call", t)).not.toContain("half_giveback");
  });
});

describe("safety", () => {
  it("reads nothing from a short or broken record", () => {
    expect(readOptionTiming([], "call", "bullish")).toEqual([]);
    const bars = path(90, [[3, 85], [16, 110], [3, 98.86]]);
    bars[4] = { ...bars[4], l: NaN };
    expect(readOptionTiming(bars, "call", "bullish")).toEqual([]);
  });
  it("never lets a later bar change an earlier reading", () => {
    const bars = path(110, [[8, 100], [12, 112], [12, 100.5], [4, 102.5], [10, 90]]);
    const then = readOptionTiming(bars.slice(0, 37), "call", null);
    expect(then.map((s) => s.rule)).toContain("repeated_level");
    expect(readOptionTiming(bars.slice(0, 37).map((b) => ({ ...b })), "call", null)).toEqual(then);
  });
});
