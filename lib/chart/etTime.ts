/**
 * Chart time labels in New York time, 12-hour clock (owner, 2026-12-23:
 * "Change time to 12 hr format, as well as est").
 *
 * The chart library labels a UNIX timestamp in UTC unless told otherwise, so a
 * 12:03 PM ET candle read "17:03". Every chart passes its time labels through
 * these formatters, so the axis, the crosshair and the candle readout all show
 * the same New York clock whatever the viewer's device zone is.
 *
 * Only display: bars, plans and decisions keep their UTC timestamps.
 */

const ET = "America/New_York";

const TIME_12H = new Intl.DateTimeFormat("en-US", {
  timeZone: ET,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const DAY = new Intl.DateTimeFormat("en-US", { timeZone: ET, day: "numeric" });
const MONTH = new Intl.DateTimeFormat("en-US", { timeZone: ET, month: "short" });
const YEAR = new Intl.DateTimeFormat("en-US", { timeZone: ET, year: "numeric" });
const DATE_SHORT = new Intl.DateTimeFormat("en-US", {
  timeZone: ET,
  month: "short",
  day: "numeric",
});
const DATE_FULL = new Intl.DateTimeFormat("en-US", {
  timeZone: ET,
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** The library's tick-mark kinds (lightweight-charts `TickMarkType`). */
export const TICK_YEAR = 0;
export const TICK_MONTH = 1;
export const TICK_DAY_OF_MONTH = 2;
export const TICK_TIME = 3;
export const TICK_TIME_WITH_SECONDS = 4;

/**
 * Seconds since the epoch from the library's `Time`, which is a UNIX
 * timestamp, an ISO day string or a business-day object. Null when unreadable.
 */
export function timeToSeconds(time: unknown): number | null {
  if (typeof time === "number") return Number.isFinite(time) ? time : null;
  if (typeof time === "string") {
    const ms = Date.parse(time.length === 10 ? `${time}T12:00:00Z` : time);
    return Number.isFinite(ms) ? ms / 1000 : null;
  }
  if (time && typeof time === "object") {
    const { year, month, day } = time as { year?: number; month?: number; day?: number };
    if (typeof year === "number" && typeof month === "number" && typeof day === "number") {
      // Noon UTC is the same calendar day in New York.
      return Date.UTC(year, month - 1, day, 12) / 1000;
    }
  }
  return null;
}

/** "12:03 PM" in New York. */
export function etClock(sec: number): string {
  return TIME_12H.format(new Date(sec * 1000));
}

/** Axis tick label in New York time, 12-hour clock. */
export function etTickMark(time: unknown, tickMarkType: number): string | null {
  const sec = timeToSeconds(time);
  if (sec == null) return null;
  const d = new Date(sec * 1000);
  switch (tickMarkType) {
    case TICK_YEAR:
      return YEAR.format(d);
    case TICK_MONTH:
      return MONTH.format(d);
    case TICK_DAY_OF_MONTH:
      return DAY.format(d);
    case TICK_TIME:
    case TICK_TIME_WITH_SECONDS:
      return TIME_12H.format(d);
    default:
      return null;
  }
}

/**
 * Crosshair label in New York time: "Dec 23, 2026 12:03 PM" on an intraday
 * chart, "Dec 23, 2026" on a daily or longer one.
 */
export function etCrosshair(time: unknown, intraday: boolean): string {
  const sec = timeToSeconds(time);
  if (sec == null) return "";
  const d = new Date(sec * 1000);
  return intraday ? `${DATE_FULL.format(d)} ${TIME_12H.format(d)}` : DATE_FULL.format(d);
}

/** Readout stamp date in New York: "Dec 23" or, with the year, "Dec 23, 2026". */
export function etDate(sec: number, withYear: boolean): string {
  const d = new Date(sec * 1000);
  return withYear ? DATE_FULL.format(d) : DATE_SHORT.format(d);
}
