/**
 * The owner's currency scan (owner, 2026-12-25: "Crypto first, then private
 * forex"). The same scan every stock gets (`scanTicker`), fed a pair's own bars
 * in pips (`lib/instruments/pips.ts`); no rule is added, dropped or tuned.
 *
 * **Private to the owner.** What this returns may be shown only behind
 * `ownerOf` (`lib/auth/owner.ts`), and is never stored, alerted on or logged.
 * `lib/__tests__/forex-private.test.ts` lists who may import it.
 *
 * Unproven: the rules have not been measured on currencies.
 *
 * What a pair has no reading for is left blank, as for crypto: the relative
 * strength rank, the share count, the stock market's own trend.
 */

import type { AllTimeframeBars } from "@/lib/data/provider";
import { fetchForexBars, type ForexBar, rollForexDays } from "@/lib/data/oandaCandles";
import { longMonthlyWindow, YEAR_COUNT_MONTHLY_YEARS } from "@/lib/gann/secondaryTime";
import { barsInPips, fromPips, toPips } from "@/lib/instruments/pips";
import { isFxOpen } from "@/lib/market/fxSession";
import { scanTicker } from "@/lib/scanTicker";
import { type SetupTier, tierOfDecision } from "@/lib/setups/resting";
import { EXECUTION_TIMEFRAME, TF_INTERVAL_MS } from "@/lib/timeframe";

const DAY_MS = 24 * 3600 * 1000;
/** The live scan's own reaches (`fetchAllTimeframes`). */
const HOURLY_DAYS = 30;
const EXECUTION_DAYS = 7;
/** How far back a last price may be looked for before the last closed candle is used. */
const LAST_PRICE_MINUTES = 15;

export interface ForexQuote {
  /** The middle price. */
  price: number;
  /** Bid to ask, in price. */
  spread: number;
  /** When that price was current. */
  at: string;
}

export interface ForexSetup {
  symbol: string;
  scannedAt: string;
  marketOpen: boolean;
  quote: ForexQuote | null;
  side: "buy" | "sell" | null;
  tier: SetupTier | null;
  score: number | null;
  /** Prices, not pips. Null when no plan stands. */
  plan: { entry: number; stop: number; tp1: number; mtp: number } | null;
  /** Set when the pair could not be read. */
  error?: string;
}

/** The bars the scan reads, in the shape `fetchAllTimeframes` gives a stock, still in prices. */
export async function fetchForexTimeframes(
  symbol: string,
  now: Date = new Date(),
): Promise<{ bars: Record<keyof AllTimeframeBars, ForexBar[]>; quote: ForexQuote | null }> {
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  // One read of the days serves the weeks, months and long counts. It starts
  // on a January 1 so that the first month is whole.
  const since = new Date(Date.UTC(now.getUTCFullYear() - YEAR_COUNT_MONTHLY_YEARS, 0, 1));
  const [days, hourly, execution, minutes] = await Promise.all([
    fetchForexBars(symbol, "1Day", since, null, now),
    fetchForexBars(symbol, "1Hour", ago(HOURLY_DAYS), null, now),
    fetchForexBars(symbol, EXECUTION_TIMEFRAME, ago(EXECUTION_DAYS), null, now),
    fetchForexBars(symbol, "1Min", new Date(now.getTime() - LAST_PRICE_MINUTES * 60_000), null, now),
  ]);

  const from = (bars: ForexBar[], at: Date) => bars.filter((b) => Date.parse(b.t) >= at.getTime());
  const monthlyYearCount = rollForexDays(days, "1Month");
  const monthlyLong = longMonthlyWindow(monthlyYearCount, now) as ForexBar[];
  const last = minutes[minutes.length - 1] ?? execution[execution.length - 1];
  const lastMs = minutes.length ? TF_INTERVAL_MS["1Min"] : TF_INTERVAL_MS[EXECUTION_TIMEFRAME];
  return {
    bars: {
      monthly: from(monthlyLong, ago(10 * 365.25)),
      monthlyLong,
      monthlyYearCount,
      weekly: from(rollForexDays(days, "1Week"), ago(5 * 365.25 + 7)),
      daily: from(days, ago(365.25)),
      hourly,
      execution,
    },
    quote: last
      ? { price: last.c, spread: Math.max(0, last.ask.c - last.bid.c), at: new Date(Date.parse(last.t) + lastMs).toISOString() }
      : null,
  };
}

/** Scan one pair. Never throws: a pair that could not be read says so in `error`. */
export async function scanForexPair(symbol: string, now: Date = new Date()): Promise<ForexSetup> {
  const none: ForexSetup = {
    symbol,
    scannedAt: now.toISOString(),
    marketOpen: isFxOpen(now),
    quote: null,
    side: null,
    tier: null,
    score: null,
    plan: null,
  };
  try {
    const { bars, quote } = await fetchForexTimeframes(symbol, now);
    if (!quote) return { ...none, error: "No recent price for this pair." };
    const pips = Object.fromEntries(
      Object.entries(bars).map(([key, series]) => [key, barsInPips(symbol, series)]),
    ) as unknown as AllTimeframeBars;
    const result = await scanTicker(symbol, undefined, undefined, pips, undefined, toPips(symbol, quote.price));
    if (result.error) return { ...none, quote, error: "This pair could not be scanned." };
    const { levels } = result;
    const side = result.direction === "bullish" ? "buy" : result.direction === "bearish" ? "sell" : null;
    return {
      ...none,
      scannedAt: result.scannedAt,
      quote,
      side,
      tier: side ? tierOfDecision(result.decision) : null,
      score: side ? result.decision.score : null,
      plan: levels
        ? {
            entry: fromPips(symbol, levels.entry),
            stop: fromPips(symbol, levels.stopLoss),
            tp1: fromPips(symbol, levels.takeProfit1),
            mtp: fromPips(symbol, levels.masterProfit),
          }
        : null,
    };
  } catch {
    // The feed's own words can carry the request; the page says only this.
    return { ...none, error: "The currency feed did not answer." };
  }
}
