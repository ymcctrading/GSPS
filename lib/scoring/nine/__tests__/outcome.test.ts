import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { nineFill, nineWalks } from "@/lib/scoring/nine/outcome";

const DAY = "2026-12-29";
const at = (i: number, every: number) => new Date(Date.parse(`${DAY}T14:30:00Z`) + i * every * 60_000).toISOString();
type P = [number, number, number, number];
const bars = (every: number, ps: P[]): Bar[] => ps.map(([o, h, l, c], i) => ({ t: at(i, every), o, h, l, c, v: 1 }));
/** 20 sessions with a true range of 4, and an old high far overhead. */
const daily: Bar[] = Array.from({ length: 21 }, (_, i) => ({ t: new Date(Date.parse("2026-12-01T05:00:00Z") + i * 86_400_000).toISOString(), o: 100, h: i === 0 ? 200 : 102, l: 98, c: 100, v: 1 }));

describe("the fill", () => {
  const plan = { entry: 100, stop: 97, tp1: 106, indicationShown: true, prior: [] };
  const calm: P = [103, 103, 102.9, 103];
  it("is the first price after the closed bar that reached the entry", () => {
    expect(nineFill({ ...plan, bars: bars(15, [calm, [103, 103, 99.9, 100.5], [100.7, 101, 100, 101]]) })).toEqual({ price: 100.7, at: at(2, 15) });
  });
  it("never when price stays away, or the stop goes first", () => {
    expect(nineFill({ ...plan, bars: bars(15, [calm, calm, calm]) })).toBeNull();
    expect(nineFill({ ...plan, bars: bars(15, [calm, [103, 103, 96, 96.5], [100, 101, 99, 100]]) })).toBeNull();
  });
  it("not when the session's last bar is the one that confirms", () => {
    expect(nineFill({ ...plan, bars: bars(15, [calm, [103, 103, 99.9, 100.5]]) })).toBeNull();
  });
  it("not at or past the first target or the stop", () => {
    for (const o of [106, 107, 97, 96]) expect(nineFill({ ...plan, bars: bars(15, [[103, 103, 99.9, 100.5], [o, o, o, o]]) })).toBeNull();
  });
  it("a crossing not yet made has to be made first", () => {
    const touched = bars(15, [[99, 99.5, 98.5, 99], [99, 99.5, 98.5, 99], [99, 99.5, 98.5, 99]]);
    expect(nineFill({ ...plan, indicationShown: false, bars: touched })).toBeNull();
  });
});

describe("the table's result rows", () => {
  const walk = (ps: P[], o: Partial<{ entry: number; stop: number; tp1: number }> = {}) =>
    nineWalks({ sessionDay: DAY, fill: { price: 100, at: at(0, 1) }, entry: 100, stop: 97, tp1: 110, mtp: 120, minutes: bars(1, ps), daily, ...o })!;
  it("the approved example: $101.50 counts, $100.40 has faded", () => {
    const run: P[] = [[100, 100, 99.5, 100], [100, 101.9, 100, 101.9]];
    // The high of 102 starts the raised stop, so today's stops show the row itself.
    expect(walk([...run, [101.9, 102, 101.4, 101.5]]).today.result).toBe("working_towards");
    expect(walk([...run, [101.9, 102, 100.4, 100.4]]).today.result).toBe("not_true");
  });
  it("exactly halfway, or a gain no bigger than costs, doesn't count", () => {
    expect(walk([[100, 102, 100, 101]]).today.result).toBe("not_true");
    expect(walk([[100, 100.04, 99.9, 100.04]]).today.result).toBe("not_true");
    expect(walk([[100, 100.05, 99.9, 100.05]]).today.result).toBe("working_towards");
  });
  it("the raised stop: a range of 4 and the 1/2 start sell at 101 after 102", () => {
    const w = walk([[100, 102, 100, 102], [102, 102, 100.2, 100.3]]);
    expect(w.half).toMatchObject({ result: "raised_stop_profit" });
    expect(w.half.net).toBeCloseTo(0.96, 6);
    expect(w.half.r).toBeCloseTo(0.32, 6);
    expect(w.today.result).toBe("not_true");
  });
  it("the 1/4 start moves at 101, the 1/2 start not yet", () => {
    const w = walk([[100, 101, 100, 101], [101, 101, 100.2, 100.3]]);
    expect(w.quarter.result).toBe("raised_stop_profit");
    expect(w.quarter.net).toBeCloseTo(0.46, 6);
    expect(w.half.result).toBe("not_true");
  });
  it("TP1 reached before the stop, whatever came after", () => {
    const w = walk([[100, 103, 100, 103], [103, 103.2, 102.5, 103], [103, 103, 95, 95]], { tp1: 103 });
    expect(w.today.result).toBe("tp1");
    expect(w.half.result).toBe("tp1");
  });
  it("one bar that touches both is the stop", () => {
    expect(walk([[100, 111, 96, 100]]).today).toMatchObject({ result: "not_true" });
  });
  it("stopped out is not true, at the open when it gaps through", () => {
    expect(walk([[100, 100.5, 96.9, 97]]).today.net).toBeCloseTo(-3.04, 6);
    expect(walk([[100, 100.5, 99, 99], [95, 95, 95, 95]]).today.net).toBeCloseTo(-5.04, 6);
  });
  it("needs the average range and the minutes", () => {
    const base = { sessionDay: DAY, fill: { price: 100, at: at(0, 1) }, entry: 100, stop: 97, tp1: 110, mtp: null };
    expect(nineWalks({ ...base, minutes: [], daily })).toBeNull();
    expect(nineWalks({ ...base, minutes: bars(1, [[100, 100, 100, 100]]), daily: daily.slice(-10) })).toBeNull();
  });
  it("reads nothing before the fill, and no daily bar from the session on", () => {
    const base = { sessionDay: DAY, fill: { price: 100, at: at(1, 1) }, entry: 100, stop: 97, tp1: 110, mtp: 120, daily };
    const minutes = bars(1, [[100, 115, 90, 100], [100, 101, 100, 100.9]]);
    const w = nineWalks({ ...base, minutes });
    expect(w?.today.result).toBe("working_towards");
    const own: Bar = { t: `${DAY}T05:00:00Z`, o: 1, h: 900, l: 1, c: 1, v: 1 };
    expect(nineWalks({ ...base, minutes, daily: [...daily, own], monthly: [{ ...own, t: "2026-12-01T05:00:00Z" }] })).toEqual(w);
  });
});
