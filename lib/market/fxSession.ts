/**
 * The currency market's day and week (owner, 2026-12-25: "Crypto first, then
 * private forex"). Spot forex has no exchange: it trades from Sunday 17:00 to
 * Friday 17:00 New York time, and its day turns at 17:00 (`fx_24x5` in
 * `lib/instruments/spec.ts`). So Tuesday's bar runs from Monday 17:00 to
 * Tuesday 17:00, daylight saving included. Market convention, an engineering
 * choice: the method's own texts don't settle a currency day.
 *
 * Not modelled: a dealer's short pause around 17:00, and its holiday hours
 * (Christmas, New Year), which it sets itself each year. A caller that needs
 * a live price checks the price's own age as well as `isFxOpen`.
 */

import { etDateKey, etParts } from "@/lib/market/session";

/** The day turns at 17:00 New York time (minutes since midnight). */
const TURN = 17 * 60;
const DAY_MS = 24 * 3600 * 1000;

/** The calendar date `days` after a `YYYY-MM-DD` key. */
export function addDays(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** True between Sunday 17:00 and Friday 17:00 New York time. */
export function isFxOpen(at: Date = new Date()): boolean {
  const { minutes, weekday } = etParts(at);
  if (weekday === 6) return false;
  if (weekday === 0) return minutes >= TURN;
  if (weekday === 5) return minutes < TURN;
  return true;
}

/**
 * The forex day (`YYYY-MM-DD`, always a weekday) a moment belongs to. From
 * 17:00 it is the next day's; the closed weekend belongs to Monday, the day
 * that opens next.
 */
export function fxTradeDate(at: Date = new Date()): string {
  const calendar = etDateKey(at);
  const key = etParts(at).minutes >= TURN ? addDays(calendar, 1) : calendar;
  const weekday = new Date(`${key}T00:00:00Z`).getUTCDay();
  return weekday === 6 ? addDays(key, 2) : weekday === 0 ? addDays(key, 1) : key;
}

/** 17:00 New York time on a calendar date, as an instant. */
function turnOn(dateKey: string): Date {
  // 22:00 UTC is 17:00 in winter and 18:00 in summer, never another date.
  const probe = new Date(`${dateKey}T22:00:00Z`);
  return new Date(probe.getTime() - (etParts(probe).minutes - TURN) * 60_000);
}

/** When a forex day opens: 17:00 New York time the evening before. */
export function fxDayOpen(tradeDate: string): Date {
  return turnOn(addDays(tradeDate, -1));
}

/** When a forex day closes: 17:00 New York time on its own date. */
export function fxDayClose(tradeDate: string): Date {
  return turnOn(tradeDate);
}
