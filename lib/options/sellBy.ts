/**
 * The day a bought option is sold at the latest: the last trading day before
 * it expires (approved option rule table, 2026-12-30, rule 17). One reading
 * for the Risk card, Open Positions and the live account panel, the same
 * calendar call the traders exit on (`optionRules.ts#optionExit`).
 *
 * None on the expiration day itself: a contract bought that day, as the ticket
 * allows, would show a date before it was bought. No trading day falls between
 * the sell-by day and the expiration, so that is the only such purchase.
 */

import { lastTradingDayBefore } from "@/lib/market/calendar";
import { etDateKey } from "@/lib/market/session";
import { parseOccSymbol } from "@/lib/portfolio/occ";

/** YYYY-MM-DD, or null when `symbol` is not an option contract or has reached its expiration day (New York). */
export function optionSellBy(symbol: string, now: Date = new Date()): string | null {
  const occ = parseOccSymbol(symbol);
  return occ && etDateKey(now) < occ.expiration ? lastTradingDayBefore(occ.expiration) : null;
}
