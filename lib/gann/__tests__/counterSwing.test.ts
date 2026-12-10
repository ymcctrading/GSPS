import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { readCounterSwing } from "@/lib/gann/counterSwing";

const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString();
const bar = (i: number, c: number, v: number): Bar => ({ t: day(i), o: c, h: c + 0.5, l: c - 0.5, c, v });

/** An advance on heavy volume, a reaction of `react` sessions on volume `rv`, then `hold` sessions holding above its low. */
function advanceThenReaction(react: number, rv: number, hold: number): Bar[] {
  const bars: Bar[] = [];
  let i = 0;
  for (let k = 0; k < 30; k++) bars.push(bar(i++, 100 + k, 2_000));
  let p = 129;
  for (let k = 0; k < react - hold; k++) bars.push(bar(i++, (p -= 1), rv));
  for (let k = 0; k < hold; k++) bars.push(bar(i++, p + 1, rv));
  return bars;
}

/** The mirror: prices reflected, so a reaction becomes a rally. */
const mirror = (bars: Bar[]): Bar[] => bars.map((b) => ({ ...b, o: 300 - b.o, h: 300 - b.l, l: 300 - b.h, c: 300 - b.c }));

describe("readCounterSwing", () => {
  it("reads a 2-3 week reaction that held 2-3 days on drying volume as timed and drying", () => {
    const r = readCounterSwing(advanceThenReaction(12, 1_000, 3), "bullish");
    expect(r).toMatchObject({ sessions: 12, timed: true, volumeDrying: true });
  });

  it("is not timed while the reaction is still making new lows", () => {
    expect(readCounterSwing(advanceThenReaction(12, 1_000, 0), "bullish")?.timed).toBe(false);
  });

  it("is not timed for a reaction of one week, nor one past three weeks", () => {
    expect(readCounterSwing(advanceThenReaction(5, 1_000, 2), "bullish")?.timed).toBe(false);
    expect(readCounterSwing(advanceThenReaction(20, 1_000, 2), "bullish")?.timed).toBe(false);
  });

  it("reads heavier volume on the reaction as not drying", () => {
    expect(readCounterSwing(advanceThenReaction(12, 3_000, 3), "bullish")?.volumeDrying).toBe(false);
  });

  it("reads the sale as the exact mirror of the buy", () => {
    const up = readCounterSwing(advanceThenReaction(12, 1_000, 3), "bullish");
    const down = readCounterSwing(mirror(advanceThenReaction(12, 1_000, 3)), "bearish");
    expect(down).toEqual(up);
  });

  it("needs a full window of closed sessions", () => {
    expect(readCounterSwing(advanceThenReaction(12, 1_000, 3).slice(-20), "bullish")).toBeNull();
  });
});
