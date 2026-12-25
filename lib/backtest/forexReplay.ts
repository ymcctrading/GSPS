/**
 * The replay on a currency pair: production's own cell (`replay`), fed bars in
 * pips and filled on the bid and the ask that were quoted.
 *
 * **Private to the owner**, as the scan is (`lib/scan/forexScan.ts`). No run on
 * real prices before the owner has approved the test plan.
 *
 * The replay tells one session from the next by the date in a bar's timestamp.
 * A currency day turns at 17:00 New York time, so each bar is given a clock on
 * which its day starts at midnight (`sessionClock`), and the trades are given
 * their real times back. A currency day is always 24 hours: the clocks change
 * while the market is shut. The one reading that names an hour of the day is
 * recorded for study and gates nothing.
 */

import { type ForexBar, rollForexDays } from "@/lib/data/oandaCandles";
import { replay, type ReplayOptions, type ReplayResult } from "@/lib/backtest/replay";
import { LIVE_EXIT_RULE } from "@/lib/trade/protocol-exit";
import { barsInPips, fromPips } from "@/lib/instruments/pips";
import { isForexPair } from "@/lib/instruments/spec";
import { fxDayOpen, fxTradeDate, isFxOpen } from "@/lib/market/fxSession";
import type { Bar } from "@/lib/types";

/** Bars on the session clock: `YYYY-MM-DD` is the trade date and 00:00 its open. Bars from the closed weekend are dropped. */
export function sessionClock(bars: readonly ForexBar[]): { bar: ForexBar; realTime: string }[] {
  const opens = new Map<string, number>();
  return bars.flatMap((b) => {
    const at = new Date(b.t);
    if (!isFxOpen(at)) return [];
    const day = fxTradeDate(at);
    let open = opens.get(day);
    if (open === undefined) opens.set(day, (open = fxDayOpen(day).getTime()));
    return [{ bar: { ...b, t: new Date(Date.parse(`${day}T00:00:00Z`) + at.getTime() - open).toISOString() }, realTime: b.t }];
  });
}

export interface ForexSeries {
  /** Closed execution bars over the test window. */
  bars: ForexBar[];
  /** Closed daily bars, reaching years before the window for the longer charts. */
  days: ForexBar[];
}

/** One pair as the replay reads it: in pips, on the session clock, with both sides of the spread. */
export interface ForexInputs {
  bars: Bar[];
  bid: Bar[];
  ask: Bar[];
  dailyBars: Bar[];
  weeklyBars: Bar[];
  monthlyBars: Bar[];
  /** A clock timestamp's real time. */
  realTime: Map<string, string>;
}

export function forexInputs(symbol: string, series: ForexSeries): ForexInputs {
  if (!isForexPair(symbol)) throw new Error(`${symbol} is not a currency pair`);
  const clocked = sessionClock(series.bars);
  const side = (key: "bid" | "ask"): Bar[] => barsInPips(symbol, clocked.map(({ bar }) => ({ t: bar.t, v: bar.v, ...bar[key] })));
  return {
    bars: barsInPips(symbol, clocked.map((c) => c.bar)),
    bid: side("bid"),
    ask: side("ask"),
    dailyBars: barsInPips(symbol, series.days),
    weeklyBars: barsInPips(symbol, rollForexDays(series.days, "1Week")),
    monthlyBars: barsInPips(symbol, rollForexDays(series.days, "1Month")),
    realTime: new Map(clocked.map((c) => [c.bar.t, c.realTime])),
  };
}

/** The live rules on one pair, in pips and on the session clock. R is after the quoted spread. */
export function replayForexInputs(
  symbol: string,
  inputs: ForexInputs,
  options: Partial<Pick<ReplayOptions, "maxBarsHeld" | "warmupBars" | "weights">> = {},
): ReplayResult {
  return replay(symbol, inputs.bars, {
    ...options,
    targetR: 1.5, // Read only without plan levels, which this run always uses.
    usePlanLevels: true,
    entryRule: "reaction",
    exitRule: LIVE_EXIT_RULE,
    costPerShare: 0, // The spread is in the fills.
    quotes: { bid: inputs.bid, ask: inputs.ask },
    dailyBars: inputs.dailyBars,
    weeklyBars: inputs.weeklyBars,
    monthlyBars: inputs.monthlyBars,
    longMonthlyBars: inputs.monthlyBars,
    yearCountMonthlyBars: inputs.monthlyBars,
  });
}

/** The same run with the trades back in prices and real times. */
export function replayForex(symbol: string, series: ForexSeries, options: Parameters<typeof replayForexInputs>[2] = {}): ReplayResult {
  const inputs = forexInputs(symbol, series);
  const result = replayForexInputs(symbol, inputs, options);
  const price = (n: number) => fromPips(symbol, n);
  const real = (t: string) => inputs.realTime.get(t) ?? t;
  return {
    ...result,
    trades: result.trades.map((t) => ({
      ...t,
      openedAt: real(t.openedAt),
      ...(t.closedAt ? { closedAt: real(t.closedAt) } : {}),
      entry: price(t.entry),
      stop: price(t.stop),
      target: price(t.target),
      ...(t.exitPrice != null ? { exitPrice: price(t.exitPrice) } : {}),
      ...(t.crossedLevel != null ? { crossedLevel: price(t.crossedLevel) } : {}),
    })),
  };
}
