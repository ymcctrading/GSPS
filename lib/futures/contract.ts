/**
 * One contract month and the levels read from its own prices: N, the breakout
 * and exit levels, and how strong it has been. ref: SRC-047, approved table of
 * 2026-12-30 (R-04 to R-09, R-17, R-21, R-27, R-28, D-14, D-17).
 *
 * Prices are "facing" prices: as quoted for a long, negated for a short with
 * high and low swapped, so one set of rules serves both sides. A level for a
 * session is built only from the sessions before it.
 */

import { dayNumber, weekNumber } from "./calendar";
import type { FuturesMarketSpec } from "./markets";

export type Side = "long" | "short";
export type System = "S1" | "S2";

export const SIDES: readonly Side[] = ["long", "short"];

/** +1 for a long, -1 for a short: turns a quoted price into a facing one, and back. */
export function sign(side: Side): 1 | -1 {
  return side === "long" ? 1 : -1;
}

/** `hour` is hours since 1970 UTC. */
export interface HourBar {
  hour: number;
  open: number;
  high: number;
  low: number;
}

/** One contract month as the price feed gives it. Every list has one entry per session. */
export interface ContractMonth {
  name: string;
  sessions: string[];
  open: number[];
  high: number[];
  low: number[];
  /** Settlement. */
  close: number[];
  volume: number[];
  /** Hour bars per session, oldest first; null where only the daily bar is known. */
  hours?: (HourBar[] | null)[];
  lastTrade: string;
  firstNotice?: string | null;
  /** This month's own tick, where it differs from the market's. */
  tick?: number;
}

/** Sessions a month needs before a new trade may use it: the 55-day level and the 63-day strength. */
export const MIN_SESSIONS = 64;
const STRENGTH_SESSIONS = 63;
const N_SESSIONS = 20;

/**
 * Levels are rounded so that "one tick beyond" is the same number a quote at
 * that price reads as. Unrounded, 28.29 + 0.01 can land a hair above 28.30.
 */
export function onQuoteGrid(price: number): number {
  return Number(price.toFixed(10));
}

export function trueRanges(high: number[], low: number[], close: number[]): number[] {
  return high.map((h, i) =>
    i === 0 ? h - low[i] : Math.max(h - low[i], h - close[i - 1], close[i - 1] - low[i]),
  );
}

/** N: a 20-session average to start, then (19 x the last N + today's true range) / 20. NaN before that. */
export function nSeries(ranges: number[]): number[] {
  const out: number[] = [];
  let n = NaN;
  let sum = 0;
  ranges.forEach((range, i) => {
    if (i < N_SESSIONS) {
      sum += range;
      if (i === N_SESSIONS - 1) n = sum / N_SESSIONS;
    } else {
      n = (19 * n + range) / 20;
    }
    out.push(n);
  });
  return out;
}

/** Whole contracts in one unit: 1% of the account divided by N in dollars, rounded down. */
export function unitContracts(accountSize: number, n: number, dollarsPerPoint: number): number {
  if (!Number.isFinite(n) || n <= 0 || accountSize <= 0) return 0;
  return Math.floor((0.01 * accountSize) / (n * dollarsPerPoint) + 1e-9);
}

/** Highest of the `count` values before position i; NaN until there are that many. */
function highestBefore(values: number[], count: number): number[] {
  return values.map((_, i) => {
    if (i < count) return NaN;
    let best = -Infinity;
    for (let j = i - count; j < i; j++) best = Math.max(best, values[j]);
    return best;
  });
}

/** One side's view of a contract month, in facing prices. */
export interface FacingLevels {
  high: number[];
  low: number[];
  /** One tick beyond the 20-day and 55-day extremes: where a trade opens. */
  entry20: number[];
  entry55: number[];
  /** One tick beyond the 10-day and 20-day extremes the other way: where a trade closes. */
  exit10: number[];
  exit20: number[];
}

function facingLevels(high: number[], low: number[], tick: number): FacingLevels {
  const above = (count: number) => highestBefore(high, count).map((x) => onQuoteGrid(x + tick));
  const flipped = low.map((x) => -x);
  const below = (count: number) => highestBefore(flipped, count).map((x) => onQuoteGrid(-x - tick));
  return { high, low, entry20: above(20), entry55: above(55), exit10: below(10), exit20: below(20) };
}

function validate(c: ContractMonth): void {
  const size = c.sessions.length;
  const prices = [c.open, c.high, c.low, c.close];
  if ([...prices, c.volume].some((list) => list.length !== size) || (c.hours && c.hours.length !== size)) {
    throw new Error(`${c.name}: lists differ in length`);
  }
  if (c.sessions.some((d, i) => i > 0 && d <= c.sessions[i - 1])) {
    throw new Error(`${c.name}: sessions out of order`);
  }
  if (prices.some((list) => !list.every(Number.isFinite))) throw new Error(`${c.name}: missing price`);
  if (c.sessions.some((_, i) => c.low[i] > c.high[i] || c.open[i] > c.high[i] || c.open[i] < c.low[i])) {
    throw new Error(`${c.name}: open, high and low disagree`);
  }
}

export class PreparedContract {
  readonly name: string;
  readonly sessions: string[];
  readonly close: number[];
  readonly volume: number[];
  readonly dollarsPerPoint: number;
  readonly tick: number;
  /** The earlier of first notice and last trade. */
  readonly deadline: string;
  readonly n: number[];
  /** N as of the last close before each session's week began: it changes on Mondays only. */
  readonly mondayN: number[];
  /** Price change over three months, in N. */
  readonly strength: number[];
  readonly levels: Record<Side, FacingLevels>;
  private readonly position = new Map<string, number>();
  private readonly tradedHours: Record<Side, HourBar[]>[];
  private readonly lastHourTrades: boolean[];

  constructor(c: ContractMonth, spec: FuturesMarketSpec) {
    validate(c);
    this.name = c.name;
    this.sessions = c.sessions;
    this.close = c.close;
    this.volume = c.volume;
    this.dollarsPerPoint = spec.dollarsPerPoint;
    this.tick = c.tick ?? spec.tick;
    this.deadline = c.firstNotice && c.firstNotice < c.lastTrade ? c.firstNotice : c.lastTrade;
    c.sessions.forEach((d, i) => this.position.set(d, i));

    const n = nSeries(trueRanges(c.high, c.low, c.close));
    this.n = n;
    let week = NaN;
    let current = NaN;
    this.mondayN = c.sessions.map((d, i) => {
      if (weekNumber(d) !== week) {
        week = weekNumber(d);
        current = i > 0 ? n[i - 1] : NaN;
      }
      return current;
    });
    this.strength = c.close.map((price, i) => {
      const moved = i < STRENGTH_SESSIONS ? NaN : (price - c.close[i - STRENGTH_SESSIONS]) / n[i];
      return Number.isFinite(moved) ? moved : 0;
    });

    this.levels = {
      long: facingLevels(c.high, c.low, this.tick),
      short: facingLevels(c.low.map((x) => -x), c.high.map((x) => -x), this.tick),
    };

    const hoursOf = (i: number): HourBar[] => {
      const known = c.hours?.[i];
      if (known && known.length > 0) return known;
      return [{ hour: dayNumber(c.sessions[i]) * 24, open: c.open[i], high: c.high[i], low: c.low[i] }];
    };
    this.lastHourTrades = c.sessions.map((_, i) => {
      const last = hoursOf(i).at(-1)!;
      return last.high > last.low;
    });
    this.tradedHours = c.sessions.map((_, i) => {
      const long = hoursOf(i).filter((b) => b.high > b.low);
      return {
        long,
        short: long.map((b) => ({ hour: b.hour, open: -b.open, high: -b.low, low: -b.high })),
      };
    });
  }

  /** Position of a session in this month's lists, or undefined when it didn't trade. */
  at(date: string): number | undefined {
    return this.position.get(date);
  }

  /** Settlement on the session, or on the last one before it. */
  lastCloseBy(date: string): number {
    let i = this.sessions.length - 1;
    while (i > 0 && this.sessions[i] > date) i--;
    return this.close[i];
  }

  /**
   * A session's hours in facing prices, oldest first. An hour with only one
   * price counts as locked at its daily limit and is left out: nothing fills
   * in it and nothing is judged by it. The day's high and low still include it.
   */
  hours(i: number, side: Side): HourBar[] {
    return this.tradedHours[i][side];
  }

  /** False when the session's last hour is locked, so nothing can trade at the settlement. */
  tradesAtClose(i: number): boolean {
    return this.lastHourTrades[i];
  }

  exitLevel(system: System, side: Side, i: number): number {
    const levels = this.levels[side];
    return system === "S1" ? levels.exit10[i] : levels.exit20[i];
  }
}
