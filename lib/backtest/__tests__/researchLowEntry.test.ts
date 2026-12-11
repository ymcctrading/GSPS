import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { researchLowTrigger } from "@/lib/backtest/researchLowEntry";
import { pricePoint } from "@/lib/gann/pointScale";

const DAY = 86_400_000;
const at = (i: number) => new Date(Date.UTC(2025, 0, 6) + i * DAY).toISOString();
const b = (i: number, h: number, l: number, c: number, v = 1_000): Bar => ({ t: at(i), o: c, h, l, c, v });

function series(lastLow: number, lastVol: number): Bar[] {
  const bars: Bar[] = [];
  let i = 0;
  for (let k = 0; k < 30; k++) bars.push(b(i++, 101 + k * 0.05, 99 + k * 0.05, 100 + k * 0.05));
  bars.push(b(i++, 104, 102, 103)); // a swing high next
  bars.push(b(i++, 106, 103, 105));
  bars.push(b(i++, 104, 100, 101, 500));
  bars.push(b(i++, 102, 97, 98, 500)); // prior low 97
  bars.push(b(i++, 101, 98, 100, 3_000));
  bars.push(b(i++, 100, 98.5, 99, 500));
  bars.push(b(i++, 99.5, lastLow, 98, lastVol)); // the candidate low
  return bars;
}

describe("researchLowTrigger (E3 study)", () => {
  it("arms a buy at a low at or under the prior low while volume flow is higher, stop 2 points under it", () => {
    const t = researchLowTrigger(series(96.5, 200));
    expect(t).not.toBeNull();
    expect(t!.direction).toBe("bullish");
    expect(t!.level).toBe(96.5);
    expect(t!.reactionStop).toBeCloseTo(96.5 - 2 * pricePoint(98), 6);
  });
  it("does not arm when the low is well above the prior low", () => {
    expect(researchLowTrigger(series(98.2, 200))).toBeNull();
  });
  it("does not arm when volume flow is lower at the new low", () => {
    expect(researchLowTrigger(series(96.5, 20_000))).toBeNull();
  });
});
