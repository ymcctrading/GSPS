/** Shared types for the GSPS scan engine. */

import type { BreakdownKey, CriterionKey } from "@/lib/scoring/weights";
import type { DecisionLag } from "@/lib/data/latency";
import type { LiquidityRead } from "@/lib/scan/liquidity";
import type { RegimeRead, SignalVerdict } from "@/lib/signals/types";
import type { GannConfluenceResult, SaraConfluenceResult } from "@/lib/signals/confluence/types";
import type { NoviceEligibility } from "@/lib/universe/types";
import type { ConfluenceType } from "@/lib/gann/digitalRoot";
import type { PlanExpiredNotice } from "@/lib/gann/planExpiry";
import type { NineSetup } from "@/lib/scoring/nine/setup";
import type { BriefTrace, SetupBrief } from "@/lib/setups/brief";

/**
 * `"commodity"` is a recognized value with no live market-data connection
 * yet — see `lib/data/commodity.ts`. It exists so the scan/scoring/Gann
 * pipeline's types are ready for a future data source without a breaking
 * change to this union later. Until that provider is actually registered in
 * `lib/data/provider.ts`'s `getMarketDataProvider()`, nothing in the
 * universe/scan layer should produce a symbol tagged `"commodity"` — every
 * `assetClass === "crypto" ? ... : ...` binary check elsewhere in this
 * codebase (liquidity floors, market sessions, learning-event mapping, etc.)
 * silently treats it like `"us_equity"`, which is only safe while no such
 * symbol exists to flow through them.
 */
export type AssetClass = "us_equity" | "crypto" | "commodity";

export interface Bar {
  t: string; // ISO timestamp
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Chart/scan timeframes. The name is the length of one candle — a "5Min" bar
 * covers exactly five minutes. See `lib/timeframe.ts` for intervals, labels and
 * lookback windows.
 */
export type Timeframe =
  | "1Year"
  | "1Month"
  | "1Week"
  | "1Day"
  | "4Hour"
  | "2Hour"
  | "1Hour"
  | "15Min"
  | "5Min"
  | "1Min";

export type Direction = "bullish" | "bearish" | "none";

/** Reversal pattern bar states. */
export type StratState = "1" | "2U" | "2D" | "3";

export interface StratPattern {
  name: "2-1-2" | "2-2" | "1-2-2" | "3-2-2" | "3-1-2" | "PMG";
  direction: Exclude<Direction, "none">;
  /** Price that must be broken by one penny to trigger the trade. */
  triggerPrice: number;
  /** Structural stop: one penny opposite the trigger candle. */
  stopPrice: number;
  description: string;
}

export interface TrendReading {
  timeframe: Timeframe;
  direction: Exclude<Direction, "none"> | "sideways";
  /** Recent swing-derived support/resistance levels. */
  support: number[];
  resistance: number[];
}

export interface GannLevels {
  /**
   * Nearest Gann fan line values and their angle labels. Support while price
   * sits above the line, resistance while below — see lib/analysis/levelRole.
   * Anchored on daily bars, so these are daily-structure levels: see
   * LEVEL_TIMEFRAME_USAGE["1Day"] for how that's meant to be used.
   */
  fanLines: { angle: string; price: number; distancePct: number; role: "support" | "resistance" }[];
  /** Square of 9 cardinal/ordinal levels near current price. Same role rule as fanLines. */
  squareOf9: { degree: number; price: number; distancePct: number; role: "support" | "resistance" }[];
  /** Whether today falls in a Gann time-cycle window, either direction. Display only. */
  timeCycleActive: boolean;
  /**
   * A low-anchored turn window is active. Display only since 2026-09-10 —
   * `timeCycle` (the scored criterion this fed) was replaced by
   * `timePriceSquare`; see lib/validation/criteria-registry.ts's RETIRED entry.
   */
  timeCycleBullishActive: boolean;
  /** A high-anchored turn window is active. Display only — see `timeCycleBullishActive`. */
  timeCycleBearishActive: boolean;
  timeCycleDates: string[];
  /**
   * A fixed annual calendar window (`ref: SRC-003`, 1930,
   * `docs/GANN_HISTORICAL_SOURCES.md` A4) is active — no per-symbol anchor,
   * no directional bias, unlike the pivot-anchored fields above. Optional so
   * existing fixtures/tests that predate this field keep working; every real
   * scan (`lib/scanTicker.ts`) populates it. See
   * `lib/gann/timeCycles.ts`'s header and `docs/GANN_PLATFORM_AUDIT.md` Part 4.
   */
  timeCycleFixedCalendarActive?: boolean;
  /** Upcoming fixed-calendar dates of interest (ISO date strings). See `timeCycleFixedCalendarActive`. */
  timeCycleFixedCalendarDates?: string[];
  /**
   * Yearly Ch. 7 cycles landing on the current month, counted
   * from major lows / highs on the monthly chart (`yearCycleConvergence`,
   * lib/gann/timeCycles.ts). The half of the time-cycle method the daily
   * `timeCycle*` fields above cannot reach on a year of daily bars. Display
   * only, like those. Optional: absent where no monthly history exists (the
   * backtest replay, which rolls monthly bars up from about a year of daily).
   */
  yearCycleBullishHits?: number;
  yearCycleBearishHits?: number;
  /**
   * Realized Gann-angle (1x1, etc.) slope since the most recent significant
   * low (bullish reading) and high (bearish reading) — lib/gann/normalizedSlope.ts.
   */
  angleSlopes: {
    anchorKind: "high" | "low";
    anchorPrice: number;
    barsSinceAnchor: number;
    slope: number;
    nearestAngle: { label: string; ratio: number; direction: "up" | "down" } | null;
  }[];
  /** Gann percentage retracement zones (eighths) off the last swing — lib/gann/retracement.ts. */
  retracementLevels: { fraction: number; label: string; price: number; distancePct: number; role: "support" | "resistance"; importance: number | null }[];
  /**
   * Digital-root/vortex price-time confluence off the same anchors as
   * `angleSlopes`. Confluence/context only, per blueprint 7.4 — never a
   * scored criterion's sole basis, only ANDed with an independent structural
   * check. See `lib/gann/digitalRoot.ts`'s `priceTimeConfluence`.
   */
  digitalRootConfluences: {
    anchorKind: "high" | "low";
    priceRoot: number;
    timeRoot: number;
    type: ConfluenceType;
  }[];
}

export interface TradeLevels {
  /**
   * Which of Gann's buying points priced the plan (PLAN.md item 5): the
   * reaction after a crossing, a resting order at the old bottom (top), or a
   * bottom (top) that has held, bought at the last close (step 4). Absent
   * means the crossing, the only kind before step 2.
   */
  entryKind?: "crossing" | "oldLevel" | "hold";
  /**
   * For a held bottom: which of Gann's hold rules found it (the low stood into
   * its second week, held two days after a bull-market reaction, or the record
   * low held). Display only.
   */
  holdBasis?: "weeks" | "days" | "record" | "rally" | "narrowWeek";
  /**
   * For a crossing, when the level crossed is not the last swing: the
   * previous year's top or bottom, or the record from before the 52 weeks
   * (PLAN.md item 5, step 3). Display only; the geometry is the same.
   */
  entrySource?: "priorYear" | "allTime";
  /** With `entrySource` "priorYear": the year whose top or bottom was crossed (step 3 review R9). */
  entryLevelYear?: number;
  /**
   * For a crossing: the level is an old bottom regained from below (an old
   * top lost from above, for a short) after a 3-point break (A-TREND-10).
   * Display only; the geometry is the same.
   */
  entryRegained?: true;
  /**
   * For an old level (`entryKind` "oldLevel"): a level of the other kind, an
   * old top bought on the decline back to it (an old bottom sold on the rally
   * up to it). Display only.
   */
  entryPolarity?: true;
  /**
   * For a crossing: the old level has not yet been crossed by a daily close 3
   * points past it (W006 Rule 3(b), p. 46), so the plan's entry, the reaction
   * buy 1 point past the level, waits on that close. Absent once the crossing
   * is made (`GannEntryTrigger.held`) and for every other kind.
   */
  entryAwaitsCrossing?: true;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number; // Runner target, scaled per asset class
  masterProfit: number; // Alias for takeProfit2 (for backward compatibility)
  riskPerShare: number;
  rewardToRiskTp1: number;
  rewardToRiskTp2: number;
  rewardToRiskMaster: number; // Alias for rewardToRiskTp2 (for backward compatibility)
  stopPctOfPrice: number;
  /** Warning when the structural stop is unusually wide for the instrument's candles; none for a bought option, whose premium is its stop (R-006). */
  stopBandWarning: string | null;
  /**
   * Equities only (`assetClass: "us_equity"`): true when the stop was anchored
   * to a real nearby support/resistance level rather than the fixed fallback
   * percentage — see EQUITY_FALLBACK_STOP_PCT in lib/strat/levels.ts. False for
   * every non-equity asset class, where the concept does not apply, and for
   * equity setups where no structural level was found within the accepted
   * band. Optional for the same reason `pivotPlan` is: fixtures built by hand
   * (tests, mocks) do not need to construct one — `computeTradeLevels` always
   * sets it for a real scan.
   */
  stopFromStructure?: boolean;
  /**
   * An old top or bottom stands at least Gann's 3 points in front of the stop,
   * between it and the entry (`lib/strat/levels.ts#oldLevelBehindStop`), every
   * asset class. The scored `stopBehindOldLevel` point (owner, Q23,
   * 2026-10-16). Optional for hand-built fixtures; a real scan always sets it.
   */
  stopBehindOldLevel?: boolean;
  /**
   * The counter-scenario: what invalidates this thesis and what a trade in
   * the opposite direction would need before it's worth considering.
   * Optional because fixtures built by hand (tests, mocks) do not need to
   * construct one — `computeTradeLevels` always sets it for a real scan.
   * See lib/constants/gspsTerminology.ts's `pivotPlan` term. Same shape as
   * lib/scanner/intraday.ts's own (richer, session-aware) `TradePlan` — see
   * `PivotPlan` below.
   */
  pivotPlan?: PivotPlan;
}

/**
 * The pivot scenario shown alongside a trade plan: the counter-direction
 * setup, described concretely enough to watch — or, if the automated
 * portfolio manager's opt-in "pivot on stop-out" dial allows it
 * (lib/automation/stop-out.ts), to later seed a real trade plan from — not
 * merely a note that the original thesis failed.
 */
export interface PivotPlan {
  /** What has to happen before the opposite-direction thesis is even worth evaluating. */
  confirmation: string;
  /** The level that would invalidate the pivot trade itself, if one were taken. Null when no structural extreme exists to derive it from at this timeframe. */
  invalidation: number | null;
  /** The first reasonable target for the pivot trade, if taken. */
  firstTarget: number | null;
  /** Conditions under which neither the original nor the pivot direction is worth trading. */
  cancelIf: string;
}

/**
 * The public grouping a scored point rolls up into.
 *
 * The individual checks — what each one tests, and at what threshold — are
 * the scoring model, and the model does not leave the server. The pillar is
 * the publishable half: it says which point was earned or lost without naming
 * the conditions that decided it. Since 2026-10-22 each of the nine points
 * (`CRITERION_KEYS`, 2026-10-17) is its own pillar. The five display groups
 * before it ("trend" … "riskReward") stay in the type only because rows
 * stored before that date carry them; nothing new is grouped that way.
 */
export type ScorePillar = CriterionKey | LegacyScorePillar;

/** The five display groups the nine points were rolled into until 2026-10-22. */
export type LegacyScorePillar = "trend" | "structure" | "setup" | "timing" | "riskReward";

export interface ScoreBreakdownItem {
  /**
   * Stable id for the criterion, independent of its display text. Weights and
   * factor attribution key off this, so rewording a criterion no longer
   * detaches its weight or splits its history in two — see
   * lib/scoring/weights.ts. Absent only on items built outside `computeScore`
   * (test fixtures, and anything constructed before this field existed).
   */
  key?: BreakdownKey;
  criterion: string;
  passed: boolean;
  note: string;
  /**
   * Which pillar this criterion counts towards. Absent on the items that are
   * appended after scoring to explain a capped state — they carry no point, so
   * they belong to no pillar.
   */
  pillar?: ScorePillar;
  /**
   * Set on a check that one of the nine points is built from (2026-10-17): the
   * point it feeds. A check carries no pillar and no point of its own, and is
   * not a hold.
   */
  checkOf?: CriterionKey;
}

/** One pillar's contribution to the score: points earned out of points available. */
export interface ScorePillarSummary {
  pillar: ScorePillar;
  met: number;
  total: number;
}

/**
 * The client-safe view of a score. Carries enough to show where a score came
 * from — which pillars are strong, which are empty — and nothing that would
 * let a reader reconstruct the criteria behind them.
 */
export interface PublicScoreSummary {
  score: number;
  max: number;
  pillars: ScorePillarSummary[];
  /**
   * Set when the published state sits below what the score alone would give,
   * phrased without reference to the rule that capped it.
   */
  stateNote: string | null;
}

/** The PRD's decision states, derived from the verdict and direction (`lib/scoring/decisionState.ts`, D-06). */
export type DecisionState = "qualifiedLong" | "qualifiedShort" | "watch" | "standDown";

export interface ScanDecision {
  score: number; // 0–9
  outputState: "Execute" | "Watch" | "Reject";
  /** Derived from `outputState` and the direction, never scored on its own. */
  decisionState?: DecisionState;
  /**
   * True when the plan would be Execute but its entry rests more than a day's
   * range from price, its indication shown: an order resting at its level
   * (`applyReadyNowHold`; `setupTier`, `lib/setups/resting.ts`). The verdict
   * reads Watch; the lists show it as the Resting tier.
   */
  resting?: boolean;
  /**
   * Server-only. `redactDecision` empties this before a decision crosses an
   * API boundary — see lib/scoring/public-summary.ts.
   */
  breakdown: ScoreBreakdownItem[];
  /** The publishable rollup of `breakdown`, attached in place of it. */
  summary?: PublicScoreSummary;
}

/**
 * What the setup is betting on. A reversion trades against an extended move
 * into a level; a continuation trades with a trend that is still expanding.
 * The two read the same macro evidence in opposite directions, so the score
 * and the published lists both have to know which one is being judged.
 */
export type SetupKind = "reversion" | "continuation";

export interface ScanResult {
  symbol: string;
  assetClass: AssetClass;
  scannedAt: string;
  currentPrice: number;
  direction: Direction;
  setupKind: SetupKind;
  /**
   * The buying point the session armed on the other side and did not take:
   * against the trend, when the with-trend point armed too (never-failing
   * rule 5; `chooseSessionEntry`), or, with no trend on any chart, the
   * farther of the two (`inDoubt`, `twoSidedDoubt`). Null when only one side
   * armed.
   */
  setAsideEntry?: { setupKind: SetupKind; direction: "bullish" | "bearish"; inDoubt?: boolean } | null;
  /**
   * The setup brief (`lib/setups/brief.ts`): both sides, the plan with a
   * reason for each level, timing, what proves it wrong, in two voices. Public
   * strings only; null when the scan has no side to read.
   */
  brief?: SetupBrief | null;
  /** The brief's rule ids, server only: stripped by `redactScanResult`. */
  briefTrace?: BriefTrace;
  /** Recent range expansion against the trailing baseline — the momentum read. */
  momentumElevated: boolean;
  trends: TrendReading[];
  gann: GannLevels;
  pattern: StratPattern | null;
  /** Every setup armed on the execution timeframe (the primary is `pattern`). */
  armedPatterns: StratPattern[];
  levels: TradeLevels | null;
  /**
   * Why the trade plan is missing while the rest of the scan is intact. Unlike
   * `error` (which means the whole scan failed), this leaves the scan usable.
   */
  levelsError?: string;
  /**
   * Present only when the plan this scan priced is broken: price is through its
   * stop, or broke it earlier this session and no closed bar has since closed
   * back through the level by the allowance. The plan is retired (owner
   * decision, 2026-09-30), the verdict is Reject, and `levels` still holds the
   * retired plan so a reader can see what broke. `reclaimAt` is the line a bar
   * has to close back through for the break to count as failed and the plan to
   * stand again; otherwise a new plan from the new structure replaces it. See
   * lib/gann/stopBreach.ts.
   */
  stopBreach?: { stop: number; price: number; reclaimAt: number };
  /**
   * Present only when the plan this scan priced has expired (owner,
   * 2026-10-28; `lib/gann/planExpiry.ts`): price stands past its first target
   * without the entry filling, or the entry could fill only on a reaction that
   * over-balances the campaign. The verdict is Reject and `levels` is null, so
   * no surface offers the plan; this keeps what it was and the plain-words
   * reason for the card. The symbol stays tracked.
   */
  planExpired?: PlanExpiredNotice;
  /**
   * How strongly the selection rules favour this setup's side (early leaders
   * first; `lib/gann/leadership.ts#selectionStrength`). Orders the daily
   * lists only; it is not part of the score.
   */
  selectionStrength?: number;
  /**
   * How far behind the market the bars this scan was computed on are, expressed
   * against the execution timeframe. Published deliberately: the verdict is
   * held back when the lag is a whole bar or more, and a reader is owed the
   * reason rather than an unexplained Watch. See lib/data/latency.ts.
   */
  dataLag?: DecisionLag;
  /**
   * The last closed candle on the execution timeframe — the bar the setup was
   * actually read off. Carried so a recorded scan can store the OHLCV it was
   * decided on rather than a zero-filled placeholder (lib/learning/record.ts).
   */
  executionBar?: Bar;
  decision: ScanDecision;
  /**
   * Price and average turnover, for the platform-wide liquidity floor — see
   * lib/scan/liquidity.ts. Absent when the scan could not read enough daily
   * history to average, which the floor treats as a failure rather than a pass.
   */
  liquidity?: LiquidityRead;
  /**
   * The daily bars this scan's structure was computed from — internal only,
   * stripped at the API boundary by `redactScanResult` the same way
   * `decision.breakdown` is: full OHLCV history is bulk internal data, not a
   * public response field. Carried so a recorded scan can persist it to the
   * `bar` table (migration 0064) without a second fetch — see
   * `lib/learning/record.ts`.
   */
  dailyBars?: Bar[];
  /**
   * Realized volatility off the same daily bars, expressed as the recent-ATR
   * / prior-baseline-ATR ratio `momentumElevated` is already computed from —
   * a real expansion/contraction read, not a formal statistical percentile.
   * Backs the `volatility_state` table (migration 0064). Absent on an
   * errored scan or when there isn't enough daily history.
   */
  volatilityRead?: { atr: number; regime: "low" | "normal" | "elevated" | "extreme" };
  /**
   * A day's range: the 14-period average true range of the completed daily
   * sessions, in price. What `lib/setups/resting.ts` reads to call a plan a
   * resting order (owner, 2026-10-21). Null when the history is too short.
   * Presentation and selection only; nothing scored reads it.
   */
  dayRange?: number | null;
  /**
   * Latest daily bar's volume relative to its own trailing 20-bar average
   * (`lib/signals/indicators.ts`'s `relativeVolume`). Backs the
   * `volume_state` table (migration 0064). `null` when there isn't enough
   * daily history to average.
   */
  volumeRead?: { relativeVolumeIndex: number | null };
  /** Optional: option premium supplied by the user; a bought option's premium is its stop (R-006). */
  optionPremium?: number;
  /**
   * The Signal and Regime Engine's read (lib/signals) — a separate decision
   * layer from `decision` above, never merged into it, never combined with
   * each other either: each state gets its own independent verdict, for all
   * four states the engine implements. `trendPullback` is `null` whenever
   * the regime isn't a Trend read. The other three are `null` only when
   * there isn't enough execution-bar history yet. All are absent entirely
   * on an errored scan.
   */
  signals?: {
    regime: RegimeRead;
    trendPullback: SignalVerdict | null;
    trendBreakout: SignalVerdict | null;
    confirmedReversal: SignalVerdict | null;
    rangeReversion: SignalVerdict | null;
    /**
     * Gann Confluence Layer / Sara Confluence Layer — additive,
     * feature-flagged confluence reads, never merged into the four states
     * above and never able to override any of their gates or `tradeable`
     * verdicts. `null` when the module is disabled for this market (see
     * `lib/signals/confluence/flags.ts`) rather than attempted and failed.
     * See docs/GANN_SARA_CONFLUENCE.md.
     */
    gannConfluence: GannConfluenceResult | null;
    saraConfluence: SaraConfluenceResult | null;
  };
  /**
   * `novice_eligible`, per the Market Universe, Data Quality & Account
   * Constraints engine (lib/universe) — whether this symbol belongs in a
   * novice's universe at all, independent of any specific setup on it.
   * Informational, same as `signals` above: it does not gate `decision` or
   * `signals.*` verdicts, and a caller that wants `trade_qualified` composes
   * it from this plus the relevant `signals` verdict via
   * `lib/universe/eligibility.ts`'s `assessTradeQualification`. Absent
   * entirely on an errored scan. See docs/MARKET_UNIVERSE_DATA_QUALITY.md.
   */
  noviceUniverse?: NoviceEligibility;
  error?: string;
  /**
   * Why the scan failed, as a stable discriminator. `rate_limited` in
   * particular is temporary — the UI offers a retry rather than presenting the
   * symbol as unscannable.
   */
  errorCode?: "rate_limited" | "unauthorized" | "not_found" | "upstream" | "unknown";
  /**
   * Server only, never sent (`redactScanResult`): the same setup's score and
   * verdict with three points read at their early buying point
   * (`lib/scoring/earlyPoints.ts`), for the forward test's shadow record
   * (owner, 2026-12-08). Nothing a member sees or any order reads it.
   */
  shadowEarly?: { score: number; outputState: ScanResult["decision"]["outputState"] };
  /**
   * Server only, never sent (`redactScanResult`): what the nine-point score's
   * own log needs of this plan (`lib/scoring/nine/setup.ts`; owner,
   * 2026-12-29). Buys only. Nothing a member sees or any order reads it.
   */
  nineSetup?: NineSetup;
}

/**
 * The levels a chart draws, as they leave an API route
 * (`redactScanResult`, `lib/scoring/public-summary.ts`). Plain names only: the
 * wire names no method, source or construction (AGENTS.md "Confidential
 * sources", owner 2026-10-28), so a browser reading the response learns the
 * prices and their role, not how they were found.
 */
export interface ChartLevels {
  /** Diagonal support and resistance lines, nearest first. */
  trendLines: { price: number; distancePct: number; role: "support" | "resistance" }[];
  /** Key horizontal price levels, nearest first. */
  keyLevels: { price: number; distancePct: number; role: "support" | "resistance" }[];
  /** A timing window is open today (shown only with its measured record). */
  timingActive: boolean;
  /** How many long-term timing measures land on this month (shown only with its record). */
  longTermTimingCount: number;
}

/** One plain-words reading on the ticker page's Context card. */
export interface ContextLine {
  text: string;
  note?: string;
}

/** A context reading's agreement with the setup, and its note when it has one. */
export interface ContextRead {
  alignment: "aligned" | "conflict" | "neutral" | "notImplemented";
  note: string | null;
}

/** The Context card's readings, written as sentences on the server. */
export interface PublicContext {
  levels: (ContextRead & { lines: ContextLine[] }) | null;
  barPattern: ContextRead | null;
}

type ScanSignals = NonNullable<ScanResult["signals"]>;

/**
 * A scan result as it leaves an API route: the server-only readings are gone
 * and the chart levels and context come as plain names and sentences.
 * Client components read this type, never `ScanResult`.
 */
export type PublicScanResult = Omit<ScanResult, "gann" | "signals" | "shadowEarly" | "nineSetup"> & {
  chartLevels: ChartLevels;
  signals?: Omit<ScanSignals, "gannConfluence" | "saraConfluence"> & { context: PublicContext };
};
