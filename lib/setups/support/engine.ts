/**
 * Support-first setups: the owner-approved rules (his table of 2026-12-30,
 * rows 1 to 7, 9 and 11, kept in project files), as pure functions over closed
 * bars. Is price at a long-standing support, has that support proved itself,
 * and what exact prices make it a trade. Until all three are answered the
 * reading is one of the waiting answers.
 *
 * SWITCHED OFF: nothing in the app imports this folder, and
 * `__tests__/off.test.ts` fails if anything does. It goes no further until the
 * owner has approved a test plan, the test has passed and he says yes. It
 * scores nothing and feeds no score, gate, alert or order.
 *
 * One function for the scan and a replay. Every reading uses only sessions
 * completed before `asOf`, months completed before `asOf`'s month, and the
 * 15-minute bars of `asOf` the caller says are closed.
 *
 * Where the table is silent, the code takes the plainest reading and marks it
 * "SILENT", so each one can be put to the owner.
 *
 * Basis: 1. Method: ref: SRC-004 (buy as price comes back above an old low;
 * stop the allowance beyond) and SRC-002 (wait until the level has held).
 * 2. Cycles: no periodicity claim; the 14 days is a waiting time.
 * 3. Hermetic: Polarity (a short is the mirror) and Cause and Effect (no trade
 * before the turn is proved). Law of Creation: the level and the held turn are
 * the pair; what they create together is NOT MEASURED.
 */

import type { Bar } from "@/lib/types";
import { findPivots } from "@/lib/analysis/pivots";
import { OLDER_LEVELS_YEARS } from "@/lib/gann/entryTrigger";
import { combineNearbyLevels } from "@/lib/gann/nearbyLevels";
import { pricePoint, threePoints } from "@/lib/gann/pointScale";
import { swingPivots, THREE_DAY_CHART } from "@/lib/gann/swingChart";
import { etDateKey } from "@/lib/market/session";
import { entryChart, MIN_DAILY_BARS_FOR_SCAN, type EntryDirection } from "@/lib/scan/entrySelection";

/** Row 1: a month is an extreme when it is the lowest or highest of seven, three each side. */
export const MONTHS_EACH_SIDE = 3;
/** Row 2: "near" is within five points. Owner-approved. */
export const NEAR_POINTS = 5;
/** Row 3: calendar days the lowest low must have stood. Owner-approved. */
export const HOLD_DAYS = 14;
/** Row 9: sessions behind the two breakout lines. */
export const BREAKOUT_SESSIONS = [20, 55] as const;

export type SupportAnswer =
  | "between_levels"
  | "waiting_to_hold"
  | "waiting_for_turn"
  | "waiting_for_pullback"
  | "ready"
  | "support_broken";

/** Why a support that would otherwise give a trade gives none. */
export type NoTradeReason =
  /** Row 5: the test already traded beyond the stop. */
  | "traded_past_stop"
  /** Row 4: this test has already had its one trade. */
  | "test_already_traded"
  /** Row 6: no old level above pays more than the risk, or none after it. */
  | "no_target";

export type LevelDistance = "at" | "near" | "between";

export interface SupportTest {
  /** The lowest low at the support (the highest high for a short). */
  extreme: number;
  /** The session it printed in, "YYYY-MM-DD". */
  date: string;
  daysStood: number;
  held: boolean;
  /** The session whose close took the level back, or null. */
  turnedOn: string | null;
}

export interface SupportLines {
  support: number;
  allowance: number;
  turn: number;
  entry: number;
  stop: number;
  /** The edge of "near": beyond it price is between levels. */
  near: number;
}

export interface SupportTargets {
  tp1: number | null;
  mtp: number | null;
}

export interface SupportReading {
  asOf: string;
  direction: EntryDirection;
  answer: SupportAnswer;
  noTrade: NoTradeReason | null;
  /** The last closed price the reading was made at. */
  price: number;
  /** Null when no long-standing level lies on the right side of price. */
  lines: SupportLines | null;
  /** Price less the support (the support less price for a short); negative is beyond it. */
  distance: number | null;
  distanceLabel: LevelDistance;
  test: SupportTest | null;
  targets: SupportTargets;
  /** The next long-standing support below this one (resistance above, for a short). */
  nextSupport: number | null;
  /** The close of the 15-minute bar that made it ready; its opening time as given. */
  triggeredBy: string | null;
}

export interface SupportInput {
  /** Daily bars; only sessions before `asOf`, in its last 52 weeks, are read. */
  daily: Bar[];
  /** Monthly bars; only months completed before `asOf`'s are read. */
  monthly: Bar[];
  /** The session being decided, "YYYY-MM-DD" (New York). */
  asOf: string;
  direction: EntryDirection;
  /** 15-minute bars of `asOf`'s regular session that have closed, oldest first. */
  sessionBars?: Bar[];
}

const DAY_MS = 86_400_000;
const dayOf = (bar: Bar) => bar.t.slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const monthNumber = (bar: Bar) => Number(bar.t.slice(0, 4)) * 12 + Number(bar.t.slice(5, 7));

/** The low for a long, the high for a short: the side a support is tested from. */
const near = (bar: Bar, sign: 1 | -1) => (sign === 1 ? bar.l : bar.h);

/**
 * Row 1: the long-standing levels on `asOf`, ascending. A month is an extreme
 * only among seven months in a row, so a hole in the data makes no level.
 */
export function longStandingLevels(daily: Bar[], monthly: Bar[], asOf: string): number[] {
  const first = `${Number(asOf.slice(0, 4)) - OLDER_LEVELS_YEARS}-01`;
  const done = monthly.filter((b) => b.t.slice(0, 7) >= first && b.t.slice(0, 7) < asOf.slice(0, 7));
  const extremes = findPivots(done, MONTHS_EACH_SIDE).filter(
    (p) => monthNumber(done[p.index + MONTHS_EACH_SIDE]) - monthNumber(done[p.index - MONTHS_EACH_SIDE]) === 2 * MONTHS_EACH_SIDE,
  );
  const older = entryChart(daily, done, asOf).older;
  return combineNearbyLevels([...new Set([...extremes.map((p) => p.price), ...older.map((l) => l.price)])]);
}

export function supportLines(level: number, direction: EntryDirection): SupportLines {
  const sign = direction === "bullish" ? 1 : -1;
  const allowance = threePoints(level);
  const point = pricePoint(level);
  return {
    support: level,
    allowance,
    turn: level + sign * allowance,
    entry: level + sign * point,
    stop: level - sign * allowance,
    near: level + sign * NEAR_POINTS * point,
  };
}

/**
 * Whether the level is a support on these closes, and the first bar its
 * current life as one can be tested from. A close more than the allowance
 * below breaks it.
 *
 * SILENT: how a broken level comes back. Read as the table's own turn price: a
 * close at least the allowance above it, tested from the next session.
 */
function supportSince(bars: Bar[], lines: SupportLines, sign: 1 | -1): number | null {
  let since: number | null = null;
  let broken = false;
  for (let i = 0; i < bars.length; i++) {
    const c = bars[i].c;
    if (sign * (c - lines.stop) < 0) {
      broken = true;
      since = null;
    } else if (since === null && sign * (c - lines.turn) >= 0) {
      since = broken ? i + 1 : 0;
    }
  }
  return since;
}

interface HeldLevel {
  lines: SupportLines;
  since: number;
}

/** The supports standing on these closes, nearest to price first. */
function standingSupports(bars: Bar[], levels: number[], direction: EntryDirection): HeldLevel[] {
  const sign = direction === "bullish" ? 1 : -1;
  const out: HeldLevel[] = [];
  for (const level of levels) {
    const lines = supportLines(level, direction);
    const since = supportSince(bars, lines, sign);
    if (since !== null) out.push({ lines, since });
  }
  return sign === 1 ? out.reverse() : out;
}

/**
 * Row 3: the test of this support as it stood on `asOf`. The lowest low within
 * the allowance of the level, since it last became a support; an equal low
 * does not restart the count.
 */
function readTest(bars: Bar[], { lines, since }: HeldLevel, asOf: string, sign: 1 | -1): SupportTest | null {
  let at = -1;
  for (let i = since; i < bars.length; i++) {
    const x = near(bars[i], sign);
    if (sign * (x - lines.turn) > 0) continue;
    if (at === -1 || sign * (x - near(bars[at], sign)) < 0) at = i;
  }
  if (at === -1) return null;
  let turnedOn: string | null = null;
  for (let i = at; i < bars.length && turnedOn === null; i++) {
    if (sign * (bars[i].c - lines.turn) >= 0) turnedOn = dayOf(bars[i]);
  }
  const date = dayOf(bars[at]);
  const daysStood = daysBetween(date, asOf);
  return { extreme: near(bars[at], sign), date, daysStood, held: daysStood >= HOLD_DAYS, turnedOn };
}

/**
 * Row 6: the next old high or low above the entry that pays more than the
 * risk, and the one after it, from row 1's levels and the daily swings.
 */
export function supportTargets(bars: Bar[], levels: number[], lines: SupportLines, direction: EntryDirection): SupportTargets {
  const sign = direction === "bullish" ? 1 : -1;
  const pool = combineNearbyLevels([...new Set([...levels, ...swingPivots(bars, THREE_DAY_CHART).map((p) => p.price)])]);
  if (sign === -1) pool.reverse();
  const risk = Math.abs(lines.entry - lines.stop);
  const at = pool.findIndex((p) => sign * (p - lines.entry) > risk);
  return { tp1: at === -1 ? null : pool[at], mtp: at === -1 ? null : (pool[at + 1] ?? null) };
}

/** SILENT: a plan with a TP1 and no level after it is not complete, so it waits too. */
const complete = (t: SupportTargets) => t.tp1 !== null && t.mtp !== null;

/**
 * Row 4, "one trade per test": whether an earlier session already pulled back
 * to the entry after the test was proved, with targets priced as they stood
 * that day. SILENT: a daily low at the entry stands for the 15-minute bar that
 * would have placed it.
 */
function alreadyTraded(bars: Bar[], input: SupportInput, lines: SupportLines, test: SupportTest, sign: 1 | -1): boolean {
  if (!test.held || test.turnedOn === null) return false;
  for (let i = 0; i < bars.length; i++) {
    const day = dayOf(bars[i]);
    if (day <= test.turnedOn || daysBetween(test.date, day) < HOLD_DAYS) continue;
    if (sign * (near(bars[i], sign) - lines.entry) > 0) continue;
    const then = entryChart(input.daily, input.monthly, day).bars;
    if (complete(supportTargets(then, longStandingLevels(input.daily, input.monthly, day), lines, input.direction))) return true;
  }
  return false;
}

/** The whole reading for one side of one symbol, or null when there is too little history to read. */
export function readSupport(input: SupportInput): SupportReading | null {
  const { daily, monthly, asOf, direction } = input;
  const sign = direction === "bullish" ? 1 : -1;
  const { bars } = entryChart(daily, monthly, asOf);
  if (bars.length < MIN_DAILY_BARS_FOR_SCAN) return null;
  const session = (input.sessionBars ?? []).filter((b) => etDateKey(new Date(b.t)) === asOf);
  const price = (session[session.length - 1] ?? bars[bars.length - 1]).c;
  const levels = longStandingLevels(daily, monthly, asOf);
  const standing = standingSupports(bars, levels, direction);

  const reading = (over: Partial<SupportReading>): SupportReading => ({
    asOf, direction, answer: "between_levels", noTrade: null, price, lines: null, distance: null, distanceLabel: "between",
    test: null, targets: { tp1: null, mtp: null }, nextSupport: null, triggeredBy: null, ...over,
  });
  const placed = (lines: SupportLines) => {
    const distance = sign * (price - lines.support);
    const gap = Math.abs(distance);
    const distanceLabel: LevelDistance =
      gap <= lines.allowance ? "at" : gap <= Math.abs(lines.near - lines.support) ? "near" : "between";
    return { lines, distance, distanceLabel };
  };

  // Row 7's sixth answer: the last completed close broke the support in play.
  const before = standingSupports(bars.slice(0, -1), levels, direction)[0];
  if (before && sign * (bars[bars.length - 1].c - before.lines.stop) < 0) {
    return reading({ ...placed(before.lines), answer: "support_broken", nextSupport: standing[0]?.lines.support ?? null });
  }

  const held = standing[0];
  if (!held) return reading({});
  const { lines } = held;
  const base = {
    ...placed(lines),
    nextSupport: standing[1]?.lines.support ?? null,
    targets: supportTargets(bars, levels, lines, direction),
  };

  let test = readTest(bars, held, asOf, sign);
  let pastStop = test !== null && sign * (test.extreme - lines.stop) < 0;
  let traded = test !== null && !pastStop && alreadyTraded(bars, input, lines, test, sign);
  let triggeredBy: string | null = null;
  for (const bar of session) {
    const x = near(bar, sign);
    if (sign * (x - lines.turn) > 0) continue;
    if (test === null || sign * (x - test.extreme) < 0) {
      // A lower low restarts the count, and ends whatever the last test gave.
      test = { extreme: x, date: asOf, daysStood: 0, held: false, turnedOn: null };
      pastStop = sign * (x - lines.stop) < 0;
      traded = false;
      triggeredBy = null;
    } else if (test.held && test.turnedOn !== null && !pastStop && !traded && triggeredBy === null && complete(base.targets) && sign * (x - lines.entry) <= 0) {
      triggeredBy = bar.t;
    }
  }

  const answerOf = (): Pick<SupportReading, "answer" | "noTrade"> => {
    if (base.distanceLabel === "between") return { answer: "between_levels", noTrade: null };
    // A test that can give no trade any more is waiting for a new one to hold.
    if (pastStop) return { answer: "waiting_to_hold", noTrade: "traded_past_stop" };
    if (traded) return { answer: "waiting_to_hold", noTrade: "test_already_traded" };
    if (test === null || !test.held) return { answer: "waiting_to_hold", noTrade: null };
    if (test.turnedOn === null) return { answer: "waiting_for_turn", noTrade: null };
    if (!complete(base.targets)) return { answer: "waiting_for_pullback", noTrade: "no_target" };
    return { answer: triggeredBy === null ? "waiting_for_pullback" : "ready", noTrade: null };
  };
  return reading({ ...base, test, triggeredBy, ...answerOf() });
}

export interface BreakoutLine {
  sessions: (typeof BREAKOUT_SESSIONS)[number];
  /** The highest high (lowest low for a short) price has to trade beyond. */
  line: number;
  started: boolean;
}

/**
 * Row 9: the second opinion. Has price traded above the highest high of the
 * last 20 sessions, and of the last 55? Read on `asOf`'s own bars when it has
 * any, otherwise on the last completed session against those before it. It is
 * returned on its own, so it cannot reach the answer, the prices or a score.
 */
export function secondOpinion({ daily, monthly, asOf, direction, sessionBars }: SupportInput): BreakoutLine[] {
  const sign = direction === "bullish" ? 1 : -1;
  const far = (b: Bar) => (sign === 1 ? b.h : b.l);
  const { bars } = entryChart(daily, monthly, asOf);
  const session = (sessionBars ?? []).filter((b) => etDateKey(new Date(b.t)) === asOf);
  const furthest = (of: Bar[]) => of.map(far).reduce((a, b) => (sign * (b - a) > 0 ? b : a));
  const lines: BreakoutLine[] = [];
  for (const sessions of BREAKOUT_SESSIONS) {
    if (bars.length < sessions + 1) continue;
    const line = furthest(bars.slice(-sessions));
    if (session.length > 0) {
      lines.push({ sessions, line, started: sign * (furthest(session) - line) > 0 });
      continue;
    }
    const earlier = furthest(bars.slice(-sessions - 1, -1));
    const started = sign * (far(bars[bars.length - 1]) - earlier) > 0;
    lines.push({ sessions, line: started ? earlier : line, started });
  }
  return lines;
}
