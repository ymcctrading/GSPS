import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { longStandingLevels, readSupport, secondOpinion, supportLines, supportTargets, type SupportInput } from "../engine";
import { answerText, horizonViews, pricesToWatch, secondOpinionText, supportVerdict } from "../view";

/**
 * Made-up prices. One old monthly low at 100 (2024-06), old monthly highs at
 * 140 (2023-06) and 170 (2022-06); the daily chart comes down to 100 in
 * November 2026. The allowance at 100 is about 4.97, the entry about 101.66.
 */
const A = threePoints(100);
const LINES = supportLines(100, "bullish");
const AS_OF = "2026-12-15";
const bar = (t: string, l: number, h: number, c: number, o = c): Bar => ({ t, o, h, l, c, v: 1 });

function monthsOf(special: Record<string, [number, number]>, from = 2021, to = "2026-11"): Bar[] {
  const out: Bar[] = [];
  for (let y = from; y <= 2026; y++) for (let m = 1; m <= 12; m++) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key > to) return out;
    const [l, h] = special[key] ?? [120, 121];
    out.push(bar(`${key}-01T05:00:00Z`, l, h, 120.5));
  }
  return out;
}
const MONTHS = monthsOf({ "2022-06": [120, 170], "2023-06": [120, 140], "2024-06": [100, 121] });

/** Weekday sessions at 120 to the end of October, then `tail` [low, high, close] from 2 November. */
function daysOf(tail: [number, number, number][], start = "2025-12-20"): Bar[] {
  const out: Bar[] = [];
  let i = 0;
  for (let d = new Date(`${start}T05:00:00Z`); i < tail.length; d = new Date(d.getTime() + 86_400_000)) {
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const t = d.toISOString();
    if (t < "2026-11-02") out.push(bar(t, 119, 121, 120));
    else out.push(bar(t, ...tail[i++]));
  }
  return out;
}
const FLAT: [number, number, number] = [107, 109, 108];
/** Low of `low` on 2 November, a close at `turnClose` the next day, then flat through 14 December. */
const tested = (low = 98, turnClose = 106): [number, number, number][] => [
  [low, 104, 101], [101.9, Math.max(turnClose, 106), turnClose], ...Array.from({ length: 29 }, () => FLAT),
];
const dip = (l: number, at = "15:00", c = Math.max(l, 101.5)) => bar(`${AS_OF}T${at}:00.000Z`, l, 108, c);
const read = (over: Partial<SupportInput> = {}) =>
  readSupport({ daily: daysOf(tested()), monthly: MONTHS, asOf: AS_OF, direction: "bullish", ...over })!;

describe("row 1: long-standing levels", () => {
  it("reads old monthly lows and highs, years' extremes and the record", () => {
    const levels = longStandingLevels(daysOf(tested()), MONTHS, AS_OF);
    expect(levels).toEqual(expect.arrayContaining([100, 140, 170]));
  });
  it("averages levels within 1% of each other", () => {
    const levels = longStandingLevels([], monthsOf({ "2022-06": [120, 170], "2023-06": [120, 140], "2023-12": [100.6, 121], "2024-06": [100, 121] }), AS_OF);
    expect(levels.some((l) => Math.abs(l - 100.3) < 1e-9)).toBe(true);
    expect(levels).not.toContain(100);
  });
  it("needs seven months in a row: a hole in the data makes no level", () => {
    // A low in the current year is only a level through the seven-month rule.
    const months = monthsOf({ "2026-06": [90, 121] });
    expect(longStandingLevels([], months, AS_OF)).toContain(90);
    expect(longStandingLevels([], months.filter((b) => !b.t.startsWith("2026-08")), AS_OF)).not.toContain(90);
  });
  it("does not know a low until three months have completed after it", () => {
    const months = monthsOf({ "2026-06": [90, 121] }, 2021, "2026-12");
    expect(longStandingLevels([], months, "2026-09-30")).not.toContain(90);
    expect(longStandingLevels([], months, "2026-10-01")).toContain(90);
  });
  it("ignores levels older than ten years", () => {
    expect(longStandingLevels([], monthsOf({ "2015-06": [60, 121], "2016-06": [70, 121] }, 2014), AS_OF)).toContain(70);
    expect(longStandingLevels([], monthsOf({ "2015-06": [60, 121], "2016-06": [70, 121] }, 2014), AS_OF)).not.toContain(60);
  });
  it("breaks on a close more than the allowance below, not at it", () => {
    const at = daysOf([...tested().slice(0, -1), [94, 107, 100 - A]]);
    expect(read({ daily: at }).answer).not.toBe("support_broken");
    const past = read({ daily: daysOf([...tested().slice(0, -1), [94, 107, 100 - A - 0.01]]) });
    expect(past.answer).toBe("support_broken");
    expect(past.lines!.support).toBe(100);
  });
  it("a broken support is not one again until a close at the turn price", () => {
    const back = (c: number) => daysOf([[94, 99, 94], [94, 99, 95], ...Array.from({ length: 28 }, () => [100.5, 104, 103] as [number, number, number]), [101, 106, c]]);
    expect(read({ daily: back(100 + A - 0.01) }).lines?.support).not.toBe(100);
    const taken = read({ daily: back(100 + A) });
    expect(taken.lines!.support).toBe(100);
    expect(taken.test).toBeNull(); // tested from the next session on
  });
});

describe("row 2: distance", () => {
  const priced = (c: number) => read({ sessionBars: [bar(`${AS_OF}T15:00:00Z`, c, c, c)] });
  it("labels at, near and between on their exact lines, and always gives the distance", () => {
    expect(priced(LINES.turn).distanceLabel).toBe("at");
    expect(priced(LINES.turn + 0.01).distanceLabel).toBe("near");
    expect(priced(100 + 5 * pricePoint(100)).distanceLabel).toBe("near");
    const far = priced(100 + 5 * pricePoint(100) + 0.01);
    expect(far.distanceLabel).toBe("between");
    expect(far.answer).toBe("between_levels");
    expect(far.distance).toBeCloseTo(5 * pricePoint(100) + 0.01);
  });
});

describe("row 3: held and turned", () => {
  const lowOn = (sessionsAgo: number) => {
    const tail = tested(98, 101.9);
    tail[tail.length - sessionsAgo] = [97, 107, 106];
    return daysOf(tail);
  };
  it("holds on the 14th day and not the 13th", () => {
    const daily = lowOn(10); // Tuesday 1 December
    expect(readSupport({ daily, monthly: MONTHS, asOf: "2026-12-14", direction: "bullish" })!.test).toMatchObject({ date: "2026-12-01", daysStood: 13, held: false });
    expect(read({ daily }).test).toMatchObject({ date: "2026-12-01", daysStood: 14, held: true });
  });
  it("turns on a close at the turn price, not a cent under", () => {
    const flat = (c: number) => daysOf([[98, 104, 101], [101, 106, c], ...Array.from({ length: 29 }, () => [102, 104.5, 103] as [number, number, number])]);
    expect(read({ daily: flat(100 + A) }).test!.turnedOn).toBe("2026-11-03");
    expect(read({ daily: flat(100 + A - 0.01) })).toMatchObject({ answer: "waiting_for_turn", test: { turnedOn: null, held: true } });
  });
  it("a lower low restarts the count, an equal one does not", () => {
    const again = (l: number) => { const t = tested(); t[25] = [l, 109, 108]; return daysOf(t); };
    expect(read({ daily: again(98) }).test!.date).toBe("2026-11-02");
    const lower = read({ daily: again(97.99) });
    expect(lower.test!.held).toBe(false);
    expect(lower.answer).toBe("waiting_to_hold");
  });
  it("a lower low within the session restarts it too", () => {
    const r = read({ sessionBars: [dip(101), dip(97, "15:15")] });
    expect(r).toMatchObject({ answer: "waiting_to_hold", triggeredBy: null, test: { extreme: 97, date: AS_OF, daysStood: 0 } });
  });
});

describe("row 4: entry", () => {
  it("is one scaled point above the support", () => {
    expect(LINES.entry).toBeCloseTo(100 + A / 3);
  });
  it("waits for the pullback, then is ready on the completed bar that reaches it", () => {
    expect(read().answer).toBe("waiting_for_pullback");
    expect(read({ sessionBars: [dip(LINES.entry + 0.01)] }).answer).toBe("waiting_for_pullback");
    expect(read({ sessionBars: [dip(LINES.entry)] })).toMatchObject({ answer: "ready", triggeredBy: `${AS_OF}T15:00:00.000Z` });
  });
  it("gives one trade per test", () => {
    const tail = tested();
    tail[20] = [101, 109, 108]; // pulled back on 30 November, after the 14 days
    const r = read({ daily: daysOf(tail), sessionBars: [dip(101)] });
    expect(r).toMatchObject({ answer: "waiting_to_hold", noTrade: "test_already_traded" });
    tail[20] = FLAT;
    tail[5] = [101, 109, 108]; // inside the 14 days: not a trade
    expect(read({ daily: daysOf(tail), sessionBars: [dip(101)] }).answer).toBe("ready");
  });
  it("ignores bars from another day", () => {
    expect(read({ sessionBars: [{ ...dip(101), t: "2026-12-16T15:00:00Z" }] }).answer).toBe("waiting_for_pullback");
  });
});

describe("row 5: stop", () => {
  it("is the allowance below", () => {
    expect(LINES.stop).toBeCloseTo(100 - A);
  });
  it("no trade once the test traded under it; a touch of it is still a test", () => {
    expect(read({ daily: daysOf(tested(LINES.stop - 0.01)), sessionBars: [dip(101)] })).toMatchObject({ answer: "waiting_to_hold", noTrade: "traded_past_stop" });
    expect(read({ daily: daysOf(tested(LINES.stop)), sessionBars: [dip(101)] }).answer).toBe("ready");
  });
});

describe("row 6: targets", () => {
  it("TP1 is the next old level that pays more than the risk, MTP the one after", () => {
    const risk = LINES.entry - LINES.stop;
    expect(supportTargets([], [LINES.entry + risk, 115, 140], LINES, "bullish")).toEqual({ tp1: 115, mtp: 140 });
    expect(supportTargets([], [104, 140, 170], LINES, "bullish")).toEqual({ tp1: 140, mtp: 170 });
  });
  it("waits when there is no such level", () => {
    expect(supportTargets([], [90, 100], LINES, "bullish")).toEqual({ tp1: null, mtp: null });
    const low = monthsOf({ "2024-06": [100, 101] }).map((b) => ({ ...b, h: 101, l: b.l === 100 ? 100 : 100.9 }));
    const daily = daysOf(tested()).map((b) => (b.t < "2026-11-02" ? { ...b, h: 107, l: 106, c: 106 } : b));
    const r = read({ monthly: low, daily, sessionBars: [dip(101)] });
    expect(r.targets.mtp).toBeNull();
    expect(r).toMatchObject({ answer: "waiting_for_pullback", noTrade: "no_target" });
  });
});

describe("no look-ahead", () => {
  it("later daily, monthly and session bars change nothing", () => {
    const base = read({ sessionBars: [dip(101)] });
    const wild = (t: string) => bar(t, 1, 999, 500);
    const later = read({
      daily: [...daysOf(tested()), wild(`${AS_OF}T05:00:00Z`), wild("2026-12-16T05:00:00Z")],
      monthly: [...MONTHS, wild("2026-12-01T05:00:00Z"), wild("2027-01-01T05:00:00Z")],
      sessionBars: [dip(101), wild("2026-12-16T15:00:00Z")],
    });
    expect(later).toEqual(base);
  });
});

describe("row 9: second opinion", () => {
  const input = (sessionBars?: Bar[]): SupportInput => ({ daily: daysOf(tested()), monthly: MONTHS, asOf: AS_OF, direction: "bullish", sessionBars });
  it("needs a trade above the line, not at it", () => {
    const at = secondOpinion(input([bar(`${AS_OF}T15:00:00Z`, 108, 109, 109)]));
    expect(at).toEqual([{ sessions: 20, line: 109, started: false }, { sessions: 55, line: 121, started: false }]);
    expect(secondOpinionText(at)[0]).toBe("20-day: not yet, needs $109.00.");
    const over = secondOpinion(input([bar(`${AS_OF}T15:00:00Z`, 108, 109.01, 109)]));
    expect(over[0].started).toBe(true);
    expect(secondOpinionText(over)[0]).toBe("20-day: a trend has started.");
  });
  it("without the session's bars, reads the last completed session", () => {
    const tail = tested();
    tail[tail.length - 1] = [107, 110, 108];
    expect(secondOpinion({ ...input(), daily: daysOf(tail) })[0]).toEqual({ sessions: 20, line: 109, started: true });
  });
});

describe("row 10: the verdict", () => {
  const ready = read({ sessionBars: [dip(101)] });
  it("Execute needs both ready and 7", () => {
    expect(supportVerdict(ready, 7)).toEqual({ verdict: "Execute", reason: null, studyOnly: false });
    expect(supportVerdict(ready, 6).verdict).toBe("Watch");
    expect(supportVerdict(ready, 2)).toMatchObject({ verdict: "Watch", reason: expect.stringContaining("the score is 2") });
    expect(supportVerdict(read(), 9).verdict).toBe("Watch");
    expect(supportVerdict(read(), 3).verdict).toBe("Reject");
  });
});

describe("row 11: shorts mirror", () => {
  // Reflect every price about 100, so the old low becomes an old high at the same price.
  const flip = (bars: Bar[]) => bars.map((b) => ({ ...b, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
  it("gives the reflected prices and the same answers", () => {
    for (const sessionBars of [[], [dip(101)], [dip(97)]]) {
      const long = read({ sessionBars });
      const short = readSupport({ daily: flip(daysOf(tested())), monthly: flip(MONTHS), asOf: AS_OF, direction: "bearish", sessionBars: flip(sessionBars) })!;
      expect(short.answer).toBe(long.answer);
      expect(short.lines!.support).toBe(100);
      expect(short.lines!.entry).toBeCloseTo(200 - long.lines!.entry);
      expect(short.lines!.stop).toBeCloseTo(200 - long.lines!.stop);
      expect(short.test!.extreme).toBeCloseTo(200 - long.test!.extreme);
      expect(supportVerdict(short, 7).studyOnly).toBe(true);
    }
  });
});

describe("row 11: short targets", () => {
  it("are the next old levels below that pay more than the risk", () => {
    expect(supportTargets([], [60, 85, 96, 110], supportLines(100, "bearish"), "bearish")).toEqual({ tp1: 85, mtp: 60 });
  });
});

describe("rows 7 and 8, and the prices to watch", () => {
  it("every answer says what it waits for and lists every price", () => {
    const input: SupportInput = { daily: daysOf(tested()), monthly: MONTHS, asOf: AS_OF, direction: "bullish" };
    const r = read();
    const breakouts = secondOpinion(input);
    expect(answerText(r)).toBe(`Wait for the pullback to $${LINES.entry.toFixed(2)}.`);
    expect(pricesToWatch(r, breakouts).map((p) => p.id)).toEqual(expect.arrayContaining(["support", "turn", "entry", "wrong", "tp1", "mtp", "high_20", "high_55"]));
    const views = horizonViews(input, r, breakouts);
    expect(views.map((v) => v.days)).toEqual([7, 30, 90]);
    expect(views[0].prices).toEqual([{ label: "Entry", price: r.lines!.entry }]);
    expect(views[1].prices[0].label).toBe("20-day high");
  });
  it("too little history gives no reading", () => {
    expect(readSupport({ daily: daysOf(tested()).slice(-29), monthly: MONTHS, asOf: AS_OF, direction: "bullish" })).toBeNull();
  });
});
