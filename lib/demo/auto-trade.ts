/**
 * GSPS — automated trading for the practice accounts, one per tier.
 *
 * Since 2026-10-22 each tier has its own practice account
 * (`lib/demo/practice.ts`); a run trades one of them, named by its tier, so
 * each account trades under its own tier's entitlements and risk rules (the
 * Novice account under Novice's percent ceilings, for one). The notes below
 * were written for the single Wall Street demo account and hold for each.
 *
 * The demo account (`profiles.is_demo`) is meant to always have something
 * real going on when a prospective investor, partner, or user opens it: a
 * live position, taken by the app's own signals, sized and managed the same
 * way a real novice's would be. This module is what makes that true without
 * a human ever tapping "Buy" — it runs the exact pipeline Guided Decision
 * Mode uses (`candidateSymbols` → `buildRecommendations` →
 * `placeSimulatedOrder`, see lib/guided/service.ts), just with the
 * `auth.getUser()` session gate removed and the demo account's id supplied
 * directly. Nothing about the trading rules is relaxed for the demo
 * account — it clears the same Execute-only bar, respects the same risk/
 * budget/cap ceilings — because the point is to show what the product
 * actually does, not a more exciting fiction of it.
 *
 * Sizing uses the trading unit, not raw equity (A-RISK-04):
 * `readGuidedAccount`'s `riskCapital` starts at the starting balance, doubles
 * only once profits equal it, and holds on a long run of wins. A loss still
 * shrinks it.
 *
 * Removed 2026-10-16 (owner, Q30; NONGANN #8): the A/B strategy "arms" that
 * moved its caps by date, the favourite symbol picked by win rate, and the
 * quiet-day buys into open positions. None has a Gann source, and the last
 * could add to a losing trade, which Gann forbids. Gann adds only to a winner,
 * on a crossing (`lib/gann/pyramid.ts`), and automated adds are not placed
 * yet, so on a day nothing clears the Execute bar this account does nothing.
 *
 * **Entry confirmation (owner decision 4, 2026-09-27).** A recommendation is
 * placed only once its entry has confirmed on today's closed bars (touch, a
 * close through the trigger by the 3-point-rule buffer, a retest, a close that
 * held), the same rule Guided Mode's execute now applies, so this account
 * still shows exactly what Guided Mode does. The measured reason: the
 * confirmed entry beat the resting stop-entry on the full universe (+0.190R vs
 * −0.155R, docs/replay-runs/2026-09-26-766sym-NOTES.md). An unconfirmed setup
 * is refused by `placeSimulatedOrder` (`awaiting_confirmation`) and skipped
 * for this run, not placed early. See `lib/lifecycle/confirmNow.ts`.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { killSwitchRefusal } from "@/lib/trade/kill-switch";
import { placeSimulatedOrder } from "@/lib/trade/place-order";
import { guidedOrder } from "@/lib/guided/order";
import {
  buildRecommendations,
  candidateSymbols,
  hasLiveBrokerage,
  readGuidedAccount,
  type Recommendation,
} from "@/lib/guided/service";
import { readCapUsage } from "@/lib/guided/caps";
import { resolveGuidedCaps } from "@/lib/guided/config";
import { autoEntryHold } from "@/lib/risk/autoEntryHold";
import { autoPositionRefusal } from "@/lib/risk/autoPositionLimit";
import { findPracticeUserId } from "@/lib/demo/practice";
import type { PlatformTier } from "@/lib/tiers";
import { autoTradeRefusal, planStrategy } from "@/lib/automation/strategyRegistry";

export interface DemoAutoTradeResult {
  ran: boolean;
  tier: PlatformTier;
  reason?: string;
  demoUserId?: string;
  placed: { symbol: string; side: "buy" | "sell"; qty: number; notionalUsd: number; orderId: string | null }[];
  skipped: { symbol: string; reasons: string[] }[];
  /** Recommendations placement turned down, with its own words. */
  refused?: { symbol: string; reason: string }[];
  /** The recommendation behind each placed order, for its record (`tierRecords.ts`). */
  setups?: Map<string, { plannedEntry: number; signalAt: string; setup: unknown }>;
  blockedReason: string | null;
}

/**
 * Symbols the intraday scanner has flagged recently (`intraday_system_alerts`,
 * written by the GitHub Actions-scheduled system pass — see
 * .github/workflows/intraday-scan.yml). A three-hour window: wide enough to
 * catch a signal from the last time this job ran even on an infrequent
 * schedule, narrow enough that a momentum alert from this morning doesn't
 * still look "current" by the close. This is a second source of candidate
 * *symbols* only — same as the daily scanner's list, every one of them still
 * gets a full live re-scan in `buildRecommendations` before anything is
 * eligible to trade, so a stale or noisy intraday tick can suggest a look,
 * never force a trade.
 */
async function intradayCandidateSymbols(supabase: SupabaseClient, now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - 3 * 3600_000).toISOString();
  const { data } = await supabase
    .from("intraday_system_alerts")
    .select("symbol")
    .gte("poll_cycle_timestamp", since)
    .order("score", { ascending: false })
    .limit(20);
  const rows = (data ?? []) as { symbol: string }[];
  return [...new Set(rows.map((r) => r.symbol.toUpperCase()))];
}

/**
 * Runs one pass of automated trading for the demo account: new entries when
 * the daily/weekly/deployed caps allow one. Meant to be called from a
 * scheduled, bearer-secret-protected route (see app/api/demo/auto-trade) —
 * there is no per-request session here, `supabase` must be a service-role
 * client so RLS doesn't block reading/writing an account that isn't the
 * caller's own.
 */
export async function runDemoAutoTrade(
  supabase: SupabaseClient,
  now: Date = new Date(),
  tier: PlatformTier = "SYSTEM_MASTERY",
): Promise<DemoAutoTradeResult> {
  const empty: Omit<DemoAutoTradeResult, "ran" | "reason"> = {
    tier,
    placed: [],
    skipped: [],
    blockedReason: null,
  };

  const halted = killSwitchRefusal();
  if (halted) return { ran: false, reason: halted.error, ...empty };

  const demoUserId = await findPracticeUserId(supabase, tier);
  if (!demoUserId) return { ran: false, reason: `No practice account for ${tier} yet.`, ...empty };

  if (await hasLiveBrokerage(supabase, demoUserId)) {
    return { ran: false, reason: "Demo account has a live brokerage connected — refusing to auto-trade it.", ...empty };
  }

  const { data: settingsRow } = await supabase
    .from("settings")
    .select("prefs")
    .eq("user_id", demoUserId)
    .maybeSingle();
  const caps = resolveGuidedCaps((settingsRow as { prefs?: unknown } | null)?.prefs ?? null);

  const account = await readGuidedAccount(supabase, demoUserId);
  const usage = readCapUsage(account.openSymbols);

  if (usage.blockedReason) {
    return { ran: true, tier, demoUserId, blockedReason: usage.blockedReason, placed: [], skipped: [] };
  }

  // The day's loss lock and the pause after three losses (lib/risk/autoEntryHold.ts): entries only.
  const lossHold = await autoEntryHold(supabase, demoUserId, now);
  if (lossHold) {
    return { ran: true, tier, demoUserId, blockedReason: lossHold.reason, placed: [], skipped: [] };
  }

  // Novice holds one position at a time and Pro two (lib/risk/autoPositionLimit.ts); a full account scans nothing.
  const full = await autoPositionRefusal(supabase, demoUserId, null);
  if (full) {
    return { ran: true, tier, demoUserId, blockedReason: full, placed: [], skipped: [] };
  }

  // Both scanner sources feed the same candidate list — the daily scanner's
  // published shortlist and whatever the intraday scanner has flagged
  // recently. Neither list is trusted as-is: buildRecommendations re-scans
  // every symbol live and only Execute-rated setups ever become a trade.
  const [dailyCandidates, intradayCandidates] = await Promise.all([
    candidateSymbols(supabase),
    intradayCandidateSymbols(supabase, now),
  ]);
  const rawCandidates = [...new Set([...dailyCandidates, ...intradayCandidates])];
  if (rawCandidates.length === 0) {
    return { ran: true, tier, demoUserId, blockedReason: null, placed: [], skipped: [] };
  }

  const built = await buildRecommendations({
    symbols: rawCandidates,
    account,
    caps,
    capitalHeldUsd: usage.capitalHeldUsd,
    openMarkets: usage.openMarkets,
    now,
  });

  // No daily trade count (Q8, Q12): Gann's capital rules, applied inside
  // buildRecommendations and again at the order, bound what is placed.
  const toPlace = built.recommendations;

  const placed: DemoAutoTradeResult["placed"] = [];
  const refused: { symbol: string; reason: string }[] = [];
  const setups: NonNullable<DemoAutoTradeResult["setups"]> = new Map();
  const skipped = [...built.skipped];
  for (const rec of toPlace) {
    // Only a strategy on the registry, for this account's tier, on paper.
    const refusal = autoTradeRefusal({ strategy: planStrategy(rec.action === "buy" ? "bullish" : "bearish"), tier, mode: "paper" });
    if (refusal) {
      skipped.push({ symbol: rec.symbol, reasons: [refusal] });
      continue;
    }
    // Read again before each order, so this pass counts what it has just placed.
    const limit = await autoPositionRefusal(supabase, demoUserId, { symbol: rec.symbol, side: rec.action });
    if (limit) {
      skipped.push({ symbol: rec.symbol, reasons: [limit] });
      continue;
    }
    const result = await placeRecommendation(supabase, demoUserId, rec);
    if ("refused" in result) {
      refused.push({ symbol: rec.symbol, reason: result.refused });
      continue;
    }
    placed.push(result);
    if (result.orderId) {
      setups.set(result.orderId, {
        plannedEntry: rec.why.entry,
        signalAt: now.toISOString(),
        setup: { reason: rec.reason, riskUsd: rec.riskUsd, rewardUsd: rec.rewardUsd, boundBy: rec.boundBy, ...rec.why },
      });
    }
  }

  return {
    ran: true,
    tier,
    demoUserId,
    blockedReason: null,
    placed,
    skipped,
    refused,
    setups,
  };
}

/** Places one recommendation on the demo account. Exported for its test. */
export async function placeRecommendation(
  supabase: SupabaseClient,
  userId: string,
  rec: Recommendation,
): Promise<DemoAutoTradeResult["placed"][number] | { refused: string }> {
  // The same order Guided Mode places for this recommendation.
  const placed = await placeSimulatedOrder(
    supabase,
    userId,
    guidedOrder({ symbol: rec.symbol, side: rec.action, qty: rec.qty, referencePrice: rec.currentPrice, levels: rec.why }),
    { automated: true },
  );
  if (placed.status >= 400) {
    console.error(`demo auto-trade: ${rec.symbol} order refused — ${JSON.stringify(placed.body)}`);
    return { refused: typeof placed.body.error === "string" ? placed.body.error : `Order refused (HTTP ${placed.status}).` };
  }
  return { symbol: rec.symbol, side: rec.action, qty: rec.qty, notionalUsd: rec.notionalUsd, orderId: placed.orderId ?? null };
}
