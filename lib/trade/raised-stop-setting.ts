/**
 * A member's own raised stop on their paper stock buys (owner, 2026-12-29:
 * "Users should be given the option to test and set their own parameters
 * however."). The approved rule table, row by row:
 *   - A switch, off at first, for every member on every tier.
 *   - Two numbers: the start (1/4, 1/2, 3/4 or 1 times the stock's normal
 *     daily range) and the share of the best gain kept (1/4, 1/2 or 3/4).
 *   - It covers trades the member places. The auto-trader keeps the tier's
 *     start and half the gain (`lib/trade/profit-lock.ts`).
 *   - A change applies to new trades: a trade takes the setting that stood at
 *     its fill (`raisedStopAt`), so the changes are kept with their times.
 *   - Paper only.
 *
 * Stored under `settings.prefs.gannRules.raisedStopHistory`, written by the
 * server only (`/api/settings/raised-stop`). Pure, and safe in the browser.
 *
 * Basis: ref: SRC-005 ch. II (raise the stop once a profit shows); the choices
 * are engineering ones the owner approved. No periodicity claim. Cause and
 * Effect: the member sees what a number did on their own trades before using it.
 */

export const RAISED_STOP_STARTS = [0.25, 0.5, 0.75, 1] as const;
export const RAISED_STOP_KEEPS = [0.25, 0.5, 0.75] as const;

export interface RaisedStopNumbers {
  /** Share of the stock's normal daily range the trade must be ahead by. */
  start: (typeof RAISED_STOP_STARTS)[number];
  /** Share of the best gain the stop keeps. */
  keep: (typeof RAISED_STOP_KEEPS)[number];
}

/** The numbers when both are among the choices; null otherwise. */
export function readRaisedStopNumbers(raw: unknown): RaisedStopNumbers | null {
  if (raw == null || typeof raw !== "object") return null;
  const { start, keep } = raw as Record<string, unknown>;
  return RAISED_STOP_STARTS.includes(start as never) && RAISED_STOP_KEEPS.includes(keep as never)
    ? { start: start as RaisedStopNumbers["start"], keep: keep as RaisedStopNumbers["keep"] }
    : null;
}

export interface RaisedStopChange {
  /** ISO time of the change. */
  since: string;
  /** The numbers switched on, or null when switched off. */
  numbers: RaisedStopNumbers | null;
}

/** The most changes kept; a trade stores its own numbers at the fill, so older ones aren't needed. */
export const RAISED_STOP_HISTORY_MAX = 20;

/** The stored changes, oldest first. One that can't be read counts as switched off. */
export function readRaisedStopHistory(raw: unknown): RaisedStopChange[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is { since: string; numbers?: unknown } => !!c && typeof c === "object" && typeof c.since === "string" && Number.isFinite(Date.parse(c.since)))
    .map((c) => ({ since: c.since, numbers: readRaisedStopNumbers(c.numbers) }))
    .slice(-RAISED_STOP_HISTORY_MAX);
}

/** The numbers that stood at `at` (ISO), or null when the switch was off. */
export function raisedStopAt(history: readonly RaisedStopChange[], at: string): RaisedStopNumbers | null {
  const t = Date.parse(at);
  let numbers: RaisedStopNumbers | null = null;
  for (const c of history) if (Date.parse(c.since) <= t) numbers = c.numbers;
  return numbers;
}

/** The history with a change added, when it changes anything. */
export function withRaisedStopChange(history: readonly RaisedStopChange[], numbers: RaisedStopNumbers | null, now: Date): RaisedStopChange[] {
  const last = history.at(-1)?.numbers ?? null;
  if (last?.start === numbers?.start && last?.keep === numbers?.keep) return [...history];
  return [...history, { since: now.toISOString(), numbers }].slice(-RAISED_STOP_HISTORY_MAX);
}
