/**
 * Runs the replay across a set of symbols and reduces it to the numbers a
 * tuning decision actually needs: expectancy per verdict bucket, and per-factor
 * attribution inside whichever bucket is being interrogated.
 *
 * The replay itself is pure — bars in, trades out. This is the layer that goes
 * and gets the bars, which is why it lives apart from `replay.ts`: the harness
 * stays unit-testable with no network, and the fetching, the per-symbol failure
 * handling and the provenance labelling all sit here.
 *
 * Provenance is not decoration. `getMarketDataProvider()` silently falls back
 * to the deterministic synthetic generator when no vendor credentials are
 * configured, and the synthetic series is a seeded random walk — it will
 * produce an expectancy, a win rate and a full factor ranking that mean
 * precisely nothing. Every result carries `live` and `source` so a caller can
 * never mistake one for the other, and the dashboard refuses to present a
 * non-live run as a finding.
 *
 * A result also carries the window it covered and the win rate the target
 * requires to break even. Both exist because a headline win rate is not a
 * finding on its own: 29% is a loss at a 2R target and a win at 3R, and the
 * same number over three weeks and over three years are different claims.
 */

import { UNCONDITIONED_ATTRIBUTION } from "@/lib/backtest/scope";
import { fetchUniverseStrengthSince } from "@/lib/data/universeStrength";
import type { UniverseStrength } from "@/lib/gann/universeStrength";
import { LIVE_EXIT_RULE } from "@/lib/trade/protocol-exit";
import { EXIT_PROFILE_IDS, isExitProfileId } from "@/lib/trade/exit-profiles";
import type { GannExitRuleName } from "@/lib/gann/exitRules";
import { loadInstrumentReferenceHistory } from "@/lib/data/instrumentReference";
import type { Bar, Timeframe } from "@/lib/types";
import { TOTAL_POINTS } from "@/lib/scoring/weights";
import { getMarketDataProvider } from "@/lib/data/provider";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { TF_LOOKBACK_DAYS, TF_MAX_BARS } from "@/lib/timeframe";
import { WEEKLY_CHART_YEARS } from "@/lib/scan/levelCharts";
import {
  byLargeCap,
  byYearCycle,
  byOutputState,
  byDerived,
  byScoreRange,
  bySetupKind,
  byEntryKind,
  byHoldBasis,
  combine,
  emptyDroppedPlanReasons,
  replay,
  resolveDisableExits,
  summarise as summariseTrades,
  type DroppedPlanReasons,
  type ReplayOptions,
  type ReplayResult,
} from "./replay";
import { attributeByAtrMultiple, attributeFactors, type FactorAttribution } from "./attribution";
import { computeClosedSummary, computeRequiredMetrics, type ClosedSummary, type RequiredMetrics } from "./metrics";
import { STRATEGY_VERSION } from "./strategyVersion";
import type { CriterionWeights } from "@/lib/scoring/weights";
import { RECLAIM_POINTS } from "@/lib/gann/stopBreach";
import { monthlyChartFrom } from "@/lib/scan/entrySelection";
import { YEAR_COUNT_MONTHLY_YEARS, longMonthlyWindow } from "@/lib/gann/secondaryTime";
import { replayIntraday } from "./replayIntraday";
import { replayCore, summariseCore, type CoreSummary } from "./replayCore";
import { DEFAULT_COST_PER_SHARE_USD } from "@/lib/trade/friction";
import { monteCarloResample, type MonteCarloSummary } from "./monteCarlo";

/** Verdict buckets, plus the trades the score could not reach. */
export type Bucket = "Execute" | "Watch" | "Reject" | "unscored";

export const BUCKETS: Bucket[] = ["Execute", "Watch", "Reject", "unscored"];

/** Attribute over every trade instead of one verdict bucket (`./scope`). */
export { UNCONDITIONED_ATTRIBUTION };

/** Where factor attribution is computed: one verdict bucket, or every trade. */
export type AttributionScope = Bucket | typeof UNCONDITIONED_ATTRIBUTION;

export function isAttributionScope(value: string): value is AttributionScope {
  return value === UNCONDITIONED_ATTRIBUTION || BUCKETS.includes(value as Bucket);
}

export interface BacktestRequest {
  symbols: string[];
  /** Execution timeframe the patterns are detected on. Defaults to 15Min. */
  timeframe?: Timeframe;
  /** Take-profit distance as a multiple of risk. Defaults to 2, matching TP1. */
  targetR?: number;
  costPerShare?: number;
  /**
   * Where to attribute factors: one verdict bucket, or `"all"` for every trade
   * (see `UNCONDITIONED_ATTRIBUTION` — the only scope saturation can be read
   * from). Defaults to Execute. Ignored when `attributeScoreRange` is set.
   */
  attributeWithin?: AttributionScope;
  /**
   * Attribute factors within a score band instead of a verdict bucket —
   * `[5, 5]` for "one point short of Execute", say. Takes precedence over
   * `attributeWithin` when set, because a verdict bucket cannot express a
   * band narrower than itself (Watch is 4 up to 7 in one bucket).
   */
  attributeScoreRange?: [number, number];
  /** Criterion weights to score with. Defaults to one point each. */
  weights?: CriterionWeights;
  /**
   * Replay only execution bars at or after this instant, inside whatever the
   * timeframe's lookback returned. Its purpose is to hold the period still
   * while the timeframe changes: each timeframe has its own lookback, so a
   * 1Hour run covers two years where a 15Min run covers two months, and a
   * result that differs between them differs for two reasons at once. Pinning
   * the start leaves one.
   *
   * Daily bars are deliberately not trimmed — they are the score's history, not
   * the replay's sample, and starving them would change the verdicts rather
   * than the window they are measured over.
   */
  since?: string;
  /**
   * Walk the P&L simulation against the leeway/large-cap-widened stop instead
   * of the raw pattern stop. See `ReplayOptions.useProductionStop` — the flag
   * exists so the same request can be run twice, once per stop model, and the
   * two `largeCap` bucket rows compared, which is the before/after
   * `docs/BACKTESTING.md` asks for on an unmeasured constant.
   */
  useProductionStop?: boolean;
  /** Trade the production plan's own stop and TP1. See `ReplayOptions.usePlanLevels`. */
  usePlanLevels?: boolean;
  /** The member's Protect profits switch: MTP exit and the entry locked at TP1. See `ReplayOptions.protectProfits`. */
  protectProfits?: boolean;
  /** An exit profile (cautious, goldilocks, aggressive). See `ReplayOptions.exitProfile`. */
  exitProfile?: ReplayOptions["exitProfile"];
  /** The raised stop on stock buys, by its start (0.25 or 0.5). See `ReplayOptions.profitLock`. */
  profitLock?: ReplayOptions["profitLock"];
  /** Add to winners on Gann's pyramiding rules. See `ReplayOptions.pyramid`. */
  pyramid?: boolean;
  /** The trade style walked. See `ReplayOptions.tradeStyle`. Defaults to `"swing"`. */
  tradeStyle?: ReplayOptions["tradeStyle"];
  /** Which entry rule fills trades. See `ReplayOptions.entryRule`. Defaults to `"reaction"`, the production rule. */
  entryRule?: ReplayOptions["entryRule"];
  /** How open trades leave. See `ReplayOptions.exitRule`. Defaults to production's `LIVE_EXIT_RULE`. */
  exitRule?: ReplayOptions["exitRule"];
  /** How the nine points are read. See `ReplayOptions.scoreRule`. Default the live score. */
  scoreRule?: ReplayOptions["scoreRule"];
  /**
   * Measurement only: Gann exit rules switched off inside the walk. See
   * `ReplayOptions.disableExits`. Defaults to none.
   */
  disableExits?: ReplayOptions["disableExits"];
  /**
   * Points a close must clear a broken stop by to stand the plan again. See
   * `ReplayOptions.reclaimPoints`. Defaults to 3, the live scan's figure.
   */
  reclaimPoints?: ReplayOptions["reclaimPoints"];
  /**
   * Which rule set walks the bars. `"swing"` (default) is the production
   * method: the daily trigger, scored, timed on the run's bars. `"intraday"` is
   * the replay-only intraday profile (`lib/backtest/replayIntraday.ts`), Gann's
   * rules read from the run's own bars; it ignores `usePlanLevels`,
   * `useProductionStop`, `entryRule`, `exitRule` and `pyramid`, and its trades
   * are unscored. Nothing a person sees uses it.
   */
  profile?: "swing" | "intraday" | "core";
  /**
   * Under the core profile (`lib/backtest/replayCore.ts`, the bare Gann core
   * measured per campaign; daily bars only), whether shorts are taken in a
   * monthly downtrend. Default true. `pyramid` defaults to true there.
   */
  coreShorts?: boolean;
  /** Under the core profile, how the stop trails (`CoreReplayOptions.trail`). */
  coreTrail?: "weeklySwing" | "eachWeek";
  /**
   * Under the intraday profile, close what is left of each trade at the
   * session's last bar, as the Intraday style does by default
   * (`IntradayReplayOptions.sessionClose`). Ignored by the swing profile.
   */
  sessionClose?: boolean;
  /**
   * Under the intraday profile, false runs the whole position on the stop and
   * the hourly turn with no sale at the first target, as the Intraday style
   * does live (`IntradayReplayOptions.scaleOut`). Ignored by the swing profile.
   */
  scaleOut?: boolean;
  /**
   * Under the intraday profile, arm on Gann's crossing rule and buy the
   * reaction (`IntradayReplayOptions.reactionEntry`, audit I-21). Ignored by
   * the swing profile, whose `entryRule` already defaults to it.
   */
  reactionEntry?: boolean;
  /**
   * Under the intraday profile, carry a plan to its session's end
   * (`IntradayReplayOptions.sessionPlans`, audit I-22). Ignored by the swing profile.
   */
  sessionPlans?: boolean;
  /**
   * Also run the same request a second time at `slippageMultiplier` times the
   * cost-per-share and report the expectancy delta — the spec pack's
   * "slippage sensitivity" metric, showing how much of a bucket's edge is a
   * bet on near-ideal execution. Off by default: it doubles the fetch/replay
   * work of the request, which matters against a rate-limited vendor.
   */
  includeSlippageSensitivity?: boolean;
  /** Multiplier applied to `costPerShare` for the slippage-sensitivity run. Defaults to 3. */
  slippageMultiplier?: number;
  /**
   * Add `monteCarlo` to the report. Off by default: the Test page's report
   * drops it (`toPublicReport`), and it costs about 45 ms per scope at 600
   * trades (210 ms at 4,500, measured 2026-10-28), so only the universe runs
   * ask for it.
   */
  includeMonteCarlo?: boolean;
}

export interface RunSummary {
  trades: number;
  winRate: number;
  expectancyR: number;
  totalR: number;
  /**
   * True when this bucket's expectancy is above zero after costs. Stated
   * explicitly because it is the question the run is being asked, and reading
   * it off a signed decimal is exactly where a summary gets misquoted.
   */
  profitable: boolean;
  /** Sample size, average/median win and loss, max loss, profit factor, max
   * drawdown, and time-in-trade — the metric set the Validation, Backtesting,
   * Audit & Compliance spec pack requires alongside win rate/expectancy. */
  required: RequiredMetrics;
  /** Trades still open when the data ended (`exitReason: "open_at_end"`), marked to market at the last close. */
  openAtEnd: number;
  /**
   * Trades with no exit inside the replay (`outcome: "timeout"`): still open
   * when the data ended, or held to the 10-session limit. Marked at the last
   * close and counted neither a win nor a loss, so `winRate` (wins over every
   * trade) reads low when many are open; wins over the decided trades is
   * `winRate * trades / (trades - timeouts)`.
   */
  timeouts: number;
  /**
   * The same scope without the `open_at_end` trades. Trades held to the
   * 10-session limit stay in, marked at that close, so this is not a
   * realised-only figure (`ClosedSummary`).
   */
  closed: ClosedSummary;
}

/** Expectancy at the base cost vs. at an elevated one, and how much of the edge that ate. */
export interface SlippageSensitivity {
  costPerShare: number;
  elevatedCostPerShare: number;
  baseExpectancyR: number;
  elevatedExpectancyR: number;
  expectancyDeltaR: number;
}

export interface BucketSummary extends RunSummary {
  bucket: Bucket;
}

/** The span of bars a run actually covered, oldest bar to newest. */
export interface RunWindow {
  from: string | null;
  to: string | null;
}

export interface BacktestReport {
  /** Provider that supplied the bars, e.g. "alpaca" or "synthetic". */
  source: string;
  /**
   * False when the bars came from the synthetic generator. Every number below
   * is then a property of a seeded random walk, not of the market.
   */
  live: boolean;
  timeframe: Timeframe;
  targetR: number;
  /**
   * Win rate this target must clear to break even, 1/(1+targetR), before costs.
   * At 2R that is 33.3% and at 3R it is 25% — which is why a bare win rate
   * decides nothing without the target beside it.
   */
  breakEvenWinRate: number;
  symbols: string[];
  /** Symbols whose bars could not be fetched, with the reason. */
  skipped: Array<{ symbol: string; reason: string }>;
  /** First and last execution bar seen across the universe. */
  window: RunWindow;
  /** Every trade taken, before the verdict split. */
  overall: RunSummary;
  buckets: BucketSummary[];
  /**
   * The run split by whether each trade's symbol read as large-cap at the
   * time — see `lib/strat/large-cap.ts`. Unlike `buckets`, this is computed
   * over every trade regardless of verdict, since the large-cap read needs no
   * score. Whether this split reflects the stop-widening itself depends on
   * `useProductionStop`: with it unset (the default), both rows are walked
   * against the identical, unwidened stop, and any difference between them is
   * a property of large-cap names generally — not of the widening.
   */
  largeCapSplit: { largeCap: RunSummary; notLargeCap: RunSummary };
  /**
   * The run split by whether any yearly Gann cycle landed on each trade's
   * month in its direction (`ReplayTrade.yearCycleHits`), over every trade
   * regardless of verdict. This is what checks the market scan's yearly-cycle
   * shortlist re-rank: if `withHits` doesn't beat `withoutHits`, the re-rank
   * bonus is ranking noise.
   */
  yearCycleSplit: { withHits: RunSummary; withoutHits: RunSummary };
  /** Echoes the request — a report has to say which stop model produced it. */
  useProductionStop: boolean;
  /** Echoes the request: true when the bracket was the production plan's own stop and TP1. */
  usePlanLevels: boolean;
  /** Echoes the request: a report has to say which entry rule produced it. */
  entryRule: "stop" | "confirmed" | "reaction";
  /** Echoes the request: a report has to say which trade style produced it. */
  tradeStyle: "swing" | "fast";
  /** Echoes the request: a report has to say which exit rule produced it. */
  exitRule: "bracket" | "structure" | "structure-runner";
  /** Echoes the request: the Gann exit rules switched off for this cell (empty for production's rules). */
  disableExits: GannExitRuleName[];
  /** Echoes the request: points a close had to clear a broken stop by (3 is the live figure). */
  reclaimPoints: number;
  /** Echoes the request: which rule set walked the bars. */
  profile: "swing" | "intraday" | "core";
  /** Under the core profile: the campaigns' whole-line and first-lot figures (`summariseCore`). */
  core?: CoreSummary;
  /** Echoes the request: whether the intraday profile closed trades at the session's end. */
  sessionClose: boolean;
  /** Echoes the request: whether the intraday profile sold 60% at the first target. */
  scaleOut: boolean;
  /** Echoes the request: whether the intraday profile armed on the crossing rule. */
  reactionEntry: boolean;
  /** Echoes the request: whether the intraday profile carried plans to the session's end. */
  sessionPlans: boolean;
  /**
   * The run split by the scan's two setup kinds. Continuations are published
   * only at Execute, so read that side together with the verdict buckets.
   */
  setupKindSplit: { reversion: RunSummary; continuation: RunSummary };
  /**
   * The run split by the buying point that priced each entry: a crossing, a
   * double or triple bottom bought at the old level, or a buy at the close
   * over a bottom that held.
   */
  entryKindSplit: { crossing: RunSummary; oldLevel: RunSummary; hold: RunSummary };
  /** The held entries by the form of the hold: weeks, days, record, the bear-market rally sell, or the narrow week's sale. */
  holdBasisSplit: { weeks: RunSummary; days: RunSummary; record: RunSummary; rally: RunSummary; narrowWeek: RunSummary };
  /**
   * Under `exitRule: "structure"`, the run split by why each trade left (the stop
   * reason that was binding, a Gann exit signal, or the timeout: held to the
   * session limit, `held_to_limit`, or still open when the data ended,
   * `open_at_end`), so each of Gann's exit rules can be read on its own. Under
   * the bracket only the two timeouts appear.
   */
  exitReasonSplit: Record<string, RunSummary>;
  /**
   * All trades split by the calendar year each opened in (added 2026-09-28),
   * so a multi-year run can be read by market regime (Dewey criterion 6,
   * persistence through changed conditions; Halberg's phase confounding).
   */
  byYear: Record<string, RunSummary>;
  /** Execute-bucket trades split by the year each opened in. */
  executeByYear: Record<string, RunSummary>;
  /**
   * Triggered entries dropped because they filled at or beyond the plan's own
   * stop or target, which production refuses (`fill_outran_bracket`).
   */
  refusedFills: number;
  /** Fired entries dropped with no trade because no tradeable plan stood behind them (`ReplayResult.droppedPlans`). */
  droppedPlans: number;
  /** `droppedPlans` by reason. */
  droppedPlanReasons: DroppedPlanReasons;
  /**
   * The trades the armed setups opened, and the reversals and re-entries the
   * replay opened from them (`ReplayTrade.derived`). The derived trades count
   * in `overall` but in no bucket, score band or factor table.
   */
  derivedSplit: { armed: RunSummary; reversal: RunSummary; rebuy: RunSummary };
  /**
   * Session plans retired by a breached stop (owner decision, 2026-09-30;
   * `lib/gann/stopBreach.ts`), whether or not a later closing candle reinstated
   * them as a failed break. Runs before STRATEGY_VERSION
   * `2026-09-30-stop-breach-retired` entered such plans.
   */
  retiredPlans: number;
  /** Of `retiredPlans`, the plans that expired (`lib/gann/planExpiry.ts`). */
  expiredPlans: number;
  /** Setups armed and triggered across the run, for a fill-rate sanity check. */
  armed: number;
  triggered: number;
  /**
   * What `factors`/`atrBands` were computed within — a bucket name
   * ("Execute") or a score-band label ("score 5–6") when `attributeScoreRange`
   * was requested. A display label, not a re-parseable value.
   */
  attributeWithin: string;
  /** Echoes the request's score band, when one was given — see `attributeWithin`. */
  attributeScoreRange?: [number, number];
  factors: FactorAttribution[];
  /** The same split for Gann readings the score doesn't count yet (`ReplayTrade.contextFactors`). */
  contextFactors: FactorAttribution[];
  /**
   * Both factor tables again for the earlier and later half of the attributed
   * trades by open time (parity F3: Dewey's persistence and out-of-sample
   * tests, M2/M3). A factor whose delta flips sign between halves is not yet
   * evidence of anything.
   */
  halves: {
    early: { summary: RunSummary; factors: FactorAttribution[]; contextFactors: FactorAttribution[] };
    late: { summary: RunSummary; factors: FactorAttribution[]; contextFactors: FactorAttribution[] };
  };
  atrBands: Array<{ from: number; to: number | null; trades: number; winRate: number; expectancyR: number }>;
  /**
   * The armed trades split by whole score, 0 through `TOTAL_POINTS`, so one
   * cell gives every score band (derived trades carry no score and are left
   * out, as in the buckets). Before this, each band needed its own cell and a
   * six-year run with five cells outran the workflow's time limit.
   */
  scoreBands: Array<{ score: number } & RunSummary>;
  /**
   * The rule-set identifier this run describes — see `strategyVersion.ts`.
   * Every report carries one so a performance claim stays traceable to the
   * exact scoring/pattern logic in force when it was produced, per the
   * Validation, Backtesting, Audit & Compliance spec pack's "freeze a
   * strategy version" requirement.
   */
  strategyVersion: string;
  /** Present only when `includeSlippageSensitivity` was requested. */
  slippageSensitivity?: SlippageSensitivity;
  /**
   * Monte Carlo resampling of each scope's closed trades in open-time order
   * (`monteCarlo.ts`): bands for expectancy, total R, maximum drawdown and
   * the longest losing streak. `armed` is every scored trade, `derived` the
   * reversals and re-buys on their own; `null` below 2 closed trades.
   * Present only when `includeMonteCarlo` was requested.
   */
  monteCarlo?: Record<"armed" | "Execute" | "Watch" | "derived", MonteCarloSummary | null>;
  generatedAt: string;
}

/** Break-even win rate for a fixed-R target, before costs. */
export function breakEvenWinRate(targetR: number): number {
  return targetR > 0 ? 1 / (1 + targetR) : 1;
}

function summarise(r: ReplayResult): RunSummary {
  return {
    trades: r.trades.length,
    winRate: r.winRate,
    expectancyR: r.expectancyR,
    totalR: r.totalR,
    profitable: r.trades.length > 0 && r.expectancyR > 0,
    required: computeRequiredMetrics(r.trades),
    openAtEnd: r.trades.filter((t) => t.exitReason === "open_at_end").length,
    timeouts: r.trades.filter((t) => t.outcome === "timeout").length,
    closed: computeClosedSummary(r.trades),
  };
}

/**
 * Fetch the execution-timeframe bars and the daily bars for one symbol.
 * Daily bars are what switch the score on inside the replay; without them
 * every trade comes back unscored and there is nothing to attribute.
 */
/**
 * `includeMonthly` adds the weekly bars the weekly chart reads and ten years of monthly bars for `replay`'s
 * `yearCycleHits` tag. Off by default so callers that only need daily bars
 * (the signal-engine replay) don't pay for an extra request per symbol.
 */
export async function fetchSeries(
  symbol: string,
  timeframe: Timeframe,
  includeMonthly = false,
  /** A departed ticker's last day, so its bars are the company's (point-in-time universe). */
  asOf?: string,
  /**
   * A fixed history window for a research run, instead of each timeframe's
   * lookback back from now (quant validation: a holdout such as 2016 to
   * 2020-10 sits before the default six years). `from` replaces the
   * execution and daily windows' start; `to` ends every request. The bar cap
   * grows with the span so a long window is never cut short. Absent, nothing
   * changes.
   */
  history?: { from: Date; to: Date },
): Promise<{ bars: Bar[]; daily: Bar[]; weekly?: Bar[]; monthly?: Bar[]; monthlyLong?: Bar[]; monthlyYearCount?: Bar[] }> {
  const provider = getMarketDataProvider();
  const assetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
  if (history && !(history.from.getTime() < history.to.getTime())) throw new Error("fetchSeries: history.from must be before history.to");
  const now = history ? history.to.getTime() : Date.now();
  const end = history ? history.to : null;
  const window = (tf: Timeframe) =>
    history && (tf === timeframe || tf === "1Day") ? history.from : new Date(now - TF_LOOKBACK_DAYS[tf] * 86_400_000);
  const maxBars = (tf: Timeframe) =>
    history ? Math.max(TF_MAX_BARS[tf], Math.ceil(((now - window(tf).getTime()) / (TF_LOOKBACK_DAYS[tf] * 86_400_000)) * TF_MAX_BARS[tf]) + 50) : TF_MAX_BARS[tf];
  // The older levels on the first daily session read the span before it (step 3 review R10).
  const monthlyFrom = monthlyChartFrom(window("1Day"));
  // The time-window hold's yearly counts read `YEAR_COUNT_MONTHLY_YEARS` and
  // the class C long counts `LONG_MONTHLY_YEARS` before each session, as the
  // live scan does (one request, windowed per session); every other reading
  // keeps the span above.
  const start = window("1Day");
  const longFrom = new Date(Math.min(monthlyFrom.getTime(), Date.UTC(start.getUTCFullYear() - YEAR_COUNT_MONTHLY_YEARS, start.getUTCMonth(), 1)));

  // The live scan's weekly chart reads `WEEKLY_CHART_YEARS` of the provider's
  // closed weeks (`levelCharts`), so the replay fetches them from that span
  // before its first session, plus a week for the boundary (2026-10-20, weekly
  // parity). One request per symbol, made alongside the others, off any
  // user's path; the replay windows it per session.
  const weeklyFrom = new Date(Date.UTC(start.getUTCFullYear() - WEEKLY_CHART_YEARS, start.getUTCMonth(), start.getUTCDate()) - 7 * 86_400_000);

  const [bars, daily, monthlyYearCount, weekly] = await Promise.all([
    provider.fetchBars(symbol, timeframe, window(timeframe), end, assetClass, maxBars(timeframe), false, asOf),
    provider.fetchBars(symbol, "1Day", window("1Day"), end, assetClass, maxBars("1Day"), false, asOf),
    includeMonthly ? provider.fetchBars(symbol, "1Month", longFrom, end, assetClass, undefined, false, asOf) : Promise.resolve(undefined),
    includeMonthly ? provider.fetchBars(symbol, "1Week", weeklyFrom, end, assetClass, history ? undefined : TF_MAX_BARS["1Week"], false, asOf) : Promise.resolve(undefined),
  ]);
  const monthly = monthlyYearCount?.filter((b) => Date.parse(b.t) >= monthlyFrom.getTime());
  // Long enough for the class C counts on the first session; the replay windows
  // each session to `LONG_MONTHLY_YEARS` itself.
  const monthlyLong = monthlyYearCount ? longMonthlyWindow(monthlyYearCount, new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))) : undefined;
  return {
    bars,
    daily,
    ...(monthly && monthlyLong && monthlyYearCount ? { monthly, monthlyLong, monthlyYearCount } : {}),
    ...(weekly ? { weekly } : {}),
  };
}

type FetchedSeries = Awaited<ReturnType<typeof fetchSeries>>;

/**
 * The bars every replay of a symbol is handed: its own daily, monthly and long
 * monthly series, and the market's (SPY) daily and monthly. One helper, so the
 * route and the universe runner read the same series (item 7e review M1).
 */
export function replaySeriesOptions(series: FetchedSeries, market: FetchedSeries | undefined, universeStrength?: UniverseStrength | null) {
  return {
    dailyBars: series.daily,
    weeklyBars: series.weekly,
    monthlyBars: series.monthly,
    longMonthlyBars: series.monthlyLong,
    yearCountMonthlyBars: series.monthlyYearCount,
    marketDailyBars: market?.daily,
    marketMonthlyBars: market?.monthly,
    universeStrength: universeStrength ?? null,
  };
}

/**
 * The scan universe's monthly positions over every session a replay's daily
 * window holds, read once per run, for Gann's relative strength rank (S6).
 * Null when the read fails, and the rank is then unread.
 */
export function fetchReplayUniverseStrength(): Promise<UniverseStrength | null> {
  return fetchUniverseStrengthSince(new Date(Date.now() - TF_LOOKBACK_DAYS["1Day"] * 86_400_000));
}

export interface RunOutcome {
  source: string;
  live: boolean;
  timeframe: Timeframe;
  targetR: number;
  /** Symbols that produced bars. */
  symbols: string[];
  skipped: Array<{ symbol: string; reason: string }>;
  window: RunWindow;
  overall: ReplayResult;
}

/**
 * Fetch, replay, and hand back the trades themselves.
 *
 * Split out from `runBacktest` because a weight study needs the trades, not a
 * summary of them — and shipping thousands of trades through the report every
 * caller reads would be the wrong trade-off for a single consumer.
 */
export async function collectRun(request: BacktestRequest): Promise<RunOutcome> {
  const {
    symbols,
    timeframe = "15Min",
    targetR = 2,
    costPerShare,
    weights,
    since,
    useProductionStop,
    usePlanLevels,
    protectProfits,
    exitProfile,
    profitLock,
    pyramid,
    entryRule,
    exitRule,
    scoreRule,
    disableExits,
    reclaimPoints,
    profile = "swing",
    sessionClose,
    scaleOut,
    reactionEntry,
    sessionPlans,
    tradeStyle,
    coreShorts,
    coreTrail,
  } = request;
  if (profile === "core" && timeframe !== "1Day") {
    throw new Error("profile \"core\" walks daily bars; ask for timeframe 1Day");
  }
  // Rejected before any fetch, so a misspelt rule fails at once rather than
  // as every symbol skipped (replay() throws the same error per symbol).
  if (resolveDisableExits(disableExits, exitRule ?? LIVE_EXIT_RULE).size > 0 && profile === "intraday") {
    throw new Error("disableExits applies to the swing profile's exit rules; the intraday profile has its own exits");
  }
  // Exit profiles are measured on the swing walk only; the intraday and core
  // walks have their own exits, so asking for one there would be ignored.
  if (exitProfile !== undefined && !isExitProfileId(exitProfile)) {
    throw new Error(`Unknown exitProfile ${JSON.stringify(exitProfile)} (expected ${EXIT_PROFILE_IDS.join(", ")})`);
  }
  if (exitProfile !== undefined && profile !== "swing") {
    throw new Error(`exitProfile applies to the swing profile's exit rules (got profile "${profile}")`);
  }

  if (profitLock !== undefined && profile === "core") {
    throw new Error("profitLock applies to the swing and intraday profiles; the core profile is not a paper trade's exit");
  }

  const sinceMs = since === undefined ? null : Date.parse(since);
  if (sinceMs !== null && Number.isNaN(sinceMs)) {
    throw new Error(`Invalid 'since' timestamp: ${since}`);
  }

  const provider = getMarketDataProvider();
  // Daily bars are supplied per symbol below.
  const options: Omit<ReplayOptions, "dailyBars"> = {
    targetR,
    ...(costPerShare !== undefined ? { costPerShare } : {}),
    ...(weights ? { weights } : {}),
    ...(useProductionStop !== undefined ? { useProductionStop } : {}),
    ...(usePlanLevels !== undefined ? { usePlanLevels } : {}),
    ...(protectProfits !== undefined ? { protectProfits } : {}),
    ...(exitProfile !== undefined ? { exitProfile } : {}),
    ...(profitLock !== undefined ? { profitLock } : {}),
    ...(pyramid !== undefined ? { pyramid } : {}),
    ...(tradeStyle !== undefined ? { tradeStyle } : {}),
    ...(entryRule !== undefined ? { entryRule } : {}),
    ...(exitRule !== undefined ? { exitRule } : {}),
    ...(scoreRule !== undefined ? { scoreRule } : {}),
    ...(disableExits !== undefined ? { disableExits } : {}),
    ...(reclaimPoints !== undefined ? { reclaimPoints } : {}),
  };

  const results: ReplayResult[] = [];
  const skipped: Array<{ symbol: string; reason: string }> = [];
  const used: string[] = [];
  let from: string | null = null;
  let to: string | null = null;

  // Sequential rather than parallel: the vendor rate-limits, and a backtest
  // that trips the limiter reports a smaller universe than it was asked for
  // while looking like it succeeded.
  // Shares outstanding and inception dates (parity roadmap D2, D3), one read
  // for the whole run. Empty when the table can't be reached, and the two
  // readings are then simply absent from every trade.
  const references = await loadInstrumentReferenceHistory(symbols);
  // The market's daily bars (SPY) once, for Gann's early/late leaders (G25).
  // Its monthly bars too, to date the bull market for Gann's weak stocks.
  const market = await fetchSeries("SPY", timeframe, true).catch(() => undefined);
  // The universe's monthly bars once, for Gann's relative strength rank (S6).
  const universeStrength = profile === "swing" ? await fetchReplayUniverseStrength() : null;

  for (const symbol of symbols) {
    try {
      const series = await fetchSeries(symbol, timeframe, true);
      const { bars: fetched, daily } = series;
      const bars = sinceMs === null ? fetched : fetched.filter((b) => Date.parse(b.t) >= sinceMs);
      if (bars.length === 0) {
        skipped.push({
          symbol,
          reason:
            sinceMs === null
              ? "no execution-timeframe bars returned"
              : `no execution-timeframe bars at or after ${since}`,
        });
        continue;
      }
      // The window is taken from the bars rather than from the requested
      // lookback: a symbol that only returned six months of history did not
      // cover the year the request asked for, and the report must say what was
      // actually replayed. That holds for `since` too — asking for a start the
      // feed cannot reach does not move the window there.
      const first = bars[0].t;
      const last = bars[bars.length - 1].t;
      if (from === null || first < from) from = first;
      if (to === null || last > to) to = last;

      const reference = references.get(symbol.toUpperCase());
      const instrument = reference
        ? { sharesHistory: reference.history, inception: reference.reference.inception, name: reference.reference.name }
        : undefined;
      results.push(
        profile === "core"
          ? replayCore(symbol, bars, {
              dailyBars: daily,
              monthlyBars: series.monthlyYearCount ?? series.monthly,
              ...(costPerShare !== undefined ? { costPerShare } : {}),
              ...(pyramid !== undefined ? { pyramid } : {}),
              ...(coreShorts !== undefined ? { shorts: coreShorts } : {}),
              ...(coreTrail !== undefined ? { trail: coreTrail } : {}),
            })
          : profile === "intraday"
          ? replayIntraday(symbol, bars, {
              ...(costPerShare !== undefined ? { costPerShare } : {}),
              ...(reclaimPoints !== undefined ? { reclaimPoints } : {}),
              ...(sessionClose ? { sessionClose } : {}),
              ...(scaleOut === false ? { scaleOut } : {}),
              ...(reactionEntry ? { reactionEntry } : {}),
              ...(sessionPlans ? { sessionPlans } : {}),
              ...(profitLock !== undefined ? { profitLock } : {}),
              ...(options.feedDelayMs !== undefined ? { feedDelayMs: options.feedDelayMs } : {}),
              dailyBars: daily,
            })
          : replay(symbol, bars, { ...options, ...replaySeriesOptions(series, market, universeStrength), instrument }),
      );
      used.push(symbol);
    } catch (err) {
      skipped.push({ symbol, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    source: provider.name,
    live: provider.isLive,
    timeframe,
    targetR,
    symbols: used,
    skipped,
    window: { from, to },
    overall: combine(results),
  };
}

/**
 * Rerun the same request at an elevated cost-per-share and report the
 * expectancy delta on the overall (unbucketed) run — the spec pack's
 * "slippage sensitivity" metric. A second full fetch/replay, so callers opt
 * in via `includeSlippageSensitivity` rather than paying it on every request.
 */
async function computeSlippageSensitivity(
  request: BacktestRequest,
  baseExpectancyR: number,
): Promise<SlippageSensitivity> {
  const costPerShare = request.costPerShare ?? DEFAULT_COST_PER_SHARE_USD;
  const multiplier = request.slippageMultiplier ?? 3;
  const elevatedCostPerShare = costPerShare * multiplier;
  const elevated = await collectRun({ ...request, costPerShare: elevatedCostPerShare });
  return {
    costPerShare,
    elevatedCostPerShare,
    baseExpectancyR,
    elevatedExpectancyR: elevated.overall.expectancyR,
    expectancyDeltaR: elevated.overall.expectancyR - baseExpectancyR,
  };
}

export async function runBacktest(request: BacktestRequest): Promise<BacktestReport> {
  const run = await collectRun(request);
  const slippageSensitivity = request.includeSlippageSensitivity
    ? await computeSlippageSensitivity(request, run.overall.expectancyR)
    : undefined;
  return buildReport(run, request, slippageSensitivity);
}

/**
 * The report half of `runBacktest`, split out so a caller that already holds
 * a `RunOutcome` (e.g. `scripts/backtest-universe.ts`, which fetches each
 * symbol once and replays several configurations on the same bars) can build
 * the identical report without refetching.
 */
/** Split trades at the median open time and attribute each half. */
function splitByYear(trades: ReplayResult["trades"]): Record<string, RunSummary> {
  const years = [...new Set(trades.map((t) => t.openedAt.slice(0, 4)))].sort();
  return Object.fromEntries(
    years.map((y) => [y, summarise(summariseTrades(trades.filter((t) => t.openedAt.startsWith(y))))]),
  );
}

function chronologicalHalves(trades: ReplayResult["trades"]): BacktestReport["halves"] {
  const sorted = [...trades].sort((a, b) => a.openedAt.localeCompare(b.openedAt));
  const mid = Math.floor(sorted.length / 2);
  const table = (ts: typeof sorted) => ({
    summary: summarise(summariseTrades(ts)),
    factors: attributeFactors(ts),
    contextFactors: attributeFactors(ts, { field: "contextFactors" }),
  });
  return { early: table(sorted.slice(0, mid)), late: table(sorted.slice(mid)) };
}

export function buildReport(
  run: RunOutcome,
  request: BacktestRequest,
  slippageSensitivity?: SlippageSensitivity,
): BacktestReport {
  const { attributeWithin = "Execute", attributeScoreRange, useProductionStop = false, usePlanLevels = false, entryRule = "reaction", exitRule = LIVE_EXIT_RULE, disableExits = [], reclaimPoints = RECLAIM_POINTS, profile = "swing", tradeStyle = "swing", sessionClose = false, scaleOut = true, reactionEntry = false, sessionPlans = false } = request;

  const split = byOutputState(run.overall);
  const derived = byDerived(run.overall);
  // Unconditioned attribution reads the armed setups only: nothing scored a derived trade.
  const target = attributeScoreRange
    ? byScoreRange(run.overall, attributeScoreRange[0], attributeScoreRange[1])
    : attributeWithin === UNCONDITIONED_ATTRIBUTION
      ? derived.armed
      : split[attributeWithin];
  const attributedLabel = attributeScoreRange
    ? `score ${attributeScoreRange[0]}–${attributeScoreRange[1]}`
    : attributeWithin;
  const capSplit = byLargeCap(run.overall);
  const cycleSplit = byYearCycle(run.overall);
  const kindSplit = bySetupKind(run.overall);
  const entrySplit = byEntryKind(run.overall);
  const holdSplit = byHoldBasis(run.overall);

  return {
    source: run.source,
    live: run.live,
    timeframe: run.timeframe,
    targetR: run.targetR,
    breakEvenWinRate: breakEvenWinRate(run.targetR),
    symbols: run.symbols,
    skipped: run.skipped,
    window: run.window,
    overall: summarise(run.overall),
    buckets: BUCKETS.map((b) => ({ bucket: b, ...summarise(split[b]) })),
    largeCapSplit: {
      largeCap: summarise(capSplit.largeCap),
      notLargeCap: summarise(capSplit.notLargeCap),
    },
    yearCycleSplit: {
      withHits: summarise(cycleSplit.withHits),
      withoutHits: summarise(cycleSplit.withoutHits),
    },
    useProductionStop,
    usePlanLevels,
    entryRule,
    tradeStyle,
    exitRule,
    disableExits: [...resolveDisableExits(disableExits)],
    ...(request.profitLock !== undefined ? { profitLock: request.profitLock } : {}),
    reclaimPoints,
    profile,
    ...(profile === "core" ? { core: summariseCore(run.overall.trades) } : {}),
    sessionClose: profile === "intraday" && sessionClose,
    scaleOut: profile !== "intraday" || scaleOut,
    reactionEntry: profile === "intraday" && reactionEntry,
    sessionPlans: profile === "intraday" && sessionPlans,
    setupKindSplit: {
      reversion: summarise(kindSplit.reversion),
      continuation: summarise(kindSplit.continuation),
    },
    entryKindSplit: {
      crossing: summarise(entrySplit.crossing),
      oldLevel: summarise(entrySplit.oldLevel),
      hold: summarise(entrySplit.hold),
    },
    holdBasisSplit: {
      weeks: summarise(holdSplit.weeks),
      days: summarise(holdSplit.days),
      record: summarise(holdSplit.record),
      rally: summarise(holdSplit.rally),
      narrowWeek: summarise(holdSplit.narrowWeek),
    },
    exitReasonSplit: Object.fromEntries(
      [...new Set(run.overall.trades.flatMap((t) => (t.exitReason ? [t.exitReason] : [])))].map((reason) => [
        reason,
        summarise(summariseTrades(run.overall.trades.filter((t) => t.exitReason === reason))),
      ]),
    ),
    armed: run.overall.armed,
    triggered: run.overall.triggered,
    refusedFills: run.overall.refusedFills,
    droppedPlans: run.overall.droppedPlans ?? 0,
    droppedPlanReasons: run.overall.droppedPlanReasons ?? emptyDroppedPlanReasons(),
    derivedSplit: {
      armed: summarise(derived.armed),
      reversal: summarise(derived.reversal),
      rebuy: summarise(derived.rebuy),
    },
    retiredPlans: run.overall.retiredPlans,
    expiredPlans: run.overall.expiredPlans ?? 0,
    attributeWithin: attributedLabel,
    ...(attributeScoreRange ? { attributeScoreRange } : {}),
    factors: attributeFactors(target.trades),
    contextFactors: attributeFactors(target.trades, { field: "contextFactors" }),
    halves: chronologicalHalves(target.trades),
    byYear: splitByYear(run.overall.trades),
    executeByYear: splitByYear(split.Execute.trades),
    atrBands: attributeByAtrMultiple(target.trades).map(({ from, to, arm }) => ({
      from,
      to,
      trades: arm.n,
      winRate: arm.winRate,
      expectancyR: arm.expectancyR,
    })),
    scoreBands: Array.from({ length: TOTAL_POINTS + 1 }, (_, score) => ({
      score,
      ...summarise(byScoreRange(run.overall, score, score)),
    })),
    strategyVersion: STRATEGY_VERSION,
    ...(slippageSensitivity ? { slippageSensitivity } : {}),
    ...(request.includeMonteCarlo
      ? {
          monteCarlo: {
            armed: monteCarloResample(derived.armed.trades),
            Execute: monteCarloResample(split.Execute.trades),
            Watch: monteCarloResample(split.Watch.trades),
            derived: monteCarloResample([...derived.reversal.trades, ...derived.rebuy.trades]),
          },
        }
      : {}),
    generatedAt: new Date().toISOString(),
  };
}
