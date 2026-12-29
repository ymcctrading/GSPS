import { describe, expect, it, vi } from "vitest";
import type { Bar } from "@/lib/types";
import { profitLockApplies, profitLockAtr, profitLockFor, profitLockStop, raisedStopFill, readStoredProfitLock, replayProfitLock } from "@/lib/trade/profit-lock";
import { replay, walkGannExit } from "@/lib/backtest/replay";
import { walkIntradayExit } from "@/lib/backtest/replayIntraday";
import { walkAlertIntradayExit } from "@/lib/backtest/replayIntradayAlerts";
import { followTrade, summariseRecord } from "@/lib/reports/profitLockRecord";
import { reversesOn } from "@/lib/gann/reverse";
import { lockInForce } from "@/lib/trade/profit-lock";

const quarter = { start: 0.25, atr: 4 };
const half = { start: 0.5, atr: 4 };
const at = (best: number, lock = quarter, entry = 100) => profitLockStop({ entry, best, lock });

describe("profitLockStop: the approved table's example ($100 fill, $4 range)", () => {
  it("starts at $101 on the 1/4 start and at $102 on the 1/2 start", () => {
    expect(at(100.99)).toBeNull();
    expect(at(101)).toBe(100.5);
    expect(at(101.99, half)).toBeNull();
    expect(at(102, half)).toBe(101);
  });
  it("is at $101.50 on every tier once the best price is $103", () => {
    expect(at(103)).toBe(101.5);
    expect(at(103, half)).toBe(101.5);
  });
  it("never sits less than $0.04 above the fill, and is never set at or past the best price", () => {
    const tiny = { start: 0.25, atr: 0.2 };
    expect(at(100.06, tiny)).toBe(100.04);
    expect(at(100.05, tiny, 100.003)).toBeNull(); // 0.047 is under the 0.05 start
    expect(at(100.06, tiny, 100.003)).toBe(100.05);
    expect(at(100.02, { start: 0.25, atr: 0.04 })).toBeNull();
  });
  it("sets nothing without a readable lock, fill or price", () => {
    expect(profitLockStop({ entry: 100, best: 110, lock: null })).toBeNull();
    expect(profitLockStop({ entry: NaN, best: 110, lock: quarter })).toBeNull();
    expect(profitLockStop({ entry: 100, best: null, lock: quarter })).toBeNull();
    expect(readStoredProfitLock({ start: 0.25, atr: 0 })).toBeNull();
    expect(readStoredProfitLock({ start: 0.25, atr: 4 })).toEqual(quarter);
  });
});

const day = (n: number, range = 4): Bar => ({ t: new Date(Date.UTC(2026, 10, 1 + n, 5)).toISOString(), o: 100, h: 100 + range / 2, l: 100 - range / 2, c: 100, v: 1 });

describe("which trades, and the range", () => {
  it("covers stock buys only", () => {
    expect(profitLockApplies("AAPL", "long")).toBe(true);
    expect(profitLockApplies("AAPL", "short")).toBe(false);
    expect(profitLockApplies("BTC/USD", "long")).toBe(false);
    expect(profitLockApplies("SPY261231C00700000", "long")).toBe(false);
  });
  it("reads the 14 sessions before the fill's day, never the day itself", () => {
    const daily = Array.from({ length: 20 }, (_, i) => day(i));
    expect(profitLockAtr(daily, "2026-11-20")).toBe(4);
    expect(profitLockAtr([...daily.slice(0, 19), day(19, 40)], "2026-11-20")).toBe(4);
    expect(profitLockAtr(daily.slice(0, 14), "2026-11-20")).toBeNull();
  });
  it("takes the tier at the fill: 1/4 Novice and Pro, 1/2 Expert and Wall Street", async () => {
    const bars = async () => ({ bars: Array.from({ length: 20 }, (_, i) => day(i)) });
    const input = { symbol: "AAPL", side: "long" as const, filledAt: new Date("2026-11-25T15:00:00Z") };
    for (const [tier, start] of [["PRACTICE", 0.25], ["STANDARD", 0.25], ["INVESTOR_MODE", 0.5], ["SYSTEM_MASTERY", 0.5]] as const) {
      expect(await profitLockFor({} as never, "u", input, { tier: async () => tier, own: async () => null, bars })).toEqual({ start, atr: 4 });
    }
    expect(await profitLockFor({} as never, "u", { ...input, side: "short" }, { tier: async () => "PRACTICE", bars })).toBeNull();
  });
  it("stores the member's own numbers beside the tier's, as they stood when the shares were bought", async () => {
    const bars = async () => ({ bars: Array.from({ length: 20 }, (_, i) => day(i)) });
    const history = [{ since: "2026-11-20T00:00:00Z", numbers: { start: 1, keep: 0.75 } }, { since: "2026-11-26T00:00:00Z", numbers: null }];
    const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { prefs: { gannRules: { raisedStopHistory: history } } }, error: null }) }) }) }) } as never;
    const at = (iso: string) => profitLockFor(db, "u", { symbol: "AAPL", side: "long", filledAt: new Date(iso) }, { tier: async () => "PRACTICE", bars });
    expect(await at("2026-11-25T15:00:00Z")).toEqual({ start: 0.25, atr: 4, own: { start: 1, keep: 0.75 } });
    expect(await at("2026-11-27T15:00:00Z")).toEqual({ start: 0.25, atr: 4 });
    const down = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "down" } }) }) }) }) } as never;
    expect(await profitLockFor(down, "u", { symbol: "AAPL", side: "long", filledAt: new Date("2026-11-25T15:00:00Z") }, { tier: async () => "PRACTICE", bars })).toBeNull();
  });
  it("a stored tier start alone is never the member's choice", () => {
    const own = { start: 1, keep: 0.25 } as const;
    expect(lockInForce({ ...quarter, own }, true)).toEqual(quarter);
    expect(lockInForce({ ...quarter, own }, false)).toEqual({ start: 1, atr: 4, keep: 0.25 });
    expect(lockInForce(quarter, false)).toBeNull();
    expect(readStoredProfitLock({ ...quarter, own })).toEqual({ ...quarter, own });
    expect(readStoredProfitLock({ ...quarter, own: { start: 0.3, keep: 0.25 } })).toEqual(quarter);
  });
  it("leaves an unread tier for the next pass, never the wrong start", async () => {
    const maybeSingle = vi.fn(async () => ({ data: null, error: { message: "down" } }));
    const db = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }) } as never;
    const bars = async () => ({ bars: Array.from({ length: 20 }, (_, i) => day(i)) });
    expect(await profitLockFor(db, "u", { symbol: "AAPL", side: "long", filledAt: new Date("2026-11-25T15:00:00Z") }, { bars })).toBeNull();
    expect(maybeSingle).toHaveBeenCalled();
  });
});

/** Candles from the 14:30 UTC open, five minutes apart. */
const candles = (rows: [number, number, number, number][]): Bar[] =>
  rows.map(([o, h, l, c], i) => ({ t: new Date(Date.UTC(2026, 10, 25, 14, 30 + i * 5)).toISOString(), o, h, l, c, v: 1 }));

describe("the replay's walks", () => {
  const base = { from: 0, maxBarsHeld: 50, long: true, entry: 100, stop: 96, dailyBars: [], crossedLevel: null };
  // Up to 103, then back through 101.50.
  const fade = candles([[100, 101, 99.8, 101], [101, 103, 100.9, 102.8], [102.8, 102.9, 101.2, 101.3], [101.3, 101.4, 95, 95]]);

  it("keeps half of the best gain where today's stop gives it all back", () => {
    const today = walkGannExit({ bars: fade, ...base });
    expect(today.finalExit).toBe(96);
    const raised = walkGannExit({ bars: fade, ...base, profitLock: quarter });
    expect(raised).toMatchObject({ finalExit: 101.5, reason: "profit_lock", barsHeld: 3 });
    expect(reversesOn(raised.reason as never)).toBe(false);
  });
  it("a candle's own high never raises the stop that same candle hits", () => {
    const one = candles([[100, 103, 99.8, 100], [100.2, 100.4, 100, 100.1]]);
    expect(walkGannExit({ bars: one, ...base, profitLock: quarter })).toMatchObject({ finalExit: 100.2, barsHeld: 2, reason: "profit_lock" });
  });
  it("a gap under the raised stop fills at the open; a gap under today's stop is today's stop", () => {
    expect(raisedStopFill({ o: 99, l: 98 }, 101.5, 96)).toBe(99);
    expect(raisedStopFill({ o: 95, l: 94 }, 101.5, 96)).toBeNull();
    expect(raisedStopFill({ o: 102, l: 101.6 }, 101.5, 96)).toBeNull();
    const gap = candles([[100, 103, 99.8, 102.5], [95, 95.5, 94, 95]]);
    expect(walkGannExit({ bars: gap, ...base, profitLock: quarter })).toMatchObject({ finalExit: 95, reason: "initial" });
  });
  it("never acts on a short", () => {
    const down = candles([[100, 100.2, 97, 97.2], [97.2, 99.9, 97, 99.8]]);
    const short = { ...base, long: false, stop: 104 };
    expect(walkGannExit({ bars: down, ...short, profitLock: quarter })).toEqual(walkGannExit({ bars: down, ...short }));
    expect(replayProfitLock("AAPL", false, 0.25, Array.from({ length: 20 }, (_, i) => day(i)), "2026-11-25T15:00:00Z")).toBeNull();
  });
  it("walks the intraday exits the same way", () => {
    const i = walkIntradayExit({ bars: fade, from: 0, maxBarsHeld: 50, long: true, entry: 100, stop: 96, point: 0, firstTarget: null, crypto: false, profitLock: quarter });
    expect(i).toMatchObject({ finalExit: 101.5, reason: "profit_lock" });
    const a = walkAlertIntradayExit({ bars: fade, at: 0, long: true, stop: 96, priorDaily: [], crypto: false, feedDelayMs: 0, maxBarsHeld: 50, profitLock: quarter });
    expect(a).toMatchObject({ finalExit: 101.5, reason: "profit_lock" });
  });
  it("refuses a start the owner has not approved, and an exit rule it is not part of", () => {
    expect(() => replay("TEST", fade, { targetR: 2, dailyBars: [], profitLock: 0.3 as never })).toThrow(/profitLock/);
    expect(() => replay("TEST", fade, { targetR: 2, dailyBars: [], profitLock: 0.25, exitRule: "bracket" })).toThrow(/structure/);
  });
  it("follows one paper trade three ways and reports the three figures", () => {
    const trade = { symbol: "AAPL", openedAt: fade[0].t, entry: 100, stop: 96, lock: half, profile: null, protect: null, fast: false, intraday: false };
    const r = followTrade(trade, fade, [], [])!;
    expect(Object.keys(r).sort()).toEqual(["0.25", "0.5", "today"]);
    expect(r["0.25"].netPct).toBeCloseTo(1.48);
    expect(r.today.netPct).toBeLessThan(-4);
    const s = summariseRecord([r, { ...r, today: { ...r.today, netPct: 5, reason: "trend_change" } }]);
    expect(s["0.5"]).toMatchObject({ trades: 2, closedInProfit: 2, goodTradesClosedEarly: 1 });
    expect(s.today.goodTradesClosedEarly).toBe(0);
  });
});
