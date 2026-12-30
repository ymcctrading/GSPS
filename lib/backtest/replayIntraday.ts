/**
 * The intraday profile: Gann's method read at intraday scale, as a replay
 * option only (`BacktestRequest.profile: "intraday"`).
 *
 * This is the build step 1 of `docs/GANN_SETUP_LIFECYCLE_INTRADAY_TIMELINE.md`
 * Part 3.5, owner go-ahead 2026-10-01. It changes nothing a person sees. Its
 * rules are the "intraday form" column of Part 3.4 and nothing was searched: no
 * parameter below was chosen by looking at a result, and the run it is for is
 * pre-registered in Part 5 of that document. It exists to answer the one
 * question the six-year hourly run left open ("the hourly run lost money,
 * presumed a translation defect"): does the method, translated at intraday
 * scale with the 2026-09-28 fixes, have an edge over years? Nothing measures
 * that yet (Part 3.3).
 *
 * **What it is.** The daily replay (`replay.ts`) reads the trend and the old
 * tops and bottoms from daily bars and uses the intraday bars only to time the
 * fill. This reads all of it from the intraday bars themselves, with the same
 * rules, one scale finer (Hermetic Correspondence: one construction on every
 * timeframe):
 *
 * | Piece | Rule here | Gann source (Tier A) |
 * |---|---|---|
 * | Trend | The 3-bar swing chart's trend on the hourly roll-up of the bars: it turns only when the last completed swing top is crossed or bottom broken. The coarse chart says which way. | ref: SRC-001 Ch. 13 ("the hourly chart will give the first change in trend"); `lib/gann/swingChart.ts` |
 * | Entry | Cross of the last completed 3-bar swing top (bottom) of the bars, with a lost-motion allowance of one intraday point. Trades with the trend only. | A8 nine buying/selling points; `lib/gann/entryTrigger.ts` |
 * | Stop | One intraday point beyond the protective swing extreme. | ref: SRC-001 Ch. 3 (1-point stops); ref: SRC-004 stops of 1, 2, 3 points |
 * | Confirmation | The four-stage sequence, on the run's bars, as registered. Under `reactionEntry` (Part 5.4, 2026-10-28), Gann's crossing rule instead: a close 3 points past, the buy on the reaction, the stop 3 points the other side. | Owner decision 4, 2026-09-27; `lib/lifecycle/entryConfirmation.ts`; W006 pp. 20, 46-47 |
 * | First target | `gannFirstTarget`, the very function the intraday alerts use: the nearest old top or bottom (the session's extreme, the prior close) or a round number just short of one, at least one intraday ATR away, or none. 60% leaves there. | ref: SRC-002; `lib/gann/evenFigures.ts` |
 * | Master target | None. The stop trails one point under each higher completed bottom (above each lower top). | "Never fix a target price" (owner decision X4) |
 * | Exit on trend change | The hourly swing chart turns against the position: leave at the next bar's open. | ref: SRC-001 Ch. 13 |
 * | Broken stop | The same test as the live scan and the daily replay (`lib/gann/stopBreach.ts`): a plan whose stop a candle traded through is not entered until a closed bar closes back through the broken level by his allowance, scaled to this chart; a different stop is a new plan. | ref: SRC-004 p. 20; ref: SRC-001 rules 4-5 |
 *
 * The plan's 20-bar life and the 60% at the first target are the registered
 * run's. `sessionPlans` and `scaleOut: false` read them as the live paths do
 * (Part 5.4; audit I-21 and I-22, 2026-10-28).
 *
 * **The intraday point.** Gann's "3 points" are in the units of the chart he
 * wrote them for, and `lib/gann/pointScale.ts` already re-expresses them per
 * price level. The same move is made per chart scale here: one point is a third
 * of `threePoints(price)` times the ratio of the bars' ATR to the daily ATR
 * (so the allowance is the same share of a typical swing at every scale), floored
 * at 0.05% of price so a quiet name does not get a zero allowance. The ratio and
 * the floor are **engineering choices, labelled as such**: Gann gives the rule,
 * not this magnitude at intraday scale (Part 3.4's own wording). They are fixed
 * here and are not tuned.
 *
 * **What it deliberately does not do.** No scorecard: the score and verdict
 * are daily-structure readings, so every trade here is `unscored`, and the
 * question it answers is whether the intraday arming rule has an edge on its
 * own, read from the overall figures and the halves. No STRAT pattern, no
 * session-VWAP or moving average, nothing outside Gann. Time counts (hourly
 * counts, the 144-hour period, the 4-minute rotation) stay research only, per
 * Part 3.4, until Dewey's items are met.
 *
 * **Three-question basis (AGENTS.md).**
 * 1. Gann, as tabled. The profile reads only disclosed rules.
 * 2. Cycles: it claims no periodicity, so Dewey's seven-item checklist does not
 *    gate it. Where the *result* is judged it is by his standard where it
 *    applies (Part 3.5 step 3): a hit rate against a base rate, persistence out
 *    of sample, the two halves agreeing; `byYear`/`halves` in the report carry
 *    those. Not cleared: nothing has been measured.
 * 3. Hermetic. Correspondence: one rule at every scale, in each scale's own
 *    units, which is why this is the same construction as the daily path and
 *    not a second method. Polarity: every rule has its mirror for the short
 *    side (`computeGannEntryTrigger` is the mirror). Rhythm: the trail follows
 *    each swing as it completes, and the exit is the turn of the hourly swing.
 *
 * The bars are never read past the candle a decision is made on: the history is
 * closed bars only, the fill is the candle's open, and where one candle covers
 * both the stop and the target the stop is counted first (the replay's
 * conservative order everywhere).
 */

import type { Bar } from "@/lib/types";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { etDateKey } from "@/lib/market/session";
import { REPLAY_FEED_DELAY_MS, delayedFillIndex, seriesSpacingMinutes } from "@/lib/data/timeliness";
import { atr } from "@/lib/analysis/pivots";
import { computeGannEntryTrigger, tradedIntoBuyZone } from "@/lib/gann/entryTrigger";
import { gannFirstTarget, gannOldLevels, targetPaysRisk } from "@/lib/scanner/intraday";
import { threePoints, intradayPoint } from "@/lib/gann/pointScale";
import { RECLAIM_POINTS, isReclaimedByClose, isStopBreached, isStopBreachedByBar } from "@/lib/gann/stopBreach";
import { walkSwingChart } from "@/lib/gann/swingChart";
import { advanceEntryConfirmation, entryReady, freshEntryConfirmation } from "@/lib/lifecycle/entryConfirmation";
import type { EntryConfirmationEvidence } from "@/lib/lifecycle/types";
import { isLargeCapStock } from "@/lib/strat/large-cap";
import { readLiquidity } from "@/lib/scan/liquidity";
import { SCALE_OUT_PCT } from "@/lib/trade/protocol-exit";
import { INTRADAY_SWING_BARS, INTRADAY_WINDOW_BARS, exchangeHourKey, intradayWalker, isRegularSessionBar, isSessionLastBar } from "@/lib/gann/intradayExit";
import { DEFAULT_COST_PER_SHARE_USD } from "@/lib/trade/friction";
import { raisedStopFill, raiseStop, replayProfitLock, type ProfitLockStart, type StoredProfitLock } from "@/lib/trade/profit-lock";
import { BARS_PER_SESSION, isTimeoutReason, rollUp, stopFill, summarise, timeoutReasonAt, type IntradayExitReason, type ReplayResult, type ReplayTrade, type TimeoutReason } from "./replay";

// The trail, the hourly turn and the window live in `lib/gann/intradayExit.ts`
// (2026-10-22), so the Intraday style's live and paper exits walk a trade the
// way this profile does.
export { INTRADAY_WINDOW_BARS } from "@/lib/gann/intradayExit";
const SWING_BARS = INTRADAY_SWING_BARS;
/**
 * How long an armed plan is carried, in bars: the lifecycle's default when
 * this profile's run was pre-registered (20 bars of the 15-minute execution
 * timeframe, five hours; docs/GANN_SETUP_LIFECYCLE_INTRADAY_TIMELINE.md Part 5).
 * Q17 (2026-10-16) has since replaced that clock on stored plans, which now
 * last their session (`lib/lifecycle/expiry.ts`). It stays here because the
 * run's rules are fixed before it runs; changing it is a new registration.
 */
export const PLAN_LIFETIME_BARS = 20;
// One intraday point lives in `lib/gann/pointScale.ts` (2026-10-16), so the
// intraday alerts read the same allowance this profile does.
export { MIN_POINT_PCT, intradayPoint } from "@/lib/gann/pointScale";

export interface IntradayReplayOptions {
  /** Round-trip friction per share. */
  costPerShare?: number;
  /** Abandon a position that has not resolved within this many bars. */
  maxBarsHeld?: number;
  /** Bars of history before a setup may be taken. */
  warmupBars?: number;
  /** Daily bars for the same symbol: the daily ATR the point is scaled by, the prior close, large-cap. Required. */
  dailyBars: Bar[];
  /** Points a close must clear a broken stop by (`ReplayOptions.reclaimPoints`). */
  reclaimPoints?: number;
  /**
   * Close what is left of a trade at the close of the session's last bar, as
   * the Intraday style does by default (`lib/gann/intradayExit.ts`; the
   * owner's choice, not Gann's). Off by default, so the pre-registered run
   * keeps its rules; crypto has no session and is never closed for it.
   */
  sessionClose?: boolean;
  /**
   * Sell 60% at the first target, as the pre-registered profile does (the
   * default). False measures the Intraday style's live rule: no fixed target,
   * the whole position runs on the stop and the hourly turn ("never fix a
   * target price", Q14; `lib/gann/intradayExit.ts`).
   */
  scaleOut?: boolean;
  /**
   * The data delay modeled (DATA-DELAY-001). Defaults to none, as live
   * (`REPLAY_FEED_DELAY_MS`, 2026-12-23); 15 minutes reproduces the US equity
   * runs made from 2026-10-28 until then.
   */
  feedDelayMs?: number;
  /**
   * Arm on Gann's crossing rule instead of the registered four-stage
   * sequence (audit I-21, 2026-10-28): a close 3 intraday points past the old
   * top crosses it, and the buy is on the reaction into the zone from 1 point
   * past the level, at the market once a closed bar has traded into it (never-
   * failing rule 9), with the stop 3 points the other side of the level. The
   * daily replay's `entryRule: "reaction"` at this chart's scale (W006 pp. 20,
   * 46-47; superseded the sequence on every live path 2026-10-15). Off by
   * default, so the pre-registered run keeps its rules (Part 5.2).
   */
  reactionEntry?: boolean;
  /**
   * Carry an armed plan to the end of its session instead of
   * `PLAN_LIFETIME_BARS`, as stored plans live since Q17 (2026-10-16;
   * `lib/lifecycle/expiry.ts`). Audit I-22. Off by default (Part 5.2).
   */
  sessionPlans?: boolean;
  /** The raised stop on stock buys, as `ReplayOptions.profitLock`. Off by default. */
  profitLock?: ProfitLockStart;
}

/** One armed crossing and its stop, carried across bars until it fires, breaks, is replaced or expires. */
interface Plan {
  pivotKey: string;
  direction: "bullish" | "bearish";
  triggerPrice: number;
  /** Where the plan's risk is priced from: the crossing price, or the reaction entry under `reactionEntry`. */
  entry: number;
  stop: number;
  armedAt: number;
  /** The New York date the plan armed in, for `sessionPlans`. */
  session: string;
  /** Under `reactionEntry`: whether a close has crossed the level by 3 points, and when. */
  crossed: boolean;
  crossedAt: string;
  /** Only closed bars at or after this stamp count toward the plan's confirmation and breach reads. */
  since: string;
  evidence: EntryConfirmationEvidence;
  broken: boolean;
  bufferPct: number;
}

const dateOf = (b: Bar) => b.t.slice(0, 10);
/**
 * The New York date a bar falls in, the session a plan lives to under
 * `sessionPlans`: stored plans expire at the session's close, and crypto's at
 * New York midnight (`lib/lifecycle/expiry.ts#sessionCloseDeadline`).
 */
const sessionOf = (b: Bar) => etDateKey(new Date(b.t));


/** The scale the stop-breach allowance takes on these bars: one point against the daily 3-point allowance's third. */
function allowanceScale(price: number, point: number): number {
  const daily = threePoints(price) / 3;
  return daily > 0 ? point / daily : 1;
}

export function replayIntraday(symbol: string, allBars: Bar[], options: IntradayReplayOptions): ReplayResult {
  const {
    costPerShare = DEFAULT_COST_PER_SHARE_USD,
    maxBarsHeld = BARS_PER_SESSION * 10,
    warmupBars = 100,
    dailyBars,
    reclaimPoints = RECLAIM_POINTS,
    sessionClose = false,
    scaleOut = true,
    reactionEntry = false,
    sessionPlans = false,
  } = options;
  const assetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
  // The run's delay model: none, as live, never today's environment.
  const feedDelayMs = options.feedDelayMs ?? REPLAY_FEED_DELAY_MS;
  // A US equity is read on its regular-session bars only, entries and exits
  // alike, as the live alerts (`lib/scanner/intraday.ts`, regular-session
  // bars) and exit managers (`lib/gann/intradayExit.ts`) read it; Gann reads
  // the hourly chart on exchange hours (ref: SRC-001 PDF 378). The IEX bars
  // carry pre- and post-market prints. Amended 2026-10-22 (review of #439):
  // before it, the profile read every print.
  const bars = assetClass === "crypto" ? allBars : allBars.filter(isRegularSessionBar);
  const seriesMinutes = seriesSpacingMinutes(bars);

  const trades: ReplayTrade[] = [];
  const armedKeys = new Set<string>();
  const consumedPivots = new Set<string>();
  const retiredPlans = new Set<string>();
  let triggered = 0;
  let refusedFills = 0;
  // A plan is a crossing pivot with its stop, armed on the bar it first appeared
  // and carried until it fires, breaks, is replaced or expires, the way a stored
  // plan is (`lib/lifecycle/advanceConfirmation.ts` advances every open plan
  // each scan, not only the one the scan prices now). The four confirmation
  // stages take several bars, and the swing chart completes a new swing, and so
  // moves the current trigger, in about that time.
  const plans = new Map<string, Plan>();
  // One position per symbol at a time, as the position limits enforce (the
  // same-symbol group, `lib/risk/position-limits.ts`): a plan that confirms
  // while one is open waits out its own lifetime.
  let busyUntil = 0;

  // Per session reads from the daily bars, before that session only.
  const sessionFacts = new Map<string, { dailyAtr: number; prevClose: number | null; largeCap: boolean }>();
  const factsFor = (date: string) => {
    const cached = sessionFacts.get(date);
    if (cached) return cached;
    const prior = dailyBars.filter((d) => dateOf(d) < date);
    const facts = {
      dailyAtr: prior.length >= 15 ? atr(prior.slice(-30), 14) : 0,
      prevClose: prior.length > 0 ? prior[prior.length - 1].c : null,
      largeCap: isLargeCapStock(symbol, assetClass, readLiquidity(prior)),
    };
    sessionFacts.set(date, facts);
    return facts;
  };

  for (let i = warmupBars; i < bars.length - 1; i++) {
    const history = bars.slice(Math.max(0, i - INTRADAY_WINDOW_BARS), i);
    const live = bars[i];
    const date = dateOf(live);
    const closed = history[history.length - 1];

    const direction = walkSwingChart(rollUp(history, (b) => exchangeHourKey(b, assetClass === "crypto")), SWING_BARS).trend;
    const { dailyAtr, prevClose, largeCap } = factsFor(date);
    const executionAtr = atr(history.slice(-30), 14);
    const point = intradayPoint(closed.c, executionAtr, dailyAtr);
    const bufferPct = point > 0 ? (point / closed.c) * 100 : 0;
    const scale = allowanceScale(closed.c, point);

    // Arm the plan the swing chart prices now, with the trend only.
    if (direction && point > 0) {
      // Under the crossing rule the allowance is Gann's 3 points at this
      // scale (three intraday points), and a crossed, unbroken level stays the
      // buying point, as on the daily chart.
      const trigger = reactionEntry
        ? computeGannEntryTrigger(history, direction, SWING_BARS, bufferPct * 3, true)
        : computeGannEntryTrigger(history, direction, SWING_BARS, bufferPct, false);
      if (trigger) {
        const planStop = reactionEntry ? trigger.reactionStop : trigger.stopPrice;
        const pivotKey = `${trigger.direction}:${trigger.pivot.kind}:${history[trigger.pivot.index].t}`;
        const planKey = `${pivotKey}|${planStop.toFixed(4)}`;
        if (!consumedPivots.has(pivotKey) && !plans.has(planKey)) {
          // A new stop on the same crossing is a new plan: Gann's "replaced", a new
          // trade from new structure, and the older read is dropped.
          for (const [key, p] of plans) if (p.pivotKey === pivotKey) plans.delete(key);
          armedKeys.add(planKey);
          const plan: Plan = {
            pivotKey,
            direction: trigger.direction,
            triggerPrice: trigger.triggerPrice,
            entry: reactionEntry ? trigger.reactionEntry : trigger.triggerPrice,
            stop: planStop,
            armedAt: i,
            session: sessionOf(live),
            crossed: trigger.held,
            crossedAt: trigger.held ? (trigger.crossedAt ?? "") : "",
            since: live.t,
            evidence: freshEntryConfirmation(),
            broken: (!reactionEntry || trigger.held) && isStopBreached(trigger.direction, planStop, closed.c),
            bufferPct,
          };
          if (plan.broken) retiredPlans.add(planKey);
          plans.set(planKey, plan);
        }
      }
    }

    for (const [planKey, plan] of plans) {
      // A plan that has run out its life, or whose trend has turned, is gone.
      const expired = sessionPlans ? sessionOf(live) !== plan.session : i - plan.armedAt > PLAN_LIFETIME_BARS;
      if (expired || direction !== plan.direction || consumedPivots.has(plan.pivotKey)) {
        plans.delete(planKey);
        continue;
      }
      const long = plan.direction === "bullish";
      // Under the crossing rule, a close through the stop after the crossing
      // close calls the entry off for good, as `confirmationFromBars` reads
      // it live: the old levels are not resumed. Read before the breach test,
      // which would otherwise mark the plan broken first and let a later
      // reclaim revive it.
      if (reactionEntry && plan.crossed && closed.t >= plan.since && closed.t > plan.crossedAt && (long ? closed.c <= plan.stop : closed.c >= plan.stop)) {
        consumedPivots.add(plan.pivotKey);
        plans.delete(planKey);
        continue;
      }
      // The live scan's breach test, applied by path (see replay.ts): every
      // closed bar after the one the plan armed on is read in turn. Under the
      // crossing rule a plan has no stop until its level is crossed, so it is
      // read only after.
      if (closed.t >= plan.since && (!reactionEntry || plan.crossed)) {
        if (isStopBreachedByBar(plan.direction, plan.stop, closed)) {
          plan.broken = true;
          retiredPlans.add(planKey);
        }
        if (plan.broken && isReclaimedByClose(plan.direction, plan.stop, closed, reclaimPoints, scale)) {
          plan.broken = false;
        }
      }
      if (plan.broken) {
        plan.evidence = freshEntryConfirmation();
        continue;
      }

      let ready: boolean;
      if (reactionEntry) {
        // Gann's crossing, read as the daily replay reads it: a close past the
        // crossing line crosses the level; after that close, a close through
        // the stop calls the entry off, and a candle traded into the zone makes
        // it a market order.
        ready = false;
        if (closed.t >= plan.since) {
          if (!plan.crossed) {
            if (long ? closed.c >= plan.triggerPrice : closed.c <= plan.triggerPrice) {
              plan.crossed = true;
              plan.crossedAt = closed.t;
            }
          } else if (closed.t > plan.crossedAt) {
            ready = tradedIntoBuyZone(closed, plan.direction, plan.entry);
          }
        }
      } else {
        // Entry confirmation, the four stages, on closed bars after the plan armed.
        if (closed.t >= plan.since) {
          plan.evidence = advanceEntryConfirmation(
            plan.evidence,
            { direction: plan.direction, entryTrigger: plan.triggerPrice, confirmationBufferPct: plan.bufferPct },
            closed,
          );
        }
        ready = entryReady(plan.evidence);
      }
      if (!ready || i < busyUntil) continue;

      const dir = long ? 1 : -1;
      consumedPivots.add(plan.pivotKey);
      plans.delete(planKey);
      triggered++;

      // A confirmed entry is a market order after the hold, filled at the open
      // of the first candle after the hold could be read: its close plus the
      // feed's delay (DATA-DELAY-001, 2026-10-28; `delayedFillIndex`). With
      // no delay that is this candle; under a 15-minute delay on 15-minute
      // bars, the one after it. A stop that traded before then means no fill.
      const f = delayedFillIndex(bars, i - 1, { assetClass, delayMs: feedDelayMs, intervalMinutes: seriesMinutes });
      let stoppedFirst = f < 0;
      for (let k = i; !stoppedFirst && k < f; k++) if (isStopBreachedByBar(plan.direction, plan.stop, bars[k])) stoppedFirst = true;
      if (stoppedFirst) {
        refusedFills++;
        continue;
      }
      const fillBar = bars[f];
      const entry = fillBar.o;
      const stop = plan.stop;
      // R is the plan's own risk (the crossing price, or the reaction entry's
      // 4 points); a fill away from it moves the P&L, not the bracket.
      const risk = Math.abs(plan.entry - stop);
      if (!(risk > 0) || (long ? entry <= stop : entry >= stop)) {
        refusedFills++;
        continue;
      }

      const sessionBars = history.filter((b) => dateOf(b) === date);
      const firstTarget = gannFirstTarget({
        direction: long ? "up" : "down",
        last: entry,
        sessionHigh: sessionBars.length > 0 ? Math.max(...sessionBars.map((b) => b.h)) : entry,
        sessionLow: sessionBars.length > 0 ? Math.min(...sessionBars.map((b) => b.l)) : entry,
        prevClose,
        dailyAtr: dailyAtr > 0 ? dailyAtr : null,
        intradayAtr: executionAtr,
        // The same old tops and bottoms the live alert reads, as of this candle.
        oldLevels: gannOldLevels(sessionBars, dailyBars.filter((d) => dateOf(d) < date)),
        // The first level that pays more than the risk, as the live alert reads it.
        risk: Math.abs(entry - stop),
      });
      // With none, the live alert offers no trade (M-K5, "profits must exceed
      // losses", ref: SRC-003 Ch. II): gannFirstTarget falls
      // back to the nearest level, which the replay used to trade (recheck
      // 2026-10-22).
      if (targetPaysRisk(entry, stop, firstTarget) !== true) {
        refusedFills++;
        continue;
      }

      const walked = walkIntradayExit({
        bars,
        from: f,
        maxBarsHeld,
        long,
        entry,
        stop,
        point,
        firstTarget: scaleOut ? firstTarget : null,
        sessionClose: sessionClose && assetClass !== "crypto",
        crypto: assetClass === "crypto",
        profitLock: replayProfitLock(symbol, long, options.profitLock, dailyBars, fillBar.t),
      });
      busyUntil = f + walked.barsHeld;
      trades.push({
        symbol,
        openedAt: fillBar.t,
        pattern: null,
        setupKind: "continuation",
        direction: plan.direction,
        entry,
        stop,
        target: firstTarget ?? NaN,
        atrMultiple: executionAtr > 0 ? risk / executionAtr : 0,
        largeCap,
        barsHeld: walked.barsHeld,
        closedAt: bars[f + walked.barsHeld - 1].t,
        outcome: isTimeoutReason(walked.reason) ? "timeout" : dir * (walked.exit - entry) - costPerShare > 0 ? "win" : "loss",
        exitReason: walked.reason,
        crossedLevel: null,
        exitPrice: walked.finalExit,
        rMultiple: (dir * (walked.exit - entry) - costPerShare) / risk,
        ambiguous: false,
      });
    }
  }

  return summarise(trades, armedKeys.size, triggered, refusedFills, retiredPlans.size);
}

/**
 * Walk one filled trade forward on Gann's intraday exits. The stop is checked
 * on every bar first (the conservative order). 60% leaves at the first target
 * when there is one (none is passed under `scaleOut: false`); the rest runs.
 * `bars` are regular-session bars for a US equity (`replayIntraday` filters
 * them), as the live exit managers read them. After each bar the stop is lifted to one
 * point beyond the last completed swing bottom (top, short) when that tightens
 * it (`intradayTrail`). If the hourly swing chart has turned against the
 * position by a bar's close (`hourlyTurnedAgainst`), the position leaves at
 * the next bar's open. With `sessionClose`, what is left leaves at the close
 * of the session's last bar.
 */
export function walkIntradayExit(input: {
  bars: Bar[];
  from: number;
  maxBarsHeld: number;
  long: boolean;
  entry: number;
  stop: number;
  point: number;
  firstTarget: number | null;
  sessionClose?: boolean;
  /** Crypto reads the hourly chart on the clock's hours, a US equity on exchange hours. */
  crypto: boolean;
  /** The raised stop (`ReplayOptions.profitLock`), read on the candles before the one walked. */
  profitLock?: StoredProfitLock | null;
}): { exit: number; finalExit: number; barsHeld: number; reason: IntradayExitReason | "profit_lock" | TimeoutReason } {
  const { bars, from, maxBarsHeld, long, entry, point, firstTarget } = input;
  const dir = long ? 1 : -1;
  const walker = intradayWalker({ long, stop: input.stop, point, crypto: input.crypto });
  // Position in units of the first lot: the result is reported as the single
  // exit price that gives the same P&L per unit, so R arithmetic is unchanged.
  let openQty = 1;
  let realized = 0;
  let scaled = false;
  const equivalent = (price: number) => entry + dir * (realized + openQty * dir * (price - entry));
  const done = (price: number, held: number, reason: IntradayExitReason | "profit_lock" | TimeoutReason) => ({
    exit: equivalent(price),
    finalExit: price,
    barsHeld: held,
    reason,
  });
  const end = Math.min(bars.length, from + maxBarsHeld);
  let leaveAtOpen = false;
  let started = false;
  let best = -Infinity;
  let raised: number | null = null;
  const lock = long ? (input.profitLock ?? null) : null;
  for (let j = from; j < end; j++) {
    const b = bars[j];
    if (!started) {
      walker.start(bars.slice(Math.max(0, j - INTRADAY_WINDOW_BARS), j));
      started = true;
    }
    if (leaveAtOpen) return done(b.o, j - from + 1, "intraday_trend_change");
    const stop = walker.stop;
    const banked = raisedStopFill(b, raised, stop);
    if (banked != null) return done(banked, j - from + 1, "profit_lock");
    if (long ? b.l <= stop : b.h >= stop) {
      return done(stopFill(long, stop, b.o), j - from + 1, walker.trailed ? "intraday_trailing_stop" : "intraday_initial_stop");
    }
    if (firstTarget !== null && !scaled && (long ? b.h >= firstTarget : b.l <= firstTarget)) {
      realized += dir * SCALE_OUT_PCT * (firstTarget - entry);
      openQty -= SCALE_OUT_PCT;
      scaled = true;
    }
    if (input.sessionClose && isSessionLastBar(bars, j)) return done(b.c, j - from + 1, "intraday_session_close");
    best = Math.max(best, b.h);
    if (lock) raised = raiseStop(raised, { entry, best, lock });
    if (walker.step(bars.slice(Math.max(0, j + 1 - INTRADAY_WINDOW_BARS), j + 1))) leaveAtOpen = true;
  }
  return done(bars[end - 1].c, end - from, timeoutReasonAt(from, maxBarsHeld, bars.length));
}
