/**
 * What the live scan arms and prices a trade from, factored out so the
 * backtest replay (`lib/backtest/replay.ts`) runs the identical code rather
 * than a re-implementation of it.
 *
 * Why this module exists (2026-09-25, alignment audit findings F3.1–F3.3,
 * project-owner sign-off): after the 2026-09-17 move from STRAT to Gann's
 * swing-crossing trigger, `lib/scanTicker.ts` computed the trigger from
 * **daily** bars in the macro-derived direction, while the replay computed it
 * from **15-minute** bars, only on STRAT-detected candidates, in the
 * pattern's direction, and additionally filtered it through the STRAT gap
 * rule and risk floor. Every replay run since then measured a trigger
 * production never used — the same failure shape as the `harmonicProximity`
 * stale anchor (AGENTS.md, "Cross-platform consistency"). Sharing the code is
 * the structural fix: the two surfaces cannot drift if there is only one.
 *
 * Three-question mandate:
 *
 * 1. **Gann.** Nothing new is sourced here. The trigger is
 *    `lib/gann/entryTrigger.ts` (A8's Buying/Selling Points), and the
 *    direction is `weightedTrendAgreement`'s chart-timeframe power ratio
 *    (`ref: SRC-003`, 1930). This module only decides that both
 *    surfaces read them the same way.
 * 2. **Cycles.** No periodicity claim, so Dewey's checklist does not apply.
 * 3. **Hermetic.** Correspondence ("as above, so below"): what the replay
 *    measures has to correspond to what the scan does, or the measurement
 *    describes nothing. Cause and Effect applies to the replay specifically.
 *    An outcome can only be attributed to a cause the platform actually acts
 *    on.
 */

import type { Bar, StratPattern, TrendReading } from "@/lib/types";
import type { SetupKind } from "@/lib/types";
import { weightedTrendAgreement } from "@/lib/gann/timeframeWeight";
import { readTrend } from "@/lib/analysis/trend";
import { toWeeklyBars } from "@/lib/gann/disclosedRules";
import { nearerBuyingPoint, OLDER_LEVELS_YEARS, olderGannLevels, selectGannEntry, type GannEntryTrigger, type OlderGannLevel } from "@/lib/gann/entryTrigger";
import {
  CONTINUATION_PATTERNS,
  detectPatterns,
  gapRuleViolated,
  riskFloorViolated,
} from "@/lib/strat/patterns";

export type EntryDirection = "bullish" | "bearish";

/**
 * The fewest daily bars the scan will read a symbol on. Below this,
 * `scanTicker` refuses the symbol, and the replay does not arm a session.
 * One constant, so the two can't disagree about which history counts.
 */
export const MIN_DAILY_BARS_FOR_SCAN = 30;

/**
 * How far back a buying point is read: 52 weeks of daily sessions. The live
 * scan fetches a year of daily bars and the replay holds six, and since PLAN.md
 * item 5 a crossed level stays held until it is bought, so a deeper history
 * could hold a level the scan never sees. One window keeps them the same. Gann
 * names no lookback for reading the chart; this is the live fetch's reach, an
 * engineering choice. Levels older than this come from the monthly chart.
 */
export const ENTRY_CHART_DAYS = 364;

/**
 * The daily bars every surface reads a buying point from: the sessions in the
 * 52 weeks before `asOf` (YYYY-MM-DD), and never `asOf` itself. Gann's
 * crossing is a close, and a session still forming has none, so the live scan
 * reads only completed sessions, as the replay always has.
 */
export function entryChartBars(daily: Bar[], asOf: string): Bar[] {
  const from = entryChartFrom(asOf);
  return daily.filter((b) => {
    const d = b.t.slice(0, 10);
    return d >= from && d < asOf;
  });
}

/** The first day (YYYY-MM-DD) of the 52 weeks before `asOf`. */
export function entryChartFrom(asOf: string): string {
  return new Date(Date.parse(`${asOf}T00:00:00Z`) - ENTRY_CHART_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Where a surface's monthly fetch starts so its older levels on `asOf` see
 * the whole span `olderGannLevels` reads: 1 January, `OLDER_LEVELS_YEARS`
 * before `asOf`'s year (step 3 review R10). A surface that reads several days
 * passes the earliest.
 */
export function monthlyChartFrom(asOf: Date): Date {
  return new Date(Date.UTC(asOf.getUTCFullYear() - OLDER_LEVELS_YEARS, 0, 1));
}

/**
 * What a buying point is read from on `asOf`: the 52 weeks of completed daily
 * sessions, and the older levels the monthly chart holds, each previous year's
 * top and bottom and the record before the 52 weeks (PLAN.md item 5, step 3).
 * Every surface that prices, confirms or recovers a buying point reads it
 * through here.
 */
export function entryChart(daily: Bar[], monthly: Bar[], asOf: string): { bars: Bar[]; older: OlderGannLevel[] } {
  return { bars: entryChartBars(daily, asOf), older: olderGannLevels(monthly, asOf, entryChartFrom(asOf)) };
}

/**
 * Gann's trend over the monthly, weekly and daily charts, each weighted by his
 * power ratio (A-TREND-01; ref: SRC-003, 1930: a month counts
 * 30 days, a week 7), or null when none of the three reads a trend. The hourly
 * never counts.
 */
export function gannMacroDirection(trends: Pick<TrendReading, "timeframe" | "direction">[]): EntryDirection | null {
  const macro = trends.filter((t) => t.timeframe !== "1Hour") as TrendReading[];
  const score = weightedTrendAgreement(macro, "bullish").weightedScore;
  return score > 0 ? "bullish" : score < 0 ? "bearish" : null;
}

/**
 * Whether a with-trend setup runs with Gann's trend (PLAN.md item 6 step 11,
 * A-TREND-09: "a stock is never too high to buy so long as the trend is up,
 * provided you place a stop", W006 p.22; the mirror for a short, pp.38-39).
 * The trend alone admits it. The momentum, breadth and quota gates it replaced
 * (a 4-hour spike, range expansion, two of three timeframes, two slots a side)
 * had no source in Gann.
 */
export function isWithGannTrend(trends: Pick<TrendReading, "timeframe" | "direction">[], direction: EntryDirection): boolean {
  return gannMacroDirection(trends) === direction;
}

type EntryOf = (direction: EntryDirection) => GannEntryTrigger | null;

/**
 * How the buying points are read as one system (2026-12-09, owner: "Gann's
 * rules are all congruent and aligned"). Two readings, each off until its
 * replay measurement says otherwise, so every surface reads the same switch:
 *
 * - `polarity`: an old top price has come back down to is a buy, and an old
 *   bottom a rally has come up to is a sell (`computeGannPolarityEntry`; ref:
 *   SRC-004 pp.13-14, 24; ref: SRC-007 Rule 1, pp.39-40).
 * - `olderLevelGoverns`: when the buying point with the trend and the one
 *   against it both stand, the one at a previous campaign's level (a previous
 *   year's or the record top or bottom) governs over one at a younger level:
 *   "the further back they are, the more important" (ref: SRC-004 p.24). The
 *   trend still decides between levels of one age (`preferWithTrend`).
 */
export interface EntryAlignment {
  /** true reads swing tops and previous campaigns' levels; "campaign" the latter only (ref: SRC-004 pp.23-24). */
  polarity?: boolean | "campaign";
  /**
   * A previous campaign's level, either kind, bought once price has held
   * within 3 points of it two weeks without a 3-point break
   * (`computeGannLevelHoldEntry`; ref: SRC-004 pp.20, 24).
   */
  levelHold?: boolean | "buys";
  olderLevelGoverns?: boolean;
  /**
   * Each side's buying point stands on its own, and when both stand the buy
   * is the setup: the trend no longer sets a buy at its level aside (owner,
   * 2026-12-09, the MSTR case; ref: SRC-007 pp. 39-40 Rule 1, "it is always a
   * buying point"; ref: SRC-004 p. 48, the level that holds is the trend
   * turning). Measured 2026-12-10 on the six-year replay: when both sides
   * armed, the with-trend sells production took lost in all six years and the
   * buys it set aside earned in five and broke even in the sixth.
   */
  buyWhenBoth?: boolean;
}

/**
 * What every surface reads unless a replay cell asks otherwise.
 *
 * `levelHold: "buys"` was chosen to go live on 2026-12-09 (owner, "Live on
 * buys only"), then parked for the whole-setup redesign. Six-year replay, 826 large caps, both sides
 * on: buys +0.033R a trade against +0.029R (+0.001 vs −0.004 in 2020-23,
 * +0.059 vs +0.058 in 2024-26), 9,789 more buys, +445R; inside the 95% CI.
 * Sells gained nothing per trade, so they stay off. Execute buys read
 * −0.072R against −0.055R in that run, reported weekly. Polarity and
 * `olderLevelGoverns` measured worse and stay off.
 *
 * `buyWhenBoth` live since 2026-12-10 (owner, 2026-12-09: the MSTR case,
 * "for Gann to score both a sell and buy and default to sell, when more
 * support for buying was present, is a flaw"). Six-year replay, 826 large
 * caps, production cell: buys +1,806R against +1,028R (+0.044 against +0.030R
 * a trade), better in every year 2021-2026; the with-trend sells it no longer
 * shows lost in every year. Execute buys unchanged (608 against 603 trades).
 */
export const ENTRY_ALIGNMENT: Readonly<EntryAlignment> = Object.freeze({ polarity: false, olderLevelGoverns: false, levelHold: false, buyWhenBoth: true });

/**
 * The trends a surface can read from the bars it holds: the monthly chart when
 * it has monthly bars, the weekly chart rolled from the daily, and the daily
 * (A-TREND-01, W006 p.19). For the surfaces that don't fetch the full scan's
 * long weekly history: the coarse pass, the graduation exam and the live exit
 * manager. Pass bars dated before the day being read.
 */
export function trendsFromBars(daily: Bar[], monthly: Bar[] = []): Pick<TrendReading, "timeframe" | "direction">[] {
  return [
    ...(monthly.length > 0 ? [readTrend(monthly, "1Month")] : []),
    readTrend(toWeeklyBars(daily), "1Week"),
    readTrend(daily, "1Day"),
  ].map((t) => ({ timeframe: t.timeframe, direction: t.direction }));
}

/**
 * Each side's buying point as the scan prices it (`selectGannEntry`), read
 * from the entry chart, with a bear-market rally sold only while Gann's
 * weighted trend is down (A-ENTRY-18: the bear market is the main trend). The
 * live scan, the replay, the graduation exam and the live exit manager all
 * price through this, and nothing else calls `selectGannEntry`.
 */
export function gannEntryOf(
  bars: Bar[],
  older: OlderGannLevel[],
  trends: Pick<TrendReading, "timeframe" | "direction">[],
  alignment: EntryAlignment = ENTRY_ALIGNMENT,
): EntryOf {
  const main = gannMacroDirection(trends);
  // Read once a side: a session asks each side more than once (the
  // reversion, the with-trend point, `twoSidedDoubt`).
  const memo = new Map<EntryDirection, GannEntryTrigger | null>();
  return (d) => {
    if (!memo.has(d)) memo.set(d, selectGannEntry(bars, d, older, undefined, main === "bearish", main === "bullish", alignment.polarity ?? false, alignment.levelHold ?? false));
    return memo.get(d)!;
  };
}

/**
 * The buying point a scan with no direction asked of it arms: against Gann's
 * trend, where his counter-trend points stand (double and triple tops and
 * bottoms, held levels, crossings). With no trend on any chart, both sides arm
 * and the nearer buying point is the one (fork F4 a; Polarity: neither side is
 * presumed). `price` is the last close of the chart the buying points were
 * read from, the same price `selectGannEntry` measures nearness from.
 */
export function reversionEntry(
  trends: Pick<TrendReading, "timeframe" | "direction">[],
  entryOf: EntryOf,
  price: number,
): GannEntryTrigger | null {
  const trend = gannMacroDirection(trends);
  if (trend !== null) return entryOf(trend === "bullish" ? "bearish" : "bullish");
  const up = entryOf("bullish");
  const down = entryOf("bearish");
  return up && down ? nearerBuyingPoint(up, down, price) : (up ?? down);
}

/**
 * The one setup a scan with no direction asked of it shows (the symbol page,
 * a batch scan, Guided Mode's recheck): the buying point with the trend when
 * it armed, else the reversion. "Never buck the trend" (ref: SRC-003
 * pp. 18-19, never-failing rule 5; ref: SRC-004): the
 * with-trend point is the trade, the counter-trend point only when it is the
 * one that armed. With no
 * trend on any chart only the reversion arms, and it is the nearer of the two
 * sides (`reversionEntry`, fork F4 a).
 *
 * History: until 2026-10-20 such a scan read only the reversion, so SHEL was
 * 8 of 9 Buy on the list and 2 of 9 Sell on its page (2026-10-16). #360 then
 * showed the nearer of the two when both armed, which still flipped AAPL (7 of
 * 9 Buy on the list, 1 of 9 Sell on its page), HPE and CMCSA on 2026-10-21,
 * whenever the counter-trend point sat closer. Owner, 2026-10-21: "What would
 * Gann do. And implement that answer." The list's continuation pass reads the
 * same with-trend point, so the page and the list now show one setup.
 */
export function chooseSessionEntry(
  trends: Pick<TrendReading, "timeframe" | "direction">[],
  entryOf: EntryOf,
  price: number,
  alignment: EntryAlignment = ENTRY_ALIGNMENT,
): {
  setupKind: SetupKind;
  trigger: GannEntryTrigger;
  /**
   * The other side's buying point when both armed, set aside (D-06): against
   * the trend, or, with no trend on any chart, the farther of the two
   * (`inDoubt`).
   */
  setAside: { setupKind: SetupKind; direction: EntryDirection; inDoubt?: boolean } | null;
  /** Both sides armed with no trend on any chart (`twoSidedDoubt`). */
  inDoubt: boolean;
} | null {
  if (alignment.buyWhenBoth) {
    const buy = entryOf("bullish");
    if (buy) {
      const sell = entryOf("bearish");
      const inDoubt = twoSidedDoubt(trends, entryOf);
      return {
        setupKind: isWithGannTrend(trends, "bullish") ? "continuation" : "reversion",
        trigger: buy,
        setAside: sell
          ? { setupKind: isWithGannTrend(trends, "bearish") ? "continuation" : "reversion", direction: "bearish", ...(inDoubt ? { inDoubt: true } : {}) }
          : null,
        inDoubt,
      };
    }
  }
  const armed = armSessionEntries(trends, entryOf, price);
  const chosen = alignment.olderLevelGoverns ? preferOlderLevel(armed) : preferWithTrend(armed);
  if (!chosen) return null;
  const other = armed.find((a) => a !== chosen && a.trigger.direction !== chosen.trigger.direction);
  if (other) return { ...chosen, setAside: { setupKind: other.setupKind, direction: other.trigger.direction }, inDoubt: false };
  const doubt = twoSidedDoubt(trends, entryOf);
  return doubt
    ? { ...chosen, setAside: { setupKind: "reversion", direction: oppositeOf(chosen.trigger.direction), inDoubt: true }, inDoubt: true }
    : { ...chosen, setAside: null, inDoubt: false };
}

function oppositeOf(d: EntryDirection): EntryDirection {
  return d === "bullish" ? "bearish" : "bullish";
}

/**
 * Whether the session is in doubt: no trend on the monthly, weekly or daily
 * chart (`gannMacroDirection` null) while a buying point and a selling point
 * both stand. Fork F4 (a) shows the nearer of the two, but nearness is not a
 * side: Gann's buying and selling points standing at once with no trend is the
 * chart itself undecided.
 *
 * Gann, Tier A (`A2_1` and `A08` records), main support first: "Keep out of
 * slow trading markets until a definite change in trend" (Master Course
 * Ch. 1, pp. 1-3); "When in doubt, don't trade. Wait for a break or cross of
 * a resistance level ... especially after a long deadlock" (pp. 60-62);
 * never-failing rule 6, "don't get in when in doubt". Secondary: "Don't try
 * to get ahead of the market ... wait until it shows a definite change in
 * trend" (p. 251, said of the daily chart's trend lines); "when in doubt,
 * keep out" (*Commodities* p. 255, said against gambling).
 *
 * Read faithfully, pp. 60-62 make the break of a level the signal that ends
 * the doubt. This rule exempts only the breakaway from a narrow range
 * (`applyBreakawayHold`'s reading), so a crossing inside a wide sideways
 * market still holds: APPROXIMATED, and measured in the replay (ladder key
 * `twoSidedDoubt`) before it is called settled. "Both stand" counts the other
 * side's buying point however far it sits; no distance is set, since Gann
 * gives none. So such a setup is context (Watch), never an instruction to act,
 * until a trend shows or the entry breaks away from its range
 * (`applyTwoSidedDoubtHold`, `lib/scoring/score.ts`).
 *
 * Found on BKR, 2026-11-11: every chart sideways, the lost-old-top sell at
 * $49.81 armed beside a buy above the tops at $67.38, and the sell was shown
 * and scored 7/9 alone, with nothing on its card saying a buy point stood too.
 *
 * Three questions: (1) Gann, as cited, Tier A. (2) No periodicity claim, so
 * Dewey's checklist does not apply. (3) Polarity: both poles stand and
 * neither has given way; the rule waits for one to. Law of Creation: the pair
 * (buy point, sell point) does not interact into a side while no trend joins
 * them, so it is a mixture (1 + 1 = 2), not a trade.
 */
export function twoSidedDoubt(trends: Pick<TrendReading, "timeframe" | "direction">[], entryOf: EntryOf): boolean {
  if (gannMacroDirection(trends) !== null) return false;
  return entryOf("bullish") !== null && entryOf("bearish") !== null;
}

/**
 * Of a session's armed buying points, the one shown: the with-trend
 * (continuation) point when it armed, else the first ("never buck the trend",
 * ref: SRC-003 pp. 18-19). Shared with the replay's rebuild of
 * the session's daily plan (`lib/backtest/replay.ts#sessionDailyPlan`).
 */
export function preferWithTrend<T extends { setupKind: SetupKind }>(armed: readonly T[]): T | null {
  return armed.find((a) => a.setupKind === "continuation") ?? armed[0] ?? null;
}

/** A previous campaign's level: a previous year's or the record top or bottom, read from the monthly chart. */
function campaignLevel(t: GannEntryTrigger): boolean {
  return t.source === "priorYear" || t.source === "allTime";
}

/**
 * `olderLevelGoverns`: the point against the trend is taken over the one with
 * it only when its level is a previous campaign's and formed before the
 * with-trend point's level ("the further back they are, the more important",
 * ref: SRC-004 p.24). Otherwise the trend decides (`preferWithTrend`).
 */
export function preferOlderLevel<T extends { setupKind: SetupKind; trigger: GannEntryTrigger }>(armed: readonly T[]): T | null {
  const withTrend = armed.find((a) => a.setupKind === "continuation");
  const against = armed.find((a) => a.setupKind === "reversion" && (!withTrend || a.trigger.direction !== withTrend.trigger.direction));
  if (withTrend && against && campaignLevel(against.trigger) && against.trigger.formedAt < withTrend.trigger.formedAt) return against;
  return preferWithTrend(armed);
}

/**
 * What one session arms, on the live scan's two passes and in the replay
 * alike: the reversion (`reversionEntry`) and, when the charts read a trend,
 * the buying point with it (`isWithGannTrend`). Each is the nearer of that
 * side's crossing, old level and hold (`selectGannEntry`, via `entryOf`).
 */
export function armSessionEntries(
  trends: Pick<TrendReading, "timeframe" | "direction">[],
  entryOf: EntryOf,
  price: number,
): { setupKind: SetupKind; trigger: GannEntryTrigger }[] {
  const out: { setupKind: SetupKind; trigger: GannEntryTrigger }[] = [];
  const reversion = reversionEntry(trends, entryOf, price);
  if (reversion) out.push({ setupKind: "reversion", trigger: reversion });
  const trend = gannMacroDirection(trends);
  const withTrend = trend !== null ? entryOf(trend) : null;
  if (withTrend) out.push({ setupKind: "continuation", trigger: withTrend });
  return out;
}

/**
 * The direction the scan arms a reversion setup in when it has no buying
 * point to read it from: against Gann's weighted trend. With no trend on any
 * chart there is no side to take, so null: "never buck the trend" and "when
 * in doubt, get out" (the never-failing rules 5 and 6, ref: SRC-007 pp. 43-45).
 * Before 2026-10-21 it fell to the short side (review finding D-05). A caller
 * hunting a continuation supplies its own direction instead. Where buying
 * points exist, `reversionEntry` decides.
 */
export function preferredEntryDirection(
  macroTrends: TrendReading[],
  preference?: { direction: EntryDirection },
): EntryDirection | null {
  if (preference) return preference.direction;
  const bearish = weightedTrendAgreement(macroTrends, "bearish").weightedScore;
  if (bearish === 0) return null;
  return bearish > 0 ? "bullish" : "bearish";
}

// Three-bar compound setups carry more context than a bare 2-2 (which arms on
// almost every directional bar), so rank them ahead of it.
function specificity(name: StratPattern["name"]): number {
  switch (name) {
    case "2-1-2":
    case "3-1-2":
    case "1-2-2":
    case "3-2-2":
      return 0;
    case "PMG":
      return 1;
    case "2-2":
      return 2;
  }
}

/**
 * The bar-sequence patterns armed on the closed execution bars, ranked the
 * way the scan shows them. Display and confluence only. Since 2026-09-17
 * these patterns do not arm or price the trade (AGENTS.md, "Entry pricing
 * moved off STRAT"), but the top one still feeds `computeScore`'s
 * bare-reversal confirmation. The replay therefore has to pick it the same
 * way the scan does.
 */
export function rankArmedPatterns(input: {
  closedExecutionBars: Parameters<typeof detectPatterns>[0];
  currentPrice: number;
  executionAtr: number;
  /** Null ranks both sides alike: no trend, no side preferred. */
  preferredDirection: EntryDirection | null;
  setupKind: SetupKind;
}): StratPattern[] {
  const { closedExecutionBars, currentPrice, executionAtr, preferredDirection, setupKind } = input;
  const armed = detectPatterns(closedExecutionBars).filter(
    (p) => !gapRuleViolated(p, currentPrice) && !riskFloorViolated(p, executionAtr),
  );

  // A continuation is carried by the compound patterns that break in the
  // direction of the bar sequence; the 2-2 family reverses it. Within the
  // preferred direction, rank the continuation shapes first when that is what
  // was asked for.
  const kindRank = (p: StratPattern): number =>
    setupKind === "continuation" && !CONTINUATION_PATTERNS.has(p.name) ? 1 : 0;

  return [...armed].sort((a, b) => {
    const aRev = preferredDirection === null || a.direction === preferredDirection ? 0 : 1;
    const bRev = preferredDirection === null || b.direction === preferredDirection ? 0 : 1;
    if (aRev !== bRev) return aRev - bRev;
    const kind = kindRank(a) - kindRank(b);
    if (kind !== 0) return kind;
    const spec = specificity(a.name) - specificity(b.name);
    if (spec !== 0) return spec;
    return Math.abs(a.triggerPrice - currentPrice) - Math.abs(b.triggerPrice - currentPrice);
  });
}
