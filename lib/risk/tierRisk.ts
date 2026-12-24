/**
 * Risk per trade by tier (owner, 2026-12-23, approved plan, build 2): "Novice
 * $25 and Pro $50, or 1% for smaller accounts. Expert and Wall Street default
 * to 1% under the one-tenth ceiling. Members can set any of these lower."
 *
 * The one place the size of a trade's risk is decided for Guided Mode, the
 * Portfolio Manager, the tier accounts' trader and member automations.
 *
 * - Novice and Pro: a fixed dollar amount. A starting account too small for 1%
 *   to reach it uses 1% of the starting account, rounded down to a whole
 *   dollar, at least $1, and holds that. It does not move with the balance.
 * - Expert and Wall Street: a percent of the trading unit, 1% unless the
 *   member chose another.
 * - Always at most a tenth of the capital, applied last (`maxRiskForTrade`).
 *
 * Intentional exceptions: a trade a person sizes on the order ticket (warned,
 * never sized for them), automated adds (off, `strategyRegistry.ts`), and the
 * replay, which measures in multiples of the risk and holds no tier account.
 *
 * Basis: 1. The one-tenth ceiling is the method's (never-failing rule 1,
 * ref: SRC-007 p.30, class A). The dollar amounts and the 1% are engineering
 * choices, and no edge is claimed. 2. Cycles: no periodicity claim. 3. Cause
 * and Effect: the account and the stop set the size, not a wish.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { TIER_PAPER_FIGURES } from "@/lib/demo/tierFigures";
import { readPaperStartingCashOrNull } from "@/lib/portfolio/startingCash";
import { maxRiskForTrade } from "@/lib/risk/gannCapital";
import { readLiveStartingCapital } from "@/lib/risk/profitPeak";
import { getUserTier, type PlatformTier } from "@/lib/tiers";

/** The default risk on one trade, percent. */
export const DEFAULT_TIER_RISK_PCT = 1;

/** Novice and Pro's fixed dollars for an account that began with `startingCapital`; null for a percent tier. */
export function fixedTierRiskUsd(tier: PlatformTier, startingCapital: number): number | null {
  const { risk } = TIER_PAPER_FIGURES[tier];
  if (!("dollars" in risk)) return null;
  const start = Number.isFinite(startingCapital) ? Math.max(startingCapital, 0) : 0;
  const onePct = Math.max(1, Math.floor((start * DEFAULT_TIER_RISK_PCT) / 100 + 1e-9));
  return Math.min(risk.dollars, onePct);
}

export interface TierRiskInput {
  /** `fixedTierRiskUsd`; null for a percent tier. */
  fixedRiskUsd: number | null;
  /** The trading unit (`gannRiskCapital`). */
  capital: number;
  /**
   * The member's percent. On a fixed tier 1% is the whole fixed amount and a
   * lower percent is that share of it; a higher one adds nothing.
   */
  pct: number;
  /** A tenth of the profits after large profits (`profitRiskCeiling`). */
  profitCeiling?: number | null;
}

/** The dollars one trade may risk, never more than a tenth of the capital. */
export function tierRiskBudget({ fixedRiskUsd, capital, pct, profitCeiling = null }: TierRiskInput): number {
  const wanted =
    fixedRiskUsd == null ? (capital * pct) / 100 : fixedRiskUsd * Math.min(1, pct / DEFAULT_TIER_RISK_PCT);
  return Math.max(0, Math.min(wanted, maxRiskForTrade(capital, profitCeiling)));
}

/**
 * This member's fixed amount, or null on a percent tier. When the starting
 * capital can't be read, `fallbackCapital` stands in for it; without one the
 * amount is the $1 minimum, so an unread account is never sized up.
 */
export async function readFixedTierRisk(
  supabase: SupabaseClient,
  userId: string,
  mode: "paper" | "live",
  fallbackCapital = 0,
): Promise<number | null> {
  const tier = await getUserTier(supabase, userId);
  if (fixedTierRiskUsd(tier, 0) == null) return null;
  const start =
    mode === "live" ? await readLiveStartingCapital(supabase, userId) : await readPaperStartingCashOrNull(supabase, userId);
  return fixedTierRiskUsd(tier, start ?? fallbackCapital);
}
