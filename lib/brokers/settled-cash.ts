/**
 * Settled cash on the live account (owner, 2026-12-16: "Settled-cash guard").
 *
 * The owner reported the live account is a cash account (2026-12-11, 2:14 PM
 * ET). A cash account binds by settled cash, not by a day-trade count: buying
 * with the money from a sale that has not settled, then selling that buy
 * before the money settles, is a good-faith violation. Stocks and options both
 * settle one business day after the trade (T+1). So every live buy that
 * GSPS's automation makes is sized from settled cash only: the account's cash
 * less the proceeds of any sale whose settlement day is still ahead.
 *
 * Applied on every automated live buy path: the options plan
 * (`option-plan.ts`), momentum (`live-momentum.ts`) and the live stock mirror
 * (`paper-mirror.ts`). Paper accounts are margin accounts at $100,000 and keep
 * their own cash. The member's own order ticket (`lib/trade/place-order.ts`)
 * is outside this change: edits there are guarded elsewhere, and the broker
 * still enforces its own settlement rules on a person's order.
 *
 * Engineering choices, not the method: a settlement day is a weekday that is
 * neither a full market holiday nor a bank-only holiday on which the market
 * trades (Columbus Day, Veterans Day), since the clearing system does not
 * settle when the banks are shut. Proceeds are taken gross (before fees),
 * which can only understate settled cash. A crypto sale is left out: coins are
 * not securities and do not wait on T+1. An unreadable fill counts as nothing
 * sold; an unreadable cash figure stays unreadable (NaN), which the callers'
 * budgets already treat as no money to spend.
 */

import type { AlpacaOrder } from "@/lib/brokers/alpaca";
import { isMarketHoliday } from "@/lib/market/calendar";
import { parseOccSymbol } from "@/lib/portfolio/occ";

/** The live account is a cash account (owner, 2026-12-11). Set false only on the owner's word that it is margin. */
export const LIVE_ACCOUNT_IS_CASH = true;

/** Business days from trade to settlement for stocks and options (T+1). */
export const SETTLEMENT_DAYS = 1;

/** Shares per listed equity option contract. */
const CONTRACT_SIZE = 100;

function utcNoon(dateKey: string): Date {
  return new Date(`${dateKey}T12:00:00Z`);
}

function key(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The New York calendar date of an instant, as YYYY-MM-DD. */
export function nyDateKey(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** Bank-only holidays on which the stock market is open: Columbus Day and Veterans Day (observed). */
export function isBankOnlyHoliday(dateKey: string): boolean {
  const d = utcNoon(dateKey);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const weekday = d.getUTCDay();
  // Columbus Day: the second Monday of October.
  if (month === 9 && weekday === 1 && day >= 8 && day <= 14) return true;
  // Veterans Day: November 11, or Monday the 12th when the 11th is a Sunday.
  if (month === 10) {
    const elevenWeekday = new Date(Date.UTC(year, 10, 11, 12)).getUTCDay();
    if (day === 11 && elevenWeekday !== 0 && elevenWeekday !== 6) return true;
    if (day === 12 && elevenWeekday === 0) return true;
  }
  return false;
}

/** Whether trades settle on this New York date. */
export function isSettlementDay(dateKey: string): boolean {
  const weekday = utcNoon(dateKey).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  return !isMarketHoliday(dateKey) && !isBankOnlyHoliday(dateKey);
}

/** The date a trade made on `tradeDate` (New York, YYYY-MM-DD) settles. */
export function settlementDate(tradeDate: string): string {
  const d = utcNoon(tradeDate);
  let left = SETTLEMENT_DAYS;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isSettlementDay(key(d))) left -= 1;
  }
  return key(d);
}

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return n;
}

function isCryptoOrder(o: AlpacaOrder): boolean {
  return o.asset_class === "crypto" || o.symbol.includes("/");
}

/**
 * The proceeds of filled sales that have not settled by `now` (New York
 * date). A partly filled order counts its filled part. Cash is credited on
 * the fill, so a sale whose settlement day is after today is still owed.
 */
export function unsettledSaleProceeds(orders: readonly AlpacaOrder[], now: number): number {
  const today = nyDateKey(now);
  let total = 0;
  const seen = new Set<string>();
  const visit = (o: AlpacaOrder) => {
    if (seen.has(o.id)) return;
    seen.add(o.id);
    for (const leg of o.legs ?? []) visit(leg);
    if (o.side !== "sell" || isCryptoOrder(o)) return;
    const qty = Math.abs(num(o.filled_qty));
    const price = num(o.filled_avg_price);
    if (!(qty > 0) || !(price > 0)) return;
    const at = o.filled_at ?? o.updated_at ?? null;
    const ms = at ? Date.parse(at) : NaN;
    // A fill with no readable time is taken as today's: never spend it early.
    const tradeDate = Number.isFinite(ms) ? nyDateKey(ms) : today;
    if (settlementDate(tradeDate) <= today) return;
    total += qty * price * (parseOccSymbol(o.symbol) ? CONTRACT_SIZE : 1);
  };
  for (const o of orders) visit(o);
  return total;
}

/**
 * The cash a live buy may spend: the account's cash less unsettled sale
 * proceeds, never below zero. On a margin account (`isCash` false) the cash
 * is returned as it is.
 */
export function settledCash(cash: number, orders: readonly AlpacaOrder[], now: number, isCash = LIVE_ACCOUNT_IS_CASH): number {
  if (!isCash || !Number.isFinite(cash)) return cash;
  return Math.max(0, cash - unsettledSaleProceeds(orders, now));
}
