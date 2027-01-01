/**
 * Whether a held option is sold now: the approved option rule table's rules
 * 15 to 18 and 23 with choices C3, C4, C11 and C13 (2026-12-30), read for the
 * simulated option trader, the broker paper plan and the live plan alike. The
 * rules are `optionRules.ts#optionExit`; this module reads what they need: the
 * stock's stop as it stands now, the main trend since the buy, and the daily
 * bottoms since a protection began.
 *
 * A protection, once begun, stays on, and the stop never loosens, so the
 * caller stores what comes back and passes it in again.
 *
 * Kept beside the table's rules: the owner's own Friday switch (migration
 * 0169, off unless he turns it on), which sells before a Friday close.
 */

import { etDateKey } from "@/lib/market/session";
import { mainTrendOn } from "@/lib/options/optionEntry";
import { optionExit, profitProtection, raisedOptionStop, trendTurnedAgainst, type OptionExitReason, type OptionPolicy } from "@/lib/options/optionRules";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { completedDailyBars, readLiveBestSinceFill, readLiveGannExit } from "@/lib/trade/gann-exit-live";
import type { Bar } from "@/lib/types";

export type OptionSaleReason = OptionExitReason | "friday_switch";

/** What a trader remembers of a contract it holds. */
export interface HeldOption {
  symbol: string;
  entryPremium: number;
  /** When it was bought (ISO). */
  boughtAt: string;
  /** The stock when it was bought, and the setup's stop then. */
  stockEntry: number | null;
  entryStop: number | null;
  /** The stock stop as last moved, or null before it has moved. */
  movedStop: number | null;
  /** When each protection began (ISO): rule 18's, and C13's. */
  stockProtectedAt: string | null;
  optionProtectedAt: string | null;
}

export interface HeldOptionRead {
  reason: OptionSaleReason | null;
  /** To store: the stop as it stands now, and the protections begun. */
  currentStop: number | null;
  raisedStop: number | null;
  stockProtectedAt: string | null;
  optionProtectedAt: string | null;
  /** What could not be read this pass; the rules that need it did not run. */
  unread: string[];
}

export interface HoldDeps {
  bars?: typeof completedDailyBars;
  best?: typeof readLiveBestSinceFill;
  stockExit?: typeof readLiveGannExit;
}

/** Each month's main trend from the buy's month to `today`'s, oldest first: the reading at the entry, then after each month closed since. */
export function trendsSince(monthly: readonly Bar[], boughtDay: string, today: string): ("bullish" | "bearish" | null)[] {
  const out: ("bullish" | "bearish" | null)[] = [];
  let [y, m] = boughtDay.slice(0, 7).split("-").map(Number);
  for (let i = 0; i < 24; i++) {
    const day = `${y}-${String(m).padStart(2, "0")}-01`;
    if (day.slice(0, 7) > today.slice(0, 7)) break;
    out.push(mainTrendOn(monthly, day));
    m += 1;
    if (m > 12) [y, m] = [y + 1, 1];
  }
  return out;
}

export async function readHeldOption(
  h: HeldOption,
  q: {
    policy: OptionPolicy;
    now: number;
    /** The option's quote, null when unread. */
    quote: { bid: number; ask: number } | null;
    stockPrice: number | null;
    /** The owner's Friday switch is on, and this is the end of a Friday session. */
    fridayCloseOut?: boolean;
  },
  deps: HoldDeps = {},
): Promise<HeldOptionRead> {
  const occ = parseOccSymbol(h.symbol);
  if (!occ) throw new Error(`${h.symbol} is not an option symbol.`);
  const { type, strike, expiration, underlying } = occ;
  const side = type === "call" ? ("long" as const) : ("short" as const);
  const now = new Date(q.now);
  const today = etDateKey(now);
  const nowIso = now.toISOString();
  const unread: string[] = [];
  if (q.quote === null) unread.push("option quote");
  if (q.stockPrice === null) unread.push("stock price");

  const [stockExit, daily] = await Promise.all([
    h.stockEntry !== null && h.entryStop !== null
      ? (async () => {
          const best = await (deps.best ?? readLiveBestSinceFill)({ symbol: underlying, side, openedAt: h.boughtAt }).catch(() => null);
          return (deps.stockExit ?? readLiveGannExit)({ symbol: underlying, side, entryPrice: h.stockEntry!, initialStop: h.entryStop!, openedAt: h.boughtAt, best, now });
        })().catch(() => null)
      : null,
    (deps.bars ?? completedDailyBars)(underlying, now).catch(() => null),
  ]);
  if (h.stockEntry !== null && h.entryStop !== null && stockExit === null) unread.push("stock stop");
  if (daily === null) unread.push("daily bars");

  // The tightest of the entry's stop, the stop as last moved, and today's reading: it never loosens.
  const stops = [h.entryStop, h.movedStop, stockExit?.stop ?? null].filter((s): s is number => s !== null && Number.isFinite(s) && s > 0);
  const currentStop = stops.length === 0 ? null : side === "long" ? Math.max(...stops) : Math.min(...stops);

  const begun = profitProtection({ type, strike, stockPrice: q.stockPrice ?? NaN, entryPremium: h.entryPremium, bid: q.quote?.bid ?? NaN });
  const stockProtectedAt = h.stockProtectedAt ?? (begun.stock ? nowIso : null);
  const optionProtectedAt = h.optionProtectedAt ?? (begun.option ? nowIso : null);
  const since = optionProtectedAt === null ? null : etDateKey(new Date(optionProtectedAt));
  const raisedStop = since === null ? null : raisedOptionStop(type, null, (daily?.bars ?? []).filter((b) => b.t.slice(0, 10) >= since));

  const reason = optionExit({
    policy: q.policy,
    type,
    today,
    expiration,
    entryPremium: h.entryPremium,
    quote: q.quote,
    stockPrice: q.stockPrice,
    currentStop,
    raisedStop,
    protectedBy: { stock: stockProtectedAt !== null, option: optionProtectedAt !== null },
    trendTurned: daily !== null && trendTurnedAgainst(type, trendsSince(daily.monthly, etDateKey(new Date(h.boughtAt)), today)),
  });
  return { reason: reason ?? (q.fridayCloseOut ? "friday_switch" : null), currentStop, raisedStop, stockProtectedAt, optionProtectedAt, unread };
}

/** Why it was sold, in plain words, for the owner's record and notices. */
export const OPTION_SALE_WORDS: Record<OptionSaleReason, string> = {
  last_day: "The last trading day before it expires.",
  trend_turned: "The stock's main trend turned against it.",
  stock_stop: "The stock broke the trade's stop.",
  protected_stop: "In profit, and the stock came back to the raised stop.",
  profit_fading: "In profit, and about to fall back to its cost.",
  half_cost: "Worth half its cost.",
  friday_switch: "Friday's close, with the Friday switch on.",
};

/** One line on a contract that is held. */
export function heldWords(r: HeldOptionRead): string {
  const missing = r.unread.length > 0 ? ` Not read this time: ${r.unread.join(", ")}.` : "";
  return `Holding: ${r.optionProtectedAt || r.stockProtectedAt ? "its profit is protected by a stop on the stock" : "no sell rule has been met"}.${missing}`;
}
