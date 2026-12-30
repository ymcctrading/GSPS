/**
 * One market: which contract month to use each session, and the running record
 * of finished 20-day breakouts that System 1's skip rule reads.
 * ref: SRC-047, approved table of 2026-12-30 (R-01, R-18, R-19, R-32, R-33,
 * D-16, details A7, A8, A10, A12).
 */

import { weekdaysLeft } from "./calendar";
import {
  MIN_SESSIONS,
  SIDES,
  sign,
  PreparedContract,
  type ContractMonth,
  type HourBar,
  type Side,
} from "./contract";
import type { FuturesMarketSpec } from "./markets";

/** Weekdays before the deadline: a roll is checked from here... */
export const ROLL_WINDOW = 15;
/** ...and a trade that hasn't rolled is closed here. */
export const LAST_HOLD = 3;
const VOLUME_SESSIONS = 5;
/** "Enough volume": this share of the busiest month's, over those sessions. */
const LIQUID_SHARE = 0.5;

export interface Breakout {
  side: Side;
  won: boolean;
}

/** The pretend trade that judges a breakout: one unit with a fixed 2N stop. */
interface PretendTrade {
  side: Side;
  entry: number;
  stop: number;
  month: PreparedContract;
}

/** `last` is the last finished breakout as known from `fromHour` on. */
interface RecordStep {
  fromHour: number;
  last: Breakout | null;
}

interface Signal {
  side: Side;
  month: PreparedContract;
  i: number;
}

export class PreparedMarket {
  readonly months: PreparedContract[];
  readonly sessions: string[];
  /** Volume of each month over the five sessions before each session. */
  private readonly recentVolume = new Map<PreparedContract, number[]>();
  private readonly sessionIndex = new Map<string, number>();
  private readonly picks: Record<Side, (PreparedContract | null)[]>;
  private readonly record: RecordStep[][];

  constructor(
    readonly spec: FuturesMarketSpec,
    contracts: ContractMonth[],
  ) {
    this.months = contracts
      .map((c) => new PreparedContract(c, spec))
      .sort((a, b) => compareText(a.deadline, b.deadline) || compareText(a.name, b.name));
    this.sessions = [...new Set(this.months.flatMap((m) => m.sessions))].sort();
    this.sessions.forEach((d, t) => this.sessionIndex.set(d, t));
    for (const month of this.months) {
      const volume = this.sessions.map((d) => {
        const i = month.at(d);
        return i === undefined ? 0 : month.volume[i];
      });
      this.recentVolume.set(
        month,
        volume.map((_, t) => volume.slice(Math.max(0, t - VOLUME_SESSIONS), t).reduce((a, b) => a + b, 0)),
      );
    }
    this.picks = {
      long: this.sessions.map((d) => this.pickMonth(d, "long")),
      short: this.sessions.map((d) => this.pickMonth(d, "short")),
    };
    this.record = this.buildRecord();
  }

  hasSession(date: string): boolean {
    return this.sessionIndex.has(date);
  }

  /** The month a new trade uses: the strongest for a buy, the weakest for a sale, among months with enough volume. */
  monthFor(side: Side, date: string): PreparedContract | null {
    return this.picks[side][this.sessionIndex.get(date)!];
  }

  /** The busiest month that expires after the held one, for a roll. */
  nextMonth(date: string, held: PreparedContract): PreparedContract | null {
    return this.hasSession(date)
      ? this.busiest(date, { expiresAfter: held.deadline, minWeekdaysLeft: ROLL_WINDOW + 1 })
      : null;
  }

  /** The last finished 20-day breakout as known in that hour, or null when none has finished yet. */
  lastBreakout(date: string, hour: number): Breakout | null {
    let last: Breakout | null = null;
    for (const step of this.record[this.sessionIndex.get(date)!]) {
      if (step.fromHour <= hour) last = step.last;
    }
    return last;
  }

  private volumeBefore(month: PreparedContract, date: string): number {
    return this.recentVolume.get(month)![this.sessionIndex.get(date)!];
  }

  private busiest(
    date: string,
    { expiresAfter = "", minWeekdaysLeft = LAST_HOLD + 1, minSessions = MIN_SESSIONS } = {},
  ): PreparedContract | null {
    let best: PreparedContract | null = null;
    let most = 0;
    for (const month of this.months) {
      const i = month.at(date);
      if (i === undefined || i < minSessions || month.deadline <= expiresAfter) continue;
      if (weekdaysLeft(date, month.deadline) < minWeekdaysLeft) continue;
      const volume = this.volumeBefore(month, date);
      if (volume > most) {
        best = month;
        most = volume;
      }
    }
    return best;
  }

  private pickMonth(date: string, side: Side): PreparedContract | null {
    const busiest = this.busiest(date);
    if (!busiest) return null;
    const floor = LIQUID_SHARE * this.volumeBefore(busiest, date);
    let best: { month: PreparedContract; strength: number; volume: number } | null = null;
    for (const month of this.months) {
      const i = month.at(date);
      if (i === undefined || i < MIN_SESSIONS || weekdaysLeft(date, month.deadline) <= LAST_HOLD) continue;
      const volume = this.volumeBefore(month, date);
      if (volume < floor) continue;
      const strength = sign(side) * month.strength[i - 1];
      if (!best || strength > best.strength || (strength === best.strength && volume > best.volume)) {
        best = { month, strength, volume };
      }
    }
    return best!.month;
  }

  // ---- the record of finished breakouts ----------------------------------

  /**
   * One record for the whole market. Every 20-day breakout on the month a new
   * trade would use opens one pretend unit, taken by the account or not, and
   * nothing new opens until that one has finished. It lost if price went 2N
   * against it first, or if its 10-day exit made no profit. It is judged like
   * a real unit: Monday's N, the open on a gap, and an exit touched in the
   * hour of entry counts. It follows the rolls by the price gap; when it can't
   * move on, it is judged at the last close known. Whether a month trades
   * again is never looked up.
   */
  private buildRecord(): RecordStep[][] {
    let last: Breakout | null = null;
    let open: PretendTrade | null = null;
    return this.sessions.map((date) => {
      const steps: RecordStep[] = [{ fromHour: -Infinity, last }];
      const finish = (side: Side, won: boolean, fromHour: number) => {
        last = { side, won };
        steps.push({ fromHour, last });
      };
      if (open && open.month.at(date) === undefined) {
        if (date >= open.month.deadline) {
          finish(open.side, sign(open.side) * open.month.lastCloseBy(date) > open.entry, Infinity);
          open = null;
        }
        return steps;
      }
      open = this.judgeHours(date, open, finish);
      if (open) open = this.carryPretend(date, open, finish);
      return steps;
    });
  }

  private judgeHours(
    date: string,
    open: PretendTrade | null,
    finish: (side: Side, won: boolean, fromHour: number) => void,
  ): PretendTrade | null {
    const signals: Signal[] = [];
    for (const side of SIDES) {
      // A month too new for a real trade can still show a 20-day breakout.
      const month = this.monthFor(side, date) ?? this.busiest(date, { minSessions: 21 });
      const i = month?.at(date);
      if (!month || i === undefined || !Number.isFinite(month.mondayN[i])) continue;
      const levels = month.levels[side];
      if (levels.high[i] >= levels.entry20[i]) signals.push({ side, month, i });
    }
    if (!open && signals.length === 0) return null;

    const byHour = new Map<number, { signal: Signal; bar: HourBar }[]>();
    const openBars = new Map<number, HourBar>();
    for (const signal of signals) {
      for (const bar of signal.month.hours(signal.i, signal.side)) {
        if (!byHour.has(bar.hour)) byHour.set(bar.hour, []);
        byHour.get(bar.hour)!.push({ signal, bar });
      }
    }
    const watch = (trade: PretendTrade) => {
      openBars.clear();
      for (const bar of trade.month.hours(trade.month.at(date)!, trade.side)) openBars.set(bar.hour, bar);
    };
    if (open) watch(open);

    const hours = [...new Set([...byHour.keys(), ...openBars.keys()])].sort((a, b) => a - b);
    for (const hour of hours) {
      const held = open ? openBars.get(hour) : undefined;
      if (open && held) {
        const exit = tenDayExit(open.month, open.side, open.month.at(date)!);
        if (held.low <= Math.max(open.stop, exit)) {
          // Whichever level is higher is met first; an open past the exit is the price received.
          finish(open.side, exit > open.stop && Math.min(held.open, exit) > open.entry, hour);
          open = null;
        }
      }
      if (open) continue;
      let nearest: { signal: Signal; bar: HourBar; level: number; distance: number } | null = null;
      for (const { signal, bar } of byHour.get(hour) ?? []) {
        const level = signal.month.levels[signal.side].entry20[signal.i];
        const distance = Math.abs(level - bar.open);
        if (bar.high >= level && (!nearest || distance < nearest.distance)) nearest = { signal, bar, level, distance };
      }
      if (!nearest) continue;
      const { side, month, i } = nearest.signal;
      const entry = Math.max(nearest.level, nearest.bar.open);
      const stop = entry - 2 * month.mondayN[i];
      if (nearest.bar.low <= Math.max(stop, tenDayExit(month, side, i))) {
        finish(side, false, hour + 1);
      } else {
        open = { side, entry, stop, month };
        watch(open);
      }
    }
    return open;
  }

  private carryPretend(
    date: string,
    open: PretendTrade,
    finish: (side: Side, won: boolean, fromHour: number) => void,
  ): PretendTrade | null {
    const { side, month } = open;
    const left = weekdaysLeft(date, month.deadline);
    if (left > ROLL_WINDOW) return open;
    const i = month.at(date)!;
    const next = this.nextMonth(date, month);
    if (next) {
      const gap = sign(side) * (next.close[next.at(date)!] - month.close[i]);
      return { side, entry: open.entry + gap, stop: open.stop + gap, month: next };
    }
    if (left <= LAST_HOLD) {
      finish(side, sign(side) * month.close[i] > open.entry, Infinity);
      return null;
    }
    return open;
  }
}

/** The 10-day exit level, or minus infinity while the month is too new to have one. */
export function tenDayExit(month: PreparedContract, side: Side, i: number): number {
  const level = month.levels[side].exit10[i];
  return Number.isNaN(level) ? -Infinity : level;
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
