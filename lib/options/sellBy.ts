/**
 * The day a bought option is sold at the latest: the last trading day before
 * it expires (approved option rule table, 2026-12-30, rule 17). One reading
 * for the Risk card, Open Positions and the live account panel, the same
 * calendar call the traders exit on (`optionRules.ts#optionExit`).
 */

import { lastTradingDayBefore } from "@/lib/market/calendar";
import { parseOccSymbol } from "@/lib/portfolio/occ";

/** YYYY-MM-DD, or null when `symbol` is not an option contract. */
export function optionSellBy(symbol: string): string | null {
  const occ = parseOccSymbol(symbol);
  return occ ? lastTradingDayBefore(occ.expiration) : null;
}
