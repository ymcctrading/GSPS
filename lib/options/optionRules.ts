/**
 * The option rules every path shares: which contract, how much, and when to
 * sell (approved option rule table, 2026-12-30: rules 1 to 4 and 12 to 23,
 * choices C1 to C13; ref: SRC-001 Ch. 19A). When to buy is
 * `optionTiming.ts`. Pure: chains, bars and accounts are read by the caller.
 *
 * Two policies. `standard` is every account: the premium is the whole risk,
 * held to a tenth of the account, with no sale for a loss in the option's own
 * price. `owner_live` is the owner's live account, by the owner's exceptions
 * of 2026-12-28: about $20 a trade, and an early sale at the plan's stop or
 * half the cost (rules 13, 14 and 23).
 *
 * READINGS THE TABLE DOES NOT STATE, labelled as engineering choices:
 *  - one contract a trade unless the caller asks for more;
 *  - rule 22's worth at the target is the strike-to-target distance alone,
 *    less the bid-ask gap: no value is assumed for the time left;
 *  - candidates rank by rule 12's price order first, then rule 22's gain;
 *  - C13's "before the option falls back to its cost" sells once one more
 *    bid-ask gap would take the bid to the cost;
 *  - a raised stop is broken by a trade under the daily bottom it sits at.
 */

import { isNarrowRange } from "@/lib/gann/breakaway";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { lastTradingDayBefore } from "@/lib/market/calendar";
import type { Bar } from "@/lib/types";
import { SIGNAL_SESSIONS, type OptionType } from "@/lib/options/optionTiming";

export type OptionPolicy = "standard" | "owner_live";

export const OPTION_RULES = {
  /** Rule 2. */
  minDays: 30,
  maxDays: 90,
  /** Rule 3 and C1: the most paid a share. */
  maxPremium: { call: 1.42, put: 1.37 },
  /** Rule 13: the share of the account one trade may risk. */
  accountShare: 0.1,
  /** Rule 13's exception (owner, 2026-12-28): dollars a trade on the owner's live account, and the cash always kept (C7). */
  ownerLiveBudget: 20,
  ownerLiveReserve: 18,
  /** C6, the platform's own price-quality checks. */
  maxSpreadFrac: 0.1,
  minOpenInterest: 100,
  /** Rule 18: points past the strike before the profit is followed with a stop. */
  protectPoints: 10,
  /** C13: the option's gain that starts protecting the profit (engineering choice, told to the owner). */
  protectGain: 0.5,
  /** Rule 23: the loss that ends an owner-live trade. */
  ownerLiveCut: 0.5,
  /** Rule 12: under this price only a crossed multi-year range qualifies; "several years" is C10's. */
  lowPrice: 20,
  severalYears: 2,
} as const;

const DAY_MS = 86_400_000;
const EPS = 1e-9;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Rules 13 and 14: the most one trade's premium may total. Read from the account as it stands, so it shrinks after a loss. */
export function optionBudget(account: { equity: number; cash: number }, policy: OptionPolicy): number {
  const { equity, cash } = account;
  if (!(equity > 0) || !(cash > 0) || !Number.isFinite(equity) || !Number.isFinite(cash)) return 0;
  const most = policy === "owner_live" ? Math.min(OPTION_RULES.ownerLiveBudget, cash - OPTION_RULES.ownerLiveReserve) : Math.min(OPTION_RULES.accountShare * equity, cash);
  return Math.max(0, most);
}

/** Rule 12: 0 is the best price band, null is a stock not to buy options on. */
export function optionPriceRank(price: number, type: OptionType, crossedLongRange: boolean): number | null {
  if (!(price > 0) || !Number.isFinite(price)) return null;
  if (price >= 75 && price <= 150) return 0;
  if (price > 150) return 1;
  if (price >= 36) return 2;
  if (price >= OPTION_RULES.lowPrice) return 3;
  // The range is crossed upward, so it lets a call through and never a put.
  return type === "call" && crossedLongRange ? 4 : null;
}

/**
 * Rule 12's exception for a low-priced stock: 2 or more years in a narrow
 * range (`isNarrowRange`), a first close 3 points above it in the last
 * `SIGNAL_SESSIONS` sessions, and still above it.
 * `closedDaily` is completed sessions.
 */
export function crossedLongRange(closedDaily: readonly Bar[]): boolean {
  const n = closedDaily.length;
  for (let k = n - 1; k >= Math.max(1, n - SIGNAL_SESSIONS); k--) {
    const start = new Date(closedDaily[k].t);
    start.setUTCFullYear(start.getUTCFullYear() - OPTION_RULES.severalYears);
    if (!(Date.parse(closedDaily[0].t) <= start.getTime())) return false;
    const range = closedDaily.slice(0, k).filter((b) => Date.parse(b.t) >= start.getTime());
    if (!isNarrowRange(range)) continue;
    const top = Math.max(...range.map((b) => b.h));
    if (closedDaily[k].c > top + threePoints(top) && closedDaily[n - 1].c > top) return true;
  }
  return false;
}

export interface OptionQuote {
  symbol: string;
  type: OptionType;
  expiration: string;
  strike: number;
  bid: number;
  ask: number;
  openInterest: number;
}

export interface OptionChoice extends OptionQuote {
  qty: number;
  /** The current ask, and never more: the order's limit. */
  limitPrice: number;
  /** The premium paid if filled at the limit, in dollars. */
  cost: number;
  /** Rule 22: what a dollar risked gains if the stock only reaches its target. */
  gainAtTarget: number;
  /** Rule 17: the day it is sold if nothing sells it sooner. */
  lastDay: string;
}

/** Rule 2: the first listed expiry 30 to 90 days out, or null. */
export function optionExpiry(expirations: readonly string[], today: string): string | null {
  return (
    [...expirations].sort().find((e) => {
      const d = Math.round((dayMs(e) - dayMs(today)) / DAY_MS);
      return d >= OPTION_RULES.minDays && d <= OPTION_RULES.maxDays;
    }) ?? null
  );
}

/** Rule 22: the gain per dollar if the stock only reaches `target`, after the bid-ask gap. */
export function gainAtTarget(q: Pick<OptionQuote, "type" | "strike" | "bid" | "ask">, target: number): number {
  const worth = Math.max(0, q.type === "call" ? target - q.strike : q.strike - target) - (q.ask - q.bid);
  return (worth - q.ask) / q.ask;
}

/**
 * The contract to buy, or why none: rule 2's expiry, then the strike closest to
 * the stock's price, never in the money, whose premium is inside rule 3's limit
 * and the budget, inside the expected move (C2), with a fair quote (C6). It is
 * bought only if it gains at the plan's target (rule 22); nothing is loosened.
 */
export function chooseOption(
  chain: readonly OptionQuote[],
  q: {
    type: OptionType;
    price: number;
    /** The stock plan's target. */
    target: number | null;
    /** The stock's average daily range, for the expected move. */
    dailyRange: number | null;
    /** From `optionBudget`. */
    budget: number;
    today: string;
    maxQty?: number;
  },
): OptionChoice | { reason: string } {
  const { type, price } = q;
  const word = type === "call" ? "call" : "put";
  if (!(price > 0)) return { reason: "No price for the stock." };
  if (!(q.budget > 0)) return { reason: "No room in the account for an option." };
  if (q.target == null || !(type === "call" ? q.target > price : q.target < price && q.target > 0)) return { reason: "The plan has no target ahead of the price." };
  if (q.dailyRange == null || !(q.dailyRange > 0)) return { reason: "The stock's daily range could not be read." };
  const typed = chain.filter((c) => c.type === type);
  const expiration = optionExpiry(typed.map((c) => c.expiration), q.today);
  if (!expiration) return { reason: `No ${word} expires ${OPTION_RULES.minDays} to ${OPTION_RULES.maxDays} days out.` };
  const tradingDays = Math.max(1, Math.round((((dayMs(expiration) - dayMs(q.today)) / DAY_MS) * 5) / 7));
  const cap = Math.min(OPTION_RULES.maxPremium[type], q.budget / 100);
  const away = (c: OptionQuote) => (type === "call" ? c.strike - price : price - c.strike);
  const fits = typed
    .filter(
      (c) =>
        c.expiration === expiration &&
        c.bid > 0 && c.ask >= c.bid && Number.isFinite(c.ask) &&
        away(c) >= 0 && away(c) <= q.dailyRange! * tradingDays + EPS &&
        c.ask <= cap + EPS &&
        (c.ask - c.bid) / c.ask <= OPTION_RULES.maxSpreadFrac + EPS &&
        c.openInterest >= OPTION_RULES.minOpenInterest,
    )
    .sort((a, b) => away(a) - away(b));
  const c = fits[0];
  if (!c) return { reason: `No ${word} within the expected move costs $${(cap * 100).toFixed(2)} or less with a fair quote.` };
  const gain = gainAtTarget(c, q.target);
  if (!(gain > 0)) return { reason: `The nearest ${word} would not gain if the stock only reached its target.` };
  const qty = Math.max(1, Math.min(Math.floor(q.maxQty ?? 1), Math.floor(q.budget / (c.ask * 100) + EPS)));
  return { ...c, qty, limitPrice: c.ask, cost: Math.round(c.ask * 100 * qty * 100) / 100, gainAtTarget: gain, lastDay: lastTradingDayBefore(expiration) };
}

/** Rules 12 and 22: the best candidate first. */
export function rankOptionCandidates<T extends { priceRank: number; choice: Pick<OptionChoice, "gainAtTarget"> }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.priceRank - b.priceRank || b.choice.gainAtTarget - a.choice.gainAtTarget);
}

export type OptionExitReason = "last_day" | "trend_turned" | "stock_stop" | "protected_stop" | "profit_fading" | "half_cost";

/**
 * Rule 16 and C3: the stock's main trend has turned against the option since
 * it was bought. `trends` is the main trend at the entry and after each month
 * closed since, oldest first. A put bought at a top while the trend was still
 * up is not sold for that: the trend must turn, not merely be against it. An
 * unread month (null) is not a turn: a reading in the option's favour must come first.
 */
export function trendTurnedAgainst(type: OptionType, trends: readonly ("bullish" | "bearish" | null)[]): boolean {
  const against = type === "call" ? "bearish" : "bullish";
  return trends[trends.length - 1] === against && trends.some((t) => t !== null && t !== against);
}

/** Whether protection has begun: rule 18 (10 points past the strike) or C13 (up by half the cost). Once begun the caller keeps it on. */
export function profitProtection(p: { type: OptionType; strike: number; stockPrice: number; entryPremium: number; bid: number }): { stock: boolean; option: boolean } {
  const past = p.type === "call" ? p.stockPrice - p.strike : p.strike - p.stockPrice;
  return {
    stock: p.stockPrice > 0 && past >= OPTION_RULES.protectPoints * pricePoint(p.strike) - EPS,
    option: p.entryPremium > 0 && p.bid >= p.entryPremium * (1 + OPTION_RULES.protectGain) - EPS,
  };
}

/**
 * C13: the stop raised under each higher daily bottom (lowered over each lower
 * top for a put), never loosened. Engineering choice: a daily bottom is every
 * closed day's low, not only a swing's, so the stop is a close one.
 */
export function raisedOptionStop(type: OptionType, stop: number | null, closedSinceProtected: readonly Pick<Bar, "h" | "l">[]): number | null {
  return closedSinceProtected.reduce<number | null>((s, b) => {
    const level = type === "call" ? b.l : b.h;
    if (!(level > 0) || !Number.isFinite(level)) return s;
    return s === null ? level : type === "call" ? Math.max(s, level) : Math.min(s, level);
  }, stop);
}

/** Why a held option is sold now, or null to hold it. */
export function optionExit(p: {
  policy: OptionPolicy;
  type: OptionType;
  today: string;
  expiration: string;
  entryPremium: number;
  /** The option's current quote; null when unread, which never sells on price. */
  quote: { bid: number; ask: number } | null;
  stockPrice: number | null;
  /**
   * The platform's stop on the stock as it stands now, already moved up behind
   * the price. Never the entry-day value: that one would protect no profit.
   */
  currentStop: number | null;
  /** From `raisedOptionStop`, once C13's protection has begun. */
  raisedStop: number | null;
  /** What `profitProtection` has ever read true since the entry. */
  protectedBy: { stock: boolean; option: boolean };
  trendTurned: boolean;
}): OptionExitReason | null {
  if (p.today >= lastTradingDayBefore(p.expiration)) return "last_day";
  // The stock's stop is broken at it; a raised stop only under the bottom it sits at.
  const price = p.stockPrice != null && p.stockPrice > 0 ? p.stockPrice : null;
  const planBroken = price !== null && p.currentStop !== null && (p.type === "call" ? price <= p.currentStop : price >= p.currentStop);
  const raisedBroken = price !== null && p.raisedStop !== null && (p.type === "call" ? price < p.raisedStop : price > p.raisedStop);
  if (p.policy === "owner_live" && planBroken) return "stock_stop";
  if ((p.protectedBy.stock || p.protectedBy.option) && planBroken) return "protected_stop";
  if (p.protectedBy.option && raisedBroken) return "protected_stop";
  const q = p.quote;
  if (q && p.entryPremium > 0 && Number.isFinite(q.bid) && Number.isFinite(q.ask) && q.bid >= 0 && q.ask >= q.bid) {
    if (p.protectedBy.option && q.bid - (q.ask - q.bid) <= p.entryPremium + EPS) return "profit_fading";
    if (p.policy === "owner_live" && q.bid <= p.entryPremium * (1 - OPTION_RULES.ownerLiveCut) + EPS) return "half_cost";
  }
  return p.trendTurned ? "trend_turned" : null;
}

/** Rule 19: another option next month, when the first is in profit, the trend still holds and an old level was crossed. */
export function buyAgain(p: { entryPremium: number; bid: number; type: OptionType; mainTrend: "bullish" | "bearish" | null; oldLevelCrossed: boolean }): boolean {
  return p.entryPremium > 0 && p.bid > p.entryPremium && p.mainTrend === (p.type === "call" ? "bullish" : "bearish") && p.oldLevelCrossed;
}

/** Rule 20: the protection to offer on a stock holding, never bought by itself. Null under 100 shares. */
export function protectionOffer(side: "long" | "short", shares: number): { type: OptionType; contracts: number } | null {
  const contracts = Math.floor(Math.abs(shares) / 100);
  return contracts >= 1 ? { type: side === "long" ? "put" : "call", contracts } : null;
}
