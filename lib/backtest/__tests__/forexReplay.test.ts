import { describe, expect, it } from "vitest";
import { daysOf, inventedBars } from "@/lib/__tests__/forex-fixtures";
import { replayForex, sessionClock } from "@/lib/backtest/forexReplay";
import type { ForexBar } from "@/lib/data/oandaCandles";

// Every price here is invented; nothing in this file measures the method.
const history = (seed: number, spread?: number) => {
  const all = inventedBars("2025-01-05T22:00:00Z", "2026-08-01T00:00:00Z", { seed, spread });
  return { bars: all.filter((b) => b.t >= "2026-05-01"), days: daysOf(all) };
};
const near = (a: number, b: number) => Math.abs(a - b) <= 0.000011;

describe("the session clock", () => {
  const bar = (t: string) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1, bid: { o: 1, h: 1, l: 1, c: 1 }, ask: { o: 1, h: 1, l: 1, c: 1 } }) as ForexBar;
  it.each([
    ["17:00 in winter opens the next day", "2026-01-06T22:00:00Z", "2026-01-07T00:00:00.000Z"],
    ["17:00 in summer does too", "2026-07-07T21:00:00Z", "2026-07-08T00:00:00.000Z"],
    ["Sunday evening is Monday", "2026-07-05T21:15:00Z", "2026-07-06T00:15:00.000Z"],
    ["the last bar of Friday stays Friday", "2026-07-10T20:45:00Z", "2026-07-10T23:45:00.000Z"],
    ["the Sunday the clocks change", "2026-03-08T21:00:00Z", "2026-03-09T00:00:00.000Z"],
  ])("%s", (_, real, clock) => {
    expect(sessionClock([bar(real)])).toEqual([{ bar: bar(clock), realTime: real }]);
  });

  it("drops a bar from the closed weekend", () => {
    expect(sessionClock([bar("2026-07-11T12:00:00Z")])).toEqual([]);
  });
});

describe("the replay on a currency pair", () => {
  const seeds = [1, 2, 3, 4];
  const runs = seeds.map((seed) => {
    const series = history(seed);
    return { series, trades: replayForex("EUR/USD", series).trades };
  });
  const direct = runs.flatMap(({ series, trades }) => trades.filter((t) => !t.derived).map((t) => ({ t, series })));

  it("finds trades to check, on both sides", () => {
    expect(direct.some(({ t }) => t.direction === "bullish")).toBe(true);
    expect(direct.some(({ t }) => t.direction === "bearish")).toBe(true);
  });

  it("buys on the ask and sells on the bid, at a real bar's open and time", () => {
    for (const { t, series } of runs.flatMap(({ series, trades }) => trades.map((t) => ({ t, series })))) {
      const bar = series.bars.find((b) => b.t === t.openedAt)!;
      expect(bar).toBeDefined();
      expect(near(t.entry, t.direction === "bullish" ? bar.ask.o : bar.bid.o)).toBe(true);
      expect(series.bars.some((b) => b.t === t.closedAt)).toBe(true);
    }
  });

  it("closes a long only at a price the bid reached, and a short at one the ask reached", () => {
    for (const { t, series } of direct) {
      const bar = series.bars.find((b) => b.t === t.closedAt)!;
      const side = t.direction === "bullish" ? bar.bid : bar.ask;
      expect(t.exitPrice!).toBeGreaterThanOrEqual(side.l - 0.000011);
      expect(t.exitPrice!).toBeLessThanOrEqual(side.h + 0.000011);
    }
  });

  it("charges the spread through the fills: the same trade earns less when the spread is wider", () => {
    const wide = seeds.flatMap((seed) => replayForex("EUR/USD", history(seed, 0.0012)).trades.map((t) => ({ t, seed })));
    const same = wide.flatMap(({ t, seed }) => {
      const tight = runs[seeds.indexOf(seed)].trades.find((x) => !x.derived && !t.derived && x.openedAt === t.openedAt && x.closedAt === t.closedAt && x.exitReason === t.exitReason);
      return tight ? [{ wide: t, tight }] : [];
    });
    expect(same.length).toBeGreaterThan(3);
    for (const pair of same) expect(pair.wide.rMultiple).toBeLessThan(pair.tight.rMultiple);
  });

  it("does not look ahead: prices after a trade closed can't change it", () => {
    const { series, trades } = runs[0];
    const cut = "2026-07-01T00:00:00Z";
    const past = { bars: series.bars.filter((b) => b.t < cut), days: series.days.filter((d) => d.t < cut) };
    const before = trades.filter((t) => t.closedAt! < "2026-06-26");
    expect(before.length).toBeGreaterThan(0);
    const again = replayForex("EUR/USD", past).trades;
    for (const t of before) expect(again).toContainEqual(t);
  });

  it("refuses anything that is not a pair", () => {
    expect(() => replayForex("AAPL", runs[0].series)).toThrow();
  });
});
