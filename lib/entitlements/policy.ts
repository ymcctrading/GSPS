/**
 * GSPS Phase 3 entitlement policy resolver.
 *
 * Server-only. Resolves the scan-quota / result-visibility / monitor-capacity
 * policy for a profile's tier. This is the single source of truth other
 * server code must call through — no route, job, or component should compare
 * `profile.tier` (or `PlatformTier`) against a literal string to decide what a
 * user can do; call `getEntitlementPolicy`/`getUserEntitlementPolicy` instead.
 *
 * Tier naming: the product/spec names for these four tiers are Novice, Pro,
 * Expert, and Wall Street (docs/GSPS_TIER_ENTITLEMENT_SPEC.md). The already-shipped billing
 * enum (`PlatformTier` in lib/tiers.ts, backing Stripe checkout/webhook code
 * from PR #85) uses PRACTICE/STANDARD/INVESTOR_MODE/SYSTEM_MASTERY. Rather
 * than introduce a second tier concept, this module reuses that enum and
 * rank order one-to-one:
 *
 *   Novice      -> PRACTICE
 *   Pro         -> STANDARD
 *   Expert      -> INVESTOR_MODE
 *   Wall Street -> SYSTEM_MASTERY
 *
 * User-facing copy may say "Novice"/"Pro"/"Expert"/"Wall Street"; the enum
 * values and `TIER_META` labels are unchanged so Stripe/checkout/webhook code
 * that already keys off them is untouched by this PR.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getUserTier, type PlatformTier } from "@/lib/tiers";
import type { ExitProfileId } from "@/lib/trade/exit-profiles";
import type { StrategyModeId } from "@/lib/strategies/types";
import { MAX_CORRELATED_RISK_GROUPS } from "@/lib/risk/config";

export type Limit = number | "unlimited";

export type ProcessingPriority = "standard" | "elevated" | "high" | "highest";

export type EntitlementPolicy = {
  /** 6:30 AM ET Morning Preparation scan — included on every tier. */
  morningPreparationScanEnabled: boolean;
  /** 9:15 AM ET confirmation scan — included on every tier. */
  morningConfirmationScanEnabled: boolean;
  manualDashboardScansPerDay: Limit;
  /**
   * Higher-risk alerts on the Dashboard's trade cards (the range breakout,
   * lib/setups/cardRecords.ts `CARD_KIND_GRADE`): shown labelled as an alert,
   * not a verified setup. Expert and Wall Street only (owner, 2026-11-12). The
   * lower tiers' counterpart is the range-low card, the patient side of the
   * same range, which every tier gets.
   */
  higherRiskAlertsEnabled: boolean;
  /**
   * Which version of the trendline break setups this tier sees
   * (lib/setups/trendline/), one or the other, never both: "early" is
   * confirmed during the session on a closed 5-minute bar, "close" on the
   * completed day (owner, 2026-12-28: "earlier is better suited for expert and
   * wall st tier, while safer is more for novice and pro"). Each is a designed
   * pole: the quick entry, and the one that waits for the day to prove it.
   */
  trendlineBreakVersion: "early" | "close";
  guidedScansPerDay: Limit;
  maxDashboardSetupsPerScan: 6 | 12 | 20 | 30;
  universeScansEnabled: boolean;
  manualTickerScansEnabled: boolean;
  automationEnabled: boolean;
  intradayScansEnabled: boolean;
  /**
   * A distinct, separately bounded intraday capability for Pro, added
   * 2026-08-29 per docs/GSPS_TIER_ENTITLEMENT_SPEC.md's correction note and
   * ROADMAP.md. Deliberately not the same flag as `intradayScansEnabled`
   * (Expert+'s full, unrestricted intraday scans): Pro's module is capped
   * (fewer setups displayed, a narrower closed-bar confirmation window, and
   * concurrent-position, consecutive-loss, and daily-loss rules (no count a day, Q8) —
   * see lib/promotion/pro-intraday.ts) rather than a smaller slice of the
   * same unrestricted product. `intradayScansEnabled` stays `false` for
   * STANDARD; this flag is the only thing that changes for Pro.
   */
  proIntradayModuleEnabled: boolean;
  /**
   * How many times a user may refresh the on-demand intraday scan
   * (`/api/intraday-scan`), per America/New_York day and per rolling seven
   * days — both apply, whichever runs out first. Project owner direction,
   * 2026-09-30: the intraday cards update "a certain amount of times per
   * day/week, dependent upon tiers". `0` for a tier with no intraday access at
   * all (Novice); `"unlimited"` keeps the panel's automatic refresh, so the
   * cap only exists where a person has to choose when to spend a refresh. The
   * numbers were set by the owner on 2026-09-30 (Pro 3 a day / 10 a week, Expert
   * 5 / 21, Wall Street unchanged) and are tuned here, in the one place the
   * entitlement numbers live; enforcement is
   * `lib/entitlements/intraday-refresh.ts`. The scheduled system scan
   * (cron, `Authorization: Bearer`) is not a user refresh and is never counted.
   */
  intradayRefreshesPerDay: Limit;
  intradayRefreshesPerWeek: Limit;
  backtestingEnabled: boolean;
  /**
   * Whether a user sees the scored setup's exact weighted figure (e.g.
   * `6.67`) or the value rounded to the nearest half point (`6.5`). Added
   * 2026-09-16 (project owner direction) once the 2026-09-14 weight
   * rebalance made `decision.score` fractional by design
   * (`lib/scoring/weights.ts`'s `DEFAULT_CRITERION_WEIGHTS`): a raw figure
   * like `6.06` reads as noise, not signal, to Novice/Pro traders still
   * learning what the score means, while Expert/Wall Street are expected to
   * reason about the precise weighted number. See `lib/scoring/display.ts`,
   * the module every score-rendering surface should format through rather
   * than rounding ad hoc.
   */
  exactScoreDisplayEnabled: boolean;
  /**
   * Strategy Modes (AGENTS.md's "Strategy Modes" section;
   * docs/STRATEGY_MODES.md) — which non-default, non-Gann entry/stop/target
   * techniques this tier may select. `[]` means the tier sees only GSPS's
   * own structural/Gann trade plan, with no Strategy Mode selector at all.
   * `"all"` means every mode in `lib/strategies/registry.ts` is available.
   * Added 2026-09-23, direct project-owner instruction: Expert/Wall Street
   * get full access; Pro is scoped to the four modes built directly on
   * indicators Pro can already see on the chart (MACD, RSI, the EMA/SMA
   * crossover, VWAP); Novice gets none, consistent with every other
   * advanced/self-directed capability on this ladder (backtesting,
   * automation, intraday) being withheld from Novice. This is a pure
   * access-control decision with no Gann-sourcing or cycle-periodicity claim
   * of its own (AGENTS.md's Three-question mandate, questions 1/2 do not
   * apply here) — read through Polarity (question 3) the same way the
   * novice/expert interface-design worked example in AGENTS.md's mandate
   * section does: the four-tier ladder holds one coherent product together
   * rather than splitting it, each tier's depth matched to what it's ready
   * to use safely.
   */
  allowedStrategyModes: "all" | readonly Exclude<StrategyModeId, "gsps">[];
  /**
   * Custom-script Strategy Modes authoring (`lib/strategies/custom/`,
   * `docs/STRATEGY_MODES.md`'s "Custom-script / plugin system" section).
   * Whether this tier may create/edit/save a DSL script at all — distinct
   * from `allowedStrategyModes` above, which only governs selecting one of
   * the nine GSPS-built modes. Added 2026-09-23, direct project-owner
   * instruction, confirmed before Phase 2 (the plugin registry/CRUD API)
   * was built: Wall Street (SYSTEM_MASTERY) only, one rung above
   * `allowedStrategyModes: "all"` (which Expert also gets) — authoring is
   * categorically more sensitive than selecting a pre-vetted built-in mode,
   * even though the DSL itself is sandboxed. A script's own author is
   * always allowed to use (select) the scripts they authored; there is no
   * separate "usage" flag because v1 has no sharing/marketplace (see
   * AGENTS.md's "Strategy Modes" section for the full reasoning) — a script
   * only ever runs for the account that authored it.
   */
  customScriptAuthoringEnabled: boolean;
  /**
   * How the options plan trades for this tier (owner, 2026-12-08). It reads
   * the book's own rules for when to buy and for how long a contract runs
   * (`lib/brokers/option-plan.ts`):
   * - `strict`: Novice. Only a near-the-money contract of about 30 days that
   *   fits the cash; no same-day contract.
   * - `same_day_paper`: Pro. The same rules, and a same-day contract only on
   *   paper, as practice.
   * - `same_day_live`: Expert and Wall Street. A same-day contract may be
   *   placed live where a live options account is connected.
   * The owner's own accounts run the cheap-contract plan during the growth
   * test (`lib/auth/owner.ts`), which this field does not change.
   */
  optionsPlanMode: "strict" | "same_day_paper" | "same_day_live";
  /**
   * The exit profiles this tier may use (`lib/trade/exit-profiles.ts`) and
   * the one it starts on (owner, 2026-12-08): cautious and risk-averse
   * members, and Novice and Pro, start on cautious; Expert and Wall Street on
   * aggressive; small accounts and anyone after the "goldilocks zone" may
   * pick goldilocks ("Goldilocks Zone") on any tier, and the stepped exit (TP1, TP2,
   * MTP) is an option on every tier (owner, 2026-12-08 12:29 PM ET, restoring
   * the night's settings as the defaults). A member's own pick comes from
   * the automation dial (`exitProfileForDial`); the owner's two accounts
   * start on cautious (`lib/trade/exit-profile-plan.ts`).
   */
  exitProfiles: { default: ExitProfileId; allowed: readonly ExitProfileId[] };
  /**
   * Distinct correlated risk groups an account may hold open at once
   * (`lib/risk/position-limits.ts`), or `"unlimited"` for no cap. The spec
   * pack's one-group rule is stated for a Novice account at low equity ("at
   * $450", `lib/risk/config.ts#MAX_CORRELATED_RISK_GROUPS`). Until
   * 2026-10-16 it was applied to every tier, and because group membership is
   * approximated by the symbol itself, that limited every account, Wall
   * Street included, to one open symbol at a time. Novice keeps the cap.
   */
  maxCorrelatedRiskGroups: Limit;
  /**
   * Whether the percent-of-equity ceilings (25% in one position, 65%
   * deployed, 2% open risk; `lib/risk/position-limits.ts`) apply. Novice only
   * since 2026-10-21: those ceilings are GSPS's guard rails for a learner, not
   * Gann's rules, and above Novice they refused the size Gann's own capital
   * rules give (AAPL at 31% of equity on a 1% risk, 2026-10-20). Every tier is
   * still held to Gann's capital rules (`lib/risk/gannCapital.ts`).
   */
  percentRiskCeilings: boolean;
  /**
   * How far ahead an auto-trader paper stock buy must be before its stop is raised to keep
   * half the best gain, as a share of the stock's 14-session average true
   * range (owner, 2026-12-28: "1/4 for novice and pro, and 1/2 for expert and
   * wall st"; `lib/trade/profit-lock.ts`). Read once, at the fill.
   */
  profitLockStart: 0.25 | 0.5;
  maxActiveWatchMonitors: Limit;
  maxAutomationWorkflows: Limit;
  maxCustomAlertRules: Limit;
  maxSavedWatchlists: Limit;
  maxSymbolsPerWatchlist: Limit;
  scanHistoryRetentionDays: Limit;
  processingPriority: ProcessingPriority;
};

/**
 * Plan values transcribed from docs/GSPS_TIER_ENTITLEMENT_SPEC.md ("Plan
 * entitlements" and "Operational capacities" tables). Keep this object as
 * the only place these numbers are declared — do not hardcode a tier's
 * quota/cap/capacity anywhere else.
 *
 * Exception: automationEnabled/maxAutomationWorkflows deliberately did NOT
 * originally match that doc's first draft, which said "Automation: Pro+".
 * The already-shipped `/automation` page (PR #23) gates on
 * `autonomous_portfolio_manager` in lib/tiers.ts, which is Wall Street
 * (SYSTEM_MASTERY) only -- confirmed as the intended behavior (2026-08-26)
 * rather than widened to match that draft. automationEnabled here is
 * `true` only for SYSTEM_MASTERY, and docs/GSPS_TIER_ENTITLEMENT_SPEC.md
 * has been corrected to match.
 */
const ENTITLEMENT_POLICY: Record<PlatformTier, EntitlementPolicy> = {
  PRACTICE: {
    morningPreparationScanEnabled: true,
    morningConfirmationScanEnabled: true,
    manualDashboardScansPerDay: 1,
    higherRiskAlertsEnabled: false,
    trendlineBreakVersion: "close",
    guidedScansPerDay: 1,
    maxDashboardSetupsPerScan: 6,
    universeScansEnabled: true,
    manualTickerScansEnabled: true,
    automationEnabled: false,
    intradayScansEnabled: false,
    proIntradayModuleEnabled: false,
    intradayRefreshesPerDay: 0,
    intradayRefreshesPerWeek: 0,
    backtestingEnabled: false,
    exactScoreDisplayEnabled: false,
    allowedStrategyModes: [],
    customScriptAuthoringEnabled: false,
    optionsPlanMode: "strict",
    exitProfiles: { default: "cautious", allowed: ["cautious", "goldilocks", "stepped"] },
    maxCorrelatedRiskGroups: MAX_CORRELATED_RISK_GROUPS,
    percentRiskCeilings: true,
    profitLockStart: 0.25,
    maxActiveWatchMonitors: 15,
    maxAutomationWorkflows: 0,
    maxCustomAlertRules: 10,
    maxSavedWatchlists: 3,
    maxSymbolsPerWatchlist: 25,
    scanHistoryRetentionDays: 30,
    processingPriority: "standard",
  },
  STANDARD: {
    morningPreparationScanEnabled: true,
    morningConfirmationScanEnabled: true,
    manualDashboardScansPerDay: 3,
    higherRiskAlertsEnabled: false,
    trendlineBreakVersion: "close",
    guidedScansPerDay: 2,
    maxDashboardSetupsPerScan: 12,
    universeScansEnabled: true,
    manualTickerScansEnabled: true,
    automationEnabled: false,
    intradayScansEnabled: false,
    proIntradayModuleEnabled: true,
    intradayRefreshesPerDay: 3,
    intradayRefreshesPerWeek: 10,
    backtestingEnabled: false,
    exactScoreDisplayEnabled: false,
    allowedStrategyModes: ["macdMomentum", "rsiReversal", "maCrossover", "vwap"],
    customScriptAuthoringEnabled: false,
    optionsPlanMode: "same_day_paper",
    exitProfiles: { default: "cautious", allowed: ["cautious", "goldilocks", "stepped"] },
    maxCorrelatedRiskGroups: "unlimited",
    percentRiskCeilings: false,
    profitLockStart: 0.25,
    maxActiveWatchMonitors: 50,
    maxAutomationWorkflows: 0,
    maxCustomAlertRules: 50,
    maxSavedWatchlists: 10,
    maxSymbolsPerWatchlist: 100,
    scanHistoryRetentionDays: 90,
    processingPriority: "elevated",
  },
  INVESTOR_MODE: {
    morningPreparationScanEnabled: true,
    morningConfirmationScanEnabled: true,
    manualDashboardScansPerDay: 6,
    higherRiskAlertsEnabled: true,
    trendlineBreakVersion: "early",
    guidedScansPerDay: 6,
    maxDashboardSetupsPerScan: 20,
    universeScansEnabled: true,
    manualTickerScansEnabled: true,
    automationEnabled: false,
    intradayScansEnabled: true,
    proIntradayModuleEnabled: false,
    intradayRefreshesPerDay: 5,
    intradayRefreshesPerWeek: 21,
    backtestingEnabled: false,
    exactScoreDisplayEnabled: true,
    allowedStrategyModes: "all",
    customScriptAuthoringEnabled: false,
    optionsPlanMode: "same_day_live",
    exitProfiles: { default: "aggressive", allowed: ["cautious", "goldilocks", "aggressive", "stepped"] },
    maxCorrelatedRiskGroups: "unlimited",
    percentRiskCeilings: false,
    profitLockStart: 0.5,
    maxActiveWatchMonitors: 150,
    maxAutomationWorkflows: 0,
    maxCustomAlertRules: 200,
    maxSavedWatchlists: 25,
    maxSymbolsPerWatchlist: 250,
    scanHistoryRetentionDays: 365,
    processingPriority: "high",
  },
  SYSTEM_MASTERY: {
    morningPreparationScanEnabled: true,
    morningConfirmationScanEnabled: true,
    manualDashboardScansPerDay: "unlimited",
    higherRiskAlertsEnabled: true,
    trendlineBreakVersion: "early",
    guidedScansPerDay: "unlimited",
    maxDashboardSetupsPerScan: 30,
    universeScansEnabled: true,
    manualTickerScansEnabled: true,
    automationEnabled: true,
    intradayScansEnabled: true,
    proIntradayModuleEnabled: false,
    intradayRefreshesPerDay: "unlimited",
    intradayRefreshesPerWeek: "unlimited",
    backtestingEnabled: true,
    exactScoreDisplayEnabled: true,
    allowedStrategyModes: "all",
    customScriptAuthoringEnabled: true,
    optionsPlanMode: "same_day_live",
    exitProfiles: { default: "aggressive", allowed: ["cautious", "goldilocks", "aggressive", "stepped"] },
    maxCorrelatedRiskGroups: "unlimited",
    percentRiskCeilings: false,
    profitLockStart: 0.5,
    maxActiveWatchMonitors: "unlimited",
    maxAutomationWorkflows: "unlimited",
    maxCustomAlertRules: "unlimited",
    maxSavedWatchlists: "unlimited",
    maxSymbolsPerWatchlist: "unlimited",
    scanHistoryRetentionDays: "unlimited",
    processingPriority: "highest",
  },
};

/** Server-only, pure. Never trust a client-supplied tier — resolve it first. */
export function getEntitlementPolicy(tier: PlatformTier): EntitlementPolicy {
  return ENTITLEMENT_POLICY[tier];
}

/**
 * Resolves a profile's entitlement policy from the authoritative
 * `profiles.tier` column — never from client-supplied plan/tier data.
 * Defaults to PRACTICE (via `getUserTier`) for a missing/unrecognized tier,
 * consistent with fail-closed: an unresolvable tier gets the least
 * permissive policy, never a more permissive one.
 */
export async function getUserEntitlementPolicy(
  supabase: SupabaseClient,
  userId: string,
): Promise<EntitlementPolicy> {
  const tier = await getUserTier(supabase, userId);
  return getEntitlementPolicy(tier);
}

/**
 * The exit profile a member's trades are measured under: their own pick when
 * the tier allows it, else the tier's default. Server-only, like the rest of
 * this module; the tier is resolved, never client-supplied.
 */
export function exitProfileFor(tier: PlatformTier, chosen?: string | null): ExitProfileId {
  const { default: fallback, allowed } = getEntitlementPolicy(tier).exitProfiles;
  return chosen && (allowed as readonly string[]).includes(chosen) ? (chosen as ExitProfileId) : fallback;
}
