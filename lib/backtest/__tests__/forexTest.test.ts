import { describe, expect, it } from "vitest";
import { daysOf, inventedBars } from "@/lib/__tests__/forex-fixtures";
import { forexInputs, replayForexInputs } from "@/lib/backtest/forexReplay";
import { clustered, commonDays, difference, randomEntries, seededRandom, shuffleDays, testTrade } from "@/lib/backtest/forexTest";
import { fxTradeDate } from "@/lib/market/fxSession";

// Every price here is invented; nothing in this file measures the method.
const all = inventedBars("2025-01-05T22:00:00Z", "2026-08-01T00:00:00Z", { seed: 1 });
const series = { bars: all.filter((b) => b.t >= "2026-02-01T22:00"), days: daysOf(all) };
const inputs = forexInputs("EUR/USD", series);
const { trades } = replayForexInputs("EUR/USD", inputs);

describe("random entries", () => {
  it("entered where the trade was, a random entry earns what the trade did", () => {
    const direct = trades.filter((t) => !t.derived && t.closedAt! > t.openedAt);
    expect(direct.length).toBeGreaterThan(0);
    for (const t of direct) {
      const at = inputs.bars.findIndex((b) => b.t === t.openedAt);
      const same = randomEntries(inputs, t, 1, () => (at + 0.5) / (inputs.bars.length - 1));
      expect(same.r).toBeCloseTo(t.rMultiple, 6);
      expect(same.rInterest).toBeCloseTo(testTrade("EUR/USD", t).rInterest, 6);
    }
  });
});

describe("interest", () => {
  it("takes 3% a year of the price over the plan's risk, by the night", () => {
    const t = { ...trades[0], direction: "bullish" as const, entry: 10000, stop: 9900, exitPrice: 10100, rMultiple: 1, openedAt: "2026-03-05T10:00:00.000Z", closedAt: "2026-03-10T10:00:00.000Z" };
    expect(testTrade("EUR/USD", t).rInterest).toBeCloseTo(1 - (0.03 * 5 * 10000) / 365 / 100, 9);
  });
});

describe("shuffled days", () => {
  const days = commonDays([series]);
  const mixed = shuffleDays(series, days, 1);
  const closes = (bars: { t: string; c: number }[]) => bars.map((b) => b.c);

  it("keeps every bar on a day of its own and in time order, across the clock change", () => {
    expect(mixed.bars.length).toBe(series.bars.length);
    expect(mixed.bars.every((b, i) => i === 0 || b.t > mixed.bars[i - 1].t)).toBe(true);
    expect([...new Set(mixed.bars.map((b) => fxTradeDate(new Date(b.t))))]).toEqual(days);
    expect(mixed.days.length).toBe(series.days.length);
  });

  it("moves the days but starts and ends where the real prices did", () => {
    expect(closes(mixed.bars)).not.toEqual(closes(series.bars));
    expect(mixed.bars.at(-1)!.c).toBeCloseTo(series.bars.at(-1)!.c, 6);
    const lead = mixed.days.filter((d) => d.t.slice(0, 10) < days[0]);
    expect(lead.at(-1)!.c).toBeCloseTo(series.days[lead.length - 1].c, 6);
  });

  it("gives the same order for the same seed", () => {
    expect(shuffleDays(series, days, 1)).toEqual(mixed);
    expect(shuffleDays(series, days, 2).bars[50].c).not.toBe(mixed.bars[50].c);
    expect(seededRandom("a")()).toBe(seededRandom("a")());
  });
});

describe("weekly t-stats", () => {
  it("counts trades of one week as one sample", () => {
    const once = [1, -1, 2, 0.5].map((x, i) => ({ cluster: `w${i}`, x }));
    const copied = [...once, ...once, ...once];
    // Copies of a week's trades add no evidence.
    expect(clustered(copied).t).toBeCloseTo(clustered(once).t, 9);
    expect(clustered(copied).weeks).toBe(4);
  });

  it("agrees with the textbook t when every trade has its own week", () => {
    const x = [1, -1, 2, 0.5];
    const m = 0.625;
    const sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / 3);
    const c = clustered(x.map((v, i) => ({ cluster: String(i), x: v })));
    expect(c.t).toBeCloseTo(m / (sd / 2), 9);
    expect(difference(c, { ...c, mean: 0 }).t).toBeCloseTo(m / (c.se * Math.SQRT2), 9);
  });
});
