/**
 * Turns the price feed's raw daily and hourly rows into the clean sessions the
 * futures rules read. ref: SRC-047, approved table of 2026-12-30 (R-05, R-15,
 * detail A6; D-11).
 *
 * The daily row is the measure of a finished day: its high and low, checked
 * against exchange prices, were right on every day the two disagreed by a
 * spike, and its close is the settlement. The hours only say when prices were
 * reached. So a day whose hours don't have the daily row's high and low, a
 * stray price or hours missing, keeps its daily row and loses its hours, and
 * the rules then take the worse case inside that day.
 */

import { businessDayFrom, addDays, sofrFineTickFrom, type ListedMonth } from "./contractMonths";
import type { ContractMonth, HourBar } from "./contract";
import type { FuturesMarketSpec } from "./markets";

export interface FeedPrices {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
/** `time` is the UTC second the hour starts. */
export interface FeedHour extends FeedPrices {
  time: number;
}
export interface FeedDay extends FeedPrices {
  date: string;
}

export interface FeedRows {
  days: FeedDay[];
  hours: FeedHour[];
}

/** What had to be left out or mended, in sessions. */
export interface FeedNotes {
  sessions: number;
  /** Hours went outside the daily high or low. */
  strayHours: string[];
  /** Hours never reached the daily high or low. */
  missingHours: string[];
  /** No usable hour at all: daily row only. */
  noHours: string[];
  /** No daily row: built from hours, and closed at the last trade. */
  noDailyRow: string[];
  /** Rows with impossible prices. */
  badRows: number;
}

export interface CleanMonth {
  month: ListedMonth;
  contract: ContractMonth;
  notes: FeedNotes;
}

const HOUR = 3600;
const DAY = 86_400;
/** A session runs from 6 PM New York time the evening before to 5 PM. */
const SESSION_STARTS = 18;
const SESSION_ENDS = 17;

const newYorkHour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
const offsets = new Map<number, number>();

/** New York's distance from UTC in hours on a UTC day. Clocks change on Sunday mornings, when these markets are shut. */
function newYorkOffset(second: number): number {
  const day = Math.floor(second / DAY);
  let offset = offsets.get(day);
  if (offset === undefined) {
    offset = Number(newYorkHour.format(new Date((day * DAY + DAY / 2) * 1000))) - 12;
    offsets.set(day, offset);
  }
  return offset;
}

function newYorkDate(second: number, plusHours = 0): string {
  return new Date((second + (newYorkOffset(second) + plusHours) * HOUR) * 1000).toISOString().slice(0, 10);
}

/** The session an instant belongs to. Holiday trading joins the next business day, as it does at the exchange. */
export function sessionOf(second: number): string {
  return businessDayFrom(newYorkDate(second, 24 - SESSION_STARTS));
}

/** The UTC second a session closes. */
export function sessionEnd(date: string): number {
  const midnight = Date.parse(`${date}T00:00:00Z`) / 1000;
  return midnight + (SESSION_ENDS - newYorkOffset(midnight + DAY / 2)) * HOUR;
}

/** A price on the market's grid, as a quote at that price reads. */
export function onTick(price: number, tick: number): number {
  return Number((Math.round(price / tick) * tick).toFixed(10));
}

function clean<T extends FeedPrices>(row: T, tick: number): T | null {
  const { open, high, low, close } = row;
  if (![open, high, low, close].every(Number.isFinite)) return null;
  if (high === 0 && low === 0) return null; // the feed's blank row
  const out = {
    ...row,
    open: onTick(open, tick),
    high: onTick(high, tick),
    low: onTick(low, tick),
    close: onTick(close, tick),
    volume: row.volume > 0 && Number.isFinite(row.volume) ? row.volume : 0,
  };
  return out.low <= out.open && out.open <= out.high && out.low <= out.high ? out : null;
}

/** Two rows of one clock hour as one. */
function joinRows(a: FeedHour, b: FeedHour): FeedHour {
  if (a.time === b.time) return b; // the same row sent twice
  const [first, last] = a.time < b.time ? [a, b] : [b, a];
  return {
    time: first.time,
    open: first.open,
    high: Math.max(a.high, b.high),
    low: Math.min(a.low, b.low),
    close: last.close,
    volume: a.volume + b.volume,
  };
}

function monthTick(month: ListedMonth, spec: FuturesMarketSpec, date: string): number {
  return month.symbol === "SR3" && date >= sofrFineTickFrom(month) ? spec.tick / 2 : spec.tick;
}

/**
 * One contract month's sessions as known at `asOf` (UTC second): only hours
 * that have ended, `delay` seconds allowed for a late feed. The session in
 * progress is included, from its hours. Returns null when nothing is usable.
 */
export function cleanMonth(
  month: ListedMonth,
  spec: FuturesMarketSpec,
  rows: FeedRows,
  { asOf, delay = 0 }: { asOf: number; delay?: number },
): CleanMonth | null {
  const known = asOf - delay;
  const tick = monthTick(month, spec, comingSession(known));
  const notes: FeedNotes = { sessions: 0, strayHours: [], missingHours: [], noHours: [], noDailyRow: [], badRows: 0 };
  const read = <T extends FeedPrices>(row: T): T | null => {
    const good = clean(row, tick);
    if (!good && !(row.high === 0 && row.low === 0)) notes.badRows += 1;
    return good;
  };

  const days = new Map<string, FeedDay>();
  for (const row of rows.days) {
    if (businessDayFrom(row.date) !== row.date || sessionEnd(row.date) > known) continue;
    const day = read(row);
    if (day) days.set(row.date, day);
  }

  const hours = new Map<string, Map<number, FeedHour>>();
  /** Days with an impossible hour: the rest of their hours can't be trusted to be whole. */
  const spoiled = new Set<string>();
  for (const row of rows.hours) {
    // The feed ends with the latest quote, stamped at an odd minute. It is not an hour.
    if (row.time % (HOUR / 2) !== 0 || row.time + HOUR > known) continue;
    const session = sessionOf(row.time);
    const hour = read(row);
    if (!hour) {
      if (row.high !== 0 || row.low !== 0) spoiled.add(session);
      continue;
    }
    if (!hours.has(session)) hours.set(session, new Map());
    // Around a short day's odd rows, two can start in the same clock hour.
    const clockHour = Math.floor(row.time / HOUR);
    const other = hours.get(session)!.get(clockHour);
    hours.get(session)!.set(clockHour, other ? joinRows(other, hour) : hour);
  }

  const sessions = [...new Set([...days.keys(), ...hours.keys()])].filter((d) => d <= month.lastTrade).sort();
  const contract: ContractMonth = {
    name: month.name,
    sessions,
    open: [],
    high: [],
    low: [],
    close: [],
    volume: [],
    hours: [],
    lastTrade: month.lastTrade,
    firstNotice: month.firstNotice,
    tick,
  };
  let lastDailyVolume = -1;
  for (const date of sessions) {
    const day = days.get(date);
    const bars = [...(hours.get(date) ?? [])].sort((a, b) => a[0] - b[0]);
    const high = Math.max(...bars.map(([, b]) => b.high));
    const low = Math.min(...bars.map(([, b]) => b.low));
    const traded = bars.reduce((sum, [, b]) => sum + b.volume, 0);

    let useHours = bars.length > 0;
    if (day && bars.length === 0) notes.noHours.push(date);
    else if (day) {
      // One tick of leeway: some daily rows are rounded more coarsely than the market's tick.
      const slack = 1.5 * tick;
      if (high > day.high + slack || low < day.low - slack) {
        notes.strayHours.push(date);
        useHours = false;
      } else if (spoiled.has(date) || high < day.high - slack || low > day.low + slack) {
        notes.missingHours.push(date);
        useHours = false;
      }
    } else notes.noDailyRow.push(date);

    contract.open.push(useHours ? bars[0][1].open : day!.open);
    contract.high.push(useHours ? high : day!.high);
    contract.low.push(useHours ? low : day!.low);
    contract.close.push(day ? day.close : bars.at(-1)![1].close);
    // The daily volume can be missing, and until it is updated overnight the newest row repeats the day before's.
    const stale = day !== undefined && (day.volume === 0 || day.volume === lastDailyVolume) && traded > 0;
    contract.volume.push(day && !stale ? day.volume : traded);
    if (day) lastDailyVolume = day.volume;
    contract.hours!.push(
      useHours ? bars.map(([hour, b]): HourBar => ({ hour, open: b.open, high: b.high, low: b.low })) : null,
    );
  }
  notes.sessions = sessions.length;
  return sessions.length > 0 ? { month, contract, notes } : null;
}

/**
 * The same month with one more session after its last, at the last settlement
 * and with nothing traded. The rules build a session's levels from the
 * sessions before it, so this is where the coming session's levels are read.
 */
export function withComingSession(contract: ContractMonth, date: string): ContractMonth {
  const last = contract.sessions.at(-1);
  if (last === undefined || last >= date || date > contract.lastTrade) return contract;
  const price = contract.close.at(-1)!;
  return {
    ...contract,
    sessions: [...contract.sessions, date],
    open: [...contract.open, price],
    high: [...contract.high, price],
    low: [...contract.low, price],
    close: [...contract.close, price],
    volume: [...contract.volume, 0],
    hours: contract.hours && [...contract.hours, null],
  };
}

/** The first session that has not closed yet. */
export function comingSession(second: number): string {
  const today = sessionOf(second);
  return sessionEnd(today) > second ? today : businessDayFrom(addDays(today, 1));
}
