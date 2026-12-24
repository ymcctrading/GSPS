/**
 * The Automated Portfolio Manager — the fully-autonomous, non-plan-scoped
 * engine behind `components/automation/control-panel.tsx`'s "Automated
 * Portfolio Manager" toggle (`user_automation_profiles`, System Mastery
 * only). Distinct from the plan-scoped GSPS Automation a member activates
 * by hand (`lib/automation/service.ts`, `automation_profiles`) — this is
 * the other one, the one the control panel's copy already claimed was
 * "running hands-free."
 *
 * Before this module existed, flipping that toggle only ever wrote a row
 * nothing read back except the same toggle's own initial state — no scan,
 * cron, or worker consumed `is_automation_enabled`, `risk_profile`,
 * `directional_bias`, or `volatility_trigger_value` to act on anything.
 * The UI told users an engine was managing their entries, stops, and exits
 * while no such engine existed. This module is that engine.
 *
 * Design choice: rather than duplicate `lib/automation/service.ts`'s
 * eligibility gates, order-term derivation, and audit trail, this scans for
 * plans matching a profile's dials and then activates them through
 * `activateAutomationProfile` — the exact path a member's own deliberate
 * click on `/automation` takes. Every safety rail that applies there
 * (entry-confirmation gate, Wall Street entitlement, order-term resolution
 * server-side only, `automation_events` audit trail) applies here for free,
 * and the two engines can never drift out of sync on what "eligible" means.
 *
 * The route to live is pre-established, not built-then-blocked: a member
 * can pick `execution_mode: "live"` on `user_automation_profiles`
 * (`components/automation/control-panel.tsx`) the same way they already
 * pick paper/live on the plan-scoped flow, and this loop honors it — but
 * only once `checkAutonomousLiveTradingAuthorized`
 * (`lib/automation/autonomous-live-gate.ts`) actually authorizes it, which
 * fails closed by default (dedicated kill switch defaults on, no sign-off
 * exists yet). Until a live broker connection and that authorization both
 * exist, a member who picks "live" here simply has their candidates skipped
 * each run with a clear reason, rather than the loop silently trading paper
 * on their behalf instead. See docs/AUTOMATED_PORTFOLIO_MANAGER_LIVE_REVIEW.md.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getUserEntitlementPolicy } from "@/lib/entitlements/policy";
import { getOrCreateAccount, listOpenPositions, STARTING_CASH } from "@/lib/brokers/simulator";
import { paperEquity } from "@/lib/portfolio/paper-equity";
import { gannRiskCapital, readWinningRun } from "@/lib/risk/dynamic-risk";
import { autoEntryHold } from "@/lib/risk/autoEntryHold";
import { readLiveAccountValue } from "@/lib/risk/live-account";
import { activateAutomationProfile, authorizeAutomatedOrder } from "@/lib/automation/service";
import {
  checkAutonomousLiveTradingAuthorized,
  AUTONOMOUS_PROVING_PERIOD,
  AUTONOMOUS_LIVE_MAX_DOLLAR_RISK_PER_TRADE,
  AUTONOMOUS_LIVE_MAX_DAILY_DOLLAR_RISK,
} from "@/lib/automation/autonomous-live-gate";
import { armConfirmedPlansFromBars, planStopBroken } from "@/lib/lifecycle/armFromBars";
import { roundNumberEntryBlocked } from "@/lib/gann/evenFigures";
import { gannCrossedLevel } from "@/lib/gann/entryTrigger";
import { restsWithoutCrossing } from "@/lib/gann/entryKind";
import { levelBeforeThreePoints } from "@/lib/gann/pointScale";
import { isPivotSignal } from "@/lib/lifecycle/fromPivot";
import { awayReminderDue, resolveGannRulePrefs, restReminderDue } from "@/lib/gann/traderPrefs";
import { readFixedTierRisk, tierRiskBudget } from "@/lib/risk/tierRisk";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import { openSimOptions, watchSimOptions, type OptionPassResult } from "@/lib/trade/sim-option-trader";
import { chooseSizeRung } from "@/lib/automation/sizeLadder";
import { capRefusal, maxSharesForCap, readTradeDollarCap } from "@/lib/automation/tradeDollarCap";
import { readLiveStartingCapital, readProfitCeiling } from "@/lib/risk/profitPeak";

export type RiskProfile = "PASSIVE" | "MODERATE" | "AGGRESSIVE";
type DirectionalBias = "BULLISH_ONLY" | "BEARISH_ONLY" | "BOTH";
type TriggerType = "PERCENTAGE" | "DOLLAR_AMOUNT";

interface AutonomousProfileRow {
  user_id: string;
  is_automation_enabled: boolean;
  risk_profile: RiskProfile;
  directional_bias: DirectionalBias;
  volatility_trigger_type: TriggerType;
  volatility_trigger_value: number;
  execution_mode: "paper" | "live";
  /** Migration 0140: the most one automated trade may cost; null = no cap (lib/automation/tradeDollarCap.ts). */
  max_trade_dollars?: number | string | null;
}

interface CandidatePlanRow {
  plan_id: string;
  /** `pivot:`-prefixed for a stop-and-reverse plan (`lib/lifecycle/fromPivot.ts`). */
  signal_id: string | null;
  /** Migration 0086; null for a crossing. */
  entry_kind?: string | null;
  instrument: string;
  direction: "bullish" | "bearish";
  market: string;
  entry_trigger: number;
  invalidation: number;
  generated_at: string;
}

/**
 * Gann's score (the nine pillars, out of 9) of each armed plan, read from the
 * member's open monitor of that symbol (WATCH or EXECUTE): the latest scan's
 * reading, kept only when the monitor still reads the plan's direction. A
 * terminal monitor (NO_SETUP, INVALIDATED, EXPIRED) keeps the score it last
 * had, so it is not read: a symbol the scan has since rejected has no current
 * score. Where older data holds more than one open row, the most recently
 * evaluated wins. trade_plans carries no score of its own, and the monitor is
 * the row every scan surface writes it to (migrations 0069/0074), so no
 * migration is needed. Engineering choices, labelled: the current score
 * rather than the one recorded at Execute (`execute_score`, 0085), since Gann
 * reads a stock's position as it stands. Keyed `SYMBOL:direction`. A failed
 * read returns the error and ranks nothing.
 */
export async function readPlanScores(
  supabase: SupabaseClient,
  userId: string,
  symbols: string[],
): Promise<{ scores: Map<string, number>; error: string | null }> {
  const scores = new Map<string, number>();
  if (symbols.length === 0) return { scores, error: null };
  const { data, error } = await supabase
    .from("active_monitors")
    .select("symbol, direction, score, last_evaluated_at")
    .eq("profile_id", userId)
    .in("state", ["WATCH", "EXECUTE"])
    .in("symbol", [...new Set(symbols.map((s) => s.toUpperCase()))])
    .order("last_evaluated_at", { ascending: false });
  if (error) return { scores, error: error.message };
  const seen = new Set<string>();
  for (const row of (data ?? []) as { symbol: string; direction: string | null; score: number | null }[]) {
    const symbol = row.symbol.toUpperCase();
    // Newest first: the first open row for a symbol is its current reading.
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    if (row.score == null || !Number.isFinite(Number(row.score)) || !row.direction) continue;
    scores.set(`${symbol}:${row.direction}`, Number(row.score));
  }
  return { scores, error: null };
}

/**
 * The armed plans, best first by Gann's score, so a capacity-limited run
 * (Gann's five stocks, a partial activation failure) spends its slots on the
 * strongest: Gann trades "the stocks that show the most strength" (ref: SRC-003
 * Ch. VII), and the scorecard is the count of his
 * conditions each setup meets (AGENTS.md, "The scorecard's role"). The
 * removed weighted grade (the Signal & Regime Engine's alignment tier) is no
 * longer read. A plan with no score sorts after those with one, and ties
 * keep the query's order, the older, longer-armed plan first (both
 * engineering choices: Gann gives no order among equals).
 */
export function rankPlansByScore<T extends { instrument: string; direction: string }>(
  plans: T[],
  scores: Map<string, number>,
): T[] {
  const scoreOf = (p: T) => scores.get(`${p.instrument.toUpperCase()}:${p.direction}`) ?? -1;
  return plans
    .map((plan, i) => ({ plan, i, score: scoreOf(plan) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.plan);
}

/**
 * Fraction of paper equity risked per trade, by dial position. The member's
 * own choice, and no Gann figure: Gann gives only the ceiling, a tenth of the
 * trading unit (never-failing rule 1, ref: SRC-004 Rule 1 p.46), which every order
 * is still held to at placement (`riskTenthRefusal`). The three positions are
 * engineering choices (audit T-04).
 */
const RISK_PCT: Record<RiskProfile, number> = {
  PASSIVE: 0.005,
  MODERATE: 0.01,
  AGGRESSIVE: 0.02,
};

/** Below this, a sized position would round to zero shares on most tickers — not worth activating. An engineering figure. */
const MIN_ALLOCATED_DOLLAR_RISK = 25;
/** The minimum never reaches a smaller account, where $25 is more than 1% (owner's approved plan, 2026-12-23). */
const MIN_ALLOCATION_CAPITAL = 2_500;

/**
 * The dollars one activation may risk. On a tier with a fixed dollar risk
 * (`lib/risk/tierRisk.ts`) the dial can only lower it: Passive is half,
 * Moderate and Aggressive the whole amount. Otherwise it is the dial's percent
 * of the trading capital, raised to the minimum allocation from $2,500 of
 * capital up. Never more than a tenth of that capital (never-failing rule 1, W006 p.46; ref: SRC-007 pp.29-30,
 * `lib/risk/gannCapital.ts`). The tenth is applied last, so the minimum can't
 * lift a small account past it. Placement checks the same tenth again
 * (`lib/trade/place-order.ts`).
 */
export function allocatedDollarRiskFor(
  capital: number,
  riskProfile: RiskProfile,
  profitCeiling: number | null = null,
  fixedRiskUsd: number | null = null,
): number {
  const budget = tierRiskBudget({ fixedRiskUsd, capital, pct: RISK_PCT[riskProfile] * 100, profitCeiling });
  if (fixedRiskUsd != null || capital < MIN_ALLOCATION_CAPITAL) return budget;
  // A tenth of $2,500 is ten times the minimum, so only the profit ceiling can sit under it.
  return Math.min(Math.max(MIN_ALLOCATED_DOLLAR_RISK, Math.round(budget)), profitCeiling ?? Infinity);
}

export interface PortfolioManagerRunResult {
  profilesEnabled: number;
  plansActivated: number;
  plansSkipped: number;
  /** Activated plans whose resting entry was placed on a later pass. */
  restingOrdersPlaced: number;
  errors: { userId: string; planId?: string; reason: string }[];
}

/**
 * One pass of the autonomous loop: for every member with the Portfolio
 * Manager switched on, find their armed, entry-confirmed, not-yet-automated
 * plans matching that member's directional bias and volatility trigger, and
 * activate paper automation against each one via the same path a manual
 * click on `/automation` uses.
 *
 * Safe to call on a schedule from a stateless invocation — every check
 * (entitlement, eligibility, dedupe against existing `automation_profiles`
 * rows) is re-derived from the database on each run rather than cached, so
 * a run that finds nothing new to do is a correct, cheap no-op.
 */
export async function runAutonomousPortfolioManager(
  supabase: SupabaseClient,
): Promise<PortfolioManagerRunResult> {
  const result: PortfolioManagerRunResult = {
    profilesEnabled: 0,
    plansActivated: 0,
    plansSkipped: 0,
    restingOrdersPlaced: 0,
    errors: [],
  };

  const { data: profiles, error: profilesError } = await supabase
    .from("user_automation_profiles")
    .select(
      "user_id, is_automation_enabled, risk_profile, directional_bias, volatility_trigger_type, volatility_trigger_value, execution_mode, max_trade_dollars",
    )
    .eq("is_automation_enabled", true);
  if (profilesError) {
    result.errors.push({ userId: "*", reason: `Could not load automation profiles: ${profilesError.message}` });
    return result;
  }

  const enabled = (profiles ?? []) as AutonomousProfileRow[];
  result.profilesEnabled = enabled.length;

  for (const profile of enabled) {
    try {
      await runForProfile(supabase, profile, result);
    } catch (err) {
      result.errors.push({
        userId: profile.user_id,
        reason: err instanceof Error ? err.message : "Unknown error evaluating profile.",
      });
    }
  }

  return result;
}

async function runForProfile(
  supabase: SupabaseClient,
  profile: AutonomousProfileRow,
  result: PortfolioManagerRunResult,
): Promise<void> {
  // Re-verify server-side on every run rather than trusting the stored row —
  // a downgraded subscription must stop this loop from acting on the very
  // next pass, not just block new toggles from the UI.
  const policy = await getUserEntitlementPolicy(supabase, profile.user_id);
  if (!policy.automationEnabled) return;

  const { data: openProfiles } = await supabase
    .from("automation_profiles")
    .select("profile_id, plan_id, status, configuration")
    .eq("user_id", profile.user_id)
    .in("status", ["active", "paused"]);
  const openRows = (openProfiles ?? []) as {
    profile_id: string;
    plan_id: string;
    status: string;
    configuration?: { allocatedDollarRisk?: number } | null;
  }[];
  const alreadyAutomated = new Set(openRows.map((r) => r.plan_id));

  // Arm whatever has confirmed on the closed bars since it was generated,
  // before reading the armed plans (lib/lifecycle/armFromBars.ts).
  // The trader's own options (owner's account, paper): watch the open ones to
  // their exits first, whatever else this pass holds (lib/trade/sim-option-trader.ts).
  const optionNote = (r: OptionPassResult) => {
    for (const e of r.errors) result.errors.push({ userId: profile.user_id, reason: `Options: ${e}` });
  };
  optionNote(await watchSimOptions(supabase, profile.user_id).catch((e): OptionPassResult => ({ opened: [], closed: [], held: [], errors: [e instanceof Error ? e.message : String(e)] })));

  const arming = await armConfirmedPlansFromBars(supabase, profile.user_id, { market: "us_equity" });
  for (const e of arming.errors) result.errors.push({ userId: profile.user_id, planId: e.planId, reason: `Arming: ${e.reason}` });

  const { data: plans, error: plansError } = await supabase
    .from("trade_plans")
    // Every column, so `entry_kind` (migration 0086) is read where it exists
    // without failing the query where it doesn't yet.
    .select("*")
    .eq("user_id", profile.user_id)
    .eq("market", "us_equity")
    .eq("state", "armed");
  if (plansError) {
    result.errors.push({ userId: profile.user_id, reason: `Could not load plans: ${plansError.message}` });
    return;
  }

  // An activated plan whose entry was still waiting when it was activated
  // (an old level resting for its second test, a crossing waiting for the
  // reaction) is placed on the pass that finds it confirmed. Activation tries
  // once; without this the plan sat "automated" with no order until it expired.
  await placeRestingEntries(supabase, profile.user_id, openRows, (plans ?? []) as CandidatePlanRow[], result);

  // Gann's score first (`rankPlansByScore`).
  const unranked = ((plans ?? []) as CandidatePlanRow[]).filter((plan) => !alreadyAutomated.has(plan.plan_id));
  const { scores, error: scoresError } = await readPlanScores(supabase, profile.user_id, unranked.map((p) => p.instrument));
  // Not fatal: the run goes ahead in the query's order, and says so.
  if (scoresError) result.errors.push({ userId: profile.user_id, reason: `Could not read the scores to rank plans: ${scoresError}` });
  const candidates = rankPlansByScore(unranked, scores);

  // A member's choice of "live" only ever becomes a live order once the
  // dedicated kill switch is off AND a sign-off is on record
  // (checkAutonomousLiveTradingAuthorized, lib/automation/
  // autonomous-live-gate.ts) — see
  // docs/AUTOMATED_PORTFOLIO_MANAGER_LIVE_REVIEW.md. Absent that, the loop
  // does not silently substitute paper for a member who asked for live: it
  // skips their candidates for this run and says why, so "no active
  // deployments" reads as "not authorized yet," not as an unexplained no-op.
  let executionMode: "paper" | "live" = "paper";
  let liveDollarRiskSpentToday = 0;
  // During the proving period every profile runs on paper (AUTONOMOUS_PROVING_PERIOD).
  if (profile.execution_mode === "live" && !AUTONOMOUS_PROVING_PERIOD) {
    const authorization = await checkAutonomousLiveTradingAuthorized(supabase);
    if (!authorization.authorized) {
      result.plansSkipped += candidates.length;
      if (candidates.length > 0) {
        result.errors.push({
          userId: profile.user_id,
          reason: `Live execution requested but not yet authorized: ${authorization.reason}`,
        });
      }
      return;
    }
    executionMode = "live";
    liveDollarRiskSpentToday = await sumLiveDollarRiskActivatedSince(
      supabase,
      profile.user_id,
      new Date(Date.now() - 24 * 60 * 60 * 1000),
    );
  }

  // Sizing has to read the account this loop is actually about to trade
  // against — a live activation sized off the $100k paper balance instead
  // of the member's real, possibly much smaller (or larger) live equity
  // would either wildly over- or under-risk the account. Fails closed: an
  // authorized "live" profile with no readable live equity skips this run
  // rather than falling back to the paper balance as a stand-in.
  let equityBasis: number;
  // Costs of the paper book's open positions, for the size ladder below.
  const openCosts: number[] = [];
  if (executionMode === "live") {
    const live = await readLiveAccountValue(supabase, profile.user_id);
    if (!live.verified) {
      result.plansSkipped += candidates.length;
      if (candidates.length > 0) {
        result.errors.push({
          userId: profile.user_id,
          reason: "Live execution authorized but no verified live account equity to size against — skipping this run.",
        });
      }
      return;
    }
    equityBasis = live.equity;
  } else {
    // Cash alone holds a short's sale proceeds and leaves longs out, so the
    // unit is sized on equity, a short counted against it (paperEquity), as
    // placement and the resting-entry guard read it.
    const [account, open] = await Promise.all([
      getOrCreateAccount(supabase, profile.user_id),
      listOpenPositions(supabase, profile.user_id),
    ]);
    for (const p of open) openCosts.push(Math.abs(Number(p.qty) * Number(p.avg_entry_price)));
    // An activation still resting for its entry (a paused one too, since it
    // can resume) holds its rung, at the shares its risk buys at the plan's
    // entry, until its position opens.
    const held = new Set(open.map((p) => p.symbol.toUpperCase()));
    const armedById = new Map(((plans ?? []) as CandidatePlanRow[]).map((p) => [p.plan_id, p]));
    for (const row of openRows) {
      const plan = armedById.get(row.plan_id);
      if (!plan || held.has(plan.instrument.toUpperCase())) continue;
      const entry = Number(plan.entry_trigger);
      const rps = Math.abs(entry - Number(plan.invalidation));
      const risk = Number(row.configuration?.allocatedDollarRisk ?? 0);
      if (rps > 0 && risk > 0) openCosts.push(Math.floor(risk / rps + 1e-9) * entry);
    }
    equityBasis = Math.max(
      paperEquity(account.cash, open.map((p) => ({ side: p.side, qty: p.qty, price: p.avg_entry_price }))),
      0,
    );
  }
  // Gann's trading unit (A-RISK-04, rule 24; owner, 2026-10-16, Q7): the
  // paper account steps up only once profits equal its starting capital, and
  // neither account steps up on a long run of wins. A live account's starting
  // capital is its first verified equity (lib/risk/profitPeak.ts), as
  // placement reads it; until 2026-10-22 it was taken as none, so the live
  // unit was the whole equity (recheck, A-RISK-04).
  const [run, liveStart] = await Promise.all([
    readWinningRun(supabase, profile.user_id),
    executionMode === "live" ? readLiveStartingCapital(supabase, profile.user_id) : Promise.resolve(null),
  ]);
  // A-RISK-07: after large profits, a tenth of the profits at most, still
  // after a loss, read on the equity before the unit (lib/risk/profitPeak.ts).
  const profitCeiling = await readProfitCeiling(supabase, profile.user_id, executionMode === "live" ? "live" : "paper", equityBasis);
  const fixedRiskUsd = await readFixedTierRisk(supabase, profile.user_id, executionMode, equityBasis);
  equityBasis =
    executionMode === "live"
      ? run
        ? gannRiskCapital({ equity: equityBasis, startingCapital: liveStart ?? 0, ...run }).capital
        : Math.min(equityBasis, liveStart ?? Infinity)
      : run
        ? gannRiskCapital({ equity: equityBasis, startingCapital: run.paperStartingCapital, ...run }).capital
        : Math.min(equityBasis, STARTING_CASH);

  const allocatedDollarRisk = allocatedDollarRiskFor(equityBasis, profile.risk_profile, profitCeiling, fixedRiskUsd);
  if (!(allocatedDollarRisk > 0)) {
    result.plansSkipped += candidates.length;
    if (candidates.length > 0) {
      result.errors.push({ userId: profile.user_id, reason: "No trading capital to size against — skipping this run." });
    }
    return;
  }

  // No daily count of new positions (Q8, Gann sets none; owner 2026-10-21,
  // "What would Gann do"). Until then this loop stopped at three a day
  // (the old MAX_NEW_POSITIONS_PER_DAY, removed with R-019). Gann's capital rules bound it instead, at
  // placement: at most five stocks, 30 points of capital a share and a tenth
  // of the capital at risk (lib/risk/gannCapital.ts). Candidates still go
  // best tier first, so the strongest take the room.

  // Gann's even figures (owner, 2026-09-28): with auto-ordering at round
  // numbers off (the default), an entry just short of a round number is not
  // placed unless the plan's own breakout level is that number. See
  // lib/gann/evenFigures.ts#roundNumberEntryBlocked.
  const { data: settingsRow } = await supabase.from("settings").select("prefs").eq("user_id", profile.user_id).maybeSingle();
  const gannPrefs = resolveGannRulePrefs((settingsRow as { prefs?: unknown } | null)?.prefs ?? null);
  // A-EXIT-05 (W022 p.113): Gann goes flat before he is away from the market,
  // so inside the trader's away window nothing new is opened for them. Open
  // positions keep their exits.
  if (candidates.length > 0 && awayReminderDue(gannPrefs)) {
    result.plansSkipped += candidates.length;
    result.errors.push({
      userId: profile.user_id,
      reason: `Skipped ${candidates.length} candidate(s): the trader will be away from ${gannPrefs.awayFrom}, so no new position is opened.`,
    });
    return;
  }
  // M-K4: twice a year Gann closes out every trade and rests (ref: SRC-002,
  // Book I; the rest window, `traderPrefs.ts`), so automation opens
  // nothing new in it, as in the away window (recheck 2026-10-22; it read only
  // the away window). It follows the trader's own reminder setting: a trader
  // who turned the rest reminder off, or dismissed it for this period, chose
  // to keep trading, and the method never forces that choice. Open positions
  // keep their exits; nothing is closed for them.
  const rest = candidates.length > 0 ? restReminderDue(gannPrefs) : null;
  if (rest) {
    result.plansSkipped += candidates.length;
    result.errors.push({
      userId: profile.user_id,
      reason: `Skipped ${candidates.length} candidate(s): the twice-yearly rest runs ${rest.opens} to ${rest.closes}, so no new position is opened.`,
    });
    return;
  }

  // The day's loss lock and the pause after three losses
  // (lib/risk/autoEntryHold.ts): nothing new is activated while either holds.
  // Placement checks it again, and the options pass below asks for itself.
  const lossHold = candidates.length > 0 && executionMode === "paper" ? await autoEntryHold(supabase, profile.user_id) : null;
  if (lossHold) {
    result.plansSkipped += candidates.length;
    result.errors.push({ userId: profile.user_id, reason: lossHold.reason });
    return;
  }

  // New options on the trader's own signals, after the same away and rest
  // holds as a share entry. Execute grade and a confirmed entry only.
  // Every armed plan counts, including one whose share entry was activated on
  // an earlier pass: its confirmation may only come now.
  const allPlans = (plans ?? []) as CandidatePlanRow[];
  const optionScores = allPlans.length > 0 && (await isOwnerUserId(profile.user_id)) ? (await readPlanScores(supabase, profile.user_id, allPlans.map((p) => p.instrument))).scores : scores;
  optionNote(
    await openSimOptions(supabase, profile.user_id, allPlans, optionScores).catch((e): OptionPassResult => ({ opened: [], closed: [], held: [], errors: [e instanceof Error ? e.message : String(e)] })),
  );

  for (const plan of candidates) {
    if (!matchesDirectionalBias(plan.direction, profile.directional_bias)) {
      result.plansSkipped++;
      continue;
    }
    if (!matchesVolatilityTrigger(plan, profile.volatility_trigger_type, profile.volatility_trigger_value)) {
      result.plansSkipped++;
      continue;
    }
    // A plan whose stop has broken is retired, not a candidate (lib/lifecycle/armFromBars.ts#stopBrokenSince).
    const broken = await planStopBroken({
      instrument: plan.instrument,
      market: plan.market,
      direction: plan.direction,
      invalidation: Number(plan.invalidation),
      generatedAt: plan.generated_at,
    }).catch(() => null);
    if (broken !== false) {
      result.plansSkipped++;
      result.errors.push({
        userId: profile.user_id,
        planId: plan.plan_id,
        reason: broken ? "Stop already broken; the plan is retired." : "Couldn't read bars to check the stop; skipped this run.",
      });
      continue;
    }
    if (!gannPrefs.autoOrderRoundNumbers) {
      // The plan's entry is Gann's reaction buy, the crossed level plus 1
      // point, with its stop 3 points the other side (PLAN.md item 4); the
      // level is recovered from the two. A stop-and-reverse plan's entry and
      // stop are not that pair, so its level is read back from the entry alone.
      const entry = Number(plan.entry_trigger);
      // An old-level plan (a double or triple bottom) rests at the level
      // itself, and a held bottom's at the last close: neither crossed one.
      const crossedLevel = isPivotSignal(plan.signal_id)
        ? levelBeforeThreePoints(entry, plan.direction)
        : restsWithoutCrossing(plan.entry_kind)
          ? entry
          : gannCrossedLevel(entry, Number(plan.invalidation));
      const rn = roundNumberEntryBlocked({ entry, direction: plan.direction, crossedLevel });
      if (rn.blocked) {
        result.plansSkipped++;
        result.errors.push({ userId: profile.user_id, planId: plan.plan_id, reason: rn.note ?? "Held at a round number." });
        continue;
      }
    }

    let tradeDollarRisk = allocatedDollarRisk;
    // Paper trades are sized on a ladder of account sizes, two-, three- and
    // four-figure positions beside the account's own (lib/automation/sizeLadder.ts).
    // A smaller rung only takes shares away, so Gann's ceilings still hold.
    let rungCost: number | null = null;
    if (executionMode === "paper") {
      const entry = Number(plan.entry_trigger);
      const riskPerShare = Math.abs(entry - Number(plan.invalidation));
      if (riskPerShare > 0) {
        const accountQty = Math.floor(allocatedDollarRisk / riskPerShare + 1e-9);
        const choice = chooseSizeRung({ entry, accountQty, openCosts });
        if (choice) {
          if (choice.rung !== "full") tradeDollarRisk = choice.qty * riskPerShare;
          rungCost = choice.qty * entry;
        }
      }
    }
    // The member's per-trade dollar cap (lib/automation/tradeDollarCap.ts):
    // only takes shares away, and placement holds the order to it again.
    const cap = readTradeDollarCap(profile.max_trade_dollars);
    if (cap != null) {
      const entry = Number(plan.entry_trigger);
      const riskPerShare = Math.abs(entry - Number(plan.invalidation));
      const capQty = maxSharesForCap(cap, entry);
      if (capQty < 1 || !(riskPerShare > 0)) {
        result.plansSkipped++;
        result.errors.push({ userId: profile.user_id, planId: plan.plan_id, reason: capRefusal(plan.instrument, cap, entry) });
        continue;
      }
      const sized = Math.floor(tradeDollarRisk / riskPerShare + 1e-9);
      if (sized > capQty) {
        tradeDollarRisk = capQty * riskPerShare;
        if (executionMode === "paper") rungCost = capQty * entry;
      }
    }
    if (executionMode === "live") {
      tradeDollarRisk = Math.min(tradeDollarRisk, AUTONOMOUS_LIVE_MAX_DOLLAR_RISK_PER_TRADE);
      if (liveDollarRiskSpentToday + tradeDollarRisk > AUTONOMOUS_LIVE_MAX_DAILY_DOLLAR_RISK) {
        result.plansSkipped++;
        result.errors.push({
          userId: profile.user_id,
          planId: plan.plan_id,
          reason: `Skipped — would exceed the $${AUTONOMOUS_LIVE_MAX_DAILY_DOLLAR_RISK} autonomous live daily risk cap.`,
        });
        continue;
      }
    }

    const activation = await activateAutomationProfile(supabase, profile.user_id, {
      planId: plan.plan_id,
      automationMode: "system_plan",
      executionMode,
      configuration: { allocatedDollarRisk: tradeDollarRisk },
    });
    if (activation.ok) {
      result.plansActivated++;
      if (rungCost != null) openCosts.push(rungCost);
      if (executionMode === "live") liveDollarRiskSpentToday += tradeDollarRisk;
    } else {
      result.plansSkipped++;
      result.errors.push({
        userId: profile.user_id,
        planId: plan.plan_id,
        reason: activation.error ?? "Activation failed for an unknown reason.",
      });
    }
  }
}

/**
 * Retries the placement of every active activation whose plan is still armed
 * and that has never had an order submitted. Placement re-reads the closed
 * bars (`lib/trade/place-order.ts`), so an entry still waiting is refused and
 * logged once, and one whose reaction has come goes at the market. "Never had
 * an order" is read from the activation's own audit trail, not `orders`, whose
 * closed rows are pruned: a trade that already ran and closed is never
 * re-entered from the same activation. The away window (A-EXIT-05) holds these
 * too, as it holds new activations.
 */
async function placeRestingEntries(
  supabase: SupabaseClient,
  userId: string,
  openRows: { profile_id: string; plan_id: string; status: string }[],
  armedPlans: CandidatePlanRow[],
  result: PortfolioManagerRunResult,
): Promise<void> {
  const armedIds = new Set(armedPlans.map((p) => p.plan_id));
  const waiting = openRows.filter((r) => r.status === "active" && armedIds.has(r.plan_id));
  if (waiting.length === 0) return;

  const { data: submitted, error } = await supabase
    .from("automation_events")
    .select("profile_id")
    .eq("user_id", userId)
    .eq("kind", "broker_order_submitted")
    .in(
      "profile_id",
      waiting.map((r) => r.profile_id),
    );
  if (error) {
    // Fails closed: an unreadable trail could hide an order already placed.
    result.errors.push({ userId, reason: `Could not read automation history: ${error.message}` });
    return;
  }
  const placed = new Set(((submitted ?? []) as { profile_id: string }[]).map((r) => r.profile_id));

  const { data: settingsRow } = await supabase.from("settings").select("prefs").eq("user_id", userId).maybeSingle();
  const restingPrefs = resolveGannRulePrefs((settingsRow as { prefs?: unknown } | null)?.prefs ?? null);
  if (awayReminderDue(restingPrefs) || restReminderDue(restingPrefs)) return;

  for (const row of waiting) {
    if (placed.has(row.profile_id)) continue;
    const outcome = await authorizeAutomatedOrder(supabase, userId, row.profile_id, { retry: true });
    if (outcome.authorized) result.restingOrdersPlaced++;
  }
}

/**
 * Sums `allocatedDollarRisk` across this member's autonomous-loop live
 * activations (`automation_mode = 'system_plan'`, `execution_mode = 'live'`)
 * created since `since`, to enforce `AUTONOMOUS_LIVE_MAX_DAILY_DOLLAR_RISK`
 * as a real rolling window rather than a per-run counter that forgets
 * everything between invocations. Deliberately does not include the
 * plan-scoped flow's member-clicked live activations — those are a
 * separately reviewed, separately capped risk (`MAX_ALLOCATED_DOLLAR_RISK`
 * in `lib/automation/service.ts`), not this loop's budget to spend.
 */
async function sumLiveDollarRiskActivatedSince(
  supabase: SupabaseClient,
  userId: string,
  since: Date,
): Promise<number> {
  const { data, error } = await supabase
    .from("automation_profiles")
    .select("configuration")
    .eq("user_id", userId)
    .eq("automation_mode", "system_plan")
    .eq("execution_mode", "live")
    .gte("created_at", since.toISOString());
  if (error) {
    console.error(`sumLiveDollarRiskActivatedSince: query failed for ${userId} — ${error.message}`);
    // Fails closed: an unreadable spend history is treated as "budget
    // already spent," never as room to spend more.
    return AUTONOMOUS_LIVE_MAX_DAILY_DOLLAR_RISK;
  }
  return ((data ?? []) as { configuration: { allocatedDollarRisk: number } }[]).reduce(
    (sum, row) => sum + Number(row.configuration.allocatedDollarRisk ?? 0),
    0,
  );
}

export function matchesDirectionalBias(direction: "bullish" | "bearish", bias: DirectionalBias): boolean {
  if (bias === "BOTH") return true;
  if (bias === "BULLISH_ONLY") return direction === "bullish";
  return direction === "bearish";
}

/**
 * The dial reads "only deploy when a move exceeds this threshold." There is
 * no live intraday tick feed in this batch loop to measure the underlying's
 * realized move against, so the proxy is the plan's own priced risk — the
 * entry-to-stop distance, which is exactly the size of move the setup is
 * built to withstand. A tighter (smaller) trigger value takes more setups;
 * a wider one restricts to setups already carrying a larger built-in move.
 */
export function matchesVolatilityTrigger(
  plan: Pick<CandidatePlanRow, "entry_trigger" | "invalidation">,
  triggerType: TriggerType,
  triggerValue: number,
): boolean {
  const dollarMove = Math.abs(plan.entry_trigger - plan.invalidation);
  if (triggerType === "DOLLAR_AMOUNT") return dollarMove >= triggerValue;
  if (plan.entry_trigger <= 0) return false;
  const pctMove = (dollarMove / plan.entry_trigger) * 100;
  return pctMove >= triggerValue;
}
