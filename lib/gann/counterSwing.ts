/**
 * The swing against a side, read at its buying point: how long it has run,
 * whether its extreme has held, and whether volume dried up on it (replay
 * study only; 2026-12-10, the two-sided reading).
 *
 * A buy is taken on the reaction, not after the advance has resumed, and a
 * sale on the rally:
 *
 *   - "in bull markets reactions last 2-3 weeks, buy after a 2-3 week
 *     reaction once it holds 2-3 days"; the selling points are the mirror,
 *     "bear-market rallies last 2-3 weeks, sell at the end of the second or
 *     third week" (ref: SRC-004 Ch. VII Rules 3 and 4, pp. 46-47);
 *   - a secondary reaction on decreasing volume after the first advance
 *     signals higher levels, and a secondary rally on decreasing volume after
 *     a sharp decline marks the final top (ref: SRC-004 Ch. VI, culmination
 *     rules 1 and 4, pp. 39-40; Ch. VII Rule 7, p. 48).
 *
 * For a buy the swing against it runs from the highest high of the last
 * `SWING_WINDOW` sessions; for a sale, from the lowest low. Engineering
 * choices, labelled: the window, "2-3 weeks" as 10 to 17 sessions (three
 * weeks and the 2-3 days it holds), "holds 2-3 days" as two sessions or more
 * since the swing's extreme with the last close back off it, and the volume
 * before the swing as the 20 sessions up to its start.
 *
 * Reads only the bars it is given: pass closed sessions.
 */

import type { Bar } from "@/lib/types";

export const SWING_WINDOW = 30;
export const SWING_MIN_SESSIONS = 10;
export const SWING_MAX_SESSIONS = 17;
export const SWING_HELD_SESSIONS = 2;
const BEFORE_SWING_SESSIONS = 20;

export interface CounterSwing {
  /** Sessions since the swing against the side began. */
  sessions: number;
  /** Sessions since the swing's extreme (the reaction low for a buy). */
  heldSessions: number;
  /** Ran 2-3 weeks and its extreme has held 2-3 days. */
  timed: boolean;
  /** Mean volume on the swing below the mean volume before it. Null without volume. */
  volumeDrying: boolean | null;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function readCounterSwing(daily: Bar[], side: "bullish" | "bearish"): CounterSwing | null {
  const n = daily.length;
  if (n < SWING_WINDOW) return null;
  const from = n - SWING_WINDOW;
  const long = side === "bullish";
  // The swing begins at the window's highest high (lowest low, for a sale): the last one on a tie.
  let start = from;
  for (let i = from; i < n; i++) {
    if (long ? daily[i].h >= daily[start].h : daily[i].l <= daily[start].l) start = i;
  }
  const sessions = n - 1 - start;
  if (sessions < 1) return { sessions, heldSessions: 0, timed: false, volumeDrying: null };
  let extreme = start + 1;
  for (let i = start + 1; i < n; i++) {
    if (long ? daily[i].l <= daily[extreme].l : daily[i].h >= daily[extreme].h) extreme = i;
  }
  const heldSessions = n - 1 - extreme;
  const last = daily[n - 1];
  const offExtreme = long ? last.c > daily[extreme].l : last.c < daily[extreme].h;
  const timed =
    sessions >= SWING_MIN_SESSIONS && sessions <= SWING_MAX_SESSIONS && heldSessions >= SWING_HELD_SESSIONS && offExtreme;
  const swingVolume = mean(daily.slice(start + 1).map((b) => b.v));
  const beforeVolume = mean(daily.slice(Math.max(0, start - BEFORE_SWING_SESSIONS + 1), start + 1).map((b) => b.v));
  const volumeDrying = Number.isFinite(swingVolume) && beforeVolume > 0 ? swingVolume < beforeVolume : null;
  return { sessions, heldSessions, timed, volumeDrying };
}
