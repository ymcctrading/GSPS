/**
 * The whole reading of a setup: the method's checks applied together, in the
 * method's own order, to reach one side or none (2026-12-10, the owner's
 * direction: "determine how they are used in conjunction when creating
 * setups ... instead of each rule being used individually").
 *
 * The order is the checklist the method gives "before any trade", restated
 * time-first in 1939 (ref: SRC-001 Ch.7 F-17..F-21 and Ch.10A T-12/T-13):
 * time, trend on the monthly, weekly and daily charts, resistance levels,
 * volume, space (the greatest recent reaction), angles, a definite
 * indication, and the stop. Its closing rule is the design test: "if you
 * leave out one of the parts or one of the rules, you do not have a complete
 * trend indicator" (ref: SRC-001 F-21).
 *
 * How the parts work together, not one by one:
 *
 *   - **The level decides where, and so which side can be taken.** Buy at
 *     old bottoms or old tops, sell at old tops or old bottoms; a top crossed
 *     becomes support "after these tops have been crossed and the market
 *     reacts to them, or sells slightly below them" (ref: SRC-005 ch. II
 *     Rule 2, pp. 7-8; SRC-007 Rule 1, pp. 39-40; SRC-004 pp. 13-14, 24).
 *     A price at support offers only a buy; at resistance, only a sale.
 *   - **The trend decides which way the force runs.** Monthly, weekly and
 *     daily all one way is "a cinch" (ref: SRC-001 F-17); a trade against all
 *     three is taken only once space shows the trend has changed: "it is
 *     always safest to buy stocks after a definite Change in Trend has been
 *     established" (ref: SRC-005 Rule 11, pp. 13-14), and a move past the
 *     previous reaction limit is that change (ref: SRC-001 T-13).
 *   - **When both a buy and a sale stand at levels,** the trend settles it;
 *     with no trend to settle it, the reading keeps out: "when in doubt, keep
 *     out" (ref: SRC-007 p. 255).
 *   - **Vetoes:** a narrow range that has not crossed its tops or broken its
 *     bottoms, and a level tested the fourth time, which "nearly always goes
 *     through" (ref: SRC-001 F-21; SRC-005 Rule 2).
 *   - **The definite indication** arms the entry: the 3-day chart crossing
 *     its last swing (ref: SRC-005 Rule 10, p. 13), or the reversal bar at the
 *     level, a trade beyond the extreme bar's high or low (ref: SRC-044,
 *     measured in the private EE1-GC run). Without one the reading is Watch.
 *
 * The nine points count the parts present for the one side the reading
 * reached: two time parts, three trends, the level, volume, space and the
 * angle. The indication and the stop are gates, as the method ranks them
 * ("most important of all", ref: SRC-001 F-21), not points.
 *
 * Engineering choices, labelled where they are made: the windows (5 sessions
 * for a test of a level, 15 for a narrow range), the ±3-day tolerance on time
 * counts, the volume climax at twice the 50-session median, volume drying as
 * the last 3 sessions under 80% of the 10 before, and the weekly and monthly
 * charts read on the one-bar reversal (`WEEKLY_SWING_CHART`).
 *
 * Reads only the bars it is given: pass closed sessions dated before the day
 * being read. Replay study first; no surface shows it until measured.
 */

import type { Bar } from "@/lib/types";
import type { OlderGannLevel } from "@/lib/gann/entryTrigger";
import { THREE_DAY_CHART, WEEKLY_SWING_CHART, walkSwingChart, type SwingDirection } from "@/lib/gann/swingChart";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { toWeeklyBars } from "@/lib/gann/disclosedRules";
import { computeDecadeCycle } from "@/lib/gann/decadeCycle";

export type ReadingSide = "bullish" | "bearish";

export const READING_PARTS = [
  "timeCycle",
  "timePeriod",
  "monthlyTrend",
  "weeklyTrend",
  "dailyTrend",
  "level",
  "volume",
  "space",
  "angle",
] as const;
export type ReadingPart = (typeof READING_PARTS)[number];

export type ReadingVeto = "noLevel" | "doubt" | "narrowRange" | "fourthTest" | "saleNotBearYear";
export type ReadingState = "execute" | "watch" | "none";

export interface ReadingLevel {
  price: number;
  /** "test": the recent sessions came to it and held; "regained": closed through it by 3 points and back. */
  how: "test" | "regained";
  /** Earlier swings that turned at it, before this test. */
  priorTests: number;
}

export interface ReadingIndication {
  kind: "reversalBar" | "swingCross";
  entry: number;
  stop: number;
}

export interface WholeReading {
  side: ReadingSide | null;
  state: ReadingState;
  trends: { monthly: SwingDirection; weekly: SwingDirection; daily: SwingDirection };
  /** The level the side stands at. */
  level: ReadingLevel | null;
  parts: Record<ReadingPart, boolean>;
  points: number;
  vetoes: ReadingVeto[];
  indication: ReadingIndication | null;
  /** All three trends run against the side: Execute only after space shows the change. */
  againstAllThree: boolean;
}

export interface WholeReadingInput {
  /** The entry chart's daily sessions (the 52 weeks), closed, oldest first. */
  daily: Bar[];
  /** The longer daily history the time counts are read from (defaults to `daily`). */
  longDaily?: Bar[];
  /** Closed monthly bars. */
  monthly: Bar[];
  /** Older levels from the monthly chart (`olderGannLevels`). */
  older?: readonly OlderGannLevel[];
  /**
   * How the two keep-out vetoes read (W4). "asPorted" (W1-W3, the default) is
   * kept so those runs reproduce. "fixed" reads them as the text states:
   * - fourth test (ref: SRC-005 ch. II p. 7: "the 4th time ... reaches the same
   *   level it is not as safe to sell, because it nearly always goes through.
   *   Reverse this rule at the bottom"): only a trade that needs the level to
   *   hold is vetoed, a buy at a bottom (sale at a top) with three earlier
   *   bottoms (tops) there. Tops at a buy's level do not count against it.
   * - narrow range (ref: SRC-001 Ch.7 "How to Trade", F-21: do not trade "in a
   *   narrow 3-5 point range that hasn't broken bottoms or crossed tops"; pp.
   *   246-249: after weeks in a narrow range, crossing the tops (breaking the
   *   bottoms) ⇒ go with it): vetoed only while the entry stays inside the
   *   range, not when the entry is the crossing of its top (break of its bottom).
   */
  vetoRule?: "asPorted" | "fixed";
  /**
   * The annual forecast, the checklist's first part (ref: SRC-001 F-17 item 1):
   * "bear year + all three down ⇒ short". With "bearYearAllDown" a sale stands
   * only in a bear year by the decade's character (`decadeCycle.ts`, ref:
   * SRC-001 Ch.7 PDF 223-224) with the monthly, weekly and daily all down.
   * W1 ("any") left the annual forecast out; W2 restores it.
   */
  saleRule?: "any" | "bearYearAllDown";
}

/** Sessions a test of a level is read over (engineering choice). */
export const LEVEL_TEST_SESSIONS = 5;
/** Sessions the narrow range is read over (engineering choice). */
export const NARROW_RANGE_SESSIONS = 15;
/** The narrow range's width in price points: "3 to 5 points" (ref: SRC-001 F-21). */
export const NARROW_RANGE_POINTS = 5;
/** Calendar days either side of an exact time count (engineering choice: "exactly"). */
export const TIME_TOLERANCE_DAYS = 3;
/** Years from an extreme (ref: SRC-005 Rule 10, p. 13). */
export const YEAR_COUNTS = [1, 2, 3, 4, 5] as const;
/** Months from an extreme (ref: SRC-005 Rule 10, p. 13). */
export const MONTH_COUNTS = [15, 22, 34, 42, 48, 49] as const;
/** Volume climax: the session at the level at least this multiple of the 50-session median (engineering choice). */
export const CLIMAX_MULTIPLE = 2;

const DAY_MS = 86_400_000;

function dayOf(t: string): number {
  return Date.parse(`${t.slice(0, 10)}T00:00:00Z`);
}

function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate());
}

function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/**
 * The holiday and seasonal dates where "a change in trend often occurs just
 * before or just after" (ref: SRC-005 Rule 10, p. 13): January 3, May 30,
 * July 4, the early part of September, October 10-14, November 3-8 in
 * election years, November 25-30 and December 24-28. Single dates carry the
 * time tolerance; ranges are read as given. "Early September" is read as
 * September 1-10 (engineering choice).
 */
export function inSeasonalWindow(ms: number): boolean {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const at = (m: number, day: number) => Date.UTC(y, m - 1, day);
  const near = (m: number, day: number) => Math.abs(ms - at(m, day)) <= TIME_TOLERANCE_DAYS * DAY_MS;
  const within = (m: number, a: number, b: number) => ms >= at(m, a) && ms <= at(m, b);
  return (
    near(1, 3) ||
    near(5, 30) ||
    near(7, 4) ||
    within(9, 1, 10) ||
    within(10, 10, 14) ||
    (y % 4 === 0 && within(11, 3, 8)) ||
    within(11, 25, 30) ||
    within(12, 24, 28) ||
    // The last days of the year run into January 3.
    (d.getUTCMonth() === 11 && d.getUTCDate() >= 31)
  );
}

/**
 * Whether the day is "exactly 1, 2, 3, 4 or 5 years" from any extreme high or
 * low, or 15, 22, 34, 42, 48 or 49 months (ref: SRC-005 Rule 10, p. 13). The
 * extremes are each calendar year's highest high and lowest low in the daily
 * history (engineering choice: "any extreme" read as the year's extremes, so
 * the window is not open on most days, the private G12 finding).
 */
export function timePeriodDue(longDaily: Bar[], asOfMs: number): boolean {
  const byYear = new Map<number, { hi: Bar; lo: Bar }>();
  for (const b of longDaily) {
    const y = Number(b.t.slice(0, 4));
    const cur = byYear.get(y);
    if (!cur) byYear.set(y, { hi: b, lo: b });
    else {
      if (b.h > cur.hi.h) cur.hi = b;
      if (b.l < cur.lo.l) cur.lo = b;
    }
  }
  const tol = TIME_TOLERANCE_DAYS * DAY_MS;
  for (const { hi, lo } of byYear.values()) {
    for (const ext of [hi, lo]) {
      const at = dayOf(ext.t);
      if (at >= asOfMs) continue;
      for (const y of YEAR_COUNTS) if (Math.abs(addMonths(at, 12 * y) - asOfMs) <= tol) return true;
      for (const m of MONTH_COUNTS) if (Math.abs(addMonths(at, m) - asOfMs) <= tol) return true;
    }
  }
  return false;
}

interface Candidate {
  price: number;
}

/**
 * The level a side stands at, nearest the last close: for a buy, one the
 * recent sessions came down to (within the 3 points, a test, or "slightly
 * below" it without a close 3 points through) with the last close at or above
 * it, or one closed 3 points under and regained by a close 3 points above
 * (ref: SRC-004 p. 22: a stock that breaks an old bottom by 3 points "should
 * not rally 3 points above it if it is going lower"). The sale is the mirror.
 */
export function levelFor(side: ReadingSide, daily: Bar[], levels: readonly Candidate[], pivotPrices: readonly number[]): ReadingLevel | null {
  const n = daily.length;
  if (n < LEVEL_TEST_SESSIONS + 1) return null;
  const recent = daily.slice(n - LEVEL_TEST_SESSIONS);
  const last = daily[n - 1].c;
  const long = side === "bullish";
  let best: ReadingLevel | null = null;
  let bestGap = Infinity;
  for (const { price } of levels) {
    if (!(price > 0)) continue;
    const tp = threePoints(price);
    let how: ReadingLevel["how"] | null = null;
    if (long) {
      const touched = Math.min(...recent.map((b) => b.l)) <= price + tp;
      const closedThrough = recent.some((b) => b.c < price - tp);
      if (last >= price && touched && !closedThrough) how = "test";
      else if (closedThrough && last >= price + tp) how = "regained";
    } else {
      const touched = Math.max(...recent.map((b) => b.h)) >= price - tp;
      const closedThrough = recent.some((b) => b.c > price + tp);
      if (last <= price && touched && !closedThrough) how = "test";
      else if (closedThrough && last <= price - tp) how = "regained";
    }
    if (!how) continue;
    const gap = Math.abs(last - price);
    if (gap < bestGap) {
      bestGap = gap;
      // Earlier swings that turned within the 3 points of it, the recent sessions' own excluded.
      const priorTests = pivotPrices.filter((p) => Math.abs(p - price) <= tp).length;
      best = { price, how, priorTests };
    }
  }
  return best;
}

/**
 * Space: the greatest recent reaction (ref: SRC-001 F-17 item 9, T-13). With
 * the daily swing against the side, the move off the last swing extreme must
 * exceed the greatest of the previous three counter-moves (the trend has
 * changed). With it, the last reaction must have stayed within the greatest
 * of the three before (the trend is intact).
 */
export function spaceFor(side: ReadingSide, daily: Bar[], dailyTrend: SwingDirection): boolean {
  const walk = walkSwingChart(daily, THREE_DAY_CHART);
  const piv = walk.pivots;
  if (piv.length < 4) return false;
  const legs: { from: number; to: number; up: boolean }[] = [];
  for (let i = 1; i < piv.length; i++) legs.push({ from: piv[i - 1].price, to: piv[i].price, up: piv[i].price > piv[i - 1].price });
  const size = (l: { from: number; to: number }) => Math.abs(l.to - l.from);
  const long = side === "bullish";
  const lastPivot = piv[piv.length - 1];
  const tail = daily.slice(lastPivot.index + 1);
  if ((long && dailyTrend === "bearish") || (!long && dailyTrend === "bullish")) {
    // Counter-trend: the move in the side's direction since the last extreme against it.
    const counter = legs.filter((l) => l.up === long).slice(-3);
    if (counter.length === 0) return false;
    const limit = Math.max(...counter.map(size));
    if (lastPivot.kind !== (long ? "bottom" : "top")) return false;
    const run = long ? Math.max(...tail.map((b) => b.h), lastPivot.price) - lastPivot.price : lastPivot.price - Math.min(...tail.map((b) => b.l), lastPivot.price);
    return run > limit;
  }
  // With the trend: the last completed reaction against the side within the limit of the three before.
  const reactions = legs.filter((l) => l.up !== long);
  if (reactions.length < 2) return false;
  const last = reactions[reactions.length - 1];
  const before = reactions.slice(-4, -1);
  return size(last) <= Math.max(...before.map(size));
}

/** The 1x1 from the last swing extreme against the side: one price point a session (ref: SRC-001 F-17 item 10). */
export function angleFor(side: ReadingSide, daily: Bar[]): boolean {
  const n = daily.length;
  if (n < 2) return false;
  const long = side === "bullish";
  const from = Math.max(0, n - 30);
  let ext = from;
  for (let i = from; i < n; i++) if (long ? daily[i].l <= daily[ext].l : daily[i].h >= daily[ext].h) ext = i;
  const origin = long ? daily[ext].l : daily[ext].h;
  const sessions = n - 1 - ext;
  const line = origin + (long ? 1 : -1) * pricePoint(origin) * sessions;
  return long ? daily[n - 1].c >= line : daily[n - 1].c <= line;
}

/**
 * Volume (ref: SRC-001 F-17 item 8; SRC-004 Ch. VI p. 39, "the real driving
 * power"): a climax at the level (one of the recent sessions at least twice
 * the 50-session median) or volume drying on the move into it.
 */
export function volumeFor(daily: Bar[]): boolean {
  const n = daily.length;
  if (n < 60) return false;
  const base = median(daily.slice(n - 55, n - LEVEL_TEST_SESSIONS).map((b) => b.v));
  if (!(base > 0)) return false;
  const climax = daily.slice(n - LEVEL_TEST_SESSIONS).some((b) => b.v >= CLIMAX_MULTIPLE * base);
  const drying = mean(daily.slice(n - 3).map((b) => b.v)) < 0.8 * mean(daily.slice(n - 13, n - 3).map((b) => b.v));
  return climax || drying;
}

/**
 * The definite indication for the side: the 3-day chart turned its way within
 * the test window (ref: SRC-005 Rule 10), or the reversal bar, a later
 * session traded beyond the extreme bar's high (low, for a sale), the stop a
 * price point past its extreme (ref: SRC-044).
 */
export function indicationFor(side: ReadingSide, daily: Bar[]): ReadingIndication | null {
  const n = daily.length;
  if (n < LEVEL_TEST_SESSIONS + 1) return null;
  const long = side === "bullish";
  const from = n - LEVEL_TEST_SESSIONS;
  let ext = from;
  for (let i = from; i < n; i++) if (long ? daily[i].l < daily[ext].l : daily[i].h > daily[ext].h) ext = i;
  for (let i = ext + 1; i < n; i++) {
    if (long ? daily[i].h > daily[ext].h : daily[i].l < daily[ext].l) {
      const extreme = long ? daily[ext].l : daily[ext].h;
      return {
        kind: "reversalBar",
        entry: long ? daily[ext].h : daily[ext].l,
        stop: extreme + (long ? -1 : 1) * pricePoint(extreme),
      };
    }
  }
  const walk = walkSwingChart(daily, THREE_DAY_CHART);
  const changed = walk.trendChanges.filter((i) => i >= from);
  if (walk.trend === side && changed.length > 0) {
    const pivots = walk.pivots;
    const crossed = [...pivots].reverse().find((p) => p.kind === (long ? "top" : "bottom") && p.index < changed[changed.length - 1]);
    const protective = [...pivots].reverse().find((p) => p.kind === (long ? "bottom" : "top"));
    if (crossed && protective) {
      return { kind: "swingCross", entry: crossed.price, stop: protective.price + (long ? -1 : 1) * pricePoint(protective.price) };
    }
  }
  return null;
}

/**
 * The fixed narrow-range veto: the sessions before the last within the
 * narrow band, and the entry not past the band on the trade's side (ref:
 * SRC-001 F-21, pp. 246-249). `entry` is the buying point's trigger price when
 * known, else the last close.
 */
export function insideNarrowRange(daily: Bar[], side: ReadingSide, entry: number): boolean {
  const n = daily.length;
  if (n < NARROW_RANGE_SESSIONS + 1) return false;
  const win = daily.slice(n - 1 - NARROW_RANGE_SESSIONS, n - 1);
  const hi = Math.max(...win.map((b) => b.h));
  const lo = Math.min(...win.map((b) => b.l));
  if (!(hi - lo <= NARROW_RANGE_POINTS * pricePoint((hi + lo) / 2))) return false;
  return side === "bullish" ? !(entry > hi) : !(entry < lo);
}

/** A narrow range that has crossed no top and broken no bottom (ref: SRC-001 F-21). */
export function inNarrowRange(daily: Bar[]): boolean {
  const n = daily.length;
  if (n < NARROW_RANGE_SESSIONS + 1) return false;
  const win = daily.slice(n - NARROW_RANGE_SESSIONS);
  const hi = Math.max(...win.map((b) => b.h));
  const lo = Math.min(...win.map((b) => b.l));
  return hi - lo <= NARROW_RANGE_POINTS * pricePoint((hi + lo) / 2);
}

function emptyParts(): Record<ReadingPart, boolean> {
  return Object.fromEntries(READING_PARTS.map((k) => [k, false])) as Record<ReadingPart, boolean>;
}

export const EXECUTE_POINTS = 7;
export const WATCH_POINTS = 4;

/**
 * The same reading for a side and a level already chosen elsewhere: the
 * production buying point's side and level (W3, the owner's pick 2026-12-10,
 * "Test it on today's buy points"). The level part holds by construction;
 * the time, trend, volume, space and angle parts, the vetoes, the
 * indication and the state are read exactly as `readWholeSetup` reads them.
 */
export function readChecksFor(input: WholeReadingInput, side: ReadingSide, levelPrice: number, entryPrice?: number): WholeReading {
  return readWholeSetup(input, { side, levelPrice, entryPrice });
}

export function readWholeSetup(input: WholeReadingInput, forced?: { side: ReadingSide; levelPrice: number; entryPrice?: number }): WholeReading {
  const { daily, monthly } = input;
  const longDaily = input.longDaily ?? daily;
  const trends = {
    monthly: monthly.length >= 3 ? walkSwingChart(monthly, WEEKLY_SWING_CHART).trend : null,
    weekly: daily.length >= 15 ? walkSwingChart(toWeeklyBars(daily), WEEKLY_SWING_CHART).trend : null,
    daily: daily.length >= 5 ? walkSwingChart(daily, THREE_DAY_CHART).trend : null,
  };
  const none = (vetoes: ReadingVeto[]): WholeReading => ({
    side: null, state: "none", trends, level: null, parts: emptyParts(), points: 0, vetoes, indication: null, againstAllThree: false,
  });
  if (daily.length < 60) return none(["noLevel"]);

  // The levels: the 3-day chart's old tops and bottoms in the window (the
  // recent sessions' own excluded, so a test is of an older level) and the
  // monthly chart's older ones.
  const walk = walkSwingChart(daily, THREE_DAY_CHART);
  const cutoff = daily.length - LEVEL_TEST_SESSIONS;
  const swingLevels = walk.pivots.filter((p) => p.index < cutoff).map((p) => p.price);
  const candidates = [...swingLevels, ...(input.older ?? []).map((l) => l.price)].map((price) => ({ price }));
  const buyLevel = levelFor("bullish", daily, candidates, swingLevels);
  const sellLevel = levelFor("bearish", daily, candidates, swingLevels);

  const votes = [trends.monthly, trends.weekly, trends.daily];
  const up = votes.filter((t) => t === "bullish").length;
  const down = votes.filter((t) => t === "bearish").length;

  let side: ReadingSide | null = null;
  let forcedLevel: ReadingLevel | null = null;
  if (forced) {
    side = forced.side;
    const tp = threePoints(forced.levelPrice);
    forcedLevel = { price: forced.levelPrice, how: "test", priorTests: swingLevels.filter((p) => Math.abs(p - forced.levelPrice) <= tp).length };
  } else if (buyLevel && !sellLevel) side = "bullish";
  else if (sellLevel && !buyLevel) side = "bearish";
  else if (buyLevel && sellLevel) {
    // Both stand at levels: the trend settles it, or the reading keeps out.
    if (up > down) side = "bullish";
    else if (down > up) side = "bearish";
    else return none(["doubt"]);
  } else return none(["noLevel"]);

  const level = forcedLevel ?? (side === "bullish" ? buyLevel! : sellLevel!);
  const vetoes: ReadingVeto[] = [];
  if (input.vetoRule === "fixed") {
    const entry = forced?.entryPrice ?? daily[daily.length - 1].c;
    if (insideNarrowRange(daily, side, entry)) vetoes.push("narrowRange");
    // A buy needs the bottom to hold: three earlier bottoms there and this is the 4th.
    const holdKind = side === "bullish" ? "bottom" : "top";
    const tp = threePoints(level.price);
    const sameKind = walk.pivots.filter((p) => p.index < cutoff && p.kind === holdKind && Math.abs(p.price - level.price) <= tp).length;
    if (sameKind >= 3) vetoes.push("fourthTest");
  } else {
    if (inNarrowRange(daily)) vetoes.push("narrowRange");
    // "The 4th time ... it nearly always goes through": three earlier tests and this one.
    if (level.priorTests >= 3) vetoes.push("fourthTest");
  }
  if (side === "bearish" && input.saleRule === "bearYearAllDown") {
    const year = computeDecadeCycle(new Date(dayOf(daily[daily.length - 1].t) + DAY_MS + 17 * 3_600_000)).currentBias;
    if (year !== "bearish" || !votes.every((t) => t === "bearish")) vetoes.push("saleNotBearYear");
  }

  const asOfMs = dayOf(daily[daily.length - 1].t) + DAY_MS;
  const parts = emptyParts();
  parts.timeCycle = inSeasonalWindow(asOfMs);
  parts.timePeriod = timePeriodDue(longDaily, asOfMs);
  parts.monthlyTrend = trends.monthly === side;
  parts.weeklyTrend = trends.weekly === side;
  parts.dailyTrend = trends.daily === side;
  parts.level = true;
  parts.volume = volumeFor(daily);
  parts.space = spaceFor(side, daily, trends.daily);
  parts.angle = angleFor(side, daily);
  const points = READING_PARTS.filter((k) => parts[k]).length;

  const opposite = side === "bullish" ? "bearish" : "bullish";
  const againstAllThree = votes.every((t) => t === opposite);
  const indication = indicationFor(side, daily);

  let state: ReadingState = "none";
  if (vetoes.length === 0) {
    const changeShown = !againstAllThree || parts.space;
    if (indication && changeShown && points >= EXECUTE_POINTS) state = "execute";
    else if (points >= WATCH_POINTS) state = "watch";
  }
  return { side, state, trends, level, parts, points, vetoes, indication, againstAllThree };
}

/** The parts as a 0/1 string in `READING_PARTS` order. */
export function readingMask(r: WholeReading): string {
  return READING_PARTS.map((k) => (r.parts[k] ? "1" : "0")).join("");
}
