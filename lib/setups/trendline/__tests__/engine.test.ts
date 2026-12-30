import { describe, expect, it } from "vitest";
import reference from "./reference.json";
import { madeUpBars, runHistory, toDays } from "./harness";
import {
  applyBar, closeSession, confirmClose, confirmEarly, fallingLine, openSetup, rescale, searchContext, startSession, swings,
  LIVE_SESSIONS, LOOKBACK,
  type SearchContext, type SlotBar, type TrendlineState,
} from "../engine";
import { pricePoint } from "@/lib/gann/pointScale";

describe("the port against the frozen reference code", () => {
  // reference.json: the reference code's own fills on the same made-up prices,
  // as [confirm session, fill bar, entry, net, exit bar] (harness.ts makes the prices).
  for (const [seed, versions] of Object.entries(reference as Record<string, Record<"early" | "close", number[][]>>)) {
    it(`gives the same setups, fills, exits and results on path ${seed}`, () => {
      const bars = madeUpBars(Number(seed), 460);
      for (const version of ["early", "close"] as const) {
        const mine = runHistory(bars, version, { targetTouchCancels: false }).filter((t) => t.fillBar >= 0);
        expect(mine.map((t) => [t.confirm, t.fillBar, t.exitBar])).toEqual(versions[version].map((r) => [r[0], r[1], r[4]]));
        mine.forEach((t, i) => {
          expect(t.entry).toBeCloseTo(versions[version][i][2], 5);
          expect(t.net).toBeCloseTo(versions[version][i][3], 7);
        });
      }
    });
  }
});

describe("what a session knows before it opens", () => {
  it("never changes when later sessions change", () => {
    const s = toDays(madeUpBars(1, 460));
    let seen = 0;
    for (let k = LOOKBACK; k < 459; k += 7) {
      const cut = { dates: s.dates.slice(0, k), o: s.o.slice(0, k), h: s.h.slice(0, k), l: s.l.slice(0, k), c: s.c.slice(0, k), v: s.v.slice(0, k) };
      const whole = searchContext(s, k, s.dates[k]);
      expect(searchContext(cut, k, s.dates[k])).toEqual(whole);
      if (whole) seen++;
    }
    expect(seen).toBeGreaterThan(5);
  });

  it("draws no line on a top under 20 sessions old, a fall under 20%, or a hole in the data", () => {
    const flat = (n: number, top: number, low: number) => {
      const dates = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10));
      const h = Array.from({ length: n }, () => 80);
      h[top] = 100;
      h[top + 10] = 90;
      const l = h.map(() => low);
      return { dates, o: h, h, l, c: h, v: h };
    };
    const line = (s: ReturnType<typeof flat>, date = "2025-09-20") => fallingLine(s, swings(s).top, 260, date);
    expect(line(flat(260, 100, 79))).toMatchObject({ from: 100, price: 100, slope: -1 });
    expect(line(flat(260, 241, 79))).toBeNull();
    expect(line(flat(260, 100, 81))).toBeNull();
    expect(line(flat(260, 100, 79), "2026-09-20")).toBeNull();
  });
});

const ctx: SearchContext = {
  line: 99, lineAtBreak: 100, breakDay: false, highSinceBreak: 104, avgRange: 2, avgVolume: 7800, halfway: 98, highSinceLow: 104,
  tops: [101, 118, 130], priorDate: "2026-03-02", priorClose: 101,
};
const bar = (slot: number, o: number, h: number, l: number, c: number, v = 100): SlotBar => ({ t: `2026-03-03T14:${30 + slot}:00.000Z`, slot, o, h, l, c, v });
const usual = Array.from({ length: 78 }, (_, i) => 100 * (i + 1));

describe("row 4: the confirmation", () => {
  it("confirms early on range, or on volume for the time of day", () => {
    expect(confirmEarly(ctx, [bar(0, 99, 102, 99, 101.5)], usual)).toEqual({ bar: 0, high: 104 });
    expect(confirmEarly(ctx, [bar(0, 99.5, 100, 99.4, 99.9)], usual)).toBeNull();
    expect(confirmEarly(ctx, [bar(0, 99.5, 100, 99.4, 99.9), bar(1, 99.9, 100, 99.8, 100, 200)], usual)).toEqual({ bar: 1, high: 104 });
  });
  it("needs a close over the line, and says when volume has to be read first", () => {
    expect(confirmEarly(ctx, [bar(0, 99, 102, 98, 98.9, 900)], usual)).toBeNull();
    expect(confirmEarly(ctx, [bar(0, 99.5, 100, 99.4, 99.9)], null)).toBe("volume");
    // A later wide bar can't be taken before the earlier bar's volume is settled.
    expect(confirmEarly(ctx, [bar(0, 99.5, 100, 99.4, 99.9), bar(1, 100, 103, 99.9, 103)], null)).toBe("volume");
  });
  it("waits for the halfway point of the last move down", () => {
    const far = { ...ctx, halfway: 110 };
    expect(confirmEarly(far, [bar(0, 99, 105, 99, 104)], usual)).toBeNull();
    expect(confirmClose(far, { h: 105, l: 99, c: 104, v: 20_000 })).toBeNull();
    expect(confirmClose(far, { h: 110, l: 99, c: 109, v: 20_000 })).toEqual({ bar: 0, high: 110 });
  });
  it("confirms the day only in the upper half of its range, with force", () => {
    expect(confirmClose(ctx, { h: 103, l: 100, c: 101.5, v: 1 })).toEqual({ bar: 0, high: 104 });
    expect(confirmClose(ctx, { h: 103, l: 100, c: 101.4, v: 20_000 })).toBeNull();
    expect(confirmClose(ctx, { h: 101.5, l: 100, c: 101.5, v: 11_699 })).toBeNull();
    expect(confirmClose(ctx, { h: 101.5, l: 100, c: 101.5, v: 11_700 })).not.toBeNull();
  });
});

const point = pricePoint(100);
const setup = () => openSetup(ctx, { bar: 0, high: 104 });
const day = "2026-03-03";
const daysOf = (c: number[], l = c.map((x) => x - 1)) => ({ dates: c.map((_, i) => `2026-03-${String(i + 2).padStart(2, "0")}`), o: c, h: c.map((x) => x + 1), l, c, v: c });

describe("rows 5 to 9: the levels", () => {
  it("prices the buy, stop, cancel and target off the line on the break day", () => {
    const st = setup();
    expect(st.dip).toBeCloseTo(100 + point, 10);
    expect(st.stop).toBeCloseTo(100 - 3 * point, 10);
    expect(st.cancelClose).toBeCloseTo(100 - point, 10);
    expect(st.newHigh).toBeCloseTo(104.01, 10);
    // 101 doesn't pay the risk; 118 is the nearest that does.
    expect(st.target).toBe(118);
  });
  it("has no target when no earlier top pays the risk", () => {
    expect(openSetup({ ...ctx, tops: [101, 105] }, { bar: 0, high: 104 }).target).toBeNull();
  });
});

describe("rows 5 to 7: the buy", () => {
  it("takes the dip, the new high, or the dearer when one bar touches both", () => {
    expect(applyBar(setup(), { o: 103, h: 103.5, l: 101 }, day)).toMatchObject({ phase: "open", boughtOn: "dip" });
    expect(applyBar(setup(), { o: 103, h: 105, l: 102.9 }, day)).toMatchObject({ phase: "open", boughtOn: "newHigh", entry: 104.01 });
    expect(applyBar(setup(), { o: 103, h: 105, l: 100 }, day)).toMatchObject({ boughtOn: "newHigh" });
    expect(applyBar(setup(), { o: 106, h: 107, l: 105 }, day)).toMatchObject({ boughtOn: "newHigh", entry: 106 });
  });
  it("cancels when the first target is reached first, a day closes back under, or ten sessions pass", () => {
    const high = { ...setup(), newHigh: 125 };
    expect(applyBar(high, { o: 110, h: 118, l: 109 }, day)).toMatchObject({ phase: "ended", ended: "target_first", entry: null });
    expect(applyBar(high, { o: 119, h: 120, l: 118 }, day)).toMatchObject({ ended: "target_first" });
    const s = daysOf([101, st0().cancelClose]);
    expect(closeSession(setup(), s, 1, 1)).toMatchObject({ phase: "ended", ended: "closed_back" });
    expect(closeSession(setup(), daysOf([101, 103]), 1, LIVE_SESSIONS - 1).phase).toBe("waiting");
    expect(closeSession(setup(), daysOf([101, 103]), 1, LIVE_SESSIONS)).toMatchObject({ ended: "expired" });
  });
  it("buys nothing on a gap through the stop", () => {
    expect(applyBar(setup(), { o: 80, h: 81, l: 79 }, day)).toMatchObject({ phase: "ended", ended: "opened_under_stop", entry: null });
  });
  it("ends on a long gap in the data", () => {
    expect(startSession(setup(), 10, 101).phase).toBe("waiting");
    expect(startSession(setup(), 11, 101)).toMatchObject({ ended: "data_gap", exit: null });
  });
});
function st0() {
  return setup();
}

describe("rows 8 to 10: after the buy", () => {
  const bought = (): TrendlineState => applyBar(setup(), { o: 103, h: 103.5, l: 101 }, "2026-03-02");
  it("sells at the stop, or at the open below it", () => {
    const b = bought();
    expect(applyBar(b, { o: 100, h: 100, l: b.stop }, day)).toMatchObject({ ended: "stop", exit: b.stop });
    expect(applyBar(b, { o: 90, h: 91, l: 89 }, day)).toMatchObject({ ended: "stop", exit: 90 });
  });
  it("sells at the next open after a close back under the line, before the first target only", () => {
    const b = bought();
    const fell = closeSession(b, daysOf([101, b.cancelClose]), 1, 1);
    expect(fell).toMatchObject({ phase: "open", sellAtOpen: true });
    expect(applyBar(fell, { o: 99, h: 120, l: 98 }, day)).toMatchObject({ ended: "fell_back", exit: 99 });
    const half = { ...b, halfSold: true, halfPrice: 118 };
    expect(closeSession(half, daysOf([101, b.cancelClose]), 1, 1).sellAtOpen).toBe(false);
  });
  it("sells half at the target and moves the stop to the entry once the gain equals the risk, from the next bar", () => {
    const b = bought();
    const up = applyBar(b, { o: 112, h: 118, l: 100.5 }, day);
    expect(up).toMatchObject({ halfSold: true, halfPrice: 118, protecting: true, stopNow: b.stop });
    expect(applyBar(up, { o: 112, h: 113, l: b.entry! }, day)).toMatchObject({ ended: "raised_stop", exit: b.entry });
  });
  it("follows a point under each higher swing bottom and never moves down", () => {
    const b = { ...bought(), protecting: true };
    const lows = [110, 112, 111, 109, 111, 112, 113];
    const s = daysOf(lows.map((x) => x + 1), lows);
    const raised = closeSession(b, s, 6, 6);
    expect(raised.stopNow).toBeCloseTo(109 - pricePoint(109), 10);
    expect(closeSession({ ...raised, lastBottom: 109, stopNow: 115 }, s, 6, 6).stopNow).toBe(115);
  });
  it("scales every price through a split and leaves the rest", () => {
    const b = bought();
    const r = rescale(b, 0.25);
    expect(r.entry).toBeCloseTo(b.entry! / 4, 10);
    expect(r.stopNow).toBeCloseTo(b.stopNow / 4, 10);
    expect(r).toMatchObject({ phase: "open", filledOn: "2026-03-02", halfPrice: null });
  });
});
