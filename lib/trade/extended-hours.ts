/**
 * Premarket and after-hours orders (owner, 2026-12-08: "we need to offer
 * these same capabilities"; 2026-12-09: "Build").
 * -----------------------------------------------------------------------------
 * A person may ask for a share order to work in the premarket (4:00 to 9:30
 * AM New York) and after-hours (4:00 to 8:00 PM) sessions. The broker takes
 * such an order only as a plain day limit, with no stop or target attached
 * to it (`extended_hours`, Alpaca), so:
 *
 * - **A limit is required.** The extended sessions are thin; a limit is what
 *   keeps a gap from being chased. In those sessions a confirmed entry keeps
 *   the person's limit instead of going at the market.
 * - **Shares only.** Options trade in the regular session only; a coin trades
 *   around the clock and needs no flag.
 * - **A person's own order only.** Nothing automated trades outside the
 *   regular session: the plan's entry still waits for a confirmed bar after
 *   the open, as the school teaches.
 * - **The stop follows the fill.** On the live account the entry goes
 *   without its stop leg; the trade's exit plan is saved with the order and
 *   the exit manager places the stop at the broker on its first pass once the
 *   shares are held. Stops do not trigger outside the regular session anyway.
 *
 * In the regular session the flag changes nothing: the order is the ordinary
 * one, bracket and all.
 *
 * Three-question basis: 1. The method's rule that an entry waits for a
 * confirmed bar after the open (the school's order-types and confirmation
 * lessons) is kept: automation never uses the extended sessions, and a
 * person's own extended order is a limit, so a gap is never chased at the
 * market. Engineering choice where the method is silent: the sessions it
 * traded in did not exist. 2. No cycle claim. 3. Polarity (the regular and the
 * extended session are the two poles of one trading day, each with its own
 * order rules); creation: the person's limit ⊗ the extended session gives an
 * order the broker will work outside the open, which neither gives alone.
 */

import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { equitySession, isExtended, type MarketSession } from "@/lib/market/session";

export interface ExtendedHoursOrder {
  extendedHours?: boolean;
  assetClass?: "equity" | "option";
  symbol: string;
  limitPrice?: number;
  sourcePlanId?: string;
}

const isCoin = (symbol: string) => isCryptoSymbol(symbol);

/** Why this extended-hours order can't be placed, or null. Null when the flag isn't set. */
export function extendedHoursRefusal(input: ExtendedHoursOrder, automated: boolean): { error: string; code: string } | null {
  if (!input.extendedHours) return null;
  if (input.assetClass === "option") {
    return { error: "Options trade in the regular session only (9:30 AM to 4:00 PM ET). Turn off extended hours to place this order. Nothing was placed.", code: "extended_hours_options" };
  }
  if (automated || input.sourcePlanId) {
    return { error: "Automated orders trade in the regular session only. Nothing was placed.", code: "extended_hours_automated" };
  }
  if (isCoin(input.symbol)) return null;
  if (!(input.limitPrice != null && input.limitPrice > 0)) {
    return {
      error: "Premarket and after-hours orders need a limit price. Set one, or turn off extended hours to buy at the open. Nothing was placed.",
      code: "extended_hours_limit_required",
    };
  }
  return null;
}

/**
 * True when this order should go to the broker as an extended-hours order
 * now: the flag is set, it is a share order, and the regular session isn't
 * open (premarket, after-hours, or overnight, when the broker holds it for
 * the next session).
 */
export function extendedHoursActive(input: ExtendedHoursOrder, now: Date = new Date(), session: MarketSession = equitySession(now)): boolean {
  if (!input.extendedHours || input.assetClass === "option" || isCoin(input.symbol)) return false;
  return session !== "regular";
}

/** The session a share order would meet now, in words for the ticket. */
export function sessionNote(now: Date = new Date()): string | null {
  const s = equitySession(now);
  if (!isExtended(s)) return null;
  return s === "pre" ? "Premarket now (4:00 to 9:30 AM ET)." : "After-hours now (4:00 to 8:00 PM ET).";
}

/**
 * Trading hours (owner, 2026-12-10: "The paper orders that trade outside
 * market hours should stop. We want to create an aligned environment").
 * Paper keeps live's hours: a share or option order fills only while the
 * regular session is open (9:30 AM to 4:00 PM ET), and a person's own
 * extended-hours share limit also in the premarket and after-hours. A limit
 * placed while the market is closed waits for the open; a market order or an
 * option is refused, with nothing placed. A coin trades around the clock.
 */
export function regularSessionOpen(symbol: string, now: Date = new Date()): boolean {
  return isCoin(symbol) || equitySession(now) === "regular";
}

/** True when this order may fill at this moment: the regular session, or an extended-hours share limit in the premarket or after-hours. */
export function canFillNow(input: ExtendedHoursOrder, now: Date = new Date()): boolean {
  if (regularSessionOpen(input.symbol, now)) return true;
  return extendedHoursActive(input, now) && isExtended(equitySession(now));
}

/** Why this order can't be taken now because the market is closed, or null. */
export function outsideHoursRefusal(
  input: ExtendedHoursOrder,
  orderType: "market" | "limit",
  now: Date = new Date(),
): { error: string; code: string } | null {
  if (regularSessionOpen(input.symbol, now)) return null;
  if (input.assetClass === "option") {
    return {
      error: "The market is closed. Options trade from 9:30 AM to 4:00 PM ET only. Nothing was placed.",
      code: "market_closed_options",
    };
  }
  if (orderType === "market") {
    return {
      error: "The market is closed (regular hours are 9:30 AM to 4:00 PM ET), so a market order can't fill now. Set a limit and the order waits for the open, or place it then. Nothing was placed.",
      code: "market_closed",
    };
  }
  return null;
}
