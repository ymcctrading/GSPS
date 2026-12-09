/**
 * The surge lane of the trader's own paper options (owner, 2026-12-07: "gsps
 * identified whale activity (or a ground swell of buying interest/pressure/
 * volume), and/or spike in volatility ... take profit once volume begins to
 * dissipate"; 2026-12-09: "Build", paper first).
 * -----------------------------------------------------------------------------
 * - **Watch list.** The trader's armed share plans scoring Watch grade or
 *   better in the plan's direction: the stocks chosen the evening before
 *   (ref: SRC-003, the night-before selection, timed in the day).
 * - **Entry.** A surge on closed 1-minute bars in the plan's direction
 *   (`readSurge`/`isSurge`, `lib/intraday/surge.ts`: volume, pressure, move
 *   and range together), with the stock still on the right side of the
 *   plan's stop. A call for a bullish plan, a put for a bearish one. One surge
 *   contract per stock a session; the same open-count and time gates as the
 *   other lanes (`entryHold`).
 * - **Exit.** Volume fading from the surge's own peak (`isFade`), read from
 *   the bars since the buy, so nothing is stored but the lane's mark; and
 *   every exit the other lanes use (the plan's stop, half the cost, back to
 *   cost after +50%, the profit target), with the day's close-out: a surge is
 *   an intraday trade, sold before the bell.
 *
 * Paper only, owner only, like the rest of the trader (`isOwnerUserId`); off
 * with `SIM_SURGE_DISABLED=true`. It waits, saying so, until migration 0168
 * adds `sim_option_exits.entry_signal`. The thresholds are `SURGE`'s
 * engineering choices, to be tuned on this paper session; Watch grade (4 of
 * 9) is the score's own cutoff.
 *
 * Three-question basis: 1. The source calls volume "the driving power which
 * moves prices up or down" (ref: SRC-012, p. 11; tier A), so a move with its
 * volume behind it is entered and one whose volume has drained is left; the
 * direction and the stop are the plan's.
 * 2. No cycle claim: the windows are minutes of bars, so the periodicity
 * checklist does not apply. 3. Rhythm (the surge and its ebb) and Cause and
 * Effect (volume the cause, the move the effect). Creation: the plan's
 * direction ⊗ the minute's volume surge. Neither alone is a trade (a
 * direction with no push, a push with no plan); together they make a timed
 * entry with its own exit, the fade, which re-enters as the lane's exit.
 */

import type { Bar } from "@/lib/types";
import { SURGE, isFade, isSurge, readSurge, type Direction } from "@/lib/intraday/surge";

export function surgeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SIM_SURGE_DISABLED !== "true" && env.SIM_OPTIONS_DISABLED !== "true";
}

/** The lane's mark on its rows (`sim_option_exits.entry_signal`, migration 0168). */
export const SURGE_SIGNAL = "surge";

const MINUTE_MS = 60_000;

/**
 * The entry reading: a surge at the last closed bar in the plan's direction,
 * with the last close still on the right side of the plan's stop. Returns why
 * not, or null when it is a surge to buy.
 */
export function surgeEntryHold(bars: readonly Bar[], direction: Direction, stop: number | null): string | null {
  const r = readSurge(bars, direction);
  if (r == null) return "Not enough minute bars yet to read a surge.";
  if (!isSurge(r)) {
    return `No surge (volume ${r.volumeRatio.toFixed(1)}x, ${(r.pressure * 100).toFixed(0)}% with the trade, range ${r.rangeRatio.toFixed(1)}x).`;
  }
  const last = bars[bars.length - 1]?.c;
  if (stop != null && Number.isFinite(stop) && last != null) {
    if (direction === "long" ? !(last > stop) : !(last < stop)) return "The surge is past the plan's stop.";
  }
  return null;
}

/**
 * The surge's peak volume ratio since the buy: the highest reading at any bar
 * from the window that triggered the buy onward. Bars oldest first.
 */
export function surgePeakSince(bars: readonly Bar[], direction: Direction, openedAtMs: number): number {
  const from = openedAtMs - (SURGE.recent + 1) * MINUTE_MS;
  let peak = NaN;
  for (let i = SURGE.recent + SURGE.baseline; i < bars.length; i++) {
    if (Date.parse(bars[i].t) < from) continue;
    const r = readSurge(bars.slice(0, i + 1), direction);
    if (r && !(r.volumeRatio <= peak)) peak = r.volumeRatio;
  }
  return peak;
}

/** True when volume has faded from the surge's peak since the buy. */
export function surgeFaded(bars: readonly Bar[], direction: Direction, openedAtMs: number): boolean {
  const peak = surgePeakSince(bars, direction, openedAtMs);
  return isFade(readSurge(bars, direction), peak);
}

/** Today's regular session start (9:30 AM New York) for `now`, as a Date. */
export function sessionStart(now: Date): Date {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  // New York's offset at noon that day (EST -5, EDT -4).
  const noonUtc = new Date(`${ymd}T12:00:00Z`);
  const nyNoon = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(noonUtc));
  const offsetHours = 12 - nyNoon;
  return new Date(Date.parse(`${ymd}T09:30:00Z`) + offsetHours * 3_600_000);
}

/**
 * Today's closed 1-minute bars usable at `now` (the feed's delay kept,
 * `lib/data/timeliness.ts`), keyed by symbol. Regular session only.
 */
export async function readMinuteBars(symbols: readonly string[], now: Date): Promise<Map<string, Bar[]>> {
  const out = new Map<string, Bar[]>();
  if (symbols.length === 0) return out;
  const [{ getMarketDataProvider }, { availableBars, resolveFeedPolicy }] = await Promise.all([
    import("@/lib/data/provider"),
    import("@/lib/data/timeliness"),
  ]);
  const provider = getMarketDataProvider();
  if (!provider.fetchBarsBatch) return out;
  const feed = resolveFeedPolicy({ assetClass: "us_equity", isLive: provider.isLive, source: provider.name });
  const raw = await provider.fetchBarsBatch([...symbols], "1Min", sessionStart(now), new Date(now.getTime() - feed.contractualDelayMs), "us_equity");
  for (const s of symbols) {
    const usable = availableBars(raw.get(s.toUpperCase()) ?? raw.get(s) ?? [], {
      timeframe: "1Min",
      assetClass: "us_equity",
      delayMs: feed.contractualDelayMs,
      evaluatedAt: now,
    });
    out.set(s.toUpperCase(), usable);
  }
  return out;
}
