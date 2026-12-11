/**
 * E3 (MANIFEST-E, 2026-12-11), replay study only, never live: the research
 * entry of EXP-003/EXP-005 read inside the replay so it meets every gate the
 * production entry meets. The buy is the next open after a one-bar swing low
 * is confirmed, when that low is at or under the prior swing low (within 1%)
 * while on-balance volume is higher at it (EXP-003's "flow" condition, a
 * research input from outside the method, kept to this study); the stop is
 * 2 points under the low (EXP-005 P2). Nothing on the live path imports this.
 *
 * Read at a session's arm (the daily bars before the session, last = the
 * candidate low): the low is confirmed only by the session's own closed bar
 * trading above it, which the replay checks when it fires.
 */
import type { Bar } from "@/lib/types";
import { pricePoint } from "@/lib/gann/pointScale";
import type { GannEntryTrigger } from "@/lib/gann/entryTrigger";

export const RESEARCH_LOW_STOP_POINTS = 2;
export const RESEARCH_LOW_PRIOR_TOLERANCE = 1.01;

export function researchLowTrigger(daily: Bar[]): GannEntryTrigger | null {
  const n = daily.length;
  if (n < 30) return null;
  const c = n - 1; // the candidate low; the session's closed bar confirms it
  if (!(daily[c].l < daily[c - 1].l)) return null;
  // On-balance volume through each bar.
  const obv: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) obv[i] = obv[i - 1] + (daily[i].c > daily[i - 1].c ? daily[i].v : daily[i].c < daily[i - 1].c ? -daily[i].v : 0);
  // The prior confirmed one-bar swing low, and the last confirmed swing high.
  let prior = -1;
  for (let i = c - 2; i >= 1; i--) if (daily[i].l < daily[i - 1].l && daily[i].l < daily[i + 1].l) { prior = i; break; }
  if (prior < 0) return null;
  if (!(daily[c].l <= daily[prior].l * RESEARCH_LOW_PRIOR_TOLERANCE)) return null;
  if (!(obv[c] > obv[prior])) return null;
  let high = -1;
  for (let i = c - 1; i >= 1; i--) if (daily[i].h > daily[i - 1].h && daily[i].h > daily[i + 1].h) { high = i; break; }
  if (high < 0 || !(daily[high].h > daily[c].l)) return null;
  const low = daily[c].l;
  const stop = low - RESEARCH_LOW_STOP_POINTS * pricePoint(daily[c].c);
  if (!(stop > 0) || !(daily[c].c > stop)) return null;
  const pivot = { index: c, price: low, kind: "bottom" as const };
  return {
    kind: "hold",
    direction: "bullish",
    triggerPrice: daily[c].c,
    stopPrice: stop,
    pivot,
    level: low,
    reactionEntry: daily[c].c,
    reactionStop: stop,
    protectivePivot: pivot,
    held: false,
    crossedAt: null,
    swingDays: 1,
    source: "swing",
    formedAt: daily[c].t,
  };
}
