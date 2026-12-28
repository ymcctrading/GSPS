/**
 * US market session detection (America/New_York), holiday-agnostic.
 *
 * Extended hours per Alpaca: pre-market 04:00–09:30 ET, regular 09:30–16:00 ET,
 * after-hours 16:00–20:00 ET. Weekends are closed. Crypto trades 24/7 and is
 * always reported as "regular".
 */

import type { AssetClass } from "@/lib/types";
import { isEarlyClose, isMarketHoliday } from "@/lib/market/calendar";

export type MarketSession = "pre" | "regular" | "post" | "closed";

const OPEN = 9 * 60 + 30; // 09:30 ET
const CLOSE = 16 * 60; //   16:00 ET
const EARLY_CLOSE = 13 * 60; // 13:00 ET, an NYSE early close (`isEarlyClose`)
const PRE_OPEN = 4 * 60; //  04:00 ET
const POST_CLOSE = 20 * 60; // 20:00 ET

/**
 * `YYYY-MM-DD` in America/New_York — the trading date a moment belongs to.
 *
 * This, not the UTC date, is what a scan is "for". The two disagree between
 * 20:00 ET and midnight, which is exactly when someone re-runs the scan after
 * the close: a UTC date would file that run under tomorrow, and tomorrow would
 * then open showing last night's levels as though they were current.
 */
// One formatter for every call: building an Intl.DateTimeFormat costs far
// more than formatting with one, and the volume readings call this per bar.
const ET_DATE_KEY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Formatting is still the cost once the formatter is shared, and the replay
// keys the same bar instants over and over; each instant is formatted once
// (bounded, cleared when full). Speed only: same output.
const ET_DATE_KEY_CACHE_LIMIT = 200_000;
const etDateKeys = new Map<number, string>();

export function etDateKey(date: Date = new Date()): string {
  const ms = date.getTime();
  let key = etDateKeys.get(ms);
  if (key === undefined) {
    if (etDateKeys.size >= ET_DATE_KEY_CACHE_LIMIT) etDateKeys.clear();
    key = ET_DATE_KEY.format(date);
    etDateKeys.set(ms, key);
  }
  return key;
}

// One formatter for every call, as `ET_DATE_KEY` above: the intraday scan calls
// this per bar, and building the formatter each time was most of its cost.
const ET_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  weekday: "short",
});

// As `etDateKey`: the intraday replay reads the same bar instants at every
// scan step, so each instant is formatted once (bounded, cleared when full).
// Speed only: same output. Callers get a copy, so the cache can't be changed.
const etPartsCache = new Map<number, { minutes: number; weekday: number }>();

/** Minutes-since-midnight and weekday (0=Sun…6=Sat) in America/New_York. */
export function etParts(date: Date = new Date()): { minutes: number; weekday: number } {
  const ms = date.getTime();
  let read = etPartsCache.get(ms);
  if (read === undefined) {
    if (etPartsCache.size >= ET_DATE_KEY_CACHE_LIMIT) etPartsCache.clear();
    read = formatEtParts(date);
    etPartsCache.set(ms, read);
  }
  return { minutes: read.minutes, weekday: read.weekday };
}

function formatEtParts(date: Date): { minutes: number; weekday: number } {
  const parts = ET_PARTS.formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0; // some runtimes emit "24" for midnight
  const minute = Number(get("minute"));
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { minutes: hour * 60 + minute, weekday: weekdayMap[get("weekday")] ?? 0 };
}

/**
 * Classify a moment for US equities. A full-day market holiday is closed all
 * day, as the scheduled scans already read it (`lib/market/calendar.ts`). On
 * an NYSE early close (`isEarlyClose`) the regular session ends at 1:00 PM and
 * the after-hours session runs from there; it had read as a full session after
 * the calendar learnt its early closes (audit T-10, 2026-10-28).
 */
export function equitySession(date: Date = new Date()): MarketSession {
  const { minutes, weekday } = etParts(date);
  if (weekday === 0 || weekday === 6) return "closed";
  const day = etDateKey(date);
  if (isMarketHoliday(day)) return "closed";
  const close = isEarlyClose(day) ? EARLY_CLOSE : CLOSE;
  if (minutes >= OPEN && minutes < close) return "regular";
  if (minutes >= PRE_OPEN && minutes < OPEN) return "pre";
  if (minutes >= close && minutes < POST_CLOSE) return "post";
  return "closed";
}

/** Currencies open and close the week at 17:00 New York time (minutes since midnight). */
export const FX_TURN_MINUTES = 17 * 60;

/** True between Sunday 17:00 and Friday 17:00 New York time (`lib/market/fxSession.ts`). */
export function isFxOpen(at: Date = new Date()): boolean {
  const { minutes, weekday } = etParts(at);
  if (weekday === 6) return false;
  if (weekday === 0) return minutes >= FX_TURN_MINUTES;
  if (weekday === 5) return minutes < FX_TURN_MINUTES;
  return true;
}

/** Session for any asset class (crypto is always "regular"; currencies are, all week). */
export function marketSession(assetClass: AssetClass, date: Date = new Date()): MarketSession {
  if (assetClass === "forex") return isFxOpen(date) ? "regular" : "closed";
  return assetClass === "crypto" ? "regular" : equitySession(date);
}

/** Classify a single bar's timestamp — used to shade extended-hours candles. */
export function barSession(isoTimestamp: string, assetClass: AssetClass): MarketSession {
  if (assetClass === "crypto" || assetClass === "forex") return "regular";
  return equitySession(new Date(isoTimestamp));
}

export function isExtended(session: MarketSession): boolean {
  return session === "pre" || session === "post";
}

/**
 * The most recent US-equities market close (16:00 ET) at or before `date`,
 * as a UTC instant. Weekends are skipped, like the rest of this module;
 * holidays are not, since nothing here has a holiday calendar to check
 * against — a holiday shows as an ordinary weekday close that never actually
 * happened, which only ever makes retention *more* generous (see
 * `lib/portfolio/prune.ts`), never less.
 *
 * Walks backward by day rather than computing the offset directly, since ET
 * is only ever -4 or -5 UTC and DST transitions make that offset unsafe to
 * hardcode.
 */
export function mostRecentClose(date: Date = new Date()): Date {
  const cursor = new Date(date);
  for (let daysBack = 0; daysBack < 10; daysBack++) {
    const { weekday } = etParts(cursor);
    if (weekday !== 0 && weekday !== 6 && !isMarketHoliday(etDateKey(cursor))) {
      const closeToday = closeInstantFor(cursor);
      if (closeToday.getTime() <= date.getTime()) return closeToday;
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  // Unreachable in practice (would require 10 consecutive weekend days).
  return cursor;
}

/**
 * The next US-equities close (16:00 ET) after `date`, skipping weekends and
 * the full-day holidays the calendar knows. A "day" alert lasts until then.
 */
export function nextClose(date: Date = new Date()): Date {
  const cursor = new Date(date);
  for (let daysAhead = 0; daysAhead < 10; daysAhead++) {
    const { weekday } = etParts(cursor);
    if (weekday !== 0 && weekday !== 6 && !isMarketHoliday(etDateKey(cursor))) {
      const close = closeInstantFor(cursor);
      if (close.getTime() > date.getTime()) return close;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cursor;
}

/**
 * The regular close (16:00 ET, or 13:00 ET on an NYSE early close) of the ET
 * trading date `dateKey` ("YYYY-MM-DD"), as a UTC instant. An equity option
 * stops trading then on its expiration date, so the options greeks measure
 * time to expiry to this instant (`lib/options/greeks.ts#yearsToExpiry`).
 */
export function etCloseInstantOn(dateKey: string): Date {
  const probe = new Date(`${dateKey}T16:00:00Z`);
  const { minutes: probeEtMinutes } = etParts(probe);
  const offsetMinutes = probeEtMinutes - CLOSE;
  const close = isEarlyClose(dateKey) ? EARLY_CLOSE : CLOSE;
  return new Date(probe.getTime() - offsetMinutes * 60_000 - (CLOSE - close) * 60_000);
}

/** 16:00 ET on the same ET calendar day as `date`, as a UTC instant. */
function closeInstantFor(date: Date): Date {
  const key = etDateKey(date); // "YYYY-MM-DD" in ET
  // ET offset for this date: compare a fixed UTC instant on this date against
  // its ET wall-clock rendering to derive the current offset (handles DST).
  const probe = new Date(`${key}T16:00:00Z`);
  const { minutes: probeEtMinutes } = etParts(probe);
  const offsetMinutes = probeEtMinutes - CLOSE; // e.g. -4*60 (EDT) or -5*60 (EST) from 16:00Z
  return new Date(probe.getTime() - offsetMinutes * 60_000);
}

export function sessionLabel(session: MarketSession): string {
  switch (session) {
    case "pre":
      return "Pre-market";
    case "regular":
      return "Market open";
    case "post":
      return "After hours";
    case "closed":
      return "Market closed";
  }
}
