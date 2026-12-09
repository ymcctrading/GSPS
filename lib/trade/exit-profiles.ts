/**
 * Exit profiles: three ways a trade bought at the plan's levels can leave,
 * matched to three kinds of member (project owner, 2026-12-08).
 * -----------------------------------------------------------------------------
 * The owner's aims, in his words: cautious members (Novice, Pro) want
 * "smaller, yet consistent wins" at a win rate "around 70-90%"; aggressive
 * members (Expert, Wall Street) want "big wins", 25-40% with a "2-5+" win/loss
 * ratio; small accounts want the "goldilocks zone", about 63% with a 1.8-2.5
 * minimum ratio. Partial profit is preferred, and "when volume and volatility
 * confirm and the stop is already at TP1, skipping TP1 and taking the first
 * profit at TP2 is fine".
 *
 * Each profile's numbers are the variant EXP-006 chose on 2018-2023 by a rule
 * written before the run (project files `indicator-test/EXP-006-manifest.md`
 * and `exp006-result.md`): reaction-low entry, 822 large caps, costs in.
 *   - cautious:   72% wins, win/loss ratio 0.42 (2024-26: 69%, 0.48).
 *   - aggressive: 29% wins, ratio 3.11 (2024-26: 27%, 3.37).
 *   - goldilocks: 46% wins, ratio 1.42 (2024-26: 44%, 1.53). No variant
 *     reached the owner's 63% and 1.8 together; this is the closest by the
 *     frozen rule, and the owner decides whether it ships.
 * These are measured records for the owner, never member-facing performance
 * claims (AGENTS.md "Forward-looking claims"; project rule "Only the real").
 *
 * TP1, TP2 and the MTP are not fixed targets (owner, 2026-12-08): "just
 * providing points where price is most likely to return before pivoting or
 * reversing". A profile reduces the position at, or locks the entry at, those
 * reaction zones; the trade is never expected to end there.
 *
 * All-time highs (owner, 2026-12-08: "when price is experiencing all time
 * highs, defer to Gann's rules on entry and exits"): a long whose fill is at
 * or above the highest high before it gets no profile at all, and any
 * profile level above that prior high is dropped, so in all-time-high ground
 * the trade runs on the live structure exit alone. With no resistance
 * overhead there is no zone to reduce at (ref: SRC-001 Ch. 7, "let the
 * trailed stop be caught"). Shorts are unchanged: the owner named highs.
 *
 * Every profile keeps the method's own stop underneath it: the protective
 * stop still moves on the structure rules (`lib/gann/exitRules.ts`), break-even
 * after 3 points included (ref: SRC-005 pp. 16-26), and a profile can only
 * tighten it, never loosen it. What a profile adds is where part of the
 * position is banked, and how early the entry is locked. The method itself
 * fixes no profit objective (ref: SRC-002; ref: SRC-004 p. 8); the partials
 * are the owner's departure from that for members who want the win banked,
 * as the Protect profits switch is (`lib/trade/protocol-exit.ts`).
 *
 * Foundations check (three-question mandate): (1) the stop and trail are the
 * method's (refs above; tier A); the partial levels are the owner's rule and
 * the R multiples an engineering stand-in measured in EXP-006. (2) No
 * periodicity claim, so the cycle checklist does not apply. (3) Polarity:
 * the banked part and the running part are one trade's two poles; Cause and
 * Effect: every exit names its cause. (4) Creation: goldilocks pairs the
 * cautious pole with the aggressive one; measured, it is a mixture (it earns
 * what aggressive earns with a higher win rate), not a third that beats both.
 *
 * Restored (owner, 2026-12-08 12:29 PM ET: "I'd prefer to revert to our
 * previous agreeive [aggressive] passive and goldilocks zone win percentages",
 * and "we determined yesterday that exits weren't the issue, entries were"):
 * the three defaults are EXP-006's chosen rules exactly, as EXP-008 walked
 * them on the production entries (project files
 * `indicator-test/exp008-tight/REPORT.md`): cautious = A-ref (half halfway to
 * TP1, the rest at TP1, the entry locked after 3 points or at that first
 * sale); goldilocks = G2 (lock at 1R, half at 1.5R, weekly trail); aggressive
 * = B-ref (lock after 3 points, weekly trail; nothing sold early). The
 * stepped exit (TP1, TP2, MTP with the skip rule) is a fourth profile any tier
 * may pick. The win rates above came with EXP-006's own entry and point stop;
 * on the production entries, longs, 2018-23 then 2024-26 (EXP-008):
 * cautious 48%/1.21/+0.037R then 48%/1.32/+0.064R; goldilocks 34%/2.24/
 * +0.064R then 33%/2.40/+0.087R; aggressive 31%/2.36/+0.073R then 30%/2.55/
 * +0.093R; the live exit 32.5%/2.41/+0.047R then 31.6%/2.50/+0.050R. The
 * entry is the open work.
 *
 * Status: live on paper and on the owner's live account (2026-12-09). Each
 * new plan carries the member's own pick, read from the automation dial
 * (`exitProfileForDial`), when the tier allows it, else the tier's default
 * (`lib/entitlements/policy.ts`, `exitProfiles`); the owner's two accounts
 * start on cautious (owner, 2026-12-09: "switch my tier default to passive,
 * or at least moderate (which should be named Goldilocks Zone). so that we
 * can take partial profit").
 *
 * Pure and client-safe: no method names in any string here.
 */

import { pricePoint } from "@/lib/gann/pointScale";

/**
 * Whether the owner's live account trades by a profile (owner, 2026-12-09:
 * "I just moved my default exit to passive for live. More wins to steadily
 * build the account"). The live account copies the simulator's positions
 * (`lib/brokers/paper-mirror.ts`), reductions included, so the profile on the
 * simulator's plan is the profile the live account trades by. Members' own
 * live path stays on paper (`AUTONOMOUS_PROVING_PERIOD`).
 */
export const EXIT_PROFILES_LIVE = true;

export type ExitProfileId = "cautious" | "goldilocks" | "aggressive" | "stepped";

export const EXIT_PROFILE_IDS: readonly ExitProfileId[] = ["cautious", "goldilocks", "aggressive", "stepped"];

/**
 * A price a profile acts at: the plan's TP1, TP2 or MTP; a fraction of the
 * way from the entry to TP1; a multiple of the trade's risk past the entry;
 * or a number of points past the entry (`pricePoint` at the entry price).
 */
export type ProfileLevel =
  | { kind: "plan_tp1" }
  | { kind: "plan_tp2" }
  | { kind: "plan_mtp" }
  | { kind: "tp1_fraction"; f: number }
  | { kind: "risk_multiple"; r: number }
  | { kind: "points"; n: number };

export interface ProfilePartial {
  at: ProfileLevel;
  /** Share of the ORIGINAL position that leaves here. A leg at the MTP closes what is left. */
  fraction: number;
}

export interface ExitProfile {
  id: ExitProfileId;
  /** Member-facing name. */
  label: string;
  /** Member-facing one-line description, in public trading vocabulary. */
  summary: string;
  /** Partial exits in the order price reaches them. Empty: the whole position runs on the trailing stop. */
  partials: readonly ProfilePartial[];
  /**
   * Where the rest of the position leaves. Absent: at the MTP when a partial
   * names it, otherwise nowhere (the rest runs on the stops).
   */
  closeAt?: ProfileLevel;
  /**
   * Once the best price has reached this level (the nearest, when several),
   * the stop is never behind the entry. Null: only the structure stop's own
   * break-even step acts.
   */
  breakEvenAt: ProfileLevel | readonly ProfileLevel[] | null;
  /**
   * Once the stop is at or past the entry, it also trails `points` points
   * under the lowest low (over the highest high, short) of the last
   * `sessions` completed sessions, and only ever tightens. Null: none.
   */
  trail: { points: number; sessions: number } | null;
  /**
   * The owner's skip rule: when the first partial is reached and volume and
   * volatility confirm (`firstPartialConfirmed`), nothing is sold there; the
   * stop moves to that level on the whole position and the first profit is
   * taken at the next level.
   */
  skipFirstPartialWhenConfirmed: boolean;
  /** At all-time highs the live structure exit decides (see the header). True on every profile. */
  deferAtAllTimeHigh: boolean;
}

/** The automation dial's three positions (`user_automation_profiles.risk_profile`). */
export type AutomationDial = "PASSIVE" | "MODERATE" | "AGGRESSIVE";

/**
 * The exit profile each dial position picks (owner, 2026-12-09): Passive is
 * the cautious exit, the middle position is the Goldilocks Zone, Aggressive
 * the aggressive exit. Null for anything else.
 */
export function exitProfileForDial(dial: string | null | undefined): ExitProfileId | null {
  return dial === "PASSIVE" ? "cautious" : dial === "MODERATE" ? "goldilocks" : dial === "AGGRESSIVE" ? "aggressive" : null;
}

/** The dial's member-facing names. */
export const DIAL_LABEL: Readonly<Record<AutomationDial, string>> = { PASSIVE: "Passive", MODERATE: "Goldilocks Zone", AGGRESSIVE: "Aggressive" };

export const EXIT_PROFILES: Readonly<Record<ExitProfileId, ExitProfile>> = {
  // EXP-006 A-ref, exactly (EXP-005 X1): half at half the range, the entry
  // locked after 3 points of profit (or at that first sale), the rest at the
  // full range. The range on the plan is the way from the entry to TP1.
  cautious: {
    id: "cautious",
    label: "Cautious",
    summary: "Reduces the position by half halfway to the first reaction zone (TP1) and the rest at TP1, where price most often turns back; the entry is locked as soon as the trade is a small step ahead.",
    partials: [{ at: { kind: "tp1_fraction", f: 0.5 }, fraction: 0.5 }],
    closeAt: { kind: "plan_tp1" },
    breakEvenAt: [{ kind: "points", n: 3 }, { kind: "tp1_fraction", f: 0.5 }],
    trail: null,
    skipFirstPartialWhenConfirmed: false,
    deferAtAllTimeHigh: true,
  },
  // EXP-006 G2: stop to entry at one risk ahead, half at 1.5 risks, the rest
  // on the weekly trail (3 points under the lowest low of the last 5 sessions).
  goldilocks: {
    id: "goldilocks",
    label: "Goldilocks Zone",
    summary: "Locks the entry once the trade is one risk ahead, reduces the position by half at one and a half times the risk, and lets the rest run on a stop that trails under the past week's low.",
    partials: [{ at: { kind: "risk_multiple", r: 1.5 }, fraction: 0.5 }],
    breakEvenAt: { kind: "risk_multiple", r: 1 },
    trail: { points: 3, sessions: 5 },
    skipFirstPartialWhenConfirmed: false,
    deferAtAllTimeHigh: true,
  },
  // EXP-006 B-ref (EXP-005 X3): nothing reduced, the entry locked after 3
  // points of profit, then the weekly trail.
  aggressive: {
    id: "aggressive",
    label: "Aggressive",
    summary: "Reduces nothing early: the entry is locked once the trade is a small step ahead, and the whole position runs on a stop that trails under the past week's low, for fewer but larger wins.",
    partials: [],
    breakEvenAt: { kind: "points", n: 3 },
    trail: { points: 3, sessions: 5 },
    skipFirstPartialWhenConfirmed: false,
    deferAtAllTimeHigh: true,
  },
  // The owner's steps (2026-12-08 1:07 AM ET), an option on every tier since
  // he restored the night's settings as the defaults: reduce at TP1 and TP2,
  // the rest at the MTP, with his skip rule at TP1. Where TP2 is not its own
  // level (the plan's TP2 is still the MTP) its quarter stays on for the MTP.
  stepped: {
    id: "stepped",
    label: "Stepped",
    summary: "Reduces the position in steps: half at the first reaction zone (TP1), where the entry is locked, a quarter at TP2 and the rest at the master zone (MTP). When volume and volatility both rise into TP1, it keeps the whole position and moves the stop up to TP1 instead.",
    partials: [
      { at: { kind: "plan_tp1" }, fraction: 0.5 },
      { at: { kind: "plan_tp2" }, fraction: 0.25 },
      { at: { kind: "plan_mtp" }, fraction: 0.25 },
    ],
    breakEvenAt: { kind: "plan_tp1" },
    trail: null,
    skipFirstPartialWhenConfirmed: true,
    deferAtAllTimeHigh: true,
  },
};

export function isExitProfileId(v: unknown): v is ExitProfileId {
  return typeof v === "string" && (EXIT_PROFILE_IDS as readonly string[]).includes(v);
}

export function getExitProfile(id: ExitProfileId): ExitProfile {
  return EXIT_PROFILES[id];
}

/** What a profile's levels are read against: one trade's prices. */
export interface ProfileTradeContext {
  long: boolean;
  entry: number;
  /** The initial stop; one risk is |entry - stop|. */
  stop: number;
  /** The plan's TP1 (or the replay's own one-risk level when the plan carries none). */
  tp1: number;
  /** The plan's MTP, or null when the plan publishes none. */
  mtp: number | null;
  /** The plan's TP2 when it is its own level; null or absent otherwise (its share then stays on for the MTP). */
  tp2?: number | null;
  /**
   * The highest high before the fill (`allTimeHighBefore`), or null when
   * unknown. Read for longs only.
   */
  allTimeHigh?: number | null;
}

/**
 * The highest high across completed series (daily, monthly, ...), each
 * already cut to what closed before the fill. Null with no finite high. It is
 * the highest in the history held, so a series shorter than the stock's life
 * can call a level an all-time high that an older high exceeds.
 */
export function allTimeHighBefore(...series: ReadonlyArray<readonly { h: number }[] | null | undefined>): number | null {
  let hi = -Infinity;
  for (const bars of series) for (const b of bars ?? []) if (Number.isFinite(b.h) && b.h > hi) hi = b.h;
  return Number.isFinite(hi) ? hi : null;
}

/**
 * The price of one level for one trade, or null when it cannot be priced
 * (no MTP, a non-finite input, zero risk, or a level not beyond the entry).
 */
export function resolveProfileLevel(level: ProfileLevel, ctx: ProfileTradeContext): number | null {
  const { long, entry, stop } = ctx;
  if (![entry, stop].every(Number.isFinite)) return null;
  const risk = Math.abs(entry - stop);
  let price: number | null;
  switch (level.kind) {
    case "plan_tp1":
      price = ctx.tp1;
      break;
    case "plan_tp2":
      price = ctx.tp2 ?? null;
      break;
    case "plan_mtp":
      price = ctx.mtp;
      break;
    case "tp1_fraction":
      price = Number.isFinite(ctx.tp1) && (long ? ctx.tp1 > entry : ctx.tp1 < entry) && level.f > 0 && level.f <= 1 ? entry + level.f * (ctx.tp1 - entry) : null;
      break;
    case "points": {
      const pt = pricePoint(entry);
      price = Number.isFinite(level.n) && level.n > 0 && pt > 0 ? entry + (long ? 1 : -1) * level.n * pt : null;
      break;
    }
    case "risk_multiple":
      price = risk > 0 && Number.isFinite(level.r) && level.r > 0 ? entry + (long ? 1 : -1) * level.r * risk : null;
      break;
  }
  if (price == null || !Number.isFinite(price)) return null;
  return (long ? price > entry : price < entry) ? price : null;
}

/** The thresholds of the owner's skip rule. Engineering choices, measured in EXP-006 (G7). */
export const SKIP_CONFIRMATION = {
  /** The last completed session's volume over its 20-session average. */
  volumeMultiple: 1.5,
  volumeLookback: 20,
  /** 14-session average true range, higher than 5 sessions before. */
  atrPeriod: 14,
  atrRisingLookback: 5,
} as const;

interface DailyBarLike {
  h: number;
  l: number;
  c: number;
  v: number;
}

function averageTrueRange(bars: readonly DailyBarLike[], end: number, period: number): number | null {
  // Simple mean of the `period` true ranges ending at `end` (inclusive).
  if (end - period < 0) return null;
  let sum = 0;
  for (let i = end - period + 1; i <= end; i++) {
    const b = bars[i];
    const prevClose = bars[i - 1].c;
    sum += Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose));
  }
  const atr = sum / period;
  return Number.isFinite(atr) ? atr : null;
}

/**
 * Whether volume and volatility confirm, read from COMPLETED daily sessions
 * only (the caller passes the sessions before the one in progress, so no bar
 * of the session being traded is read): the last session's volume is at least
 * `volumeMultiple` times the average of the `volumeLookback` sessions before
 * it, and the average true range is higher than `atrRisingLookback` sessions
 * earlier. Too little history, or any non-finite value, answers false: the
 * partial is taken, the conservative choice.
 */
export function firstPartialConfirmed(completed: readonly DailyBarLike[]): boolean {
  const { volumeMultiple, volumeLookback, atrPeriod, atrRisingLookback } = SKIP_CONFIRMATION;
  const n = completed.length;
  if (n < Math.max(volumeLookback + 1, atrPeriod + atrRisingLookback + 1)) return false;
  const last = completed[n - 1];
  let vSum = 0;
  for (let i = n - 1 - volumeLookback; i < n - 1; i++) vSum += completed[i].v;
  const vAvg = vSum / volumeLookback;
  if (!(Number.isFinite(last.v) && vAvg > 0 && last.v >= volumeMultiple * vAvg)) return false;
  const atrNow = averageTrueRange(completed, n - 1, atrPeriod);
  const atrThen = averageTrueRange(completed, n - 1 - atrRisingLookback, atrPeriod);
  return atrNow != null && atrThen != null && atrNow > atrThen;
}

/**
 * The profile as the replay's walker and the shadow evaluator carry it: the
 * reductions before the master zone, nearest first, the master zone closing
 * the rest, and the entry lock.
 */
export interface ProfileWalkLegs {
  /** The reductions before the MTP, nearest first; each a fraction of the original position. */
  scaleOuts?: { price: number; fraction: number; skipWhenConfirmed: boolean }[];
  /** Lock the entry once the best price reaches `tp1`; close the rest at `mtp`. */
  protect?: { tp1: number; mtp: number | null };
  /**
   * Once the stop is at or past the entry, trail it `offset` (a price
   * distance fixed at the fill) beyond the extreme of the last `sessions`
   * completed sessions; it only ever tightens.
   */
  trail?: { offset: number; sessions: number };
}

export function profileWalkLegs(profile: ExitProfile, ctx: ProfileTradeContext): ProfileWalkLegs {
  const ath = profile.deferAtAllTimeHigh && ctx.long && ctx.allTimeHigh != null && Number.isFinite(ctx.allTimeHigh) ? ctx.allTimeHigh : null;
  // Filled in all-time-high ground: the live exit alone.
  if (ath != null && ctx.entry >= ath) return {};
  // A level above the prior all-time high is in that ground too: dropped.
  const below = (price: number | null) => (price != null && (ath == null || price <= ath) ? price : null);
  const nearer = (a: number, b: number) => (ctx.long ? a < b : a > b);
  const closer = profile.closeAt ?? profile.partials.find((p) => p.at.kind === "plan_mtp")?.at;
  const mtp = closer ? below(resolveProfileLevel(closer, ctx)) : null;
  // Each reduction before the MTP, priced; one that cannot be priced, or sits
  // at or past the MTP, is dropped and its share stays on.
  const priced = profile.partials
    .filter((p) => p.at.kind !== "plan_mtp")
    .map((p, k) => ({ price: below(resolveProfileLevel(p.at, ctx)), fraction: p.fraction, first: k === 0 }))
    .filter((p): p is { price: number; fraction: number; first: boolean } => p.price != null && (mtp == null || nearer(p.price, mtp)))
    .sort((a, b) => (nearer(a.price, b.price) ? -1 : nearer(b.price, a.price) ? 1 : 0));
  const legs: ProfileWalkLegs = {};
  if (priced.length > 0) {
    legs.scaleOuts = priced.map((p) => ({ price: p.price, fraction: p.fraction, skipWhenConfirmed: p.first && profile.skipFirstPartialWhenConfirmed }));
  }
  const lockLevels: readonly ProfileLevel[] = profile.breakEvenAt == null ? [] : Array.isArray(profile.breakEvenAt) ? profile.breakEvenAt : [profile.breakEvenAt as ProfileLevel];
  // The nearest lock level that can be priced.
  const lock = lockLevels
    .map((l) => below(resolveProfileLevel(l, ctx)))
    .filter((p): p is number => p != null)
    .reduce<number | null>((best, p) => (best == null || nearer(p, best) ? p : best), null);
  if (lock != null || mtp != null) {
    // With no lock level the MTP alone acts: a lock at the MTP itself is never
    // reached before the MTP closes the trade.
    legs.protect = { tp1: lock ?? (mtp as number), mtp };
  }
  if (profile.trail) {
    const offset = profile.trail.points * pricePoint(ctx.entry);
    if (Number.isFinite(offset) && offset > 0 && Number.isInteger(profile.trail.sessions) && profile.trail.sessions > 0) {
      legs.trail = { offset, sessions: profile.trail.sessions };
    }
  }
  return legs;
}

/**
 * A profile's weekly trail read live (`ProfileWalkLegs.trail`), as the
 * replay's walker applies it: once the stop in force is at or past the entry,
 * the stop moves to `offset` beyond the extreme of the last `sessions`
 * COMPLETED daily sessions. Returns the new stop only when it is tighter than
 * the one in force; null otherwise (not armed, too little history, or a
 * non-finite value).
 */
export function trailedStop(
  long: boolean,
  entry: number,
  stopInForce: number,
  completed: readonly { h: number; l: number }[],
  trail: { offset: number; sessions: number },
): number | null {
  if (![entry, stopInForce, trail.offset].every(Number.isFinite) || !(trail.offset > 0) || !(trail.sessions > 0)) return null;
  if (long ? stopInForce < entry : stopInForce > entry) return null;
  const week = completed.slice(-trail.sessions);
  if (week.length === 0) return null;
  const trailed = long ? Math.min(...week.map((d) => d.l)) - trail.offset : Math.max(...week.map((d) => d.h)) + trail.offset;
  if (!Number.isFinite(trailed)) return null;
  return (long ? trailed > stopInForce : trailed < stopInForce) ? trailed : null;
}
