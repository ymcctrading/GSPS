/**
 * The nine-point score that runs beside today's (owner, 2026-12-29: "what you
 * put is what we'll go with for now"). One function per row of the approved
 * rule table, in its order. It is recorded for the forward test only
 * (`lib/scoring/nine/record.ts`): no member sees it, and nothing it says
 * reaches the live score, a plan, an alert or an order.
 *
 * Written for buys; sells stay study only. Every reading is on sessions
 * completed before the one the setup trades. A point that can't be read scores
 * 0. `u` is one price-scaled point at the last close (`pricePoint`).
 *
 * Basis: ref: SRC-001 ch. 7's list before any trade and ref: SRC-005 ch. II
 * (points 1, 2, 4), ref: SRC-001 ch. 8 (5), ref: SRC-004 ch. VI (6),
 * ref: SRC-001 ch. 7 and 13 (3, 7, 8, 9), ref: SRC-002 ch. XVII (9). Point 2
 * reads only the counts the source gives, so no new cycle is claimed. The
 * figures the source doesn't give are the table's, named below. Correspondence
 * (point 3, one rule on month and week), Rhythm (7), Cause and Effect (a pass
 * or a miss is logged against what follows). Not measured yet.
 */

import type { Bar } from "@/lib/types";
import { pricePoint } from "@/lib/gann/pointScale";
import { isTradingDay } from "@/lib/market/calendar";
import { completedWeeks, lastOneBarTurn, monthsOf, threeDayChart, type ThreeDayChart } from "@/lib/scoring/nine/chart";

export const NINE_POINT_KEYS = [
  "market",
  "timeCount",
  "monthAndWeek",
  "dailyTrend",
  "earlyTest",
  "lighterVolume",
  "pullbackInLimit",
  "angle",
  "strongClose",
] as const;
export type NinePointKey = (typeof NINE_POINT_KEYS)[number];
/** null: couldn't be read, which scores 0. */
export type NinePoints = Record<NinePointKey, boolean | null>;

/** Table row 2: calendar days either side of a count. */
export const COUNT_TOLERANCE_DAYS = 3;
const YEAR_COUNTS = [1, 2, 3, 4, 5];
const MONTH_COUNTS = [15, 22, 34, 42, 48, 49];
const YEARS_OF_EXTREMES = 5;
/** Table row 5: sessions away from the level before a touch is a new test. */
export const SESSIONS_BETWEEN_TESTS = 10;
/** Table row 5: the 4th test fails. */
export const LAST_SAFE_TEST = 3;
/** Table row 7. */
export const CAMPAIGN_WEEKS = 52;
/** Table row 8: months a monthly bottom must have stood. */
export const ORIGIN_MONTHS = 3;
/** Table row 9. */
export const TOP_FRACTION = 0.25;

const DAY_MS = 86_400_000;
const dayMs = (date: string) => Date.parse(`${date.slice(0, 10)}T00:00:00Z`);

/** Point 2's reach. `narrowed` steps are the frozen draft's, taken on pass rates only. */
export type CountScope = "full" | "yearsOnly" | "yearsOnlyLatestExtremes";

/** Table row 1. */
export function marketPoint(marketSessions: readonly Bar[] | null | undefined): boolean | null {
  const trend = marketSessions ? threeDayChart(marketSessions).trend : null;
  return trend === null ? null : trend === "up";
}

/** The date N calendar months after `from`; a day the month lacks becomes its last. */
function addMonths(from: string, n: number): number {
  const [y, m, d] = from.slice(0, 10).split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return Date.UTC(y, m - 1 + n, Math.min(d, last));
}

/** Table row 2: the session is within 3 calendar days of a count from an extreme. */
export function timeCountPoint(sessions: readonly Bar[], sessionDay: string, scope: CountScope = "full"): boolean | null {
  if (sessions.length === 0) return null;
  const year = Number(sessionDay.slice(0, 4));
  const extremes = new Set<string>();
  const add = (bars: readonly Bar[]) => {
    if (bars.length === 0) return;
    let hi = bars[0];
    let lo = bars[0];
    for (const b of bars) {
      if (b.h > hi.h) hi = b;
      if (b.l < lo.l) lo = b;
    }
    extremes.add(hi.t.slice(0, 10));
    extremes.add(lo.t.slice(0, 10));
  };
  add(sessions);
  const years = scope === "yearsOnlyLatestExtremes" ? 1 : YEARS_OF_EXTREMES;
  for (let y = year - years; y < year; y++) add(sessions.filter((b) => Number(b.t.slice(0, 4)) === y));
  const months = [...YEAR_COUNTS.map((n) => n * 12), ...(scope === "full" ? MONTH_COUNTS : [])];
  const today = dayMs(sessionDay);
  for (const e of extremes) {
    for (const n of months) if (Math.abs(today - addMonths(e, n)) <= COUNT_TOLERANCE_DAYS * DAY_MS) return true;
  }
  return false;
}

/** Table row 3: the last completed-month turn and the last completed-week turn were both up. */
export function monthAndWeekPoint(sessions: readonly Bar[], sessionDay: string): boolean | null {
  const month = lastOneBarTurn(monthsOf(sessions).filter((m) => m.month < sessionDay.slice(0, 7)));
  const week = lastOneBarTurn(completedWeeks(sessions, sessionDay));
  return month === null || week === null ? null : month === "up" && week === "up";
}

/** The plan's own level, as the entry reads it. */
export interface PlanLevel {
  price: number;
  /**
   * The day the level began to stand as support: the close that crossed an old
   * top, or the day an old bottom was made. Null while an old top is still to
   * be crossed, so the coming touch is its first.
   */
  since: string | null;
  /** An old top crossed: its own crossing is not a test of it. An old bottom's making is its first. */
  crossed: boolean;
}

/** Which test of the level the coming touch is: 1 for the first. */
export function comingTest(sessions: readonly Bar[], level: PlanLevel, u: number): number {
  if (level.since === null) return 1;
  const since = level.since.slice(0, 10);
  let tests = 0;
  let away = SESSIONS_BETWEEN_TESTS;
  for (const b of sessions) {
    const day = b.t.slice(0, 10);
    if (level.crossed ? day <= since : day < since) continue;
    if (b.l <= level.price + u) {
      if (away >= SESSIONS_BETWEEN_TESTS) tests++;
      away = 0;
    } else away++;
  }
  return tests === 0 || away >= SESSIONS_BETWEEN_TESTS ? tests + 1 : tests;
}

/** The last 3-day top, the 3-day bottom before it. */
function lastTop(chart: ThreeDayChart) {
  for (let i = chart.pivots.length - 1; i >= 0; i--) {
    if (chart.pivots[i].kind === "top") return { top: chart.pivots[i], before: chart.pivots[i - 1] ?? null };
  }
  return null;
}

const meanVolume = (bars: readonly Bar[]) => (bars.length ? bars.reduce((s, b) => s + b.v, 0) / bars.length : null);

/** Table row 6: volume since the last 3-day top against the advance before it. */
export function lighterVolumePoint(sessions: readonly Bar[], chart: ThreeDayChart): boolean | null {
  const last = lastTop(chart);
  if (!last?.before) return null;
  const reaction = meanVolume(sessions.slice(last.top.index + 1));
  const advance = meanVolume(sessions.slice(last.before.index, last.top.index + 1));
  return reaction === null || advance === null || !(advance > 0) ? null : reaction < advance;
}

/** Table row 7: the pullback is no larger, within 1 point, and no longer than the largest since the 52-week low. */
export function pullbackPoint(sessions: readonly Bar[], sessionDay: string, chart: ThreeDayChart, u: number): boolean | null {
  const weeks = completedWeeks(sessions, sessionDay).slice(-CAMPAIGN_WEEKS);
  if (weeks.length < CAMPAIGN_WEEKS) return null;
  const from = weeks[0].t.slice(0, 10);
  let start = -1;
  for (let i = 0; i < sessions.length; i++) {
    if (sessions[i].t.slice(0, 10) >= from && (start < 0 || sessions[i].l < sessions[start].l)) start = i;
  }
  const last = lastTop(chart);
  if (start < 0 || !last || last.top.index <= start) return false;
  const size = (top: number, topPrice: number, low: number) => ({
    points: topPrice - sessions[low].l,
    days: Math.round((dayMs(sessions[low].t) - dayMs(sessions[top].t)) / DAY_MS),
  });
  let low = last.top.index + 1;
  if (low >= sessions.length) return false;
  for (let i = low; i < sessions.length; i++) if (sessions[i].l < sessions[low].l) low = i;
  const now = size(last.top.index, last.top.price, low);
  let largest: { points: number; days: number } | null = null;
  for (let i = 0; i + 1 < chart.pivots.length; i++) {
    const p = chart.pivots[i];
    if (p.kind !== "top" || p.index <= start || p.index >= last.top.index) continue;
    const r = size(p.index, p.price, chart.pivots[i + 1].index);
    if (!largest || r.points > largest.points) largest = r;
  }
  // No earlier pullback scores 0.
  return largest !== null && now.points <= largest.points + u && now.days <= largest.days;
}

/** Share of the month's trading days completed through `day` (YYYY-MM-DD). */
function monthShare(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  let done = 0;
  let all = 0;
  for (let i = 1; i <= new Date(Date.UTC(y, m, 0)).getUTCDate(); i++) {
    if (!isTradingDay(new Date(Date.UTC(y, m - 1, i, 17)))) continue;
    all++;
    if (i <= d) done++;
  }
  return all > 0 ? done / all : 1;
}

/** Table row 8: the close is no more than 1 point under a line rising 1 point a month from the last standing monthly bottom. */
export function anglePoint(sessions: readonly Bar[], sessionDay: string, u: number): boolean | null {
  const months = monthsOf(sessions);
  const last = sessions[sessions.length - 1];
  if (!last || months.length < 3) return null;
  const lastDay = last.t.slice(0, 10);
  const complete = months.filter((m) => m.month < sessionDay.slice(0, 7)).length;
  for (let i = complete - 1 - ORIGIN_MONTHS; i > 0; i--) {
    const o = months[i];
    if (!(o.l < months[i - 1].l && o.l < months[i + 1].l)) continue;
    if (months.slice(i + 1).some((m) => m.l < o.l - 3 * u)) continue;
    const elapsed = months.length - 1 - i - 1 + monthShare(lastDay);
    return last.c >= o.l + elapsed * pricePoint(o.l) - u;
  }
  return null;
}

/** The scan's stocks by close divided by last calendar year's high (table row 9). */
export type StrengthPeers = ReadonlyMap<string, number>;

export function inTopQuarter(own: number | null, peers: StrengthPeers, symbol: string): boolean | null {
  if (own === null || !Number.isFinite(own) || peers.size === 0) return null;
  let above = 0;
  let n = 1;
  for (const [s, v] of peers) {
    if (s === symbol) continue;
    n++;
    if (v > own) above++;
  }
  return above < TOP_FRACTION * n;
}

export function strongClosePoint(sessions: readonly Bar[], sessionDay: string, symbol: string, peers: StrengthPeers | null): boolean | null {
  const last = sessions[sessions.length - 1];
  if (!last || !peers) return null;
  const priorYear = String(Number(sessionDay.slice(0, 4)) - 1);
  const high = Math.max(...sessions.filter((b) => b.t.slice(0, 4) === priorYear).map((b) => b.h));
  const top = inTopQuarter(Number.isFinite(high) && high > 0 ? last.c / high : null, peers, symbol);
  return top === null ? null : top && last.c > (last.h + last.l) / 2;
}

export interface NineInputs {
  symbol: string;
  /** The New York session the setup trades (YYYY-MM-DD). */
  sessionDay: string;
  /** The stock's daily bars; any on or after `sessionDay` are ignored. */
  daily: readonly Bar[];
  /** The Dow fund's daily bars. */
  market: readonly Bar[] | null;
  level: PlanLevel | null;
  peers: StrengthPeers | null;
  /** Whether daily volume is the whole market's; without it point 6 can't be read. */
  wholeMarketVolume: boolean;
  countScope?: CountScope;
}

export function readNinePoints(input: NineInputs): NinePoints {
  const { symbol, sessionDay } = input;
  const before = (bars: readonly Bar[]) => bars.filter((b) => b.t.slice(0, 10) < sessionDay);
  const sessions = before(input.daily);
  const close = sessions[sessions.length - 1]?.c ?? 0;
  const u = close > 0 ? pricePoint(close) : 0;
  const market = input.market ? marketPoint(before(input.market)) : null;
  if (!(u > 0)) {
    return { market, timeCount: null, monthAndWeek: null, dailyTrend: null, earlyTest: null, lighterVolume: null, pullbackInLimit: null, angle: null, strongClose: null };
  }
  const chart = threeDayChart(sessions);
  return {
    market,
    timeCount: timeCountPoint(sessions, sessionDay, input.countScope ?? COUNT_SCOPE),
    monthAndWeek: monthAndWeekPoint(sessions, sessionDay),
    dailyTrend: chart.trend === null ? null : chart.trend === "up",
    earlyTest: input.level && input.level.price > 0 ? comingTest(sessions, input.level, u) <= LAST_SAFE_TEST : null,
    lighterVolume: input.wholeMarketVolume ? lighterVolumePoint(sessions, chart) : null,
    pullbackInLimit: pullbackPoint(sessions, sessionDay, chart, u),
    angle: anglePoint(sessions, sessionDay, u),
    strongClose: strongClosePoint(sessions, sessionDay, symbol, input.peers),
  };
}

/**
 * The scope point 2 runs at. The full list passed on 32.2% of stock-days in the
 * frozen draft's fit half (81 stocks, every 5th session, Jan 2021 to Jun 2022),
 * over the table's 30%, so it narrows to the year counts, which passed 17.2%.
 * Pass rates only, read 2026-12-29; no trade result was opened.
 */
export const COUNT_SCOPE: CountScope = "yearsOnly";

export function ninePointScore(points: NinePoints): number {
  return NINE_POINT_KEYS.filter((k) => points[k] === true).length;
}
