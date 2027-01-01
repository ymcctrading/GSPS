/** Session dates as "YYYY-MM-DD", which sort and compare as text. */

/** Whole days since 1970-01-01. */
export function dayNumber(date: string): number {
  return Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / 86_400_000;
}

/** One number per Monday-to-Sunday week. 1970-01-01 was a Thursday. */
export function weekNumber(date: string): number {
  return Math.floor((dayNumber(date) + 3) / 7);
}

/**
 * Weekdays from `date` up to, not including, `deadline`; zero or less once the
 * deadline is reached. Holidays are not taken out, so the count is always
 * known in advance.
 */
export function weekdaysLeft(date: string, deadline: string): number {
  const weekdaysBefore = (day: number) => {
    const fromMonday = day + 3;
    const week = Math.floor(fromMonday / 7);
    return 5 * week + Math.min(fromMonday - 7 * week, 5);
  };
  return weekdaysBefore(dayNumber(deadline)) - weekdaysBefore(dayNumber(date));
}
