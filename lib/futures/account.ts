/**
 * One futures practice account running one system. System 1 and System 2 are
 * two separate accounts and share nothing. Practice only: this module places
 * no order anywhere and is not connected to a broker.
 * ref: SRC-047, approved table of 2026-12-30.
 *
 * Things happen in the order of the hours. Inside one hour the order is
 * unknown, so exits come first, then adds, then new entries (both strongest
 * first), then any unit whose stop or system exit lies inside the hour leaves.
 * Unit size follows the account size, which is set by closed equity. Open
 * profit and loss is marked at the settlement for reporting only.
 */

import { weekdaysLeft } from "./calendar";
import {
  SIDES,
  sign,
  unitContracts,
  type ContractMonth,
  type HourBar,
  type PreparedContract,
  type Side,
  type System,
} from "./contract";
import { UNIT_LIMITS, type FuturesMarketSpec } from "./markets";
import { compareText, LAST_HOLD, PreparedMarket, ROLL_WINDOW } from "./preparedMarket";
import { sidesHeldAlone } from "./rollCheck";
import { buyFill, Trade, type ExitReason, type Unit } from "./trade";

/** Dollars a contract, each way. */
const COMMISSION = 3;

export interface AccountSettings {
  system: System;
  startEquity?: number;
  /** First session the account may act on. Earlier prices only build the levels and the breakout record. */
  start?: string;
}

export type RefusalReason =
  | "cap_market"
  | "cap_close"
  | "cap_loose"
  | "cap_direction"
  | "zero_contracts"
  | "last_breakout_won"
  | "no_finished_breakout";

export interface Refusal {
  date: string;
  symbol: string;
  side: Side;
  kind: "entry" | "add";
  reason: RefusalReason;
}

/** One unit, from fill to exit, in quoted prices. */
export interface ClosedUnit {
  symbol: string;
  side: Side;
  tradeId: number;
  tradeOpenedOn: string;
  entryDate: string;
  exitDate: string;
  entry: number;
  exit: number;
  contracts: number;
  n: number;
  /** Dollars after commissions, any rolls included. */
  profit: number;
  costs: number;
  /** Price move in N. */
  movedN: number;
  reason: ExitReason | "expiry_not_rolled" | "end_of_window";
}

export interface RollRecord {
  date: string;
  symbol: string;
  from: string;
  to: string | null;
  taken: boolean;
}

export interface SizeChange {
  date: string;
  accountSize: number;
  kind: "cut" | "restored";
}

export interface DayRecord {
  date: string;
  /** Closed equity plus open profit and loss at the settlement. */
  equity: number;
  closed: number;
  accountSize: number;
  gross: number;
  units: number;
}

interface HeldTrade {
  trade: Trade;
  month: PreparedContract;
}

/** One contract month to walk today, and the sides a new trade may take on it. */
interface Watched {
  symbol: string;
  month: PreparedContract;
  i: number;
  sides: Side[];
}

interface Ranked {
  watched: Watched;
  side: Side;
}

interface Candidate extends Ranked {
  level: number;
  hourIndex: number;
  /** How far the level was from the hour's open, in N. */
  distance: number;
}

/** What a side has already been told no about today: one try a day, one log line a reason. */
class DayNotes {
  readonly refused = new Set<string>();
  readonly logged = new Set<string>();
}

/** The markets, prepared once and shared by both accounts. */
export class FuturesPrices {
  readonly markets = new Map<string, PreparedMarket>();
  readonly sessions: string[];
  private readonly alone = new Map<string, (Side | null)[]>();

  constructor(markets: { spec: FuturesMarketSpec; contracts: ContractMonth[] }[]) {
    for (const m of markets) this.markets.set(m.spec.symbol, new PreparedMarket(m.spec, m.contracts));
    this.sessions = [...new Set([...this.markets.values()].flatMap((m) => m.sessions))].sort();
  }

  /** The side the system would hold at that close, run alone on this month. */
  sideHeldAlone(symbol: string, month: PreparedContract, system: System, date: string): Side | null {
    const key = `${symbol}|${month.name}|${system}`;
    let sides = this.alone.get(key);
    if (!sides) {
      sides = sidesHeldAlone(month, system);
      this.alone.set(key, sides);
    }
    const i = month.at(date);
    return i === undefined ? null : sides[i];
  }
}

export class PracticeAccount {
  readonly system: System;
  /** Sessions the account acts on. */
  readonly calendar: string[];
  /** Start plus booked profit and loss, less commissions. */
  closed: number;
  /** Closed equity plus open profit and loss at the last settlement. */
  equity: number;
  /** The notional account that sets unit size. */
  accountSize: number;
  readonly held = new Map<string, HeldTrade>();
  readonly closedUnits: ClosedUnit[] = [];
  readonly refusals: Refusal[] = [];
  readonly rolls: RollRecord[] = [];
  readonly sizeChanges: SizeChange[] = [];
  readonly days: DayRecord[] = [];

  private yearStart: number;
  /** Closed equity at which the next 20% cut comes. */
  private nextCut: number;
  private year = "";
  private lastTradeId = 0;

  constructor(
    private readonly prices: FuturesPrices,
    settings: AccountSettings,
  ) {
    const { system, startEquity = 1_000_000, start = "" } = settings;
    this.system = system;
    this.calendar = prices.sessions.filter((d) => d >= start);
    this.closed = this.equity = this.accountSize = this.yearStart = startEquity;
    this.nextCut = 0.9 * startEquity;
  }

  /** Every session in the calendar, closing what is still open at the last one. */
  run(): this {
    this.calendar.forEach((date, k) => this.runSession(date, k === this.calendar.length - 1));
    return this;
  }

  runSession(date: string, closeAll = false): void {
    this.startYear(date);
    this.walkHours(date);
    this.rollAtClose(date);
    if (closeAll) for (const symbol of [...this.held.keys()]) this.closeAtSettlement(symbol, date, "end_of_window");
    this.updateAccountSize(date);
    this.markToSettlement(date);
  }

  // ---- account size (R-12, R-13) -------------------------------------------

  /** Each January the account is set to closed equity. */
  private startYear(date: string): void {
    const year = date.slice(0, 4);
    if (year === this.year) return;
    this.year = year;
    this.yearStart = this.accountSize = this.closed;
    this.nextCut = 0.9 * this.yearStart;
  }

  /**
   * Each closed loss of 10% of the current account size cuts that size by 20%,
   * at once. The full size returns when closed equity is back at its start of
   * the year. From $1,000,000 the cuts come at losses of $100,000, $180,000,
   * $244,000 and so on.
   */
  private updateAccountSize(date: string): void {
    if (this.closed >= this.yearStart) {
      if (this.accountSize !== this.yearStart) {
        this.sizeChanges.push({ date, accountSize: this.yearStart, kind: "restored" });
      }
      this.accountSize = this.yearStart;
      this.nextCut = 0.9 * this.yearStart;
      return;
    }
    while (this.accountSize > 1 && this.closed <= this.nextCut + 1e-6) {
      this.accountSize *= 0.8;
      this.nextCut -= 0.1 * this.accountSize;
      this.sizeChanges.push({ date, accountSize: this.accountSize, kind: "cut" });
    }
  }

  // ---- one unit: limits, size, money (R-07 to R-11) ------------------------

  private limitReached(symbol: string, side: Side): RefusalReason | null {
    if ((this.held.get(symbol)?.trade.units.length ?? 0) >= UNIT_LIMITS.market) return "cap_market";
    const spec = this.prices.markets.get(symbol)!.spec;
    let close = 0;
    let loose = 0;
    let direction = 0;
    for (const [other, { trade }] of this.held) {
      if (trade.side !== side) continue;
      const otherSpec = this.prices.markets.get(other)!.spec;
      direction += trade.units.length;
      if (otherSpec.closeGroup === spec.closeGroup) close += trade.units.length;
      if (otherSpec.looseGroup === spec.looseGroup) loose += trade.units.length;
    }
    if (close >= UNIT_LIMITS.close) return "cap_close";
    if (loose >= UNIT_LIMITS.loose) return "cap_loose";
    return direction >= UNIT_LIMITS.direction ? "cap_direction" : null;
  }

  /** Contracts allowed for one more unit, or 0 with the refusal logged. */
  private contractsAllowed(w: Omit<Watched, "sides">, side: Side, kind: Refusal["kind"], date: string): number {
    const contracts = unitContracts(this.accountSize, w.month.mondayN[w.i], w.month.dollarsPerPoint);
    const reason = this.limitReached(w.symbol, side) ?? (contracts === 0 ? "zero_contracts" : null);
    if (!reason) return contracts;
    this.refusals.push({ date, symbol: w.symbol, side, kind, reason });
    return 0;
  }

  private payCommission(unit: Unit, contracts: number): void {
    const cost = COMMISSION * contracts;
    unit.costs += cost;
    this.closed -= cost;
  }

  private bookExit(symbol: string, held: HeldTrade, unit: Unit, fill: number, reason: ClosedUnit["reason"], date: string): void {
    const { trade, month } = held;
    this.payCommission(unit, unit.contracts);
    const move = fill - unit.fill;
    this.closed += move * month.dollarsPerPoint * unit.contracts;
    const moved = unit.booked + move;
    this.closedUnits.push({
      symbol,
      side: trade.side,
      tradeId: trade.id,
      tradeOpenedOn: trade.openedOn,
      entryDate: unit.openedOn,
      exitDate: date,
      entry: sign(trade.side) * unit.firstFill,
      exit: sign(trade.side) * fill,
      contracts: unit.contracts,
      n: unit.n,
      profit: moved * month.dollarsPerPoint * unit.contracts - unit.costs,
      costs: unit.costs,
      movedN: moved / unit.n,
      reason,
    });
  }

  // ---- the hours of one session --------------------------------------------

  /** Months whose hours can matter today, the held one first. Reads only levels fixed before the session. */
  private watchList(date: string): Watched[] {
    const out: Watched[] = [];
    for (const [symbol, market] of this.prices.markets) {
      if (!market.hasSession(date)) continue;
      const held = this.held.get(symbol);
      const rows: Watched[] = [];
      let active = false;
      if (held) {
        const i = held.month.at(date);
        if (i === undefined) continue;
        held.trade.newWeek(held.month.mondayN[i]);
        if (!this.touched(held, i)) continue;
        rows.push({ symbol, month: held.month, i, sides: [] });
        active = true;
      }
      for (const side of SIDES) {
        const month = market.monthFor(side, date);
        if (!month) continue;
        const i = month.at(date)!;
        active ||= month.levels[side].high[i] >= month.levels[side].entry20[i];
        const row = rows.find((r) => r.month === month);
        if (row) row.sides.push(side);
        else rows.push({ symbol, month, i, sides: [side] });
      }
      if (active) out.push(...rows);
    }
    return out;
  }

  private touched({ trade, month }: HeldTrade, i: number): boolean {
    const { high, low } = month.levels[trade.side];
    if (low[i] <= month.exitLevel(this.system, trade.side, i)) return true;
    return trade.units.some((u) => low[i] <= trade.stopPrice(u)) || (trade.canAdd && high[i] >= trade.nextAdd);
  }

  private walkHours(date: string): void {
    const byHour = new Map<number, { w: Watched; k: number }[]>();
    for (const w of this.watchList(date)) {
      w.month.hours(w.i, "long").forEach((bar, k) => {
        if (!byHour.has(bar.hour)) byHour.set(bar.hour, []);
        byHour.get(bar.hour)!.push({ w, k });
      });
    }
    const notes = new DayNotes();
    for (const hour of [...byHour.keys()].sort((a, b) => a - b)) this.runHour(date, byHour.get(hour)!, notes);
  }

  private runHour(date: string, rows: { w: Watched; k: number }[], notes: DayNotes): void {
    const leftThisHour = new Map<string, Side>();
    const eachHeld = (visit: (held: HeldTrade, w: Watched, bar: HourBar) => void) => {
      for (const { w, k } of rows) {
        const held = this.held.get(w.symbol);
        if (held && held.month === w.month) visit(held, w, w.month.hours(w.i, held.trade.side)[k]);
      }
    };

    // 1. Exits. A cut to the account size counts at once.
    eachHeld((held, w, bar) => {
      const channel = held.month.exitLevel(this.system, held.trade.side, w.i);
      for (const out of held.trade.takeExits(bar, channel)) {
        this.bookExit(w.symbol, held, out.unit, out.fill, out.reason, date);
      }
      if (this.dropIfEmpty(w.symbol)) leftThisHour.set(w.symbol, held.trade.side);
    });
    this.updateAccountSize(date);

    // 2. Adds, strongest first.
    const adding: { held: HeldTrade; watched: Watched; side: Side; bar: HourBar }[] = [];
    eachHeld((held, watched, bar) => adding.push({ held, watched, side: held.trade.side, bar }));
    for (const a of adding.sort(strongestFirst)) this.takeAdds(a.held, a.watched, a.bar, date);

    // 3. New entries: one per market, then the strongest first until the limits fill.
    const candidates = new Map<string, Candidate>();
    for (const { w, k } of rows) {
      if (this.held.has(w.symbol)) continue;
      const found = this.findEntry(w, k, date, notes, leftThisHour.get(w.symbol));
      const other = candidates.get(w.symbol);
      if (found && (!other || found.distance < other.distance)) candidates.set(w.symbol, found);
    }
    for (const c of [...candidates.values()].sort(strongestFirst)) {
      const bar = c.watched.month.hours(c.watched.i, c.side)[c.hourIndex];
      const held = this.openTrade(c, bar, date);
      if (held) this.takeAdds(held, c.watched, bar, date);
      else notes.refused.add(`${c.watched.symbol}|${c.side}`);
    }

    // 4. The worst case for units bought, or stops raised, inside this hour.
    eachHeld((held, w, bar) => {
      const channel = held.month.exitLevel(this.system, held.trade.side, w.i);
      for (const out of held.trade.takeWorstCase(bar, channel)) {
        this.bookExit(w.symbol, held, out.unit, out.fill, out.reason, date);
      }
      this.dropIfEmpty(w.symbol);
    });
  }

  private dropIfEmpty(symbol: string): boolean {
    if (this.held.get(symbol)?.trade.units.length !== 0) return false;
    return this.held.delete(symbol);
  }

  private takeAdds({ trade, month }: HeldTrade, w: Watched, bar: HourBar, date: string): void {
    trade.takeAdds(bar, (level) => {
      const contracts = this.contractsAllowed(w, trade.side, "add", date);
      if (contracts === 0) return false;
      this.payCommission(trade.addUnit(buyFill(bar.open, level, month.tick), contracts, date), contracts);
      return true;
    });
  }

  /**
   * The entry this month gives in this hour, if any. System 2 takes every
   * 55-day breakout. System 1 takes the 20-day breakout after a loser and the
   * 55-day one after a winner, and waits while no breakout has finished yet.
   * The side that has just left can't come back in the same hour.
   */
  private findEntry(w: Watched, k: number, date: string, notes: DayNotes, justLeft?: Side): Candidate | null {
    let best: Candidate | null = null;
    for (const side of w.sides) {
      if (side === justLeft || notes.refused.has(`${w.symbol}|${side}`)) continue;
      const bar = w.month.hours(w.i, side)[k];
      const { entry20, entry55 } = w.month.levels[side];
      if (bar.high < entry20[w.i]) continue;
      let level = entry55[w.i];
      if (this.system === "S1") {
        const last = this.prices.markets.get(w.symbol)!.lastBreakout(date, bar.hour);
        if (last && !last.won) level = entry20[w.i];
        else this.logSkip(w.symbol, side, last ? "last_breakout_won" : "no_finished_breakout", date, notes);
        if (!last) continue;
      }
      if (bar.high < level) continue;
      const distance = Math.abs(level - bar.open) / w.month.mondayN[w.i];
      if (!best || distance < best.distance) best = { watched: w, side, level, hourIndex: k, distance };
    }
    return best;
  }

  private logSkip(symbol: string, side: Side, reason: RefusalReason, date: string, notes: DayNotes): void {
    const key = `${symbol}|${side}|${reason}`;
    if (notes.logged.has(key)) return;
    notes.logged.add(key);
    this.refusals.push({ date, symbol, side, kind: "entry", reason });
  }

  private openTrade({ watched: w, side, level }: Candidate, bar: HourBar, date: string): HeldTrade | null {
    const contracts = this.contractsAllowed(w, side, "entry", date);
    if (contracts === 0) return null;
    this.lastTradeId += 1;
    const trade = new Trade(side, w.month.mondayN[w.i], date, w.month.tick, this.lastTradeId);
    const held = { trade, month: w.month };
    this.held.set(w.symbol, held);
    this.payCommission(trade.addUnit(buyFill(bar.open, level, w.month.tick), contracts, date), contracts);
    return held;
  }

  // ---- the settlement: rolls, expiry, open profit (R-33, R-34, A12) --------

  /**
   * From 15 weekdays before the deadline, a trade rolls on the first day the
   * same system would hold the same side on the new month. With 3 left it is
   * closed. A month whose last hour is locked, or that didn't trade, can be
   * neither sold nor bought: it is tried again the next day, until the
   * deadline itself.
   */
  private rollAtClose(date: string): void {
    for (const [symbol, held] of [...this.held]) {
      const { trade, month } = held;
      const left = weekdaysLeft(date, month.deadline);
      if (left > ROLL_WINDOW) continue;
      const next = this.prices.markets.get(symbol)!.nextMonth(date, month);
      const i = month.at(date);
      const canSell = i !== undefined && month.tradesAtClose(i);
      const taken =
        canSell &&
        next !== null &&
        next.tradesAtClose(next.at(date)!) &&
        this.prices.sideHeldAlone(symbol, next, this.system, date) === trade.side;
      this.rolls.push({ date, symbol, from: month.name, to: next?.name ?? null, taken });
      if (taken) this.roll(held, next, date);
      else if (left <= 0 || (left <= LAST_HOLD && canSell)) this.closeAtSettlement(symbol, date, "expiry_not_rolled");
    }
  }

  private roll(held: HeldTrade, next: PreparedContract, date: string): void {
    const { trade, month } = held;
    const oldClose = sign(trade.side) * month.lastCloseBy(date);
    const newClose = sign(trade.side) * next.lastCloseBy(date);
    for (const unit of trade.units) {
      const move = oldClose - month.tick - unit.fill;
      this.closed += move * month.dollarsPerPoint * unit.contracts;
      unit.booked += move;
      unit.fill = newClose + next.tick;
      this.payCommission(unit, 2 * unit.contracts);
    }
    trade.shift(newClose - oldClose, next.tick);
    held.month = next;
  }

  private closeAtSettlement(symbol: string, date: string, reason: ClosedUnit["reason"]): void {
    const held = this.held.get(symbol)!;
    const fill = sign(held.trade.side) * held.month.lastCloseBy(date) - held.month.tick;
    for (const unit of held.trade.units) this.bookExit(symbol, held, unit, fill, reason, date);
    this.held.delete(symbol);
  }

  private markToSettlement(date: string): void {
    this.equity = this.closed;
    let gross = 0;
    let units = 0;
    for (const { trade, month } of this.held.values()) {
      const close = month.lastCloseBy(date);
      for (const unit of trade.units) {
        this.equity += (sign(trade.side) * close - unit.fill) * month.dollarsPerPoint * unit.contracts;
        gross += Math.abs(close) * month.dollarsPerPoint * unit.contracts;
        units += 1;
      }
    }
    this.days.push({ date, equity: this.equity, closed: this.closed, accountSize: this.accountSize, gross, units });
  }
}

/** Longs before shorts, then the strongest long or the weakest short, then by name. */
function strongestFirst(a: Ranked, b: Ranked): number {
  if (a.side !== b.side) return a.side === "long" ? -1 : 1;
  const strength = (c: Ranked) => sign(c.side) * c.watched.month.strength[c.watched.i - 1];
  return strength(b) - strength(a) || compareText(a.watched.symbol, b.watched.symbol);
}
