/**
 * Which contract months exist for each futures market, and the days that end
 * them: the last trading day and, where the buyer can be handed the goods, the
 * first notice day. Worked out from the exchanges' published rules, so no
 * date list has to be kept by hand. ref: SRC-047, approved table of 2026-12-30
 * (R-33, detail A12).
 *
 * The months are the ones that trade heavily. Gold's October and the odd
 * months of silver, copper, SOFR and the currencies are left out.
 */

import { dayNumber } from "./calendar";

const MONTH_CODES = "FGHJKMNQUVXZ";

interface MonthRule {
  /** Letters of the delivery months in use. */
  months: string;
  lastTrade: (year: number, month: number) => string;
  firstNotice?: (year: number, month: number) => string;
}

export interface ListedMonth {
  /** Market, month letter and four-digit year: "CLG2027". */
  name: string;
  symbol: string;
  code: string;
  year: number;
  lastTrade: string;
  firstNotice: string | null;
  /** The earlier of the two: no trade may be held into it. */
  deadline: string;
}

// ---- days -----------------------------------------------------------------

export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** 0 is Sunday. */
export function weekday(date: string): number {
  return new Date(dayNumber(date) * 86_400_000).getUTCDay();
}

function firstOf(year: number, month: number): string {
  // Months past December, or before January, run on into the next or last year.
  return new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
}

/** The nth given weekday of a month; n = 1 is the first. */
function nthWeekday(year: number, month: number, day: number, n: number): string {
  const first = firstOf(year, month);
  return addDays(first, ((day - weekday(first) + 7) % 7) + 7 * (n - 1));
}

/** Easter Sunday, by the usual Gregorian reckoning. */
function easter(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return `${year}-${String(Math.floor(n / 31)).padStart(2, "0")}-${String((n % 31) + 1).padStart(2, "0")}`;
}

/** A fixed-date holiday is kept on Friday when it falls on Saturday, on Monday when it falls on Sunday. */
function observed(date: string): string {
  const day = weekday(date);
  return day === 6 ? addDays(date, -1) : day === 0 ? addDays(date, 1) : date;
}

const holidaysByYear = new Map<number, Set<string>>();

function holidays(year: number): Set<string> {
  let days = holidaysByYear.get(year);
  if (!days) {
    const newYear = `${year}-01-01`;
    days = new Set([
      // New Year's Day on a Saturday isn't moved into the old year.
      weekday(newYear) === 6 ? newYear : observed(newYear),
      nthWeekday(year, 1, 1, 3),
      nthWeekday(year, 2, 1, 3),
      addDays(easter(year), -2),
      // May's last Monday is a week before June's first.
      addDays(nthWeekday(year, 6, 1, 1), -7),
      ...(year >= 2022 ? [observed(`${year}-06-19`)] : []),
      observed(`${year}-07-04`),
      nthWeekday(year, 9, 1, 1),
      nthWeekday(year, 11, 4, 4),
      observed(`${year}-12-25`),
    ]);
    holidaysByYear.set(year, days);
  }
  return days;
}

/** A weekday on which the exchanges settle. */
export function isBusinessDay(date: string): boolean {
  const day = weekday(date);
  return day !== 0 && day !== 6 && !holidays(+date.slice(0, 4)).has(date);
}

/** The date itself when it is a business day, else the next one. */
export function businessDayFrom(date: string): string {
  let d = date;
  while (!isBusinessDay(d)) d = addDays(d, 1);
  return d;
}

/** The date itself when it is a business day, else the one before it. */
function businessDayUntil(date: string): string {
  return isBusinessDay(date) ? date : moveBusinessDays(date, -1);
}

/** `count` business days after `date`, or before it when negative. */
export function moveBusinessDays(date: string, count: number): string {
  let d = date;
  for (let left = Math.abs(count); left > 0; ) {
    d = addDays(d, Math.sign(count));
    if (isBusinessDay(d)) left--;
  }
  return d;
}

const lastBusinessDay = (year: number, month: number) => moveBusinessDays(firstOf(year, month + 1), -1);
const firstBusinessDay = (year: number, month: number) => businessDayFrom(firstOf(year, month));
const thirdWednesday = (year: number, month: number) => nthWeekday(year, month, 3, 3);

// ---- the exchanges' rules ---------------------------------------------------

const QUARTERS = "HMUZ";
const noticeMonthBefore = (year: number, month: number) => lastBusinessDay(year, month - 1);

const TREASURY: MonthRule = {
  months: QUARTERS,
  lastTrade: (y, m) => moveBusinessDays(lastBusinessDay(y, m), -7),
  firstNotice: noticeMonthBefore,
};
const currency = (daysBefore: number): MonthRule => ({
  months: QUARTERS,
  lastTrade: (y, m) => moveBusinessDays(thirdWednesday(y, m), -daysBefore),
});
const metal = (months: string): MonthRule => ({
  months,
  lastTrade: (y, m) => moveBusinessDays(lastBusinessDay(y, m), -2),
  firstNotice: noticeMonthBefore,
});
const REFINED: MonthRule = { months: MONTH_CODES, lastTrade: noticeMonthBefore };

const RULES: Record<string, MonthRule> = {
  ZB: TREASURY,
  ZN: TREASURY,
  // Named for the month its three months of interest begin; it stops trading as they end.
  SR3: { months: QUARTERS, lastTrade: (y, m) => moveBusinessDays(thirdWednesday(y, m + 3), -1) },
  "6E": currency(2),
  "6S": currency(2),
  "6B": currency(2),
  "6J": currency(2),
  "6C": currency(1),
  ES: { months: QUARTERS, lastTrade: (y, m) => businessDayUntil(nthWeekday(y, m, 5, 3)) },
  GC: metal("GJMQZ"),
  SI: metal("HKNUZ"),
  HG: metal("HKNUZ"),
  // Three business days before the 25th of the month before; one more when the 25th isn't a business day.
  CL: {
    months: MONTH_CODES,
    lastTrade: (y, m) => {
      const day25 = addDays(firstOf(y, m - 1), 24);
      return moveBusinessDays(day25, isBusinessDay(day25) ? -3 : -4);
    },
  },
  HO: REFINED,
  RB: REFINED,
  KC: {
    months: "HKNUZ",
    lastTrade: (y, m) => moveBusinessDays(lastBusinessDay(y, m), -8),
    firstNotice: (y, m) => moveBusinessDays(firstBusinessDay(y, m), -7),
  },
  // Notice begins ten business days before the sixth business day of the month.
  CC: {
    months: "HKNUZ",
    lastTrade: (y, m) => moveBusinessDays(lastBusinessDay(y, m), -11),
    firstNotice: (y, m) => moveBusinessDays(firstBusinessDay(y, m), -5),
  },
  SB: { months: "HKNV", lastTrade: noticeMonthBefore },
  CT: {
    months: "HKNZ",
    lastTrade: (y, m) => moveBusinessDays(lastBusinessDay(y, m), -16),
    firstNotice: (y, m) => moveBusinessDays(firstBusinessDay(y, m), -5),
  },
};

export function listedMonth(symbol: string, year: number, code: string): ListedMonth {
  const rule = RULES[symbol];
  const month = MONTH_CODES.indexOf(code) + 1;
  if (!rule || month === 0 || !rule.months.includes(code)) throw new Error(`No ${symbol} contract month ${code}`);
  const lastTrade = rule.lastTrade(year, month);
  const firstNotice = rule.firstNotice?.(year, month) ?? null;
  return {
    name: `${symbol}${code}${year}`,
    symbol,
    code,
    year,
    lastTrade,
    firstNotice,
    deadline: firstNotice && firstNotice < lastTrade ? firstNotice : lastTrade,
  };
}

/** The next `count` months of a market still trading on `date`, nearest first. */
export function monthsFrom(symbol: string, date: string, count: number): ListedMonth[] {
  const out: ListedMonth[] = [];
  // A month can still trade after its own name has passed (SOFR, by a quarter), so start a year back.
  for (let year = +date.slice(0, 4) - 1; out.length < count; year++) {
    for (const code of RULES[symbol].months) {
      const month = listedMonth(symbol, year, code);
      if (month.lastTrade >= date && out.length < count) out.push(month);
    }
  }
  return out;
}

/**
 * SOFR's price step halves for its last four months: from the business day
 * after the Friday before the third Wednesday, four months before it ends.
 */
export function sofrFineTickFrom(month: ListedMonth): string {
  const end = MONTH_CODES.indexOf(month.code) + 1 + 3;
  return moveBusinessDays(addDays(thirdWednesday(month.year, end - 4), -5), 1);
}

/**
 * How many months of each market the feed reads, nearest first. Over April to
 * December 2026 no trade or roll outside SOFR would have used a month
 * further out than the fourth. Energy has a month every month, so it gets one more. SOFR's volume is spread
 * over three years of months.
 */
const MONTHS_READ: Record<string, number> = { SR3: 12, CL: 5, HO: 5, RB: 5 };

export function monthsToRead(symbol: string, date: string): ListedMonth[] {
  return monthsFrom(symbol, date, MONTHS_READ[symbol] ?? 4);
}
