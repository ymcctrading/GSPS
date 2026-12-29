import { describe, expect, it } from "vitest";
import { RAISED_STOP_HISTORY_MAX, RAISED_STOP_KEEPS, RAISED_STOP_STARTS, raisedStopAt, readRaisedStopHistory, readRaisedStopNumbers, withRaisedStopChange, type RaisedStopChange } from "@/lib/trade/raised-stop-setting";
import { resolveGannRulePrefs } from "@/lib/gann/traderPrefs";

const a = { start: 0.5, keep: 0.75 } as const;
const b = { start: 1, keep: 0.25 } as const;
const t = (n: number) => new Date(Date.UTC(2027, 0, n));

describe("a member's own raised stop", () => {
  it("offers the approved table's choices and no others", () => {
    expect(RAISED_STOP_STARTS).toEqual([0.25, 0.5, 0.75, 1]);
    expect(RAISED_STOP_KEEPS).toEqual([0.25, 0.5, 0.75]);
    expect(readRaisedStopNumbers(a)).toEqual(a);
    for (const bad of [null, {}, { start: 0.5, keep: 1 }, { start: 0.3, keep: 0.5 }, { start: "0.5", keep: 0.5 }, { start: NaN, keep: 0.5 }]) expect(readRaisedStopNumbers(bad)).toBeNull();
  });
  it("is off at first, and a trade takes what stood at its fill", () => {
    expect(resolveGannRulePrefs({}).raisedStopHistory).toEqual([]);
    let h: RaisedStopChange[] = [];
    h = withRaisedStopChange(h, null, t(1)); // off already: no change
    expect(h).toEqual([]);
    h = withRaisedStopChange(h, a, t(2));
    h = withRaisedStopChange(h, a, t(3));
    h = withRaisedStopChange(h, b, t(4));
    h = withRaisedStopChange(h, null, t(5));
    expect(h).toHaveLength(3);
    expect([1, 2, 3, 4, 6].map((n) => raisedStopAt(h, t(n).toISOString()))).toEqual([null, a, a, b, null]);
    expect(raisedStopAt(h, "not a date")).toBeNull();
    expect(resolveGannRulePrefs({ gannRules: { raisedStopHistory: h } }).raisedStopHistory).toEqual(h);
  });
  it("reads an unusable change as switched off, and keeps the latest few", () => {
    expect(readRaisedStopHistory([{ since: "x", numbers: a }, { since: t(1).toISOString(), numbers: { start: 9, keep: 9 } }])).toEqual([{ since: t(1).toISOString(), numbers: null }]);
    let h: RaisedStopChange[] = [];
    for (let i = 1; i <= 30; i++) h = withRaisedStopChange(h, i % 2 ? a : b, t(i));
    expect(h).toHaveLength(RAISED_STOP_HISTORY_MAX);
  });
});
