/**
 * When a call or a put may be bought: seven chart rules, any one of which is
 * enough (approved option rule table, 2026-12-30, rules 5 to 11 and choice
 * C10; ref: SRC-001 Ch. 19A). Every rule reads closed daily bars only: the
 * caller passes completed sessions, so nothing here can see a later price.
 * The put is the exact mirror of the call: each rule is written once, on
 * prices whose sign is flipped for the put.
 *
 * The table's numbers: "several weeks" is 28 days, "several months" is 2
 * months, "several points" is 3, and points grow with the price
 * (`pointScale.ts`).
 *
 * READINGS THE TABLE DOES NOT STATE, labelled as engineering choices:
 *  - swings are the 3-day chart's, the platform's structure chart;
 *  - a signal counts for `SIGNAL_SESSIONS` closed sessions, the window
 *    `multipleTops.ts` already uses for a fresh crossing;
 *  - rule 5's group of tests ends where a close broke the level by 3 points;
 *  - rule 6's "narrow" is `isNarrowRange`, the platform's one definition;
 *  - rule 7's three tops span the same 4 weeks as its bottoms;
 *  - rule 8's range is the first swing's two ends, held on closes;
 *  - rule 9's old top stood 4 weeks before it was crossed, and "to the old top" is a low within 1 point of it, where the
 *    platform's own pullback entry sits.
 */

import { narrowRangeSessions } from "@/lib/gann/breakaway";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { THREE_DAY_CHART, swingPivots } from "@/lib/gann/swingChart";
import type { Bar } from "@/lib/types";

export type OptionType = "call" | "put";
export type OptionTimingRule =
  | "repeated_level"
  | "old_level_crossed"
  | "third_turn"
  | "months_at_level"
  | "pullback_to_level"
  | "reaction_in_trend"
  | "half_giveback";

export interface OptionTimingSignal {
  rule: OptionTimingRule;
  type: OptionType;
  /** The price level the rule is stated against. */
  level: number;
}

/** "Several weeks" (C10). */
export const SEVERAL_WEEKS_DAYS = 28;
/** "Several months" (C10), two calendar months. */
export const SEVERAL_MONTHS = 2;
/** Sessions a signal stays usable (engineering choice, as `multipleTops.ts`). */
export const SIGNAL_SESSIONS = 5;
/** Rule 10: the reaction that is waited for, in scaled points. */
export const REACTION_POINTS = 5;
/** Rule 11: the give-back band. */
export const GIVE_BACK = { min: 0.4, max: 0.5 } as const;
/** The daily record read (the platform's one-year daily chart). */
const RECORD_DAYS = 364;

const DAY_MS = 86_400_000;

/** A bar with the put's prices negated, so "up" is always the trade's way. */
interface SBar {
  t: number;
  h: number;
  l: number;
  c: number;
}
interface SPivot {
  index: number;
  price: number;
  kind: "top" | "bottom";
}
interface Chart {
  bars: SBar[];
  pivots: SPivot[];
  /** How many of `pivots` were already complete `SIGNAL_SESSIONS` sessions ago. */
  oldPivots: number;
  raw: Bar[];
  type: OptionType;
}

const three = (v: number) => threePoints(Math.abs(v));
const days = (a: SBar, b: SBar) => (b.t - a.t) / DAY_MS;

function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime();
}

function chartFor(raw: Bar[], type: OptionType): Chart {
  const sign = type === "call" ? 1 : -1;
  const pivots = swingPivots(raw, THREE_DAY_CHART);
  return {
    raw,
    type,
    bars: raw.map((b) => (sign === 1 ? { t: Date.parse(b.t), h: b.h, l: b.l, c: b.c } : { t: Date.parse(b.t), h: -b.l, l: -b.h, c: -b.c })),
    pivots: pivots.map((p) => ({ index: p.index, price: sign * p.price, kind: sign === 1 ? p.kind : p.kind === "top" ? "bottom" : "top" })),
    oldPivots: swingPivots(raw.slice(0, -SIGNAL_SESSIONS), THREE_DAY_CHART).length,
  };
}

/** Rule 5: the second or third test of a bottom, never the fourth. */
function repeatedLevel({ bars, pivots, oldPivots }: Chart): number | null {
  const at = pivots.length - 1;
  const last = pivots[at];
  if (!last || last.kind !== "bottom" || at < oldPivots) return null;
  const tests = [last];
  let end = last.index;
  for (let i = at - 1; i >= 0; i--) {
    const p = pivots[i];
    if (p.kind !== "bottom") continue;
    if (bars.slice(p.index, end).some((b) => b.c < last.price - three(last.price))) break;
    end = p.index;
    if (Math.abs(p.price - last.price) <= three(last.price)) tests.push(p);
  }
  if (tests.length < 2 || tests.length > 3) return null;
  if (days(bars[tests[tests.length - 1].index], bars[last.index]) < SEVERAL_WEEKS_DAYS) return null;
  const level = Math.min(...tests.map((t) => t.price));
  return bars[bars.length - 1].c >= level ? level : null;
}

/** Rule 6: 4 or more weeks in a narrow range, then a close 3 points above it. */
function oldLevelCrossed({ bars, raw }: Chart): number | null {
  const n = bars.length;
  for (let k = n - 1; k >= Math.max(1, n - SIGNAL_SESSIONS); k--) {
    for (let j = k; j >= 1; j--) {
      const run = narrowRangeSessions(raw.slice(0, j));
      if (!run || days(bars[j - run.length], bars[j - 1]) < SEVERAL_WEEKS_DAYS) continue;
      const range = bars.slice(j - run.length, j);
      const top = Math.max(...range.map((b) => b.h));
      const bottom = Math.min(...range.map((b) => b.l));
      // Bar j is where the market left the range; k is the first close past the line.
      if (!(bars[j].c > top)) continue;
      const line = top + three(top);
      const leg = bars.slice(j, k);
      if (bars[k].c > line && leg.every((b) => b.c <= line && b.c >= bottom) && bars[n - 1].c > top) return top;
    }
  }
  return null;
}

/** The first of the last `SIGNAL_SESSIONS` closes above `level`, coming from at or below it, still above now. */
function freshCloseAbove(bars: SBar[], level: number, from: number): boolean {
  const n = bars.length;
  if (!(bars[n - 1].c > level)) return false;
  const first = bars.findIndex((b, i) => i > from && b.c > level);
  return first >= n - SIGNAL_SESSIONS && first > 0;
}

/**
 * Rule 7. A call: a second or third higher bottom, 4 or more weeks apart, then
 * a close above the last top (the put mirrors it). A put alone also has the
 * rule's other half: a third top lower than the two before it that turns down.
 * The call never buys on the turn by itself; its row asks for the close.
 */
function thirdTurn({ bars, pivots, oldPivots, type }: Chart): number | null {
  const bottoms = pivots.map((p, i) => ({ ...p, i })).filter((p) => p.kind === "bottom");
  const [a, b, c] = bottoms.slice(-3);
  if (
    type === "put" && c && c.i === pivots.length - 1 && c.i >= oldPivots &&
    c.price > a.price && c.price > b.price &&
    days(bars[a.index], bars[c.index]) >= SEVERAL_WEEKS_DAYS &&
    bars[bars.length - 1].c > c.price
  ) return c.price;

  // The lowest bottom of the record, then the lowest one 4 or more weeks later, twice at most.
  const lowest = (after: number | null) =>
    bottoms
      .filter((p) => after === null || days(bars[after], bars[p.index]) >= SEVERAL_WEEKS_DAYS)
      .reduce<(typeof bottoms)[number] | null>((m, p) => (m === null || p.price <= m.price ? p : m), null);
  let prev = lowest(null);
  for (let nth = 2; prev && nth <= 3; nth++) {
    const next = lowest(prev.index);
    if (!next || !(next.price > prev.price)) return null;
    const top = pivots.slice(0, next.i).reverse().find((p) => p.kind === "top");
    if (top && freshCloseAbove(bars, top.price, next.index)) return top.price;
    prev = next;
  }
  return null;
}

/** Rule 8: two or more months inside one range, then a close outside it. */
function monthsAtLevel({ bars, pivots }: Chart): number | null {
  const n = bars.length;
  for (let i = 0; i + 1 < pivots.length; i++) {
    const [p, q] = [pivots[i], pivots[i + 1]];
    const top = Math.max(p.price, q.price);
    const bottom = Math.min(p.price, q.price);
    const out = bars.findIndex((b, k) => k > p.index && (b.c > top || b.c < bottom));
    if (out < 0 || out < n - SIGNAL_SESSIONS || out <= q.index) continue;
    if (bars[out].t < addMonths(bars[p.index].t, SEVERAL_MONTHS)) continue;
    if (bars[out].c > top && bars[n - 1].c > top) return top;
  }
  return null;
}

/** Rule 9: 3 points past an old top, then a pullback to it that holds. */
function pullbackToLevel({ bars, pivots }: Chart): number | null {
  const n = bars.length;
  for (let i = pivots.length - 1; i >= 0; i--) {
    const p = pivots[i];
    if (p.kind !== "top") continue;
    const cross = bars.findIndex((b, k) => k > p.index && b.c > p.price + three(p.price));
    // An old top is one that stood 4 or more weeks before it was crossed.
    if (cross < 0 || days(bars[p.index], bars[cross]) < SEVERAL_WEEKS_DAYS) continue;
    const after = bars.slice(cross + 1);
    const back = after.findIndex((b) => b.l <= p.price + pricePoint(Math.abs(p.price)));
    if (back < 0 || cross + 1 + back < n - SIGNAL_SESSIONS) continue;
    if (after.slice(back).every((b) => b.c >= p.price)) return p.price;
  }
  return null;
}

/** The advance the market is reacting from: its bottom, and its highest price so far. */
function lastAdvance({ bars, pivots }: Chart): { from: number; top: number } | null {
  const at = pivots.map((p) => p.kind).lastIndexOf("bottom");
  if (at < 0) return null;
  const top = Math.max(...bars.slice(pivots[at].index).map((b) => b.h));
  return { from: pivots[at].price, top };
}

/** Rule 10: with the main trend, once price is 5 points off its last top. */
function reactionInTrend(chart: Chart): number | null {
  const move = lastAdvance(chart);
  if (!move) return null;
  const close = chart.bars[chart.bars.length - 1].c;
  return close <= move.top - REACTION_POINTS * pricePoint(Math.abs(move.top)) && close >= move.from ? move.top : null;
}

/** Rule 11: with the main trend, 40 to 50% of the last advance given back. */
function halfGiveback(chart: Chart): number | null {
  const move = lastAdvance(chart);
  if (!move || !(move.top > move.from)) return null;
  const back = (move.top - chart.bars[chart.bars.length - 1].c) / (move.top - move.from);
  return back >= GIVE_BACK.min - 1e-9 && back <= GIVE_BACK.max + 1e-9 ? move.top : null;
}

/**
 * Every rule that lets `type` be bought on these closed daily bars. Empty when
 * none does. `mainTrend` is the stock's main trend on closed months
 * (`readMonthlyMainTrend`); rules 10 and 11 need it, an unread trend passes neither.
 */
export function readOptionTiming(closedDaily: readonly Bar[], type: OptionType, mainTrend: "bullish" | "bearish" | null): OptionTimingSignal[] {
  const last = closedDaily[closedDaily.length - 1];
  if (!last || closedDaily.length <= SIGNAL_SESSIONS) return [];
  const from = Date.parse(last.t) - RECORD_DAYS * DAY_MS;
  const record = closedDaily.filter((b) => Date.parse(b.t) >= from);
  if (record.length <= SIGNAL_SESSIONS || record.some((b) => ![b.h, b.l, b.c].every((v) => Number.isFinite(v) && v > 0))) return [];
  const chart = chartFor(record, type);
  const withTrend = mainTrend === (type === "call" ? "bullish" : "bearish");
  const read: [OptionTimingRule, number | null][] = [
    ["repeated_level", repeatedLevel(chart)],
    ["old_level_crossed", oldLevelCrossed(chart)],
    ["third_turn", thirdTurn(chart)],
    ["months_at_level", monthsAtLevel(chart)],
    ["pullback_to_level", pullbackToLevel(chart)],
    ["reaction_in_trend", withTrend ? reactionInTrend(chart) : null],
    ["half_giveback", withTrend ? halfGiveback(chart) : null],
  ];
  return read.flatMap(([rule, level]) => (level === null ? [] : [{ rule, type, level: Math.abs(level) }]));
}
