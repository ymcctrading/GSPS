import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import type { GannEntryTrigger } from "@/lib/gann/entryTrigger";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { completedWeeks, lastOneBarTurn, monthsOf, threeDayChart } from "@/lib/scoring/nine/chart";
import {
  anglePoint,
  comingTest,
  inTopQuarter,
  lighterVolumePoint,
  marketPoint,
  monthAndWeekPoint,
  ninePointScore,
  NINE_POINT_KEYS,
  pullbackPoint,
  readNinePoints,
  strongClosePoint,
  timeCountPoint,
} from "@/lib/scoring/nine/points";
import { nineVerdict, planLevelOf, reachOf, readNineSetup } from "@/lib/scoring/nine/setup";

const DAY = 86_400_000;
/** Weekday sessions from `from`, one bar per middle price, each `half` either side. */
function daily(from: string, mids: readonly number[], opts: { half?: number; v?: (i: number) => number } = {}): Bar[] {
  const half = opts.half ?? 0.5;
  const out: Bar[] = [];
  let t = Date.parse(`${from}T05:00:00Z`);
  for (let i = 0; i < mids.length; t += DAY) {
    const wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push({ t: new Date(t).toISOString(), o: mids[i], h: mids[i] + half, l: mids[i] - half, c: mids[i], v: opts.v?.(i) ?? 100 });
    i++;
  }
  return out;
}
const next = (bars: Bar[]) => new Date(Date.parse(bars[bars.length - 1].t) + DAY).toISOString().slice(0, 10);
const bar = (date: string, o: number, h: number, l: number, c: number, v = 100): Bar => ({ t: `${date}T05:00:00Z`, o, h, l, c, v });

// Up to 104, down to 101, up through 104: a top at 104.5, a bottom at 100.5.
const ZIGZAG = [100, 101, 102, 103, 104, 103, 102, 101, 102, 103, 104];

describe("the 3-day chart (table rows 1 and 4)", () => {
  it("takes three higher highs and higher lows to turn up, three lower to turn down", () => {
    const c = threeDayChart(daily("2026-01-05", ZIGZAG));
    expect(c.pivots.map((p) => [p.kind, p.price])).toEqual([["top", 104.5], ["bottom", 100.5]]);
    expect(c.trend).toBeNull();
  });
  it("turns up only when a high crosses the last top, and down when a low breaks the last bottom", () => {
    const up = daily("2026-01-05", [...ZIGZAG, 105]);
    expect(threeDayChart(up).trend).toBe("up");
    expect(marketPoint(up)).toBe(true);
    const down = daily("2026-01-05", [...ZIGZAG, 105, 103, 101, 99]);
    expect(threeDayChart(down).trend).toBe("down");
    expect(marketPoint(down)).toBe(false);
  });
  it("touching the top is not crossing it", () => {
    expect(threeDayChart(daily("2026-01-05", [...ZIGZAG, 104])).trend).toBeNull();
  });
  it("two days don't turn it, and an inside day starts the count again", () => {
    expect(threeDayChart(daily("2026-01-05", [100, 101, 102, 103, 102, 101])).pivots).toEqual([]);
    const bars = daily("2026-01-05", [100, 101, 102, 103, 102, 101, 101, 100, 99]);
    expect(threeDayChart(bars).pivots).toEqual([]);
  });
  it("a market that can't be read is null, not false", () => {
    expect(marketPoint(null)).toBeNull();
    expect(marketPoint([])).toBeNull();
  });
});

describe("time counts (table row 2)", () => {
  const flat = daily("2025-01-02", Array(250).fill(100));
  const withHigh = flat.map((b) => (b.t.startsWith("2025-03-12") ? { ...b, h: 130 } : b.t.startsWith("2025-06-18") ? { ...b, l: 70 } : b));
  it("lands within 3 calendar days of a year count, not 4", () => {
    for (const d of ["2026-03-09", "2026-03-12", "2026-03-15", "2026-06-18"]) expect(timeCountPoint(withHigh, d, "yearsOnly")).toBe(true);
    for (const d of ["2026-03-08", "2026-03-16"]) expect(timeCountPoint(withHigh, d, "yearsOnly")).toBe(false);
  });
  it("the month counts are only in the full list", () => {
    // 15 months from 2025-03-12.
    expect(timeCountPoint(withHigh, "2026-06-12", "full")).toBe(true);
    expect(timeCountPoint(withHigh, "2026-06-12", "yearsOnly")).toBe(false);
  });
  it("a day the month lacks counts as its last", () => {
    const leap = daily("2024-01-02", Array(250).fill(100)).map((b) => (b.t.startsWith("2024-02-29") ? { ...b, h: 130 } : b));
    expect(timeCountPoint(leap, "2025-03-03", "yearsOnly")).toBe(true);
    expect(timeCountPoint(leap, "2025-03-04", "yearsOnly")).toBe(false);
  });
  it("no bars is null", () => expect(timeCountPoint([], "2026-01-05")).toBeNull());
});

describe("month and week (table row 3)", () => {
  const rising = daily("2026-01-05", Array.from({ length: 80 }, (_, i) => 100 + i * 0.5));
  it("passes when the last completed month and week both turned up", () => {
    expect(monthAndWeekPoint(rising, next(rising))).toBe(true);
  });
  it("fails when the last completed week turned down, and ignores the week in progress", () => {
    const falling = daily("2026-01-05", [...Array.from({ length: 75 }, (_, i) => 100 + i * 0.5), 130, 128, 126, 124, 122]);
    const monday = "2026-04-27";
    expect(next(falling) <= monday).toBe(true);
    expect(monthAndWeekPoint(falling, monday)).toBe(false);
    // Read on that week's Friday, it is still in progress.
    expect(completedWeeks(falling, "2026-04-24")).toHaveLength(15);
    expect(monthAndWeekPoint(falling, "2026-04-24")).toBe(true);
  });
  it("skips an inside bar, and is null with one bar", () => {
    const m = [{ h: 10, l: 5 }, { h: 12, l: 6 }, { h: 11, l: 7 }] as Bar[];
    expect(lastOneBarTurn(m)).toBe("up");
    expect(lastOneBarTurn(m.slice(0, 1))).toBeNull();
  });
  it("months roll up by calendar month", () => {
    const m = monthsOf(daily("2026-01-29", [100, 105, 95, 101]));
    expect(m.map((x) => [x.month, x.h, x.l, x.c])).toEqual([["2026-01", 105.5, 99.5, 105], ["2026-02", 101.5, 94.5, 101]]);
  });
});

describe("the coming test of the level (table row 5)", () => {
  const touch = (days: Record<number, number>, n = 60) => daily("2026-01-05", Array.from({ length: n }, (_, i) => days[i] ?? 110));
  const old = { price: 100, since: "2026-01-05", crossed: true };
  it("no touch since it was crossed makes the coming one the first", () => {
    expect(comingTest(touch({}), old, 1)).toBe(1);
    expect(comingTest(touch({}), { ...old, since: null }, 1)).toBe(1);
  });
  it("each touch 10 sessions after the last is a new test", () => {
    expect(comingTest(touch({ 5: 101 }), old, 1)).toBe(2);
    expect(comingTest(touch({ 5: 101, 20: 101, 35: 101 }), old, 1)).toBe(4);
  });
  it("nine sessions away is the same test, ten a new one", () => {
    expect(comingTest(touch({ 5: 101, 15: 101 }, 40), old, 1)).toBe(2);
    expect(comingTest(touch({ 5: 101, 16: 101 }, 40), old, 1)).toBe(3);
  });
  it("price still at the level is that test, not the next", () => {
    expect(comingTest(touch({ 59: 101 }), old, 1)).toBe(1);
  });
  it("within one point is a touch, further is not", () => {
    expect(comingTest(touch({ 5: 101.5 }), old, 1)).toBe(2);
    expect(comingTest(touch({ 5: 101.6 }), old, 1)).toBe(1);
  });
  it("an old bottom's own making is its first test; an old top's crossing is not one", () => {
    const bars = touch({ 0: 100.4 });
    const since = bars[0].t;
    expect(comingTest(bars, { price: 100, since, crossed: false }, 1)).toBe(2);
    expect(comingTest(bars, { price: 100, since, crossed: true }, 1)).toBe(1);
  });
});

describe("volume on the pullback (table row 6)", () => {
  const bars = (reaction: number) => daily("2026-01-05", [103, 102, 101, 100, ...ZIGZAG.slice(1), 105, 106, 105, 104, 103], { v: (i) => (i > 15 ? reaction : 100) });
  it("needs less volume since the last top than on the advance before it", () => {
    for (const [v, want] of [[90, true], [100, false], [110, false]] as const) {
      const b = bars(v);
      const chart = threeDayChart(b);
      expect(chart.pivots.at(-1)?.kind).toBe("top");
      expect(lighterVolumePoint(b, chart)).toBe(want);
    }
  });
  it("no top yet is null", () => {
    const b = daily("2026-01-05", [100, 101]);
    expect(lighterVolumePoint(b, threeDayChart(b))).toBeNull();
  });
});

describe("the pullback's limit (table row 7)", () => {
  // 52 weeks and more: a low, a first pullback of 5 (3 sessions), then the last one.
  const lead = Array.from({ length: 280 }, (_, i) => (i < 40 ? 120 - i : 80 + (i - 40) * 0.1));
  const at = lead[279];
  const first = [1, 2, 3, 4, 2, 0, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8].map((d) => at + d);
  const run = (last: number[]) => daily("2025-01-06", [...lead, ...first, ...last.map((d) => at + 8 + d)]);
  const read = (last: number[]) => {
    const b = run(last);
    return pullbackPoint(b, next(b), threeDayChart(b), 1);
  };
  it("passes no larger and no longer than the largest before it", () => expect(read([-1, -2, -4])).toBe(true));
  it("passes up to one point larger, fails beyond", () => {
    expect(read([-2, -4, -6])).toBe(true);
    expect(read([-2, -4, -6.2])).toBe(false);
  });
  it("fails when it has run longer in days", () => expect(read([-1, -1.5, -2, -2.5, -3, -3.5, -4])).toBe(false));
  it("no earlier pullback scores 0, and under 52 weeks is null", () => {
    const b = daily("2025-01-06", [...lead, ...[1, 2, 3, 4, 3, 2, 1].map((d) => at + d)]);
    expect(pullbackPoint(b, next(b), threeDayChart(b), 1)).toBe(false);
    const short = b.slice(-200);
    expect(pullbackPoint(short, next(short), threeDayChart(short), 1)).toBeNull();
  });
});

describe("the 45-degree line (table row 8)", () => {
  const month = (m: string, l: number, c: number) => [bar(`${m}-03`, l + 5, l + 10, l, l + 5), bar(`${m}-27`, l + 5, l + 10, l + 1, c)];
  const u = pricePoint(100);
  const series = (close: number, mayLow = 105) => [
    ...month("2026-01", 110, 112), ...month("2026-02", 100, 104), ...month("2026-03", 103, 108),
    ...month("2026-04", 104, 108), ...month("2026-05", mayLow, 109), bar("2026-06-30", 110, 120, 104, close),
  ];
  // From February's low: March to May complete and all of June is 4 months on, less the first.
  it("allows one point under the line and no more", () => {
    const line = 100 + 4 * u;
    expect(anglePoint(series(line - u + 0.01), "2026-07-01", u)).toBe(true);
    expect(anglePoint(series(line - u - 0.01), "2026-07-01", u)).toBe(false);
  });
  it("the bottom must have stood 3 months, and a break of it by 3 points ends it", () => {
    expect(anglePoint(series(110), "2026-05-29", u)).toBeNull();
    expect(anglePoint(series(110, 100 - 3 * u - 0.01), "2026-07-01", u)).toBeNull();
  });
});

describe("strongest and closing strong (table row 9)", () => {
  const peers = new Map([["A", 0.9], ["B", 0.8], ["C", 0.7], ["D", 0.6]]);
  it("counts the stock itself among the scan and passes the top quarter only", () => {
    expect(inTopQuarter(0.9, peers, "A")).toBe(true);
    expect(inTopQuarter(0.8, peers, "B")).toBe(false);
    expect(inTopQuarter(0.8, new Map(), "B")).toBeNull();
  });
  it("needs last year's high and a close above the middle of the day", () => {
    const s = (c: number) => [bar("2025-06-02", 90, 100, 80, 90), bar("2026-01-05", 95, 98, 90, c)];
    expect(strongClosePoint(s(95), "2026-01-06", "X", new Map([["Y", 0.5], ["Z", 0.4], ["W", 0.3]]))).toBe(true);
    expect(strongClosePoint(s(94), "2026-01-06", "X", new Map([["Y", 0.5]]))).toBe(false);
    expect(strongClosePoint(s(95).slice(1), "2026-01-06", "X", peers)).toBeNull();
    expect(strongClosePoint(s(95), "2026-01-06", "X", null)).toBeNull();
  });
});

describe("the nine together", () => {
  const input = { symbol: "X", daily: daily("2025-01-06", Array.from({ length: 300 }, (_, i) => 100 + i * 0.1)), market: null, level: null, peers: null, wholeMarketVolume: false };
  it("never reads a bar on or after the session", () => {
    const sessionDay = next(input.daily);
    const clean = readNinePoints({ ...input, sessionDay });
    const later = [...input.daily, bar(sessionDay, 1, 900, 0.5, 1, 9e9), bar("2027-01-04", 1, 900, 0.5, 1)];
    expect(readNinePoints({ ...input, daily: later, sessionDay })).toEqual(clean);
  });
  it("scores only what passed: unread is 0", () => {
    const none = readNinePoints({ ...input, daily: [], sessionDay: "2026-01-06" });
    expect(Object.values(none).every((v) => v === null)).toBe(true);
    expect(ninePointScore(none)).toBe(0);
    expect(ninePointScore(Object.fromEntries(NINE_POINT_KEYS.map((k) => [k, true])) as typeof none)).toBe(9);
    expect(ninePointScore({ ...none, market: true, angle: false })).toBe(1);
  });
  it("the volume point waits for whole-market volume", () => {
    expect(readNinePoints({ ...input, sessionDay: next(input.daily) }).lighterVolume).toBeNull();
  });
});

describe("the gates", () => {
  const gates = { reach: "quarter" as const, indicationShown: true, tp1BeyondRisk: true, holds: [] as string[] };
  it("Execute at 7 with every gate, Watch at 4", () => {
    expect([9, 7, 6, 4, 3, 0].map((s) => nineVerdict(s, gates))).toEqual(["Execute", "Execute", "Watch", "Watch", "Reject", "Reject"]);
    expect(nineVerdict(8, { ...gates, reach: "half" })).toBe("Execute");
  });
  it("any other failed gate holds it to Watch; only reach failing rests it", () => {
    for (const g of [{ indicationShown: false }, { tp1BeyondRisk: false }, { holds: ["dataLag"] }, { reach: null }]) expect(nineVerdict(9, { ...gates, ...g })).toBe("Watch");
    expect(nineVerdict(9, { ...gates, reach: "beyond" })).toBe("Resting");
    expect(nineVerdict(9, { ...gates, reach: "beyond", holds: ["dataLag"] })).toBe("Watch");
  });
  it("reach is the distance either way in the average range", () => {
    expect([99, 98.9, 98, 97.9, 101, 102.1].map((p) => reachOf(p, 100, 4))).toEqual(["quarter", "half", "half", "beyond", "quarter", "beyond"]);
    for (const [p, r] of [[null, 4], [100, null], [100, 0], [NaN, 4], [0, 4]] as const) expect(reachOf(p, 100, r)).toBeNull();
  });
});

describe("planLevelOf and readNineSetup", () => {
  const sessions = daily("2026-01-05", [95, 100, 95, 95, 110, 111, 85, 112, 113]);
  const three = threePoints(100);
  const top = { kind: "reaction", direction: "bullish", level: 100, formedAt: sessions[1].t, pivot: { kind: "top" } } as unknown as GannEntryTrigger;
  it("an old top stands from the last close that crossed it by 3 points", () => {
    expect(100 + three).toBeLessThan(110);
    expect(planLevelOf(top, sessions)).toEqual({ price: 100, since: sessions[7].t, crossed: true });
    expect(planLevelOf(top, sessions.slice(0, 6)).since).toBe(sessions[4].t);
  });
  it("an old bottom stands from its making; a crossing not yet closed has no date", () => {
    const bottom = { ...top, pivot: { kind: "bottom" } } as unknown as GannEntryTrigger;
    expect(planLevelOf(bottom, sessions)).toEqual({ price: 100, since: sessions[1].t, crossed: false });
    const crossing = { ...top, kind: "crossing", held: false, crossedAt: sessions[4].t } as unknown as GannEntryTrigger;
    expect(planLevelOf(crossing, sessions)).toEqual({ price: 100, since: null, crossed: true });
  });
  const held = { score: 9, outputState: "Watch", breakdown: [{ key: "dataLag", passed: false }, { key: "ok", passed: true }] } as never;
  const base = { trigger: top, sessions, levels: { entry: 100, stopLoss: 97, takeProfit1: 103.1 }, indicationShown: true, held };
  it("reads the holds and whether TP1 pays more than the risk", () => {
    expect(readNineSetup(base)).toMatchObject({ holds: ["dataLag"], tp1BeyondRisk: true, rejected: false });
    expect(readNineSetup({ ...base, levels: { entry: 100, stopLoss: 97, takeProfit1: 103 } })?.tp1BeyondRisk).toBe(false);
  });
  it("buys with a plan only", () => {
    expect(readNineSetup({ ...base, trigger: { ...top, direction: "bearish" } as GannEntryTrigger })).toBeNull();
    expect(readNineSetup({ ...base, levels: null })).toBeNull();
    expect(readNineSetup({ ...base, trigger: null })).toBeNull();
  });
});
