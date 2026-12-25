/**
 * How many units of a currency pair a plan may hold. The rule is the one every
 * market uses, the money risked divided by the distance to the stop, read in
 * the pair's own unit. Two things differ from a share:
 *
 * - **The loss is in the quote currency.** A USD/JPY stop loses yen, so it is
 *   turned into dollars before it is compared with the dollar risk. For a pair
 *   that starts with USD the stop price itself is the exchange rate at which
 *   that loss is taken, so the conversion is exact there, not an estimate.
 * - **The spread is part of the loss.** Plans are drawn on the middle price; a
 *   position is opened on one side of the spread and closed on the other.
 *
 * Ceilings, the smallest wins: the risk chosen for the trade, never more than
 * a tenth of the capital (`lib/risk/gannCapital.ts`), and the margin the
 * account can post. The margin rate is the broker's own figure for the pair
 * and is passed in, never assumed here.
 *
 * Left out on purpose: the capital held behind each share
 * (`maxSharesForCapital`), a figure given for shares with no currency
 * equivalent. Margin takes its place.
 *
 * Forex only, and private to the owner; nothing here places an order.
 */

import { isForexPair, pipSize } from "@/lib/instruments/spec";
import { maxRiskForTrade } from "@/lib/risk/gannCapital";

export interface ForexSizingInputs {
  /** "EUR/USD", "EUR_USD" or "EURUSD". */
  symbol: string;
  side: "buy" | "sell";
  /** Account value in dollars. */
  equity: number;
  /** Dollars free to post as margin. */
  marginAvailable: number;
  /** The broker's margin rate for the pair (0.02 is 50 to 1). */
  marginRate: number;
  /** Percent of equity to risk on this trade. */
  riskPct: number;
  entry: number;
  stop: number;
  /** Bid to ask, in price (0.00015 on EUR/USD is 1.5 pips). */
  spread: number;
  /** Dollars per one unit of the quote currency; needed only for a pair without USD. */
  usdPerQuote?: number;
}

export interface ForexSize {
  /** Whole units of the base currency; 0 when no size fits. */
  units: number;
  stopPips: number;
  /** Dollars one pip is worth at this size. */
  pipValueUsd: number;
  /** Dollars lost if the stop fills at its price, spread included. */
  riskUsd: number;
  marginUsd: number;
  /** Which ceiling set the size. */
  limitedBy: "risk" | "margin";
}

const positive = (n: number) => Number.isFinite(n) && n > 0;

/** The size, or null when the inputs can't price one (a stop on the wrong side, a missing rate). */
export function sizeForex(input: ForexSizingInputs): ForexSize | null {
  const { side, equity, marginAvailable, marginRate, riskPct, entry, stop, spread } = input;
  if (!isForexPair(input.symbol)) return null;
  if (![equity, marginRate, riskPct, entry, stop].every(positive)) return null;
  if (!Number.isFinite(marginAvailable) || !Number.isFinite(spread) || spread < 0) return null;
  if (side === "buy" ? stop >= entry : stop <= entry) return null;

  const pair = input.symbol.toUpperCase().replace(/[-_/]/, "");
  const base = pair.slice(0, 3);
  const quote = pair.slice(3);
  const usdPerQuote = quote === "USD" ? 1 : base === "USD" ? 1 / stop : input.usdPerQuote;
  if (usdPerQuote === undefined || !positive(usdPerQuote)) return null;
  // One unit of the base currency in dollars, at the entry.
  const usdPerBase = base === "USD" ? 1 : entry * usdPerQuote;

  const pip = pipSize(pair);
  const lossPerUnit = (Math.abs(entry - stop) + spread) * usdPerQuote;
  const byRisk = Math.min((equity * riskPct) / 100, maxRiskForTrade(equity)) / lossPerUnit;
  const byMargin = Math.max(0, marginAvailable) / (usdPerBase * marginRate);
  // The nudge keeps a size that divides exactly from losing a unit to rounding.
  const units = Math.floor(Math.min(byRisk, byMargin) + 1e-6);

  return {
    units,
    stopPips: Math.abs(entry - stop) / pip,
    pipValueUsd: units * pip * usdPerQuote,
    riskUsd: units * lossPerUnit,
    marginUsd: units * usdPerBase * marginRate,
    limitedBy: byMargin < byRisk ? "margin" : "risk",
  };
}
