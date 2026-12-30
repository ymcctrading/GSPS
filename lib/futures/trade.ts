/**
 * One open trade: its units, adds, stops and exits, in facing prices (see
 * contract.ts). The practice account and the roll test share it.
 * ref: SRC-047, approved table of 2026-12-30 (R-22 to R-29, D-06, D-11 to D-13).
 */

import type { HourBar, Side } from "./contract";
import { UNIT_LIMITS } from "./markets";

export interface Unit {
  /** Actual fill, the extra tick included. A roll moves it to the new month. */
  fill: number;
  stop: number;
  contracts: number;
  /** N this unit was sized and stopped with. */
  n: number;
  openedOn: string;
  /** The fill it was first bought at, before any roll. */
  firstFill: number;
  /** Price move already booked at rolls. */
  booked: number;
  /** Commissions paid, in dollars. */
  costs: number;
}

export type ExitReason = "stop" | "channel" | "stop_same_bar" | "channel_same_bar";

export interface UnitExit {
  unit: Unit;
  fill: number;
  reason: ExitReason;
}

/** An entry or add: at the open when price is already beyond the level, else one tick past it. */
export function buyFill(open: number, level: number, tick: number): number {
  return open >= level ? open : level + tick;
}

export class Trade {
  units: Unit[] = [];
  /** The next add is half N past this: the last actual fill, or the level of a skipped add. */
  addFrom = 0;
  /** Adds refused by a limit or by size. They are gone for this trade. */
  skippedAdds = 0;

  constructor(
    readonly side: Side,
    /** Monday's N, for the next add, its stop and the stop moves. Units already held keep their size. */
    public n: number,
    readonly openedOn: string,
    readonly id = 0,
  ) {}

  newWeek(n: number): void {
    if (n > 0) this.n = n;
  }

  get canAdd(): boolean {
    return this.units.length > 0 && this.units.length + this.skippedAdds < UNIT_LIMITS.market;
  }

  get nextAdd(): number {
    return this.addFrom + 0.5 * this.n;
  }

  /** Every new unit moves the earlier stops up half N and gets its own stop 2N from its fill. */
  addUnit(fill: number, contracts: number, date: string): Unit {
    for (const unit of this.units) unit.stop += 0.5 * this.n;
    const unit: Unit = {
      fill,
      stop: fill - 2 * this.n,
      contracts,
      n: this.n,
      openedOn: date,
      firstFill: fill,
      booked: 0,
      costs: 0,
    };
    this.units.push(unit);
    this.addFrom = fill;
    return unit;
  }

  /**
   * Adds reached in this hour, one after the other. `order` places one and
   * says whether it filled. A refused add moves no stop, and the next one is
   * half N past the level that was missed.
   */
  takeAdds(bar: HourBar, order: (level: number) => boolean): void {
    while (this.canAdd && bar.high >= this.nextAdd) {
      const level = this.nextAdd;
      if (!order(level)) {
        this.skippedAdds += 1;
        this.addFrom = level;
      }
    }
  }

  /** Units leaving in this hour, at the open when it is already past the level. */
  takeExits(bar: HourBar, channel: number, tick: number): UnitExit[] {
    return this.leave(bar, channel, (level) => (bar.open <= level ? bar.open : level - tick), "stop", "channel");
  }

  /**
   * Units whose stop or system exit lies inside the hour they were bought in,
   * or had their stop raised in. The order inside one hour is unknown, so the
   * exit counts as hit.
   */
  takeWorstCase(bar: HourBar, channel: number, tick: number): UnitExit[] {
    return this.leave(bar, channel, (level) => level - tick, "stop_same_bar", "channel_same_bar");
  }

  /** A roll moves the stops and the next add by the price gap between the two months. */
  shift(gap: number): void {
    for (const unit of this.units) unit.stop += gap;
    this.addFrom += gap;
  }

  private leave(
    bar: HourBar,
    channel: number,
    fillAt: (level: number) => number,
    onStop: ExitReason,
    onChannel: ExitReason,
  ): UnitExit[] {
    const out: UnitExit[] = [];
    this.units = this.units.filter((unit) => {
      const level = Math.max(unit.stop, channel); // whichever is met first
      if (bar.low > level) return true;
      out.push({ unit, fill: fillAt(level), reason: channel >= unit.stop ? onChannel : onStop });
      return false;
    });
    return out;
  }
}
