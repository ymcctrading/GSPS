/**
 * EXP-OPT v2: the paper-only option test (owner, 2026-12-11). It replaces v1
 * (the one-week iron condor test), which was frozen but never traded.
 *
 * The rules are the owner's private pre-registration
 * (options-ic-test/EXP-OPT-v2.frozen-229fc772.md in project files). Its hash
 * goes into `V2.preregSha256` only on the owner's word (FREEZE.md); the
 * runner does nothing while it is unset. A change to the rules is a new variant.
 *
 * What it does, one pass about every 30 minutes inside 9:30 AM-4:00 PM New York time:
 * - Signal: each Execute (primary) or Watch (comparator) setup on today's
 *   scan (`daily_scans`), NYSE-listed,
 *   plus the surge gate's PASS, logged before any order. No setup, no trade.
 *   Every candidate is logged on every pass, blocked ones included, with the
 *   gate's values.
 * - Structures on each setup: a single long call or put, and a one-step debit
 *   vertical, each under two arms that never block each other (arm A, worst
 *   case at most the live cap; arm B, at most $25 of the $500 model).
 *   Expiries 7 to 45 days out; the strike closest to the money that passes
 *   every check, then the expiry nearest 30 days. Every structure and arm is
 *   logged on each setup: bought, or blocked with its reason.
 * - Exits: close at 2:1 net of fees; log whether 3:1 net was touched later.
 *   No premium stop. The setup's own exit or stop (the live stock exit's
 *   rules) is the definite indication; out 2 trading days before expiry.
 * - The iron condor stays a comparator on SPY, IWM, GLD and SLV weeklies,
 *   labelled DIFFERS (no setup, weekly term).
 * - A3 (arm C, and the rows that carry its items): no option-volume minimum,
 *   relative rule B, 26 weeks of entries (A3.3, A5), no contract overlap (A3.4,
 *   as amended by A6 and the owner's A3.4-R1: only a contract held outside the
 *   test, or held on the other side, blocks; each block logs its kind and holder).
 * - A4: version F (rows A-F, B-F, C-F and condor-F: 30-45 day terms, out 7
 *   calendar days before expiry, the write-down logged, a debit vertical also
 *   closes at 50% of its max profit, dividend and earnings dates checked) and
 *   version S (arm S: one defined-risk credit spread on each setup, short
 *   strike outside the 1-SD expected move, implied over realized volatility,
 *   take profit at 50% of the credit, loss limit at 3x the credit).
 *
 * Hard limits: paper keys only (any other account is refused), the kill switch
 * is honoured, nothing user-facing. It never goes through
 * `lib/trade/place-order.ts`, under the owner's written exception for
 * paper-only option orders (2026-12-11 11:26 AM ET, project thread message
 * cmsg_014WTDmHdqsoevabx7gCtnsm4iXiX5tLhS38YTV5uQ599T: "yes"). Live orders
 * still go through place-order.ts. It touches only contracts it opened itself.
 *
 * State lives in `paper_mirror_events` (mode `paper`, actions `xo2_*`). A
 * trade is one `position_id`; each row carries a JSON record in `note`.
 * Instants are UTC; every New York rule is read through America/New_York.
 */

import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelOrder,
  getAsset,
  getOrder,
  getOrderByClientId,
  getOptionEvents,
  getPositions,
  listOptionContracts,
  placeOrder,
  placeSpreadOrder,
  type AlpacaCreds,
  type AlpacaOrder,
  type SpreadLeg,
} from "@/lib/brokers/alpaca";
import { fetchBars, fetchBarsBatch, fetchCashDividendExDates, fetchLatestPrice, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { earningsInside, fetchEarningsDates } from "@/lib/data/yahoo-earnings";
import { STORED_STRATEGY_VERSION } from "@/lib/backtest/publicVersion";
import { isComplete, isInvalidated } from "@/lib/dailyScans";
import { nyDate, nyMinutes } from "@/lib/brokers/live-momentum";
import { averageDailyRange } from "@/lib/brokers/live-options";
import { availableBars, resolveFeedPolicy, sessionCloseAt } from "@/lib/data/timeliness";
import { isTradingDay } from "@/lib/market/calendar";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import { readGannExitFromBars } from "@/lib/trade/gann-exit-live";
import { GANN_OPTION_DAYS } from "@/lib/options/gannOptionPlan";
import type { Bar } from "@/lib/types";

export type ArmId = "A" | "B" | "C" | "AF" | "BF" | "CF" | "S";
export type Kind = "single" | "vertical" | "condor" | "credit";
/**
 * `cap` is fixed, "live" (floor(25% of (model equity - $18)) to the cent, recomputed at each order),
 * or "none". `fillAt` "natural" sends every order at the natural side (the ask to buy, the bid to
 * sell) instead of the mid.
 */
/**
 * `version` is A4's "F" (the guide folded into the arm) or "S" (the selling arm); none is the baseline.
 * `a3` carries A3's arm C items: no option-volume minimum, relative rule B, no contract overlap.
 */
export interface Arm { id: ArmId; cap: number | "live" | "none"; start: number | null; floor: number | null; fillAt: "mid" | "natural"; condor: boolean; label?: "DIFFERS"; version?: "F" | "S"; a3?: boolean }

/** The live cap rule (owner, 2026-12-11 2:37 PM ET): floor(0.25 x (equity - 18)) to the cent; $5.21 at $38.87. */
export function liveCap(equity: number): number {
  if (!Number.isFinite(equity)) return 0;
  return Math.max(0, Math.floor(0.25 * (equity - 18) * 100 + 1e-9) / 100);
}

/** An arm's cap at its model equity (start plus the realised net P&L of its own book). */
export function armCap(arm: Arm, realised: number): number {
  if (arm.cap === "none") return Number.POSITIVE_INFINITY;
  return arm.cap === "live" ? liveCap((arm.start ?? 0) + realised) : arm.cap;
}

export const V2 = {
  version: "v2",
  tag: "EXP-OPT v2",
  /**
   * The frozen pre-registration's sha256 (FREEZE.md): v2 frozen 2026-12-16 with A1-A6 and the owner's
   * A3.4-R1, and A7 (arm S follows A3.4-R1; EXP-OPT-v2.frozen-229fc772.md). Null: not frozen, so the runner does nothing.
   */
  preregSha256: "229fc772aa93d5619e42eb820a2a05198ff2b9950d31199136fada5119d2f22a" as string | null,
  /**
   * A3.3 and A5 (owner's card, 2026-12-16 "This is correct": 26 weeks of entries for every arm): entries
   * for 182 calendar days from the first session the runner logs (read from its own first row); positions
   * opened inside run to their own exits. A2's rolling window applies inside it.
   */
  horizonDays: 182,
  /** First entry pass at or after 10:00 AM ET (surge gate). */
  entryFromMin: 10 * 60,
  /** No new multi-day entry in the last 30 minutes before the close (T8). */
  noEntryBeforeCloseMin: 30,
  /** A2: the window closes at 3:30 PM ET. */
  entryUntilMin: 15 * 60 + 30,
  /** A2: a setup stays eligible for at most this many sessions (engineering choice; one trading week). */
  eligibleSessions: 5,
  /**
   * Arm A: worst case at most floor(25% of (model equity - $18)), from the broker's $38.87 (owner,
   * 2026-12-11 2:37 PM ET: "$5.21 at $38.87"), recomputed at each order from its realised P&L.
   * Arm B: $25, 5% of the $500 model, no floor set.
   */
  arms: [
    { id: "A", cap: "live", start: 38.87, floor: 18, fillAt: "mid", condor: true },
    { id: "B", cap: 25, start: 500, floor: null, fillAt: "mid", condor: true },
    // Arm C (owner, 2026-12-11 2:49 PM ET, "A"): the main structure test. Paper only, one contract,
    // no dollar cap, R against its own debit, natural-side fills, the same gates; DIFFERS (no cap).
    // Not used for the condor comparator (an engineering read: C tests the setups' structures).
    { id: "C", cap: "none", start: null, floor: null, fillAt: "natural", condor: false, label: "DIFFERS", a3: true },
    // A4.1 version F: the same caps as A, B and C, on the same setups; condor-F runs in A-F and B-F.
    { id: "AF", cap: "live", start: 38.87, floor: 18, fillAt: "mid", condor: true, version: "F" },
    { id: "BF", cap: 25, start: 500, floor: null, fillAt: "mid", condor: true, version: "F" },
    { id: "CF", cap: "none", start: null, floor: null, fillAt: "natural", condor: false, label: "DIFFERS", version: "F", a3: true },
    // A4.2 version S: one credit spread, no dollar cap, natural side, DIFFERS; A3.1's leg checks.
    { id: "S", cap: "none", start: null, floor: null, fillAt: "natural", condor: false, label: "DIFFERS", version: "S", a3: true },
  ] as readonly Arm[],
  minDays: 7,
  maxDays: 45,
  /** The 30-day term (ref: SRC-001), the tie-break between expiries. */
  preferredDays: GANN_OPTION_DAYS,
  /** Spread rule A (singles): (ask - bid) / ask under 20%. */
  spreadA: 0.2,
  /** Spread rule B (verticals): natural debit - mid debit at most $0.01. */
  spreadB: 0.01,
  /** A3.2 relative rule B (arm C rows, arm S): (natural - other side) / natural under 20%, rule A's 20% carried to the spread. */
  relSpreadB: 0.2,
  /** Terms by version: the baseline's 7-45 days (nearest 30); F's 30-45 days (A4.1, nearest 30); S's 30-45 days, nearest 35 (A4.2). */
  terms: { base: { min: 7, max: 45, pref: 30 }, F: { min: 30, max: 45, pref: 30 }, S: { min: 30, max: 45, pref: 35 } },
  /** A4.1 and A4.2: F and S rows close this many calendar days before expiry ("before the final week"). */
  finalWeekDays: 7,
  /** A4.1: an F debit vertical also closes at 50% of its max profit (width - debit, net of fees). */
  fVerticalTakeFrac: 0.5,
  /** A4.1 condor-F and A4.2 S: take profit when the buy-back costs at most 50% of the credit; loss limit at 3x the credit. */
  creditTakeFrac: 0.5,
  creditLossMult: 3,
  /** A4.2: the short leg's implied volatility must exceed the stock's 20-day realized volatility. */
  rvDays: 20,
  /**
   * Engineering choice (review round 3, B2): each pass reads setup, gate and entry history this many
   * calendar days back, never all of it. A2's 5 sessions fit inside 9 calendar days across any holiday.
   */
  readWindowDays: 14,
  /**
   * Engineering choice: a closed trade's 3:1 shadow and a setup's stock-R shadow are followed this many
   * calendar days (the longest term is 45 days), and then left.
   */
  shadowWindowDays: 50,
  /** Debit re-send: once, at mid + $0.01, the same day. */
  resendStep: 0.01,
  /** Minutes an entry may rest before its one re-send. */
  resendAfterMin: 20,
  targetR: 2,
  shadowR: 3,
  maxOpenPerStructure: 2,
  timeExitTradingDays: 2,
  surge: {
    volumeMult: 1.5,
    volumeDays: 20,
    rangeMult: 1.25,
    rangeDays: 14,
    /** Engineering read: the opening range is 9:30-10:00 AM ET (the gate's first pass is at 10:00). */
    openingRangeMin: 30,
    consecutive: 2,
    /** The previous pass counts as consecutive when it ran within this many minutes (passes are 30 apart). */
    consecutiveWithinMin: 45,
    legMinVolume: 50,
    legMinOpenInterest: 100,
  },
  /** Alpaca's option fee schedule read 2026-12-11 (not a statement): per contract per side, TAF per contract sold. */
  fees: { orf: 0.02685, occ: 0.02, taf: 0.00279 },
  /**
   * The fee used in every worst case and P&L: the larger of the dated schedule's round trip
   * ($0.0965 a leg) and the owner's reported $0.12 round trip on one contract (MSTR, 2026-12-09;
   * user-reported, broker statement NOT MEASURED). The owner's cap example uses $0.24 on a spread.
   */
  reportedRoundTripPerLeg: 0.12,
  /** Signals traded on paper: Execute (primary) and Watch (comparator). The lowest band (Reject, 0-3) is logged, never traded. */
  tradedVerdicts: ["Execute", "Watch"] as readonly string[],
  /**
   * Pre-registration section 1: the primary arm prefers singles (a spread only when the single is
   * not bought and the spread passes the cap check). A1/A2 hold one open position per name per arm,
   * so every arm takes the single first and the spread only when no single is bought.
   */
  preference: {
    A: { order: ["single", "vertical"], exclusive: true }, B: { order: ["single", "vertical"], exclusive: true }, C: { order: ["single", "vertical"], exclusive: true },
    AF: { order: ["single", "vertical"], exclusive: true }, BF: { order: ["single", "vertical"], exclusive: true }, CF: { order: ["single", "vertical"], exclusive: true },
    S: { order: ["credit"], exclusive: true },
  } as Readonly<Record<ArmId, { order: readonly ("single" | "vertical" | "credit")[]; exclusive: boolean }>>,
  condor: {
    underlyings: { SPY: 1, IWM: 1, GLD: 1, SLV: 0.5 } as Readonly<Record<string, number>>,
    /**
     * v1's week (entries Mon-Wed 10:00 AM-noon ET, the Friday weekly, out Friday 3:00 PM ET), repeated each
     * week of the horizon (an engineering read of "weeklies" over 26 weeks). The expiry is the week's last
     * trading day.
     */
    entryWeekdays: [1, 2, 3] as readonly number[],
    entryFromMin: 10 * 60,
    entryUntilMin: 12 * 60,
    retryStep: 0.02,
    /** PROPOSED reading: 2:1 cannot exist on a credit structure; v1's half-the-credit target, net of fees. */
    targetFracOfCredit: 0.5,
    timeExitMin: 15 * 60,
  },
} as const;

export const SESSION_OPEN_MIN = 9 * 60 + 30;
export const SESSION_CLOSE_MIN = 16 * 60;
export function inRegularSession(nowMs: number): boolean {
  const m = nyMinutes(nowMs);
  return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN;
}

export interface Quote {
  symbol: string; strike: number; expiry: string; type: "call" | "put";
  bid: number; ask: number; delta: number | null; iv: number | null; volume: number;
}
export interface Leg { symbol: string; side: "buy" | "sell"; strike: number }

const mid = (q: { bid: number; ask: number }) => (q.bid + q.ask) / 2;
export const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const floorTo = (x: number, t: number) => Math.floor(x / t + 1e-7) * t;
const ceilTo = (x: number, t: number) => Math.ceil(x / t - 1e-7) * t;
const DAY_MS = 86_400_000;
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Round-trip fees on one contract per leg: ORF + OCC on both sides, TAF once (each leg is sold once). */
export function roundTripFees(legs: number): number {
  const f = V2.fees;
  return r4(legs * Math.max(2 * (f.orf + f.occ) + f.taf, V2.reportedRoundTripPerLeg));
}

/** The term an arm buys or sells in (baseline 7-45 days, F 30-45, S 30-45 nearest 35). */
export function termOf(arm: { version?: "F" | "S" }): { min: number; max: number; pref: number } {
  return arm.version === "F" ? V2.terms.F : arm.version === "S" ? V2.terms.S : V2.terms.base;
}

/** The planned time exit: 2 trading days before expiry (baseline), or 7 calendar days before it (F and S). */
export function timeExitFor(arm: { version?: "F" | "S" }, expiry: string): string {
  return arm.version ? addDays(expiry, -V2.finalWeekDays) : tradingDaysBefore(expiry, V2.timeExitTradingDays);
}

/** The 1-SD expected move to expiry (guide section 08): S x IV x sqrt(days / 365). Null without a price or an IV. */
export function expectedMove(spot: number, iv: number | null, days: number): number | null {
  if (!(spot > 0) || iv == null || !(iv > 0) || !(days > 0)) return null;
  return r4(spot * iv * Math.sqrt(days / 365));
}

/** Realized volatility, annualized, from the last `n` closed daily closes' log returns (sample deviation x sqrt(252)). */
export function realizedVol(daily: readonly Bar[], n: number = V2.rvDays): number | null {
  const closes = daily.slice(-(n + 1)).map((b) => b.c);
  if (closes.length < n + 1 || closes.some((c) => !(c > 0))) return null;
  const rets = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const m = rets.reduce((a, x) => a + x, 0) / rets.length;
  const v = rets.reduce((a, x) => a + (x - m) ** 2, 0) / (rets.length - 1);
  return r4(Math.sqrt(v) * Math.sqrt(252));
}

/**
 * A3.2 relative rule B: the spread as one instrument. `paid` is the natural side (the debit paid, or
 * the credit spread's buy-back cost at the ask) and `other` the opposite side. Passes when other > 0 and
 * (paid - other) / paid is under 20%.
 */
export function relativeRuleB(paid: number, other: number): { ok: boolean; ratio: number | null } {
  if (!(paid > 0) || !(other > 0)) return { ok: false, ratio: paid > 0 ? r4((paid - other) / paid) : null };
  const ratio = r4((paid - other) / paid);
  return { ok: ratio < V2.relSpreadB - 1e-9, ratio };
}

/** The condor's weekly expiry for a New York date: the last trading day of its Monday-Friday week. */
export function weeklyExpiry(day: string): string {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  let d = addDays(day, 5 - dow);
  while (d > day && !isTradingDay(new Date(`${d}T17:00:00Z`))) d = addDays(d, -1);
  return d;
}

/** True while `day` is inside the 26-week entry horizon that starts on `start` (A3.3, A5). */
export function inHorizon(start: string, day: string): boolean {
  return day >= start && daysBetween(start, day) < V2.horizonDays;
}

/** Announced ex-dividend dates inside [from, to] (the hold), from the broker's corporate actions. */
export function exDivInside(exDates: readonly string[], from: string, to: string): string[] {
  return exDates.filter((d) => d >= from && d <= to);
}

/** A setup is a plan (A1): the same symbol, direction, entry and stop is the same setup. */
export function planKey(symbol: string, direction: string, entry: number | null, stop: number | null): string {
  return `${symbol.toUpperCase()}:${direction}:${entry ?? "-"}:${stop ?? "-"}`;
}

/**
 * The rolling entry window (A2): a setup is eligible from the first session on or after its scan date
 * (the scan for a date runs before that date's open; an engineering read), for at most
 * `V2.eligibleSessions` sessions, from 10:00 AM ET until 3:30 PM ET (30 minutes before an early close).
 * `session` is 1 on the first eligible session.
 */
export function eligibility(scanDate: string, today: string, minutes: number, closeMin: number): { ok: boolean; session: number; reason?: string } {
  let start = scanDate;
  while (!isTradingDay(new Date(`${start}T17:00:00Z`))) start = addDays(start, 1);
  if (today < start) return { ok: false, session: 0, reason: "before its first session" };
  let session = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) if (isTradingDay(new Date(`${d}T17:00:00Z`))) session++;
  if (session > V2.eligibleSessions) return { ok: false, session, reason: `past its ${V2.eligibleSessions} sessions` };
  const until = Math.min(V2.entryUntilMin, closeMin - V2.noEntryBeforeCloseMin);
  if (minutes < V2.entryFromMin || minutes >= until) return { ok: false, session, reason: "outside 10:00 AM-3:30 PM ET" };
  return { ok: true, session };
}

/** The score band: 0-3, 4-6, 7-9. */
export function scoreBand(score: number): "0-3" | "4-6" | "7-9" | null {
  if (!Number.isFinite(score)) return null;
  return score >= 7 ? "7-9" : score >= 4 ? "4-6" : "0-3";
}

/**
 * The stock-R shadow of a setup (no order): entered at the plan's entry at signal time, it ends at
 * the first usable bar through the plan's stop (-1R) or TP1 (+ its R multiple); a bar that reaches
 * both is read as the stop. MODELED. Null while neither has been reached.
 */
export function stockROutcome(direction: "bullish" | "bearish", entry: number | null, stop: number | null, tp1: number | null, bars: readonly Bar[]): { r: number; hit: "stop" | "tp1"; at: string } | null {
  if (entry == null || stop == null || tp1 == null) return null;
  const long = direction === "bullish";
  const risk = long ? entry - stop : stop - entry;
  if (!(risk > 0)) return null;
  for (const b of bars) {
    if (long ? b.l <= stop : b.h >= stop) return { r: -1, hit: "stop", at: b.t };
    if (long ? b.h >= tp1 : b.l <= tp1) return { r: r4((long ? tp1 - entry : entry - tp1) / risk), hit: "tp1", at: b.t };
  }
  return null;
}

/**
 * The quote's price step, read from the quote itself: the largest of $0.10, $0.05 and $0.01 that
 * both bid and ask sit on ($0.10 only at $3 and up). A penny class quoting on nickels is treated as
 * nickels, which only rounds a limit further from the market.
 */
export function quoteTick(q: { bid: number; ask: number }): number {
  const on = (x: number, t: number) => Math.abs(x / t - Math.round(x / t)) < 1e-6;
  if (q.ask >= 3 && on(q.bid, 0.1) && on(q.ask, 0.1)) return 0.1;
  if (on(q.bid, 0.05) && on(q.ask, 0.05)) return 0.05;
  return 0.01;
}

/** The New York date `n` trading days before `day` (holidays and weekends skipped). */
export function tradingDaysBefore(day: string, n: number): string {
  let d = day;
  for (let k = 0; k < n; ) {
    d = addDays(d, -1);
    if (isTradingDay(new Date(`${d}T17:00:00Z`))) k++;
  }
  return d;
}

// ---------- Black-Scholes model value (the reachability shadow; engineering read, never a gate) ----------
function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
export function bsValue(type: "call" | "put", s: number, k: number, years: number, iv: number): number | null {
  if (!(s > 0) || !(k > 0) || !(years > 0) || !(iv > 0)) return null;
  const sd = iv * Math.sqrt(years);
  const d1 = (Math.log(s / k) + (sd * sd) / 2) / sd;
  const d2 = d1 - sd;
  return type === "call" ? s * normCdf(d1) - k * normCdf(d2) : k * normCdf(-d2) - s * normCdf(-d1);
}

// ---------- Surge gate (stock half; the option-leg half is checked on each structure) ----------
export interface SurgeStock {
  bars: number;
  volumeToday: number | null; volumeAvg: number | null; volumeRatio: number | null;
  rangeToday: number | null; rangeAvg: number | null; rangeRatio: number | null;
  orHigh: number | null; orLow: number | null; lastClose: number | null;
  beyond: boolean; volumeOk: boolean; rangeOk: boolean;
}

/**
 * `bars15` are the regular session's usable 15-minute bars (oldest first, today and earlier days);
 * `daily` the closed daily bars before today. Time-of-day volume compares today's volume through
 * its k usable bars with the average of the same k bars on the last 20 sessions.
 */
export function surgeStock(bars15: readonly Bar[], daily: readonly Bar[], today: string, direction: "bullish" | "bearish"): SurgeStock {
  const byDay = new Map<string, Bar[]>();
  for (const b of bars15) {
    const d = nyDate(Date.parse(b.t));
    byDay.set(d, [...(byDay.get(d) ?? []), b]);
  }
  const todays = byDay.get(today) ?? [];
  const k = todays.length;
  const prior = [...byDay.entries()].filter(([d, bs]) => d < today && bs.length >= k).sort(([a], [b]) => a.localeCompare(b)).slice(-V2.surge.volumeDays);
  const volumeToday = k ? todays.reduce((a, b) => a + b.v, 0) : null;
  const volumeAvg = k && prior.length === V2.surge.volumeDays ? prior.reduce((a, [, bs]) => a + bs.slice(0, k).reduce((x, b) => x + b.v, 0), 0) / prior.length : null;
  const volumeRatio = volumeToday != null && volumeAvg != null && volumeAvg > 0 ? volumeToday / volumeAvg : null;
  const rangeToday = k ? Math.max(...todays.map((b) => b.h)) - Math.min(...todays.map((b) => b.l)) : null;
  const rangeAvg = averageDailyRange(daily.filter((b) => nyDate(Date.parse(b.t)) < today), V2.surge.rangeDays);
  const rangeRatio = rangeToday != null && rangeAvg != null && rangeAvg > 0 ? rangeToday / rangeAvg : null;
  const orBars = todays.filter((b) => nyMinutes(Date.parse(b.t)) < SESSION_OPEN_MIN + V2.surge.openingRangeMin);
  const orComplete = orBars.length * 15 >= V2.surge.openingRangeMin;
  const orHigh = orComplete ? Math.max(...orBars.map((b) => b.h)) : null;
  const orLow = orComplete ? Math.min(...orBars.map((b) => b.l)) : null;
  const lastClose = k ? todays[k - 1].c : null;
  const beyond = lastClose != null && orHigh != null && orLow != null && (direction === "bullish" ? lastClose > orHigh : lastClose < orLow);
  return {
    bars: k, volumeToday, volumeAvg: volumeAvg == null ? null : Math.round(volumeAvg), volumeRatio: volumeRatio == null ? null : r4(volumeRatio),
    rangeToday: rangeToday == null ? null : r4(rangeToday), rangeAvg: rangeAvg == null ? null : r4(rangeAvg), rangeRatio: rangeRatio == null ? null : r4(rangeRatio),
    orHigh, orLow, lastClose, beyond,
    volumeOk: volumeRatio != null && volumeRatio >= V2.surge.volumeMult - 1e-9,
    rangeOk: rangeRatio != null && rangeRatio >= V2.surge.rangeMult - 1e-9,
  };
}

// ---------- Structure choice ----------
export interface Setup {
  key: string; id: string; symbol: string; direction: "bullish" | "bearish"; score: number;
  entry: number | null; stop: number | null; tp1: number | null; mtp: number | null; scanDate: string;
}

export interface Pick {
  kind: "single" | "vertical" | "credit"; legs: Leg[]; expiry: string; width?: number;
  /** A3.2's ratio on a spread (natural vs the other side), logged in every arm. */
  relB?: number | null;
  entryMid: number; limit: number; natural: number; tick: number;
  fees: number; maxLoss: number; spreadRatio: number; naturalMinusMid: number;
  reach: { tp1: number; intrinsic: number; need: number; model: number | null };
  leg: { bid: number; volume: number; openInterest: number | null; delta: number | null };
  days: number;
}

/**
 * The structure for one arm: candidates 7 to 45 days out, closest to the money first (the long
 * strike for a vertical), then the expiry nearest 30 days; the first that passes every check is
 * taken. None passing: the nearest candidate's first failed check is the reason.
 */
export function chooseStructure(args: {
  kind: "single" | "vertical"; type: "call" | "put"; spot: number; tp1: number | null; quotes: Quote[];
  openInterest: Map<string, number>; today: string; cap: number;
  /** "natural": the order goes at the natural side (the ask, or the spread's natural debit), sent once more at the then-natural. */
  fillAt?: "mid" | "natural";
  /** The arm's term (default the baseline's 7-45 days, nearest 30). */
  term?: { min: number; max: number; pref: number };
  /** A3's items: no option-volume minimum, relative rule B. */
  a3?: boolean;
}): Pick | { reason: string; candidates: number } {
  const { kind, type, spot, tp1, today, cap } = args;
  const term = args.term ?? V2.terms.base;
  if (!(spot > 0)) return { reason: "no price for the stock", candidates: 0 };
  if (tp1 == null || !(type === "call" ? tp1 > spot : tp1 < spot)) return { reason: `setup TP1 ${tp1 ?? "missing"} is not on the trade's side of $${spot}`, candidates: 0 };
  const inWindow = args.quotes.filter((q) => q.type === type && daysBetween(today, q.expiry) >= term.min && daysBetween(today, q.expiry) <= term.max);
  const byExp = new Map<string, Quote[]>();
  for (const q of inWindow) byExp.set(q.expiry, [...(byExp.get(q.expiry) ?? []), q]);
  for (const list of byExp.values()) list.sort((a, b) => a.strike - b.strike);
  const fees = roundTripFees(kind === "single" ? 1 : 2);
  const order = [...inWindow].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot) || Math.abs(daysBetween(today, a.expiry) - term.pref) - Math.abs(daysBetween(today, b.expiry) - term.pref));
  let firstReason: string | null = null;
  const fail = (why: string) => { firstReason ??= why; };
  for (const L of order) {
    const days = daysBetween(today, L.expiry);
    const oi = args.openInterest.get(L.symbol) ?? null;
    if (!(L.bid > 0) || !(L.ask >= L.bid)) { fail(`${L.symbol}: long leg has no bid`); continue; }
    if (!args.a3 && !(L.volume >= V2.surge.legMinVolume)) { fail(`${L.symbol}: option volume ${L.volume} under ${V2.surge.legMinVolume}`); continue; }
    if (!(oi != null && oi >= V2.surge.legMinOpenInterest)) { fail(`${L.symbol}: open interest ${oi ?? "unknown"} under ${V2.surge.legMinOpenInterest}`); continue; }
    const intrinsicL = Math.max(0, type === "call" ? tp1 - L.strike : L.strike - tp1);
    // Model shadow only (engineering read): the value at TP1 halfway through the contract's life.
    const years = days / 2 / 365;
    if (kind === "single") {
      const spreadRatio = (L.ask - L.bid) / L.ask;
      if (!(spreadRatio < V2.spreadA)) { fail(`${L.symbol}: spread ${(spreadRatio * 100).toFixed(1)}% of the ask (rule A: under 20%)`); continue; }
      const tick = quoteTick(L);
      const atNatural = args.fillAt === "natural";
      const limit = atNatural ? r2(L.ask) : r2(floorTo(mid(L), tick));
      if (!(limit > 0)) { fail(`${L.symbol}: mid under one tick`); continue; }
      const resend = atNatural ? limit : r2(floorTo(mid(L) + V2.resendStep, tick));
      // Worst case at the natural-side cost (the ask) or the highest limit sent, whichever is more, plus fees.
      const maxLoss = r2(Math.max(limit, resend, L.ask) * 100 + fees);
      if (maxLoss > cap + 1e-9) { fail(`${L.symbol}: worst case $${maxLoss.toFixed(2)} over the $${cap} cap`); continue; }
      if (!(intrinsicL >= 2 * limit - 1e-9)) { fail(`${L.symbol}: worth $${intrinsicL.toFixed(2)} at TP1 $${tp1}, under 2x the $${limit} debit`); continue; }
      const model = L.iv != null ? bsValue(type, tp1, L.strike, years, L.iv) : null;
      return {
        kind, legs: [{ symbol: L.symbol, side: "buy", strike: L.strike }], expiry: L.expiry, entryMid: r4(mid(L)), limit, natural: L.ask, tick, fees, maxLoss,
        spreadRatio: r4(spreadRatio), naturalMinusMid: r4(L.ask - mid(L)), reach: { tp1, intrinsic: r4(intrinsicL), need: r4(2 * limit), model: model == null ? null : r4(model) },
        leg: { bid: L.bid, volume: L.volume, openInterest: oi, delta: L.delta }, days,
      };
    }
    // Vertical: one strike step, short leg the next listed strike further out of the money.
    const chain = byExp.get(L.expiry) ?? [];
    const i = chain.indexOf(L);
    const S = type === "call" ? chain[i + 1] : chain[i - 1];
    if (!S) { fail(`${L.symbol}: no next strike for the short leg`); continue; }
    if (!(S.ask > 0) || !(S.bid >= 0) || !(S.ask >= S.bid)) { fail(`${S.symbol}: short leg not quoted`); continue; }
    const width = r4(Math.abs(S.strike - L.strike));
    const midDebit = mid(L) - mid(S);
    const natural = L.ask - S.bid;
    const naturalMinusMid = natural - midDebit;
    const relB = relativeRuleB(natural, L.bid - S.ask);
    // A3.2: the ratio and the natural-vs-mid cost are logged on every vertical, in every arm, blocked ones too.
    const ratioNote = `A3.2 ratio ${relB.ratio == null ? "n/a" : relB.ratio.toFixed(4)}, natural - mid $${naturalMinusMid.toFixed(3)}`;
    if (args.a3) {
      if (!relB.ok) { fail(`${L.symbol}/${S.strike}: natural $${natural.toFixed(2)} vs combo bid $${(L.bid - S.ask).toFixed(2)} (A3.2 relative rule B: under 20%; ${ratioNote})`); continue; }
    } else if (!(naturalMinusMid <= V2.spreadB + 1e-9)) { fail(`${L.symbol}/${S.strike}: natural - mid $${naturalMinusMid.toFixed(3)} (rule B: at most $0.01; ${ratioNote})`); continue; }
    const atNatural = args.fillAt === "natural";
    const limit = atNatural ? r2(ceilTo(natural, 0.01)) : r2(floorTo(midDebit, 0.01));
    if (!(limit > 0) || !(limit < width)) { fail(`${L.symbol}/${S.strike}: debit $${limit.toFixed(2)} not between $0.01 and the width`); continue; }
    const resend = atNatural ? limit : r2(floorTo(midDebit + V2.resendStep, 0.01));
    const maxLoss = r2(Math.max(limit, resend, natural) * 100 + fees);
    if (maxLoss > cap + 1e-9) { fail(`${L.symbol}/${S.strike}: worst case $${maxLoss.toFixed(2)} over the $${cap} cap`); continue; }
    const intrinsic = Math.min(width, intrinsicL);
    if (!(intrinsic >= 2 * limit - 1e-9)) { fail(`${L.symbol}/${S.strike}: worth $${intrinsic.toFixed(2)} at TP1 $${tp1}, under 2x the $${limit} debit`); continue; }
    const mL = L.iv != null ? bsValue(type, tp1, L.strike, years, L.iv) : null;
    const mS = S.iv != null ? bsValue(type, tp1, S.strike, years, S.iv) : null;
    return {
      kind, legs: [{ symbol: L.symbol, side: "buy", strike: L.strike }, { symbol: S.symbol, side: "sell", strike: S.strike }], expiry: L.expiry, width,
      entryMid: r4(midDebit), limit, natural: r4(natural), tick: 0.01, fees, maxLoss, spreadRatio: r4((L.ask - L.bid) / L.ask), naturalMinusMid: r4(naturalMinusMid), relB: relB.ratio,
      reach: { tp1, intrinsic: r4(intrinsic), need: r4(2 * limit), model: mL != null && mS != null ? r4(mL - mS) : null },
      leg: { bid: L.bid, volume: L.volume, openInterest: oi, delta: L.delta }, days,
    };
  }
  return { reason: firstReason ?? `no ${type} ${term.min}-${term.max} days out`, candidates: inWindow.length };
}

/**
 * A4.2 arm S: one defined-risk credit spread in the setup's direction (a bull put spread on a long
 * setup, a bear call spread on a short one), one listed strike wide, 30-45 days out (nearest 35). The
 * short strike is the first listed strike outside the 1-SD expected move to expiry, with the short leg's
 * own IV; the long leg is the next listed strike further out. Gates: long leg bid > 0, open interest of
 * at least 100 on both legs, A3.2's relative rule (buy-back at the ask vs the credit at the bid), the
 * short leg's IV above the stock's realized volatility. Sold at the natural credit (the combo bid).
 */
export function chooseCredit(args: {
  direction: "bullish" | "bearish"; spot: number; quotes: Quote[]; openInterest: Map<string, number>; today: string; rv: number | null; stop: number | null;
}): (Pick & { em: number; iv: number; rv: number; shortDelta: number | null; beyondStop: boolean | null; breakeven: number }) | { reason: string; candidates: number } {
  const { direction, spot, today } = args;
  const type: "call" | "put" = direction === "bullish" ? "put" : "call";
  const term = V2.terms.S;
  if (!(spot > 0)) return { reason: "no price for the stock", candidates: 0 };
  const inWindow = args.quotes.filter((q) => q.type === type && daysBetween(today, q.expiry) >= term.min && daysBetween(today, q.expiry) <= term.max);
  const byExp = new Map<string, Quote[]>();
  for (const q of inWindow) byExp.set(q.expiry, [...(byExp.get(q.expiry) ?? []), q]);
  const expiries = [...byExp.keys()].sort((a, b) => Math.abs(daysBetween(today, a) - term.pref) - Math.abs(daysBetween(today, b) - term.pref) || a.localeCompare(b));
  const fees = roundTripFees(2);
  let firstReason: string | null = null;
  for (const expiry of expiries) {
    const days = daysBetween(today, expiry);
    // Outward from the money: puts from the highest strike down, calls from the lowest strike up.
    const chain = (byExp.get(expiry) ?? []).sort((a, b) => (type === "put" ? b.strike - a.strike : a.strike - b.strike));
    const outside = chain.findIndex((q) => {
      const em = expectedMove(spot, q.iv, days);
      return em != null && (type === "put" ? q.strike < spot - em : q.strike > spot + em);
    });
    const why = (r: string) => { firstReason ??= r; };
    if (outside < 0) { why(`${expiry}: no strike outside the expected move (IV missing or chain too short)`); continue; }
    const S = chain[outside];
    const L = chain[outside + 1];
    if (!L) { why(`${S.symbol}: no next strike for the long leg`); continue; }
    const em = expectedMove(spot, S.iv, days)!;
    if (!(L.bid > 0) || !(L.ask >= L.bid)) { why(`${L.symbol}: long leg has no bid`); continue; }
    if (!(S.bid > 0) || !(S.ask >= S.bid)) { why(`${S.symbol}: short leg has no bid`); continue; }
    const oiS = args.openInterest.get(S.symbol) ?? null;
    const oiL = args.openInterest.get(L.symbol) ?? null;
    if (!(oiS != null && oiS >= V2.surge.legMinOpenInterest) || !(oiL != null && oiL >= V2.surge.legMinOpenInterest)) { why(`${S.symbol}/${L.strike}: open interest ${oiS ?? "unknown"}/${oiL ?? "unknown"} under ${V2.surge.legMinOpenInterest}`); continue; }
    const credit = S.bid - L.ask; // natural: sell the short at its bid, buy the long at its ask
    const buyBack = S.ask - L.bid;
    if (!(credit > 0)) { why(`${S.symbol}/${L.strike}: natural credit $${credit.toFixed(2)} not above 0`); continue; }
    const relB = relativeRuleB(buyBack, credit);
    if (!relB.ok) { why(`${S.symbol}/${L.strike}: buy-back $${buyBack.toFixed(2)} vs credit $${credit.toFixed(2)} (A3.2 relative rule B: under 20%)`); continue; }
    const rv = args.rv;
    if (rv == null || S.iv == null || !(S.iv > rv)) { why(`${S.symbol}: implied ${S.iv ?? "n/a"} not above ${V2.rvDays}-day realized ${rv ?? "n/a"}`); continue; }
    const width = r4(Math.abs(S.strike - L.strike));
    const limit = r2(floorTo(credit, 0.01));
    if (!(limit > 0) || !(limit < width)) { why(`${S.symbol}/${L.strike}: credit $${limit.toFixed(2)} not between $0.01 and the width`); continue; }
    const maxLoss = r2((width - limit) * 100 + fees);
    const breakeven = r4(type === "put" ? S.strike - limit : S.strike + limit);
    const beyondStop = args.stop == null ? null : type === "put" ? S.strike < args.stop : S.strike > args.stop;
    return {
      kind: "credit", legs: [{ symbol: S.symbol, side: "sell", strike: S.strike }, { symbol: L.symbol, side: "buy", strike: L.strike }], expiry, width,
      entryMid: r4(mid(S) - mid(L)), limit, natural: r4(credit), tick: 0.01, fees, maxLoss, spreadRatio: r4((S.ask - S.bid) / S.ask), naturalMinusMid: r4(mid(S) - mid(L) - credit), relB: relB.ratio,
      reach: { tp1: NaN, intrinsic: 0, need: 0, model: null },
      leg: { bid: L.bid, volume: L.volume, openInterest: oiL, delta: L.delta }, days,
      em, iv: S.iv, rv, shortDelta: S.delta, beyondStop, breakeven,
    };
  }
  return { reason: firstReason ?? `no ${type} ${term.min}-${term.max} days out`, candidates: inWindow.length };
}

/**
 * A4.1 condor-F: 30-45 days out (nearest 30), short strikes the first listed strikes outside the 1-SD
 * expected move on each side (each with its own IV), wings one listed strike further out. Qualifies when
 * every leg has a bid above 0 and an ask, the natural credit is above 0, and the worst case of the wider
 * wing with fees, at the mid credit rounded down, is within `cap`.
 */
export function chooseCondorF(spot: number, quotes: Quote[], today: string, cap: number): (CondorPick & { expiry: string; em: number }) | { reason: string } {
  if (!(spot > 0)) return { reason: "no price" };
  const term = V2.terms.F;
  const ok = (q: Quote) => q.bid > 0 && q.ask > 0 && q.ask >= q.bid;
  const expiries = [...new Set(quotes.map((q) => q.expiry))].filter((e) => daysBetween(today, e) >= term.min && daysBetween(today, e) <= term.max)
    .sort((a, b) => Math.abs(daysBetween(today, a) - term.pref) - Math.abs(daysBetween(today, b) - term.pref) || a.localeCompare(b));
  let reason = `no expiry ${term.min}-${term.max} days out`;
  for (const expiry of expiries) {
    const days = daysBetween(today, expiry);
    const puts = quotes.filter((q) => q.expiry === expiry && q.type === "put").sort((a, b) => b.strike - a.strike);
    const calls = quotes.filter((q) => q.expiry === expiry && q.type === "call").sort((a, b) => a.strike - b.strike);
    const ip = puts.findIndex((q) => { const em = expectedMove(spot, q.iv, days); return em != null && q.strike < spot - em; });
    const ic = calls.findIndex((q) => { const em = expectedMove(spot, q.iv, days); return em != null && q.strike > spot + em; });
    const sp = puts[ip], lp = puts[ip + 1], sc = calls[ic], lc = calls[ic + 1];
    if (ip < 0 || ic < 0 || !lp || !lc) { reason = `${expiry}: no strikes outside the expected move with a wing`; continue; }
    if (![sp, lp, sc, lc].every(ok)) { reason = `${expiry}: a leg has no bid`; continue; }
    const width = r4(Math.max(sp.strike - lp.strike, lc.strike - sc.strike));
    const midCredit = mid(sp) - mid(lp) + mid(sc) - mid(lc);
    const naturalCredit = sp.bid - lp.ask + sc.bid - lc.ask;
    const limit = floorTo(midCredit, 0.01);
    if (!(naturalCredit > 0) || !(limit > 0) || !(limit < width)) { reason = `${expiry}: credit not above 0 or not under the width`; continue; }
    const maxLoss = r2((width - limit) * 100 + roundTripFees(4));
    if (maxLoss > cap + 1e-9) { reason = `${expiry}: worst case $${maxLoss.toFixed(2)} over the $${cap} cap`; continue; }
    const em = expectedMove(spot, sc.iv, days) ?? 0;
    return { shortPut: sp, longPut: lp, shortCall: sc, longCall: lc, width, midCredit, naturalCredit, distancePct: (Math.min(spot - sp.strike, sc.strike - spot) / spot) * 100, expiry, em };
  }
  return { reason };
}

// ---------- Condor (comparator, DIFFERS) ----------
export interface CondorPick {
  shortPut: Quote; longPut: Quote; shortCall: Quote; longCall: Quote;
  width: number; midCredit: number; naturalCredit: number; distancePct: number;
}

/**
 * v1's rule: the qualifying pair whose nearer short strike is farthest from spot (ties: larger mid
 * credit, then the lower short put). Qualifies when every leg has a bid above 0 and an ask, the
 * natural credit is above 0, and max loss with fees, (width - mid credit) x 100 + fees, is within `cap`.
 */
export function chooseCondor(spot: number, puts: Quote[], calls: Quote[], width: number, cap: number): CondorPick | null {
  if (!(spot > 0) || !(width > 0)) return null;
  const byStrike = (qs: Quote[]) => new Map(qs.filter((q) => q.bid > 0 && q.ask > 0 && q.ask >= q.bid).map((q) => [r2(q.strike), q]));
  const P = byStrike(puts);
  const C = byStrike(calls);
  const minCredit = width - (cap - roundTripFees(4)) / 100;
  let best: CondorPick | null = null;
  for (const sp of P.values()) {
    if (!(sp.strike < spot)) continue;
    const lp = P.get(r2(sp.strike - width));
    if (!lp) continue;
    for (const sc of C.values()) {
      if (!(sc.strike > spot)) continue;
      const lc = C.get(r2(sc.strike + width));
      if (!lc) continue;
      const midCredit = mid(sp) - mid(lp) + mid(sc) - mid(lc);
      const naturalCredit = sp.bid - lp.ask + sc.bid - lc.ask;
      // The order goes at the mid credit rounded down, so the cap is checked on that price.
      if (!(naturalCredit > 0) || floorTo(midCredit, 0.01) + 1e-9 < minCredit || !(midCredit < width)) continue;
      const distancePct = (Math.min(spot - sp.strike, sc.strike - spot) / spot) * 100;
      const tie = best != null && Math.abs(distancePct - best.distancePct) <= 1e-9;
      const better = !best || distancePct > best.distancePct + 1e-9
        || (tie && midCredit > best.midCredit + 1e-9)
        || (tie && Math.abs(midCredit - best.midCredit) <= 1e-9 && sp.strike < best.shortPut.strike);
      if (better) best = { shortPut: sp, longPut: lp, shortCall: sc, longCall: lc, width, midCredit, naturalCredit, distancePct };
    }
  }
  return best;
}

// ---------- Marks, fills ----------
/**
 * Value of a held structure per share. Debit structures: what selling it brings. Condor: the debit
 * to buy it back. "natural" closes (sells at the bid, buys at the ask); "openNatural" opens.
 */
export function markValue(credit: boolean, legs: Leg[], q: Map<string, { bid: number; ask: number }>, kind: "mid" | "natural" | "openNatural"): number | null {
  let v = 0;
  for (const l of legs) {
    const x = q.get(l.symbol);
    if (!x) return null;
    const px = kind === "mid" ? mid(x) : kind === "natural" ? (l.side === "sell" ? x.ask : x.bid) : l.side === "sell" ? x.bid : x.ask;
    v += credit ? (l.side === "sell" ? px : -px) : l.side === "buy" ? px : -px;
  }
  return v;
}

/** True when every leg is quoted with no bid (nothing can be sold). A missing quote is not "unbid". */
export function allLegsUnbid(legs: Leg[], q: Map<string, { bid: number }>): boolean {
  return legs.length > 0 && legs.every((l) => {
    const x = q.get(l.symbol);
    return x != null && !(x.bid > 0);
  });
}

/**
 * The net price per share of a filled order, positive, after checking its sign: opening a condor
 * and closing a debit structure take a credit; the reverse pay a debit. A multi-leg price is rebuilt
 * from its legs (sells less buys) when they carry fills, else read from the parent (Alpaca: positive
 * is a debit, negative a credit). A wrong sign throws instead of being hidden.
 */
export async function netFillOf(o: AlpacaOrder, rec: { legs: Leg[]; kind: Kind }, opening: boolean, nested: (id: string) => Promise<AlpacaOrder>): Promise<number> {
  const num = (x: unknown) => (x == null || String(x).trim() === "" ? NaN : Number(x));
  if (rec.legs.length === 1) {
    const p = num(o.filled_avg_price);
    if (!(p > 0)) throw new Error(`order ${o.id}: no fill price yet`);
    return p;
  }
  const wantCredit = rec.kind === "condor" || rec.kind === "credit" ? opening : !opening;
  let legs = o.legs ?? [];
  if (!legs.length || legs.some((l) => !Number.isFinite(num(l.filled_avg_price)))) legs = (await nested(o.id)).legs ?? [];
  let credit: number;
  if (legs.length && legs.every((l) => Number.isFinite(num(l.filled_avg_price)))) {
    credit = legs.reduce((a, l) => a + (l.side === "sell" ? 1 : -1) * num(l.filled_avg_price), 0);
  } else {
    const own = num(o.filled_avg_price);
    if (!Number.isFinite(own) || own === 0) throw new Error(`order ${o.id}: no fill price yet`);
    credit = -own;
  }
  if (wantCredit ? !(credit > 0) : !(credit < 0)) {
    throw new Error(`order ${o.id}: fill ${credit.toFixed(4)} has the wrong sign for ${rec.kind} ${opening ? "open" : "close"} (expected a ${wantCredit ? "credit" : "debit"})`);
  }
  return r4(Math.abs(credit));
}

/** Net P&L in dollars of one contract (fees in). `entry` and `exit` are per-share prices. */
export function netPnl(kind: Kind, entry: number, exit: number, fees: number): number {
  return r2((kind === "condor" || kind === "credit" ? entry - exit : exit - entry) * 100 - fees);
}

/** Per-leg fill prices of a multi-leg order (nested read when the parent lacks them), or null. */
export async function legFillsOf(o: AlpacaOrder, nested: (id: string) => Promise<AlpacaOrder>): Promise<Record<string, number> | null> {
  const num = (x: unknown) => (x == null || String(x).trim() === "" ? NaN : Number(x));
  let legs = o.legs ?? [];
  if (!legs.length || legs.some((l) => !Number.isFinite(num(l.filled_avg_price)))) legs = (await nested(o.id).catch(() => o)).legs ?? [];
  if (!legs.length || legs.some((l) => !Number.isFinite(num(l.filled_avg_price)) || !l.symbol)) return null;
  return Object.fromEntries(legs.map((l) => [String(l.symbol).toUpperCase(), num(l.filled_avg_price)]));
}

/**
 * The condor's two wings as shadow rows (owner's addendum, 2026-12-11, PROPOSED): each credit
 * spread's net P&L from the condor's own leg fills (else the mids logged at entry and exit, labelled
 * MODELED-MID), per R (its own max loss, width - wing credit, fees on two legs) and per dollar of
 * capital (the condor's max loss).
 */
export function condorWings(held: TradeRecord, exitLegFills: Record<string, number> | null, exitMids: Record<string, number> | null): TradeRecord[] {
  const width = held.width ?? 0;
  const fees2 = roundTripFees(2);
  const out: TradeRecord[] = [];
  for (const [wing, short, long] of [["put", held.legs[0], held.legs[1]], ["call", held.legs[2], held.legs[3]]] as const) {
    if (!short || !long) continue;
    const fromFills = Boolean(held.entryLegFills && exitLegFills);
    const inS = fromFills ? held.entryLegFills![short.symbol] : held.entryLegMids?.[short.symbol];
    const inL = fromFills ? held.entryLegFills![long.symbol] : held.entryLegMids?.[long.symbol];
    const outS = fromFills ? exitLegFills![short.symbol] : exitMids?.[short.symbol];
    const outL = fromFills ? exitLegFills![long.symbol] : exitMids?.[long.symbol];
    if (![inS, inL, outS, outL].every((x) => x != null && Number.isFinite(x))) {
      out.push({ ...held, kind: "condor", wing, legs: [short, long], reason: "wing prices missing", wingBasis: fromFills ? "LEG-FILLS" : "MODELED-MID" });
      continue;
    }
    const credit = inS! - inL!;
    const debit = outS! - outL!;
    const maxLoss = r2((width - credit) * 100 + fees2);
    const pnl = r2((credit - debit) * 100 - fees2);
    out.push({ ...held, kind: "condor", wing, legs: [short, long], entryFill: r4(credit), exitFill: r4(debit), fees: fees2, maxLoss, pnl, pnlR: maxLoss > 0 ? r4(pnl / maxLoss) : undefined, capitalHeld: held.maxLoss, wingBasis: fromFills ? "LEG-FILLS" : "MODELED-MID" });
  }
  return out;
}

/** OCC symbols carry C or P before the 8-digit strike. */
export const isCall = (sym: string) => /C\d{8}$/.test(sym);
/** The trade's expiry: its record's, or read from its first leg's OCC symbol. */
export function expiryOf(rec: { expiry?: string; legs: Leg[] }): string | null {
  if (rec.expiry) return rec.expiry;
  const m = rec.legs[0] ? /(\d{2})(\d{2})(\d{2})[CP]\d{8}$/.exec(rec.legs[0].symbol) : null;
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : null;
}
/**
 * Settlement at expiry from the stock's close: the structure's value (a debit's proceeds, a credit's cost
 * to close, as `markValue` reads them) at intrinsic, and the shares exercise and assignment deliver
 * (a long call or short put in the money +100, a short call or long put -100). In the money: a cent or more.
 */
export function expirySettlement(legs: Leg[], close: number, credit: boolean): { value: number; shares: number } {
  let buys = 0;
  let sells = 0;
  let shares = 0;
  for (const l of legs) {
    const call = isCall(l.symbol);
    const intr = Math.max(0, call ? close - l.strike : l.strike - close);
    if (l.side === "buy") buys += intr; else sells += intr;
    if (intr >= 0.01) shares += (call ? 100 : -100) * (l.side === "buy" ? 1 : -1);
  }
  return { value: r4(credit ? sells - buys : buys - sells), shares };
}

// ---------- Pre-trade (section 7) ----------
export interface Book {
  /** Realised net P&L by arm. */
  realised: Record<ArmId, number>;
  /** Open trades (entries working, held, exiting). */
  open: { arm: ArmId; kind: Kind; maxLoss: number; underlying: string; direction?: string; signal?: string; legs?: Leg[]; filled?: boolean; positionId?: string }[];
  /** Closed trades, oldest first. */
  closed: { arm: ArmId; kind: Kind; pnl: number; maxLoss: number; day: string; seq?: number; signal?: string }[];
}

/**
 * The reason an order is blocked, or null. Section 7 items 1, 2, 3 and 8 (G10). Each signal
 * (Execute, Watch, the condor) keeps its own model book, so the comparator never blocks the primary.
 */
export function preTradeBlock(fullBook: Book, arm: Arm, kind: Kind, maxLoss: number, today: string, signal?: string): string | null {
  const book: Book = { realised: fullBook.realised, open: fullBook.open.filter((o) => o.signal === signal), closed: fullBook.closed.filter((c) => c.signal === signal) };
  const realised = book.closed.filter((c) => c.arm === arm.id).reduce((a, c) => a + c.pnl, 0);
  const cap = armCap(arm, realised);
  if (maxLoss > cap + 1e-9) return `worst case $${maxLoss.toFixed(2)} over the $${cap} cap`;
  if (arm.floor != null) {
    const after = (arm.start ?? 0) + realised - book.open.filter((o) => o.arm === arm.id).reduce((a, o) => a + o.maxLoss, 0) - maxLoss;
    if (after < arm.floor - 1e-9) return `model equity after the worst case $${after.toFixed(2)} under the $${arm.floor} floor`;
  }
  if (book.open.filter((o) => o.arm === arm.id && o.kind === kind).length >= V2.maxOpenPerStructure) return `${V2.maxOpenPerStructure} ${kind} positions already open in arm ${arm.id}`;
  const mine = book.closed.filter((c) => c.arm === arm.id && c.kind === kind);
  if (mine.some((c) => c.day === today && c.pnl <= -(c.maxLoss - 0.01))) return "stopped for the day after a full-size loss";
  const last2 = mine.slice(-2);
  if (last2.length === 2 && last2.every((c) => c.pnl < 0) && last2[1].day === today) return "stopped for the day after 2 losses in a row (G10)";
  return null;
}

// ---------- Records ----------
export interface TradeRecord {
  v: "v2";
  kind: Kind;
  arm: ArmId;
  underlying: string;
  label?: "DIFFERS";
  setupKey?: string;
  setupLog?: Record<string, unknown>;
  stockR?: { r: number; hit: string; at: string; basis: string };
  setup?: Omit<Setup, "key">;
  direction?: "bullish" | "bearish";
  legs: Leg[];
  expiry?: string;
  width?: number;
  spot?: number;
  attempt?: number;
  entryMid?: number;
  limit?: number;
  natural?: number;
  tick?: number;
  fees?: number;
  maxLoss?: number;
  riskPctOfModel?: number;
  spreadRatio?: number;
  naturalMinusMid?: number;
  reach?: Pick["reach"];
  leg?: Pick["leg"];
  surge?: SurgeStock & { prevBeyond: boolean | null; pass: boolean };
  rules?: Record<string, boolean>;
  timeExitDay?: string;
  clientOrderId?: string;
  entryFill?: number;
  rawFill?: string;
  slippage?: number;
  exitReason?: string;
  exitMid?: number;
  exitFill?: number;
  exitSlippage?: number;
  pnl?: number;
  pnlR?: number;
  touched3?: boolean;
  /** Per-leg fill prices by contract (entry and exit), from the broker's nested legs where it gives them. */
  entryLegFills?: Record<string, number>;
  exitLegFills?: Record<string, number>;
  /** The natural-side price at entry (debit paid at the ask, condor credit at the bid) and at exit. */
  entryNatural?: number;
  exitNatural?: number;
  /** Net P&L had both sides filled at natural (fees in). */
  pnlNatural?: number;
  /** Condor wing shadow: which wing, and how its numbers were read. */
  wing?: "put" | "call";
  wingBasis?: "LEG-FILLS" | "MODELED-MID";
  exitLegMids?: Record<string, number>;
  /** The arm's cap at the entry's pass (null: none). */
  cap?: number | null;
  /** How the arm prices its orders. */
  fillAt?: "mid" | "natural";
  /** Execute (primary) or Watch (comparator); none for the condor. */
  signal?: string;
  band?: string | null;
  /** Condor wing rows: the condor's buying power held, and condor P&L minus the two wings' (0 when the legs add up). */
  capitalHeld?: number;
  identityDiff?: number;
  entryLegMids?: Record<string, number>;
  reason?: string;
  fill?: "PAPER-FILL";
  /** A4: "F" or "S"; none is the baseline. */
  version?: "F" | "S";
  /** A4.1 / A4.2 write-down (logged, never a gate): breakeven at expiry, the 1-SD expected move, TP1 inside it, model EV after fees and the natural-vs-mid cost. */
  writeDown?: Record<string, unknown>;
  /** Earnings and ex-dividend dates read for the hold (A4.1, A4.2). */
  dates?: { exDividend: string[] | null; earnings: string[] | "unknown" | "none (ETF)"; basis: string; flagged: boolean };
  /** A4.2: implied vs realized volatility, the short leg's delta, and whether the short strike sits beyond the setup's stop. */
  vrp?: { iv: number; rv: number };
  shortDelta?: number | null;
  beyondStop?: boolean | null;
  /** A3.2's ratio on a spread. */
  relB?: number | null;
  /** C-F and S: max loss as a share of a $500 account (shadow, the guide's 1-5% band). */
  shareOf500?: number;
  /** Stock from exercise or assignment, and the order that closed it. */
  assignedStock?: { shares: number; brokerShares: number | null; closeOrderId: string | null; basis: string };
  /** A3.4-R1 / A6: an overlap block's kind and holder ("plan", or the test's arms). */
  overlapKind?: "outside" | "opposite";
  overlapHolder?: string;
  /** A3.4-R1 section 4: contracts this position shares, same side, with other arms of this test, and those arms' positions. */
  sharedContracts?: string[];
  sharedWith?: { arm: ArmId; positionId?: string }[];
}

interface EventRow { id: number; created_at: string; position_id: string; action: string; status: string; broker_order_id: string | null; note: string | null }

export function parseRecord(note: string | null): TradeRecord | null {
  if (!note) return null;
  const i = note.indexOf("{");
  if (i < 0) return null;
  try { return JSON.parse(note.slice(i)) as TradeRecord; } catch { return null; }
}

/**
 * Quotes from option snapshots. A snapshot with no quote, or no ask, is left out (a missing quote is
 * never read as "no bid"). Option volume counts only when the snapshot's daily bar is `today`'s.
 */
export function toQuotes(snaps: Record<string, unknown>, today?: string): Quote[] {
  const out: Quote[] = [];
  for (const [symbol, raw] of Object.entries(snaps)) {
    const s = raw as { latestQuote?: { bp?: number; ap?: number }; greeks?: { delta?: number }; impliedVolatility?: number; dailyBar?: { v?: number; t?: string } };
    const m = /(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(symbol);
    if (!m) continue;
    const bid = Number(s.latestQuote?.bp ?? 0);
    const ask = Number(s.latestQuote?.ap ?? 0);
    if (!s.latestQuote || !Number.isFinite(bid) || !Number.isFinite(ask) || !(ask > 0) || bid < 0) continue;
    const barDay = s.dailyBar?.t ? nyDate(Date.parse(s.dailyBar.t)) : null;
    const volume = today == null || barDay === today ? Number(s.dailyBar?.v ?? 0) || 0 : 0;
    const delta = Number(s.greeks?.delta);
    const iv = Number(s.impliedVolatility);
    out.push({
      symbol: symbol.toUpperCase(), strike: Number(m[5]) / 1000, expiry: `20${m[1]}-${m[2]}-${m[3]}`, type: m[4] === "C" ? "call" : "put",
      bid, ask, delta: Number.isFinite(delta) ? delta : null, iv: Number.isFinite(iv) && iv > 0 ? iv : null, volume,
    });
  }
  return out;
}

export const XO2_ACTIONS = ["xo2_setup", "xo2_stockr", "xo2_wing", "xo2_gate", "xo2_block", "xo2_entry", "xo2_cancel", "xo2_filled", "xo2_exit", "xo2_closed", "xo2_shadow", "xo2_skip", "xo2_error"] as const;
const OPEN_ACTIONS = new Set(["xo2_entry", "xo2_cancel", "xo2_filled", "xo2_exit"]);
const PAGE = 1000;
const FINAL = new Set(["filled", "canceled", "expired", "rejected", "done_for_day", "replaced", "stopped", "suspended"]);
/** A trade's last row other than its condor wing shadows, which follow its xo2_closed row (round 5, item 2). */
const lastRow = (list: EventRow[]) => [...list].reverse().find((r) => r.action !== "xo2_wing") ?? list[list.length - 1];
const clientId = (...parts: string[]) => `xo2-${createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 20)}`;

const TRADE_ACTIONS = ["xo2_entry", "xo2_cancel", "xo2_filled", "xo2_exit", "xo2_closed", "xo2_shadow", "xo2_wing", "xo2_skip", "xo2_error"];
/** The part of a select builder that paging needs (kept structural so each select keeps its own row type). */
type Pageable = { order: (col: string, o: { ascending: boolean }) => { range: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }> } };
/** Every page of a select (PAGE rows at a time), in id order. */
async function pageAll<T>(build: () => Pageable): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().order("id", { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`paper_mirror_events: ${error.message}`);
    const page = (data ?? []) as T[];
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

export interface V2State {
  /** Trades still to manage (working, held, exiting; a closed one inside the shadow window), every row in id order. */
  active: Map<string, EventRow[]>;
  /** One xo2_closed row per finished trade (the model books' realised P&L and the G10 checks). */
  closedRows: EventRow[];
  /** xo2_entry rows inside the read window (A2's one entry per plan, arm and structure; the condor's day). */
  recentEntries: EventRow[];
  /** xo2_setup and xo2_stockr rows: inside the read window, the "first" rows and stock-R rows inside the shadow window, and every one for today's scan symbols. */
  setupRows: EventRow[];
  /** Today's xo2_gate rows (the surge gate's consecutive passes). */
  gatesToday: EventRow[];
  /** When the runner logged its first setup (A3.3's horizon), or null. */
  firstSetupAt: string | null;
}

/**
 * The pass's reads (review round 3, B2): bounded by trades and by the read windows, never by every row
 * ever logged. Gate, block, wing and shadow rows older than today are never read with their notes.
 */
export async function loadState(supabase: SupabaseClient, now: number, scanSymbols: readonly string[]): Promise<V2State> {
  const pm = () => supabase.from("paper_mirror_events");
  const COLS = "id, created_at, position_id, action, status, broker_order_id, note";
  const windowFrom = new Date(now - V2.readWindowDays * DAY_MS).toISOString();
  const shadowFrom = new Date(now - V2.shadowWindowDays * DAY_MS).toISOString();
  const todayFrom = new Date(now - 24 * 3600_000).toISOString();
  type Light = { id: number; created_at: string; position_id: string; action: string };
  const [light, closedRows, recentEntries, inWindow, firstsAndShadows, gatesToday, firstSetup] = await Promise.all([
    pageAll<Light>(() => pm().select("id, created_at, position_id, action").eq("mode", "paper").in("action", TRADE_ACTIONS)),
    pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").eq("action", "xo2_closed")),
    pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").eq("action", "xo2_entry").gte("created_at", windowFrom)),
    pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").in("action", ["xo2_setup", "xo2_stockr"]).gte("created_at", windowFrom)),
    pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").in("action", ["xo2_setup", "xo2_stockr"]).in("status", ["first", "stop", "tp1"]).gte("created_at", shadowFrom)),
    pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").eq("action", "xo2_gate").gte("created_at", todayFrom)),
    pm().select("id, created_at").eq("mode", "paper").eq("action", "xo2_setup").order("id", { ascending: true }).limit(1)
      .then(({ data, error }) => { if (error) throw new Error(`paper_mirror_events: ${error.message}`); return (data ?? []) as { created_at: string }[]; }),
  ]);
  const bySymbol: EventRow[] = [];
  const syms = [...new Set(scanSymbols)];
  for (let i = 0; i < syms.length; i += 100) {
    bySymbol.push(...(await pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").in("action", ["xo2_setup", "xo2_stockr"]).in("symbol", syms.slice(i, i + 100)))));
  }
  const lastOf = new Map<string, Light>();
  for (const r of light) lastOf.set(r.position_id, r);
  const wanted = [...lastOf.values()]
    .filter((r) => OPEN_ACTIONS.has(r.action) || (r.action === "xo2_closed" && r.created_at >= shadowFrom))
    .map((r) => r.position_id);
  const activeRows: EventRow[] = [];
  for (let i = 0; i < wanted.length; i += 100) {
    activeRows.push(...(await pageAll<EventRow>(() => pm().select(COLS).eq("mode", "paper").in("position_id", wanted.slice(i, i + 100)))));
  }
  activeRows.sort((a, b) => a.id - b.id);
  const active = new Map<string, EventRow[]>();
  for (const r of activeRows) if (TRADE_ACTIONS.includes(r.action)) active.set(r.position_id, [...(active.get(r.position_id) ?? []), r]);
  const seen = new Set<number>();
  const setupRows = [...inWindow, ...firstsAndShadows, ...bySymbol].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true))).sort((a, b) => a.id - b.id);
  return { active, closedRows, recentEntries, setupRows, gatesToday, firstSetupAt: firstSetup[0]?.created_at ?? null };
}

/** Usable regular-session 15-minute bars (the feed's delay applied) and the closed daily bars, for one symbol. */
async function readBars(symbol: string, now: number, fromMs: number, dailyDays = 40): Promise<{ bars15: Bar[]; daily: Bar[] }> {
  const delayMs = resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).contractualDelayMs;
  const [raw15, rawDay] = await Promise.all([
    fetchBars(symbol, "15Min", new Date(fromMs), new Date(now), "us_equity"),
    fetchBars(symbol, "1Day", new Date(now - dailyDays * DAY_MS), new Date(now), "us_equity"),
  ]);
  const session = raw15.filter((b) => { const m = nyMinutes(Date.parse(b.t)); return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN; });
  const bars15 = availableBars(session, { timeframe: "15Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(now) });
  return { bars15, daily: rawDay.filter((b) => nyDate(Date.parse(b.t)) < nyDate(now)) };
}

export interface V2Result { placed: number; notes: string[]; errors: string[] }

/** One runner pass. Paper only. The caller checks the broker's clock; this checks New York time again. */
export async function runOptionPaperV2(supabase: SupabaseClient, creds: AlpacaCreds, now: number, deadline: number = Number.POSITIVE_INFINITY): Promise<V2Result> {
  const out: V2Result = { placed: 0, notes: [], errors: [] };
  if (creds.mode !== "paper") return { ...out, notes: ["not paper: refused"] };
  if (!V2.preregSha256) return { ...out, notes: ["v2 pre-registration not frozen: nothing runs"] };
  if (tradingDisabled()) return { ...out, notes: ["kill switch on: nothing runs"] };
  if (!inRegularSession(now)) return { ...out, notes: ["outside 9:30 AM-4:00 PM ET: skipped"] };
  const day = nyDate(now);
  const minutes = nyMinutes(now);

  const closeMin = nyMinutes(sessionCloseAt(day).getTime());
  // Today's scan, read first: its symbols pick which older setup rows the pass needs (B2).
  const { data: scanRows, error: scanErr } = await supabase
    .from("daily_scans")
    .select("id, scan_date, symbol, direction, score, output_state, entry, stop_loss, take_profit_1, master_profit, detail, created_at")
    .eq("scan_date", day);
  if (scanErr) out.errors.push(`daily_scans: ${scanErr.message}`);
  const num = (x: unknown) => (x == null || !Number.isFinite(Number(x)) ? null : Number(x));
  // The same filter the dashboard's list applies: complete levels, not retired or already through the stop.
  const live = (r: Record<string, unknown>) => isComplete(r as never) && !isInvalidated(r as never);
  const todays = ((scanRows ?? []) as Record<string, unknown>[]).map((r) => {
    const symbol = String(r.symbol).toUpperCase();
    const direction: "bullish" | "bearish" = r.direction === "bearish" ? "bearish" : "bullish";
    const entry = num(r.entry);
    const stop = num(r.stop_loss);
    return {
      key: planKey(symbol, direction, entry, stop), id: String(r.id), symbol, direction, score: Number(r.score), entry, stop, tp1: num(r.take_profit_1), mtp: num(r.master_profit), scanDate: String(r.scan_date),
      verdict: String(r.output_state), scoreSummary: (r.detail as { scoreSummary?: unknown } | null)?.scoreSummary ?? null, tradable: live(r), scanCreatedAt: r.created_at == null ? null : String(r.created_at),
    };
  });
  const st = await loadState(supabase, now, todays.map((t) => t.symbol));
  const trades = st.active;

  const log = async (positionId: string, action: string, rec: TradeRecord, o: AlpacaOrder | null, status?: string, extra: Record<string, unknown> = {}) => {
    const { error: e } = await supabase.from("paper_mirror_events").insert({
      mode: "paper", position_id: positionId, symbol: rec.legs.map((l) => l.symbol).join("/") || rec.underlying,
      side: rec.kind === "condor" || rec.kind === "credit" ? "short" : "long", action, qty: 1, sim_price: rec.limit ?? null, stop_price: rec.setup?.stop ?? null,
      broker_order_id: o?.id ?? null, status: status ?? o?.status ?? "logged", note: `${V2.tag} ${JSON.stringify(rec)}`, ...extra,
    });
    if (e) throw new Error(`paper_mirror_events: ${e.message}`);
  };

  const send = async (rec: TradeRecord, cid: string, opening: boolean, limit: number): Promise<AlpacaOrder> => {
    const existing = await getOrderByClientId(creds, cid);
    if (existing) return existing;
    if (rec.legs.length === 1) {
      const l = rec.legs[0];
      return (await placeOrder(creds, { symbol: l.symbol, qty: 1, side: opening ? l.side : l.side === "buy" ? "sell" : "buy", type: "limit", limitPrice: limit, clientOrderId: cid })) as AlpacaOrder;
    }
    const legs: SpreadLeg[] = rec.legs.map((l) => ({
      symbol: l.symbol,
      side: opening ? l.side : l.side === "buy" ? "sell" : "buy",
      positionIntent: opening ? (l.side === "buy" ? "buy_to_open" : "sell_to_open") : l.side === "buy" ? "sell_to_close" : "buy_to_close",
    }));
    // Alpaca mleg: a positive limit is a debit, a negative one a credit.
    return (await placeSpreadOrder(creds, { legs, qty: 1, limitPrice: limit, clientOrderId: cid })) as AlpacaOrder;
  };

  /** Writes the row (with its client order id) before sending, then the broker's answer. */
  const sendLogged = async (positionId: string, action: "xo2_entry" | "xo2_exit", rec: TradeRecord, cid: string, opening: boolean, limit: number) => {
    const r = { ...rec, clientOrderId: cid };
    await log(positionId, action, r, null, "sending");
    let o: AlpacaOrder;
    try {
      o = await send(r, cid, opening, limit);
    } catch (err) {
      const accepted = await getOrderByClientId(creds, cid).catch(() => null);
      if (accepted) { out.placed++; await log(positionId, action, r, accepted); return; }
      const reason = `broker refused: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      if (action === "xo2_entry") await log(positionId, "xo2_error", { ...r, reason }, null, "error");
      throw err;
    }
    out.placed++;
    await log(positionId, action, r, o);
  };

  const cancelAndSettle = async (id: string): Promise<AlpacaOrder> => {
    await cancelOrder(creds, id).catch(() => undefined);
    let after = await getOrder(creds, id);
    for (let i = 0; i < 5 && !FINAL.has(after.status) && Date.now() < deadline; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      after = await getOrder(creds, id);
    }
    return after;
  };
  const netFill = (o: AlpacaOrder, rec: TradeRecord, opening: boolean) => netFillOf(o, rec, opening, (id) => getOrder(creds, id, { nested: true }));
  const quotesFor = async (symbols: string[]) => new Map(toQuotes(await fetchOptionSnapshots({ symbols })).map((q) => [q.symbol, q]));
  /** The paper account's option positions, signed (short negative), read once a pass; null when unreadable. */
  let positionsMemo: Promise<Map<string, number> | null> | null = null;
  const brokerPositions = () => (positionsMemo ??= getPositions(creds).then(
    (ps) => new Map((ps ?? []).map((x) => [String(x.symbol).toUpperCase(), Math.abs(Number(x.qty)) * (String(x.side) === "short" || Number(x.qty) < 0 ? -1 : 1)] as const)),
    () => null,
  ));
  /**
   * The setup's own exit (spec section 5, "a definite indication"): the live stock exit's rules
   * (`readGannExitFromBars`, the same reading the live and replay exits use) on the stock's closed
   * daily bars, from the setup's stop and the stock's price at the option's fill. A rule that says
   * leave, or a usable 15-minute bar since the fill through the stop those rules give, is the exit.
   */
  const stockExit = async (rec: TradeRecord, sinceMs: number): Promise<string | null> => {
    const stop = rec.setup?.stop;
    const entryPrice = rec.spot;
    if (stop == null || !Number.isFinite(stop) || entryPrice == null || !(entryPrice > 0)) return null;
    const long = rec.direction !== "bearish";
    const { bars15, daily } = await readBars(rec.underlying, now, sinceMs, 400);
    const since = bars15.filter((b) => Date.parse(b.t) >= sinceMs);
    const best = since.length ? (long ? Math.max(...since.map((b) => b.h)) : Math.min(...since.map((b) => b.l))) : null;
    const reading = readGannExitFromBars({ symbol: rec.underlying, side: long ? "long" : "short", entryPrice, initialStop: stop, openedAt: new Date(sinceMs).toISOString(), best, style: "swing" }, daily, null);
    if (reading.exit) return `setup exit (${reading.exit.reason})`;
    const crossed = since.some((b) => (long ? b.l <= reading.stop : b.h >= reading.stop));
    return crossed ? `stop (setup stop ${reading.stopReason} ${r2(reading.stop)} crossed)` : null;
  };

  /**
   * This test's own signed holding in each contract (+1 a long leg, -1 a short leg) as a range: an entry
   * still working, or an exit still out, may have filled since its last row, so it counts either way.
   * Used by the overlap check (A3.4-R1) and the assignment check, never to net one arm against another.
   */
  type Holder = { arm: ArmId; side: "buy" | "sell"; positionId: string };
  const own = new Map<string, { lo: number; hi: number; holders: Holder[] }>();
  const addOwn = (l: Leg, arm: ArmId, positionId: string, certain: boolean) => {
    const b = own.get(l.symbol) ?? { lo: 0, hi: 0, holders: [] };
    const q = l.side === "buy" ? 1 : -1;
    if (certain) { b.lo += q; b.hi += q; } else { b.lo += Math.min(q, 0); b.hi += Math.max(q, 0); }
    b.holders.push({ arm, side: l.side, positionId });
    own.set(l.symbol, b);
  };
  for (const [positionId, list] of trades) {
    if (list[0].action !== "xo2_entry") continue;
    const first = parseRecord(list[0].note);
    if (!first) continue;
    const last = lastRow(list);
    const lastRec = parseRecord(last.note) ?? first;
    const leftToExpire = last.action === "xo2_closed" && /left to expire/.test(String(lastRec.exitReason ?? "")) && (expiryOf(first) ?? "") >= day;
    const certain = last.action === "xo2_filled" ? true : ["xo2_entry", "xo2_cancel", "xo2_exit"].includes(last.action) || leftToExpire ? false : null;
    if (certain == null) continue;
    for (const l of first.legs) addOwn(l, first.arm, positionId, certain);
  }
  /** True for one more short in `sym` than the broker still holds against what this test can hold (an assignment). */
  const assignedUsed = new Map<string, number>();
  const takeAssignment = (pos: Map<string, number>, sym: string) => {
    const b = own.get(sym);
    if (!b) return false;
    const excess = Math.round((pos.get(sym) ?? 0) - b.hi);
    const used = assignedUsed.get(sym) ?? 0;
    if (excess - used < 1) return false;
    assignedUsed.set(sym, used + 1);
    return true;
  };

  // One snapshot of the broker's positions, read before this pass sends any order, so an exit that fills
  // during the pass is never read as an outside holding or an assignment (round 4, item 2).
  await brokerPositions();
  /** The broker's exercise, assignment and expiry records for the read window, read once a pass (null: unreadable). */
  let eventsMemo: Promise<{ type: string; symbol: string; date: string }[] | null> | null = null;
  const optionEvents = () => (eventsMemo ??= getOptionEvents(creds, addDays(day, -V2.shadowWindowDays)).then(
    (rows) => rows.map((r) => ({ type: String(r.activity_type), symbol: String(r.symbol ?? "").toUpperCase(), date: String(r.date ?? "") })),
    () => null,
  ));
  /** The record for one contract on or after `from`, of one of `types`. */
  const eventFor = async (sym: string, types: string[], from: string) => (await optionEvents())?.find((e) => e.symbol === sym && types.includes(e.type) && e.date.slice(0, 10) >= from) ?? null;

  // 1. Manage every trade already started (entries, holdings, exits, 3:1 shadows).
  for (const [positionId, list] of trades) {
    if (list[0].action !== "xo2_entry") continue;
    if (Date.now() > deadline) { out.errors.push("xo2: run deadline reached"); return out; }
    try {
      const last = lastRow(list);
      const first = parseRecord(list[0].note);
      if (!first) continue;
      const lastRec = parseRecord(last.note) ?? first;
      const credit = first.kind === "condor" || first.kind === "credit";
      if (["xo2_skip", "xo2_error"].includes(last.action)) continue;
      if (last.action === "xo2_shadow" || last.action === "xo2_wing") continue;

      if (last.action === "xo2_closed") {
        // Booked at $0 and left to expire (no bid on any leg): after expiry, check the broker's records once,
        // and close any stock an in-the-money expiry delivered (round 4, item 7).
        if (/left to expire/.test(String(lastRec.exitReason ?? ""))) {
          const exp = expiryOf(lastRec);
          if (!exp || day <= exp) continue;
          const recs = await Promise.all(lastRec.legs.map((l) => eventFor(l.symbol, ["OPEXC", "OPASN"], exp)));
          if (!recs.some(Boolean)) {
            if (daysBetween(exp, day) <= 3) continue;
            await log(positionId, "xo2_shadow", { ...lastRec, reason: `expiry checked: no exercise or assignment record after ${exp}` }, null, "expiry_checked");
            continue;
          }
          const bars = await fetchBars(lastRec.underlying, "1Day", new Date(Date.parse(`${exp}T00:00:00Z`)), new Date(Date.parse(`${exp}T00:00:00Z`) + 2 * DAY_MS), "us_equity");
          const close = bars.find((b) => nyDate(Date.parse(b.t)) === exp)?.c;
          if (close == null || !Number.isFinite(close)) continue;
          const x = expirySettlement(lastRec.legs, close, credit);
          const shown = (await brokerPositions())?.get(lastRec.underlying) ?? 0;
          const matches = x.shares !== 0 && Math.sign(shown) === Math.sign(x.shares) && Math.abs(shown) >= Math.abs(x.shares) - 1e-9;
          const sent = matches
            ? await placeOrder(creds, { symbol: lastRec.underlying, qty: Math.abs(x.shares), side: x.shares > 0 ? "sell" : "buy", type: "market", clientOrderId: clientId(positionId, "exp-stock") })
              .then((o) => (o as AlpacaOrder).id ?? null, (err: unknown) => { out.errors.push(`xo2 ${positionId}: stock from expiry not closed: ${err instanceof Error ? err.message : String(err)}`); return null; })
            : null;
          await log(positionId, "xo2_shadow", {
            ...lastRec, assignedStock: { shares: x.shares, brokerShares: shown, closeOrderId: sent, basis: "booked at $0 and left to expire, then exercised or assigned at expiry; the stock's P&L is not in the booked pnl" },
            reason: `expiry checked: worth $${x.value} at the ${lastRec.underlying} close $${close} (MODELED)`,
          }, null, "expiry_checked");
          continue;
        }
        // 3:1 shadow: after a 2:1 close, watch until the trade's original exit would have come.
        if (credit || !String(lastRec.exitReason ?? "").startsWith("target")) continue;
        const entryFill = lastRec.entryFill!;
        const fees = lastRec.fees ?? 0;
        const q = await quotesFor(lastRec.legs.map((l) => l.symbol));
        const v = markValue(false, lastRec.legs, q, "natural");
        const touched = v != null && netPnl(lastRec.kind, entryFill, v, fees) >= V2.shadowR * (lastRec.maxLoss ?? Infinity) - 1e-9;
        const filledAt = list.find((r) => r.action === "xo2_filled")?.created_at ?? list[0].created_at;
        const ended = day >= (lastRec.timeExitDay ?? "9999") || (await stockExit(lastRec, Date.parse(filledAt))) != null;
        if (touched || ended) await log(positionId, "xo2_shadow", { ...lastRec, touched3: touched, reason: touched ? `3:1 net touched (value $${v!.toFixed(2)})` : "original exit reached without 3:1" }, null, touched ? "touched" : "not_touched");
        continue;
      }

      let order = last.broker_order_id ? await getOrder(creds, last.broker_order_id) : null;
      if (!order && (last.action === "xo2_entry" || last.action === "xo2_exit") && lastRec.clientOrderId) {
        order = await getOrderByClientId(creds, lastRec.clientOrderId);
        if (order) { await log(positionId, last.action, lastRec, order); continue; }
        if (last.action === "xo2_entry") { await log(positionId, "xo2_error", { ...lastRec, reason: "order not sent" }, null, "error"); continue; }
      }
      const age = (now - Date.parse(last.created_at)) / 60000;

      if (last.action === "xo2_entry" || last.action === "xo2_cancel") {
        if (order?.status === "filled") {
          const fill = await netFill(order, lastRec, true);
          const fees = lastRec.fees ?? 0;
          const maxLoss = r2((credit ? (lastRec.width ?? 0) - fill : fill) * 100 + fees);
          const slippage = r2((credit ? (lastRec.entryMid ?? fill) - fill : fill - (lastRec.entryMid ?? fill)) * 100);
          const entryLegFills = lastRec.legs.length > 1 ? (await legFillsOf(order, (id) => getOrder(creds, id, { nested: true }))) ?? undefined : undefined;
          await log(positionId, "xo2_filled", { ...lastRec, entryFill: fill, rawFill: String(order.filled_avg_price), maxLoss, slippage, entryLegFills, entryNatural: lastRec.natural, fill: "PAPER-FILL" }, order, "filled", { fill_price: fill, filled_qty: Number(order.filled_qty), filled_at: order.filled_at ?? null });
          continue;
        }
        if (order && !FINAL.has(order.status) && age < V2.resendAfterMin) continue;
        if (order && !FINAL.has(order.status)) {
          const after = await cancelAndSettle(order.id);
          if (after.status === "filled" || !FINAL.has(after.status)) continue;
          await log(positionId, "xo2_cancel", lastRec, after, after.status);
        }
        if ((lastRec.attempt ?? 1) >= 2 || nyDate(Date.parse(list[0].created_at)) !== day) {
          await log(positionId, "xo2_skip", { ...lastRec, reason: "no fill" }, null, "skipped");
          continue;
        }
        const q = await quotesFor(first.legs.map((l) => l.symbol));
        const entryMid = markValue(credit, first.legs, q, "mid");
        const tick = first.tick ?? 0.01;
        const openNat = markValue(credit, first.legs, q, "openNatural");
        const limit = entryMid == null ? null
          // At natural: a debit pays the ask side rounded up; a credit takes the combo bid rounded down (review round 3, item 3).
          : first.fillAt === "natural" ? (openNat == null || !(openNat > 0) ? null : r2(credit ? floorTo(openNat, 0.01) : ceilTo(openNat, first.legs.length === 1 ? tick : 0.01)))
          : r2(credit ? floorTo(entryMid - V2.condor.retryStep, 0.01) : floorTo(entryMid + V2.resendStep, tick));
        const fees = first.fees ?? 0;
        const maxLoss = limit == null ? null : r2((credit ? (first.width ?? 0) - limit : limit) * 100 + fees);
        const arm = V2.arms.find((a) => a.id === first.arm)!;
        // The cap the entry was chosen under (the live arm's cap is fixed at the entry's pass).
        const ok = limit != null && limit > 0 && maxLoss != null && maxLoss <= (first.cap == null ? armCap(arm, 0) : first.cap) + 1e-9 && (!credit || limit < (first.width ?? 0));
        if (!ok) {
          await log(positionId, "xo2_skip", { ...lastRec, attempt: 2, entryMid: entryMid ?? undefined, reason: entryMid == null ? "quotes missing at re-send" : "re-send price fails the cap" }, null, "skipped");
          continue;
        }
        const nat2 = markValue(credit, first.legs, q, "openNatural");
        const legMids2 = credit ? Object.fromEntries(first.legs.map((l) => { const x = q.get(l.symbol); return [l.symbol, x ? r4(mid(x)) : NaN]; })) : undefined;
        const rec2: TradeRecord = { ...first, entryLegMids: legMids2 ?? first.entryLegMids, attempt: 2, entryMid: r4(entryMid!), natural: nat2 == null ? first.natural : r4(nat2), limit: limit!, maxLoss: maxLoss! };
        await sendLogged(positionId, "xo2_entry", rec2, clientId(positionId, "e2"), true, credit ? -limit! : limit!);
        continue;
      }

      // Held (xo2_filled) or closing (xo2_exit).
      const filledRow = [...list].reverse().find((r) => r.action === "xo2_filled");
      const held = filledRow ? parseRecord(filledRow.note) : null;
      if (!held || held.entryFill == null || held.maxLoss == null) continue;
      const fees = held.fees ?? 0;
      const settle = async (fill: number, o: AlpacaOrder | null, reason: string, exitMid: number | null, exitNatural: number | null, exitMids: Record<string, number> | null, status?: string, extra: Partial<TradeRecord> = {}) => {
        const pnl = netPnl(held.kind, held.entryFill!, fill, fees);
        const exitSlippage = exitMid == null ? undefined : r2((credit ? fill - exitMid : exitMid - fill) * 100);
        const pnlNatural = held.entryNatural != null && exitNatural != null ? netPnl(held.kind, held.entryNatural, exitNatural, fees) : undefined;
        const exitLegFills = o && held.legs.length > 1 ? (await legFillsOf(o, (id) => getOrder(creds, id, { nested: true }))) ?? undefined : undefined;
        const closed: TradeRecord = { ...held, ...extra, exitReason: reason, exitMid: exitMid ?? undefined, exitFill: fill, exitSlippage, exitNatural: exitNatural ?? undefined, exitLegFills, pnl, pnlNatural, pnlR: held.maxLoss! > 0 ? r4(pnl / held.maxLoss!) : undefined, capitalHeld: credit ? held.maxLoss : undefined };
        await log(positionId, "xo2_closed", closed, o, status ?? o?.status ?? "expired_worthless", o ? { fill_price: fill, filled_qty: Number(o.filled_qty), filled_at: o.filled_at ?? null } : {});
        // The wing shadow is the baseline condor's (spec section 3); an S credit spread or condor-F has none.
        if (held.kind === "condor" && !held.version) {
          const wings = condorWings(held, exitLegFills ?? null, exitMids);
          const sum = wings.reduce((a, w) => (w.pnl == null || a == null ? null : a + w.pnl), 0 as number | null);
          // Identity check: the wings' P&L adds up to the condor's (the fees split two legs each).
          const identityDiff = sum == null ? undefined : r2(pnl - sum);
          for (const w of wings) await log(positionId, "xo2_wing", { ...w, identityDiff }, null, "shadow");
        }
      };

      if (last.action === "xo2_exit") {
        if (order?.status === "filled") {
          await settle(await netFill(order, held, false), order, lastRec.exitReason ?? "?", lastRec.exitMid ?? null, lastRec.natural ?? null, lastRec.exitLegMids ?? null);
          continue;
        }
        if (order && !FINAL.has(order.status)) {
          const after = await cancelAndSettle(order.id);
          if (after.status === "filled" || !FINAL.has(after.status)) continue;
        }
      }

      // Past expiry (review round 3, B1): the contracts are gone, so the trade is settled at intrinsic value
      // from the stock's close on expiry day, and stock the broker shows from exercise or assignment is closed.
      const expiry = expiryOf(held);
      if (expiry && day > expiry) {
        const bars = await fetchBars(held.underlying, "1Day", new Date(Date.parse(`${expiry}T00:00:00Z`)), new Date(Date.parse(`${expiry}T00:00:00Z`) + 2 * DAY_MS), "us_equity");
        const close = bars.find((b) => nyDate(Date.parse(b.t)) === expiry)?.c;
        if (close == null || !Number.isFinite(close)) { out.errors.push(`xo2 ${positionId}: expired ${expiry}, no close for ${held.underlying} on that day yet`); continue; }
        const x = expirySettlement(held.legs, close, credit);
        const pos = x.shares !== 0 ? await brokerPositions() : null;
        const shown = pos?.get(held.underlying) ?? 0;
        let stock: TradeRecord["assignedStock"];
        if (x.shares !== 0) {
          // Stock is closed only on the broker's own exercise or assignment record for a leg of this trade,
          // never on the account's net stock alone (the paper mirror holds stock in the same account).
          const itm = held.legs.filter((l) => Math.max(0, isCall(l.symbol) ? close - l.strike : l.strike - close) >= 0.01);
          const recs = await Promise.all(itm.map((l) => eventFor(l.symbol, ["OPEXC", "OPASN"], expiry)));
          const lapsed = await Promise.all(itm.map((l) => eventFor(l.symbol, ["OPEXP"], expiry)));
          if (!recs.some(Boolean) && !lapsed.some(Boolean) && daysBetween(expiry, day) <= 3) {
            out.errors.push(`xo2 ${positionId}: expired ${expiry} in the money; waiting for the broker's exercise or assignment record`);
            continue;
          }
          // A record but no readable positions: wait, so delivered stock is never left open (round 5, item 3).
          if (recs.some(Boolean) && pos == null) { out.errors.push(`xo2 ${positionId}: exercise or assignment recorded, positions unreadable; waiting`); continue; }
          const matches = recs.some(Boolean) && Math.sign(shown) === Math.sign(x.shares) && Math.abs(shown) >= Math.abs(x.shares) - 1e-9;
          const sent = matches
            ? await placeOrder(creds, { symbol: held.underlying, qty: Math.abs(x.shares), side: x.shares > 0 ? "sell" : "buy", type: "market", clientOrderId: clientId(positionId, "exp-stock") })
              .then((o) => (o as AlpacaOrder).id ?? null, (err: unknown) => { out.errors.push(`xo2 ${positionId}: stock from expiry not closed: ${err instanceof Error ? err.message : String(err)}`); return null; })
            : null;
          stock = {
            shares: x.shares, brokerShares: pos == null ? null : shown, closeOrderId: sent,
            basis: matches ? "broker exercise/assignment record found; closed at market at the next pass; its difference from the expiry close is not in pnl"
              : recs.some(Boolean) ? "broker record found, but the account does not show these shares; nothing sent" : "no broker exercise or assignment record for these legs; nothing sent",
          };
        }
        await settle(x.value, null, `expired ${expiry}: settled at intrinsic from the ${held.underlying} close $${close} (MODELED)`, null, null, null, x.shares !== 0 ? "assigned" : "expired", { assignedStock: stock });
        continue;
      }

      // A4.2: a short leg assigned anyway is closed at the next pass and logged "assigned" (review round 3,
      // item 1): the broker holds fewer shorts in the contract than this test can hold, and shows the stock
      // the assignment delivers. P&L is MODELED from the stock's price and the other legs' quotes now.
      if (credit && last.action === "xo2_filled") {
        const pos = await brokerPositions();
        const assignedLeg = pos ? held.legs.find((l) => l.side === "sell" && takeAssignment(pos, l.symbol)) : undefined;
        const shares = assignedLeg ? (isCall(assignedLeg.symbol) ? -100 : 100) : 0;
        const shown = pos?.get(held.underlying) ?? 0;
        const record = assignedLeg ? await eventFor(assignedLeg.symbol, ["OPASN"], nyDate(Date.parse(filledRow!.created_at))) : null;
        if (assignedLeg && (!record || !(Math.sign(shown) === Math.sign(shares) && Math.abs(shown) >= 100 - 1e-9))) {
          out.errors.push(`xo2 ${positionId}: fewer ${assignedLeg.symbol} shorts at the broker than this test holds, but ${record ? "no stock from the assignment" : "no broker assignment record"}; not booked`);
        } else if (assignedLeg) {
          const others = held.legs.filter((l) => l.symbol !== assignedLeg.symbol);
          const lq = others.length ? await quotesFor(others.map((l) => l.symbol)) : new Map<string, Quote>();
          const spot = await fetchLatestPrice(held.underlying, "us_equity");
          const sent: string[] = [];
          for (const l of others) {
            const x = lq.get(l.symbol);
            const px = l.side === "buy" ? (x && x.bid > 0 ? r2(x.bid) : 0.01) : x && x.ask > 0 ? r2(x.ask) : null;
            if (px == null) { out.errors.push(`xo2 ${positionId} assigned, ${l.symbol}: no ask to buy it back`); continue; }
            await placeOrder(creds, { symbol: l.symbol, qty: 1, side: l.side === "buy" ? "sell" : "buy", type: "limit", limitPrice: px, clientOrderId: clientId(positionId, "asg", l.symbol) })
              .then(() => sent.push(`${l.side === "buy" ? "sell" : "buy"} ${l.symbol} at $${px}`))
              .catch((err: unknown) => out.errors.push(`xo2 ${positionId} assigned, ${l.symbol} not closed: ${err instanceof Error ? err.message : String(err)}`));
          }
          const stockOrder = await placeOrder(creds, { symbol: held.underlying, qty: 100, side: shares > 0 ? "sell" : "buy", type: "market", clientOrderId: clientId(positionId, "asg-stock") })
            .then((o) => (o as AlpacaOrder).id ?? null, (err: unknown) => { out.errors.push(`xo2 ${positionId} assigned stock not closed: ${err instanceof Error ? err.message : String(err)}`); return null; });
          const assignedCost = Math.max(0, isCall(assignedLeg.symbol) ? spot - assignedLeg.strike : assignedLeg.strike - spot);
          const rest = others.reduce((a, l) => { const x = lq.get(l.symbol); return a + (l.side === "sell" ? (x?.ask ?? NaN) : -(x?.bid ?? 0)); }, 0);
          const cost = assignedCost + rest;
          if (!Number.isFinite(cost)) { out.errors.push(`xo2 ${positionId}: assigned, but a leg has no quote to value it`); continue; }
          await settle(r4(cost), null, `assigned (${assignedLeg.symbol}); stock at $${spot}; other legs sent: ${sent.join(", ") || "none"} (MODELED)`, null, null, null, "assigned", { assignedStock: { shares, brokerShares: shown, closeOrderId: stockOrder, basis: "early assignment: the stock is closed at market; P&L uses the stock's price and the other legs' quotes at this pass" } });
          continue;
        }
      }
      const q = await quotesFor(held.legs.map((l) => l.symbol));
      const valueMid = markValue(credit, held.legs, q, "mid");
      const natural = markValue(credit, held.legs, q, "natural");
      if (valueMid == null || natural == null) { out.errors.push(`xo2 ${positionId}: quotes missing`); continue; }
      const legMids = Object.fromEntries(held.legs.map((l) => { const x = q.get(l.symbol)!; return [l.symbol, r4((x.bid + x.ask) / 2)]; }));
      // A stop or time exit, once decided, stands; a target is re-read each pass (its price can go away).
      let reason: string | null = last.action === "xo2_exit" && !String(lastRec.exitReason ?? "").startsWith("target") ? lastRec.exitReason ?? null : null;
      if (!reason) {
        if (credit && !held.version) {
          // The baseline condor: half the credit net, or the week's expiry day at 3:00 PM ET.
          const exp = held.expiry ?? "9999";
          if (netPnl("condor", held.entryFill, natural, fees) >= V2.condor.targetFracOfCredit * held.entryFill * 100 - 1e-9) reason = "target (half the credit, net)";
          // Out at 3:00 PM ET, or one pass interval (30 minutes) before an early close, so a :09/:39 pass
          // always lands before the bell (Dec 24 closes at 1:00 PM: out at the 12:39 pass).
          else if (day > exp || (day === exp && minutes >= Math.min(V2.condor.timeExitMin, closeMin - 30))) reason = "time";
        } else if (credit) {
          // Condor-F and arm S (A4): the buy-back at the natural side against the credit taken.
          if (natural <= V2.creditTakeFrac * held.entryFill + 1e-9) reason = "take profit (buy-back at 50% of the credit)";
          else if (natural >= V2.creditLossMult * held.entryFill - 1e-9) reason = "loss limit (buy-back at 3x the credit)";
          else if (held.kind === "credit" && (reason = await stockExit(held, Date.parse(filledRow!.created_at))) != null) {
            // the setup's own exit or stop
          } else if (day >= (held.timeExitDay ?? "9999")) reason = "time (7 calendar days before expiry)";
        } else if (netPnl(held.kind, held.entryFill, natural, fees) >= V2.targetR * held.maxLoss - 1e-9) {
          reason = "target (2:1 net)";
        } else if (held.version === "F" && held.kind === "vertical" && held.width != null
          && netPnl(held.kind, held.entryFill, natural, fees) >= V2.fVerticalTakeFrac * ((held.width - held.entryFill) * 100 - fees) - 1e-9
          && (held.width - held.entryFill) * 100 - fees > 0) {
          reason = "target (50% of max profit, net)";
        } else if ((reason = await stockExit(held, Date.parse(filledRow!.created_at))) != null) {
          // the setup's own exit or stop
        } else if (day >= (held.timeExitDay ?? "9999")) {
          reason = held.version ? "time (7 calendar days before expiry)" : "time (2 trading days before expiry)";
        }
      }
      if (!reason) continue;
      const n = list.filter((r) => r.action === "xo2_exit").length + 1;
      const tick = held.legs.length === 1 ? quoteTick(q.get(held.legs[0].symbol)!) : 0.01;
      let limit: number;
      if (credit) {
        limit = r2(Math.min(ceilTo(Math.max(natural, 0.01), 0.01), held.width ?? Infinity));
      } else if (natural > 0) {
        limit = r2(floorTo(natural, tick));
        if (!(limit > 0)) limit = tick;
      } else {
        // Booked at $0 only when no leg has a bid; while any leg has one, a closing order goes out at one tick.
        if (allLegsUnbid(held.legs, q)) {
          if (!reason.startsWith("target")) await settle(0, null, `${reason} (no bid on any leg: left to expire)`, r4(valueMid), 0, legMids);
          continue;
        }
        limit = tick;
      }
      const recX: TradeRecord = { ...held, exitReason: reason, exitMid: r4(valueMid), natural: r4(natural), exitLegMids: legMids, limit };
      await sendLogged(positionId, "xo2_exit", recX, clientId(positionId, `x${n}`), false, credit ? limit : held.legs.length === 1 ? limit : -limit);
    } catch (err) {
      out.errors.push(`xo2 ${positionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 1b. The setup log (A1, A2, proposed section 14): a setup is a plan (symbol, direction, entry,
  // stop). Its first appearance is logged once ("first"); the same plan on a later scan day is logged
  // once that day as "repeat", or "dropped" when that scan puts it below Watch. Every band is logged.
  // The stock-R shadow resolves each first appearance on usable bars.
  type Logged = { rec: TradeRecord; at: string; days: Set<string>; dropped: boolean };
  const plans = new Map<string, Logged>();
  const resolved = new Set<string>();
  // A plan whose "first" row is not among the rows read was first seen before the read window, so its
  // 5 sessions are over (A2: repeats never extend them); it is kept only so that it is not logged "first" again.
  const firstSeen = new Set<string>();
  for (const first of st.setupRows) {
    const rec = parseRecord(first.note);
    if (!rec?.setupKey) continue;
    if (first.action === "xo2_setup") {
      const day0 = nyDate(Date.parse(first.created_at));
      const known = plans.get(rec.setupKey);
      if (first.status === "first") firstSeen.add(rec.setupKey);
      if (first.status === "first" || !known) plans.set(rec.setupKey, { rec: known && first.status !== "first" ? known.rec : rec, at: known && first.status !== "first" ? known.at : first.created_at, days: new Set([...(known?.days ?? []), day0]), dropped: (known?.dropped ?? false) || first.status === "dropped" });
      else { known.days.add(day0); if (first.status === "dropped") known.dropped = true; }
    }
    if (first.action === "xo2_stockr") resolved.add(rec.setupKey);
  }
  const dataSource = `live: ${resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).basis}`;
  for (const t of todays) {
    const known = plans.get(t.key);
    if (known?.days.has(day)) continue;
    const { key, verdict, scoreSummary, tradable, scanCreatedAt, ...setup } = t;
    const status = !known ? "first" : V2.tradedVerdicts.includes(verdict) ? "repeat" : "dropped";
    const rec: TradeRecord = {
      v: "v2", kind: "single", arm: "A", underlying: t.symbol, setupKey: key, setup, direction: t.direction, legs: [], signal: verdict, band: scoreBand(t.score),
      setupLog: { status, signalAtUtc: new Date(now).toISOString(), scanCreatedAt, timeframe: "1Day", engineVersion: STORED_STRATEGY_VERSION, score: t.score, verdict, band: scoreBand(t.score), dataSource, scoreSummary, invalidatedOrIncomplete: !tradable, flags: "NOT STORED: daily_scans keeps the score rollup only (R-021)" },
    };
    try {
      await log(randomUUID(), "xo2_setup", rec, null, status);
      if (!known) { plans.set(key, { rec, at: new Date(now).toISOString(), days: new Set([day]), dropped: false }); firstSeen.add(key); }
      else { known.days.add(day); if (status === "dropped") known.dropped = true; }
    } catch (err) {
      out.errors.push(`xo2 setup log ${t.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const shadowFrom = now - V2.shadowWindowDays * DAY_MS;
  const pending = [...plans.entries()].filter(([k, v]) => !resolved.has(k) && firstSeen.has(k) && Date.parse(v.at) >= shadowFrom);
  if (pending.length && Date.now() < deadline) {
    try {
      // Round 4, item 6: closed daily bars say which days could hold the stop or TP1; 15-minute bars are read
      // only for those days and today, one batch per day, instead of every 15-minute bar since the oldest plan.
      const fromMs = Math.min(...pending.map(([, v]) => Date.parse(v.at)));
      const delayMs = resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).contractualDelayMs;
      const dailyBy = await fetchBarsBatch([...new Set(pending.map(([, v]) => v.rec.underlying))], "1Day", new Date(fromMs - DAY_MS), new Date(now), "us_equity");
      const dayBatch = new Map<string, Promise<Map<string, Bar[]>>>();
      const intraday = (d: string, syms: string[]) => {
        const k = `${d}|${syms.join(",")}`;
        if (!dayBatch.has(k)) dayBatch.set(k, fetchBarsBatch(syms, "15Min", new Date(sessionCloseAt(d).getTime() - 8 * 3600_000), d === day ? new Date(now) : sessionCloseAt(d), "us_equity"));
        return dayBatch.get(k)!;
      };
      const pendingSyms = [...new Set(pending.map(([, v]) => v.rec.underlying))].sort();
      for (const [k, v] of pending) {
        const st = v.rec.setup;
        if (!st) continue;
        const long = (v.rec.direction ?? "bullish") === "bullish";
        const signalMs = Date.parse(v.at);
        const signalDay = nyDate(signalMs);
        // The same test stockROutcome applies, on the day's whole range.
        const touched = (b: Bar) => (st.stop != null && (long ? b.l <= st.stop : b.h >= st.stop)) || (st.tp1 != null && (long ? b.h >= st.tp1 : b.l <= st.tp1));
        const days = (dailyBy.get(v.rec.underlying) ?? []).map((b) => ({ d: nyDate(Date.parse(b.t)), b })).filter((x) => x.d >= signalDay && x.d < day && touched(x.b)).map((x) => x.d);
        if (signalDay <= day) days.push(day);
        for (const d of [...new Set(days)]) {
          const bars = (await intraday(d, pendingSyms)).get(v.rec.underlying) ?? [];
          const session = bars.filter((b) => nyDate(Date.parse(b.t)) === d && nyMinutes(Date.parse(b.t)) >= SESSION_OPEN_MIN && nyMinutes(Date.parse(b.t)) < SESSION_CLOSE_MIN);
          // Bars that opened after the signal and were usable by now.
          const usable = availableBars(session, { timeframe: "15Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(now) }).filter((b) => Date.parse(b.t) >= signalMs);
          const o = stockROutcome(v.rec.direction ?? "bullish", st.entry, st.stop, st.tp1, usable);
          // A2(b): a stop or TP1 touched before entry ends the setup's eligibility on this pass too (fresh review, finding 1).
          if (o) { await log(randomUUID(), "xo2_stockr", { ...v.rec, stockR: { ...o, basis: "MODELED: entered at the plan's entry at signal time; stop or TP1, first usable 15-minute bar; both in one bar read as the stop" } }, null, o.hit); resolved.add(k); break; }
        }
      }
    } catch (err) {
      out.errors.push(`xo2 stock-R shadow: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. New entries.
  // A3.3 / A5: 26 weeks of entries from the first session the runner logged (today when it has logged none).
  const horizonStart = st.firstSetupAt ? nyDate(Date.parse(st.firstSetupAt)) : day;
  if (!inHorizon(horizonStart, day)) return { ...out, notes: [...out.notes, `past the ${V2.horizonDays}-day entry horizon from ${horizonStart}: exits only`] };
  if (minutes < V2.entryFromMin || minutes >= Math.min(V2.entryUntilMin, closeMin - V2.noEntryBeforeCloseMin)) return out;

  const book: Book = { realised: { A: 0, B: 0, C: 0, AF: 0, BF: 0, CF: 0, S: 0 }, open: [], closed: [] };
  const attempted = new Set<string>();
  const gatePrev = new Map<string, { at: number; beyond: boolean }>();
  const condorToday = new Set<string>();
  for (const g of st.gatesToday) {
    const first = parseRecord(g.note);
    if (!first?.setupKey || nyDate(Date.parse(g.created_at)) !== day) continue;
    const at = Date.parse(g.created_at);
    const prev = gatePrev.get(first.setupKey);
    if (!prev || at > prev.at) gatePrev.set(first.setupKey, { at, beyond: Boolean(first.surge?.beyond) });
  }
  for (const e of st.recentEntries) {
    const first = parseRecord(e.note);
    if (!first) continue;
    if (first.setupKey) attempted.add(`${first.setupKey}|${first.arm}|${first.kind}`);
    if (first.kind === "condor" && nyDate(Date.parse(e.created_at)) === day) condorToday.add(`${first.underlying}|${first.arm}`);
  }
  for (const list of trades.values()) {
    const first = parseRecord(list[0].note);
    if (!first || list[0].action !== "xo2_entry") continue;
    const last = lastRow(list);
    if (first.setupKey) attempted.add(`${first.setupKey}|${first.arm}|${first.kind}`);
    const lastRec = parseRecord(last.note) ?? first;
    if (OPEN_ACTIONS.has(last.action)) book.open.push({ arm: first.arm, kind: first.kind, maxLoss: lastRec.maxLoss ?? first.maxLoss ?? 0, underlying: first.underlying, direction: first.direction, signal: first.signal, legs: first.legs, filled: list.some((r) => r.action === "xo2_filled"), positionId: list[0].position_id });
  }
  for (const c of st.closedRows) {
    const closedRec = parseRecord(c.note);
    if (closedRec?.pnl == null) continue;
    book.realised[closedRec.arm] += closedRec.pnl;
    book.closed.push({ arm: closedRec.arm, kind: closedRec.kind, pnl: closedRec.pnl, maxLoss: closedRec.maxLoss ?? 0, day: nyDate(Date.parse(c.created_at)), seq: c.id, signal: closedRec.signal });
  }
  book.closed.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  /** An arm's cap now, from the realised P&L of its own book (the signal's). */
  const capNow = (armDef: Arm, signal?: string) => armCap(armDef, book.closed.filter((c) => c.arm === armDef.id && c.signal === signal).reduce((a, c) => a + c.pnl, 0));

  const tryEntry = async (rec: TradeRecord, armDef: Arm) => {
    const positionId = randomUUID();
    const block = preTradeBlock(book, armDef, rec.kind, rec.maxLoss ?? Infinity, day, rec.signal);
    if (block) {
      await log(positionId, "xo2_block", { ...rec, reason: block }, null, "blocked");
      return false;
    }
    const limit = rec.limit!;
    await sendLogged(positionId, "xo2_entry", { ...rec, attempt: 1 }, clientId(rec.setupKey ?? `${rec.underlying}|${day}`, rec.arm, rec.kind, "e1"), true, rec.kind === "condor" || rec.kind === "credit" ? -limit : limit);
    for (const l of rec.legs) addOwn(l, rec.arm, positionId, false);
    book.open.push({ arm: rec.arm, kind: rec.kind, maxLoss: rec.maxLoss ?? 0, underlying: rec.underlying, direction: rec.direction, signal: rec.signal, legs: rec.legs, filled: false });
    return true;
  };

  /** Announced ex-dividend dates from today to 50 days out, read once per symbol a pass (null: unreadable). */
  const exMemo = new Map<string, Promise<string[] | null>>();
  const exDates = (sym: string) => {
    if (!exMemo.has(sym)) exMemo.set(sym, fetchCashDividendExDates(sym, day, addDays(day, V2.terms.F.max + 5)).catch(() => null));
    return exMemo.get(sym)!;
  };
  /** Yahoo's earnings dates, read once per symbol a pass (null: unreadable or no upcoming date listed). */
  const earnMemo = new Map<string, Promise<string[] | null>>();
  const earnDates = (sym: string) => {
    // Within 10 seconds of the pass's deadline Yahoo is not called; the date is "unknown" (round 5, item 4).
    if (!earnMemo.has(sym)) earnMemo.set(sym, Date.now() > deadline - 10_000 ? Promise.resolve(null) : fetchEarningsDates(sym, day));
    return earnMemo.get(sym)!;
  };
  /**
   * A4.1 / A4.2 dates for the hold (entry to the planned time exit): a block when an earnings date falls there
   * (Yahoo's calendar; not for an ETF), or when an ex-dividend date does and the structure has a call that
   * matters (F: any call structure; S and condor-F: a short call). A date that can't be read is "unknown": the
   * trade goes ahead, flagged, and is reported apart.
   */
  const datesFor = async (sym: string, legs: Leg[], timeExitDay: string, shortCallOnly: boolean, etf = false) => {
    const [ex, earn] = await Promise.all([exDates(sym), etf ? Promise.resolve(null) : earnDates(sym)]);
    const inside = ex == null ? null : exDivInside(ex, day, timeExitDay);
    const callAtRisk = legs.some((l) => isCall(l.symbol) && (!shortCallOnly || l.side === "sell"));
    const earningsHit = earn != null && earningsInside(earn, day, timeExitDay);
    const dates: NonNullable<TradeRecord["dates"]> = {
      exDividend: inside, earnings: etf ? "none (ETF)" : earn ?? "unknown", flagged: ex == null || (!etf && earn == null),
      basis: `ex-dividend: broker corporate actions, announced only${ex == null ? " (unreadable: unknown)" : ""}; earnings: ${etf ? "an ETF has no earnings" : `Yahoo calendar${earn == null ? " (unreadable or no upcoming date: unknown)" : ""}`}`,
    };
    const block = earningsHit ? `earnings ${earn!.join(" to ")} inside the hold to ${timeExitDay}`
      : callAtRisk && inside != null && inside.length > 0 ? `ex-dividend ${inside.join(", ")} inside the hold to ${timeExitDay}` : null;
    return { dates, block };
  };
  /**
   * A3.4 in contracts, as the owner's A3.4-R1 has it for C, C-F and (A7) S: a contract is blocked as "overlap"
   * only when (a) it is held outside this test (the broker's quantity outside the range this test can hold:
   * the app's own options plan), or (b) this test holds it on the other side, in any arm. Arms on the same
   * side never block each other; the shared contracts and the other arms' positions are returned so the
   * entry can be tagged for paired analysis (A3.4-R1 section 4). Nothing is substituted for a blocked contract.
   */
  const overlapCheck = async (legs: Leg[]): Promise<{ block: { reason: string; kind: "outside" | "opposite"; holder: string } | null; shared: string[]; sharedWith: Holder[] }> => {
    const pos = await brokerPositions();
    if (pos == null) return { block: { reason: "overlap check: broker positions unreadable", kind: "outside", holder: "unknown" }, shared: [], sharedWith: [] };
    const shared: string[] = [];
    const sharedWith: Holder[] = [];
    for (const l of legs) {
      const brokerQty = pos.get(l.symbol) ?? 0;
      const b = own.get(l.symbol) ?? { lo: 0, hi: 0, holders: [] };
      if (brokerQty < b.lo - 1e-9 || brokerQty > b.hi + 1e-9) return { block: { reason: `${l.symbol} held outside this test (A3.4-R1 2a)`, kind: "outside", holder: "plan" }, shared: [], sharedWith: [] };
      const opp = b.holders.filter((h) => h.side !== l.side);
      if (opp.length) return { block: { reason: `${l.symbol} held on the other side by this test (A3.4-R1 2b)`, kind: "opposite", holder: [...new Set(opp.map((h) => h.arm))].join(",") }, shared: [], sharedWith: [] };
      if (b.holders.length) { shared.push(l.symbol); sharedWith.push(...b.holders); }
    }
    return { block: null, shared, sharedWith };
  };
  /** The write-down (A4 / guide section 21): logged before the order, never a gate. */
  const writeDownFor = (p: Pick, type: "call" | "put", spot: number, tp1: number | null, quotes: Map<string, Quote>, credit: boolean) => {
    const L = quotes.get(p.legs.find((l) => l.side === "buy")!.symbol);
    const Sq = p.legs.length > 1 ? quotes.get(p.legs.find((l) => l.side === "sell")!.symbol) : undefined;
    const ivLeg = credit ? Sq : L;
    const em = expectedMove(spot, ivLeg?.iv ?? null, p.days);
    const yrs = p.days / 365;
    const bs = (q: Quote | undefined) => (q?.iv != null ? bsValue(q.type, spot, q.strike, yrs, q.iv) : null);
    const vL = bs(L);
    const vS = p.legs.length > 1 ? bs(Sq) : 0;
    const model = vL == null || vS == null ? null : credit ? (vS - vL) : (vL - vS);
    const ev = model == null ? null : r2((credit ? p.limit - model : model - p.limit) * 100 - p.fees);
    const kL = p.legs.find((l) => l.side === "buy")!.strike;
    const kS = p.legs.find((l) => l.side === "sell")?.strike;
    const breakeven = credit ? (type === "put" ? kS! - p.limit : kS! + p.limit) : type === "call" ? kL + p.limit : kL - p.limit;
    return {
      strikes: p.legs.map((l) => `${l.side} ${l.strike}`).join(" / "), price: p.limit, breakevenAtExpiry: r4(breakeven), maxLoss: p.maxLoss, expectedMove: em,
      tp1InsideExpectedMove: tp1 == null || em == null ? null : Math.abs(tp1 - spot) <= em, modelEV: ev, naturalMinusMidCost: r2(Math.abs(p.naturalMinusMid) * 100),
      basis: "MODELED: Black-Scholes at today's price and the leg's indicative IV, no rate; EV after fees and the natural-vs-mid cost; logged only",
    };
  };

  // 2a. Execute (primary) and Watch (comparator) setups, by their first appearance; the lowest band is
  // never traded. A2: eligible for 5 sessions from the scan date; out early when a newer plan for the
  // name and direction replaces it, a scan drops it below Watch, or price reaches its stop or TP1.
  const newest = new Map<string, number>();
  for (const [, v] of plans) {
    const nd = `${v.rec.underlying}:${v.rec.direction}`;
    newest.set(nd, Math.max(newest.get(nd) ?? 0, Date.parse(v.at)));
  }
  const setups = [...plans.entries()]
    .filter(([k, v]) => firstSeen.has(k) && V2.tradedVerdicts.includes(v.rec.signal ?? "") && v.rec.setupLog?.invalidatedOrIncomplete !== true)
    .map(([key, v]) => ({ key, v }));
  out.notes.push(`${todays.length} scan rows on ${day}; ${setups.length} Execute or Watch plans logged`);
  for (const { key: setupKey, v } of setups) {
    if (Date.now() > deadline) { out.errors.push("xo2: run deadline reached before every setup"); break; }
    const setup = v.rec.setup!;
    const s = { ...setup, direction: v.rec.direction ?? "bullish" };
    const verdict = v.rec.signal!;
    const base: TradeRecord = { v: "v2", kind: "single", arm: "A", underlying: s.symbol, setupKey, setup, direction: s.direction, legs: [], signal: verdict, band: v.rec.band };
    const el = eligibility(setup.scanDate, day, minutes, closeMin);
    if (!el.ok) continue;
    if (v.dropped) continue;
    if ((newest.get(`${s.symbol}:${s.direction}`) ?? 0) > Date.parse(v.at)) continue;
    if (resolved.has(setupKey)) continue;
    try {
      const asset = await getAsset(creds, s.symbol).catch(() => null);
      if (asset?.exchange !== "NYSE") {
        await log(randomUUID(), "xo2_gate", { ...base, reason: `not NYSE-listed (exchange ${asset?.exchange ?? "unknown"})` }, null, "blocked");
        continue;
      }
      const { bars15, daily } = await readBars(s.symbol, now, now - 35 * DAY_MS);
      const st = surgeStock(bars15, daily, day, s.direction);
      const prev = gatePrev.get(setupKey);
      const prevBeyond = prev && now - prev.at <= V2.surge.consecutiveWithinMin * 60_000 ? prev.beyond : null;
      const pass = st.volumeOk && st.rangeOk && st.beyond && prevBeyond === true;
      const surge = { ...st, prevBeyond, pass };
      const why = pass ? undefined : [!st.volumeOk && `time-of-day volume ${st.volumeRatio ?? "n/a"}x (need ${V2.surge.volumeMult}x)`, !st.rangeOk && `range ${st.rangeRatio ?? "n/a"}x (need ${V2.surge.rangeMult}x)`, !st.beyond && "not beyond the opening range", st.beyond && prevBeyond !== true && "beyond the opening range on this pass only"].filter(Boolean).join("; ");
      await log(randomUUID(), "xo2_gate", { ...base, spot: st.lastClose ?? undefined, surge, reason: why }, null, pass ? "pass" : "blocked");
      if (!pass) continue;

      // Structures under every arm; the option-leg half of the gate is checked on each. Both option types
      // are read: the bought structures use calls on a long setup, arm S sells puts on it.
      const spot = await fetchLatestPrice(s.symbol, "us_equity");
      const type = s.direction === "bullish" ? "call" : "put";
      const lo = Math.floor(spot * 0.75);
      const hi = Math.ceil(spot * 1.25);
      const snaps = await fetchOptionSnapshots({ underlying: s.symbol, filters: { expiration_date_gte: addDays(day, V2.minDays), expiration_date_lte: addDays(day, V2.maxDays), strike_price_gte: String(lo), strike_price_lte: String(hi) } });
      const contracts = await listOptionContracts(creds, { underlying: s.symbol, price: spot, pct: 0.25, expirationBefore: addDays(day, V2.maxDays) });
      const oi = new Map(contracts.map((c) => [String(c.symbol).toUpperCase(), Number(c.open_interest)] as const).filter(([, v]) => Number.isFinite(v)));
      const quotes = toQuotes(snaps, day);
      const quoteMap = new Map(quotes.map((q) => [q.symbol, q]));
      const rv = realizedVol(daily);
      for (const armDef of V2.arms) {
        // The preferred structure first; once one is bought, the other is logged as not taken.
        let bought: string | null = null;
        let overlapEnded = false;
        const pref = V2.preference[armDef.id];
        for (const kind of pref.order) {
          const tag = `${setupKey}|${armDef.id}|${kind}`;
          if (overlapEnded) {
            await log(randomUUID(), "xo2_block", { ...base, kind, arm: armDef.id, spot, surge, version: armDef.version, label: armDef.label, reason: `not tried: an overlap block ended arm ${armDef.id}'s structures for this setup on this pass (A6.1)` }, null, "blocked");
            continue;
          }
          if (attempted.has(tag)) { if (pref.exclusive) bought ??= kind; continue; }
          const rec: TradeRecord = { ...base, kind, arm: armDef.id, spot, surge, version: armDef.version, label: armDef.label };
          if (book.open.some((o) => o.arm === armDef.id && o.underlying === s.symbol)) {
            await log(randomUUID(), "xo2_block", { ...rec, reason: "held: one open position per name per arm (A1, A3.4)" }, null, "held");
            continue;
          }
          const cap = capNow(armDef, verdict);
          const p = kind === "credit"
            ? chooseCredit({ direction: s.direction, spot, quotes, openInterest: oi, today: day, rv, stop: s.stop })
            : chooseStructure({ kind, type, spot, tp1: s.tp1, quotes, openInterest: oi, today: day, cap, fillAt: armDef.fillAt, term: termOf(armDef), a3: armDef.a3 });
          if ("reason" in p) {
            await log(randomUUID(), "xo2_block", { ...rec, reason: `${p.reason} (${p.candidates} contracts read)` }, null, "blocked");
            continue;
          }
          const timeExitDay = timeExitFor(armDef, p.expiry);
          const full: TradeRecord = {
            ...rec, cap: Number.isFinite(cap) ? cap : null, fillAt: armDef.fillAt, legs: p.legs, expiry: p.expiry, width: p.width, entryMid: p.entryMid, limit: p.limit, natural: p.natural, tick: p.tick, fees: p.fees, maxLoss: p.maxLoss,
            riskPctOfModel: armDef.start ? r4(p.maxLoss / armDef.start) : undefined, spreadRatio: p.spreadRatio, naturalMinusMid: p.naturalMinusMid, relB: p.relB, reach: kind === "credit" ? undefined : p.reach, leg: p.leg,
            timeExitDay,
            shareOf500: armDef.cap === "none" && armDef.version ? r4(p.maxLoss / 500) : undefined,
            rules: {
              setup: true, nyse: true, surge: true, legBid: true, legVolume: !armDef.a3, legOpenInterest: true, spreadRule: true, relativeRuleB: Boolean(armDef.a3) && kind !== "single",
              term: true, reachability: kind !== "credit", cap: true, feesInWorstCase: true, notLast30Min: true, session: true,
            },
          };
          if (kind === "credit") {
            const x = p as Pick & { iv: number; rv: number; shortDelta: number | null; beyondStop: boolean | null };
            Object.assign(full, { vrp: { iv: x.iv, rv: x.rv }, shortDelta: x.shortDelta, beyondStop: x.beyondStop });
          }
          if (armDef.version) {
            full.writeDown = writeDownFor(p, kind === "credit" ? (s.direction === "bullish" ? "put" : "call") : type, spot, s.tp1, quoteMap, kind === "credit");
            const d = await datesFor(s.symbol, p.legs, timeExitDay, kind === "credit");
            full.dates = d.dates;
            if (d.block) {
              await log(randomUUID(), "xo2_block", { ...full, reason: d.block }, null, "blocked");
              continue;
            }
          }
          if (bought) {
            await log(randomUUID(), "xo2_block", { ...full, reason: `not taken: the preferred ${bought} was bought for this setup in arm ${armDef.id}` }, null, "blocked");
            continue;
          }
          if (armDef.a3) {
            const ov = await overlapCheck(p.legs);
            if (ov.block) {
              await log(randomUUID(), "xo2_block", { ...full, reason: ov.block.reason, overlapKind: ov.block.kind, overlapHolder: ov.block.holder }, null, "overlap");
              // A6.1: an overlap block ends this arm's structures for the setup on this pass (no fallback).
              overlapEnded = true;
              continue;
            }
            if (ov.shared.length) {
              full.sharedContracts = ov.shared;
              full.sharedWith = [...new Map(ov.sharedWith.map((h) => [h.positionId, { arm: h.arm, positionId: h.positionId }])).values()];
            }
          }
          const sent = await tryEntry(full, armDef).catch((err) => { out.errors.push(`xo2 ${s.symbol} ${kind} ${armDef.id}: ${err instanceof Error ? err.message : String(err)}`); return true; });
          if (sent) { attempted.add(tag); if (pref.exclusive) bought = kind; }
        }
      }
    } catch (err) {
      out.errors.push(`xo2 ${s.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2b. Condor comparator (DIFFERS): v1's week (entries Monday to Wednesday, 10:00 AM to noon ET, the
  // week's weekly, out at 3:00 PM ET on expiry day) in A and B; condor-F (A4.1) in A-F and B-F.
  const c = V2.condor;
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  if (c.entryWeekdays.includes(dow) && minutes >= c.entryFromMin && minutes < c.entryUntilMin) {
    const weekly = weeklyExpiry(day);
    for (const [und, width] of Object.entries(c.underlyings)) {
      if (Date.now() > deadline) { out.errors.push("xo2: run deadline reached before the condors"); break; }
      try {
        let spot: number | null = null;
        let puts: Quote[] | null = null;
        let calls: Quote[] = [];
        let fChain: Quote[] | null = null;
        for (const armDef of V2.arms.filter((a) => a.condor)) {
          if (condorToday.has(`${und}|${armDef.id}`) || book.open.some((o) => o.arm === armDef.id && o.kind === "condor" && o.underlying === und)) continue;
          spot ??= await fetchLatestPrice(und, "us_equity");
          const fees = roundTripFees(4);
          const cap = capNow(armDef, undefined);
          condorToday.add(`${und}|${armDef.id}`);
          if (armDef.version === "F") {
            fChain ??= toQuotes(await fetchOptionSnapshots({ underlying: und, filters: { expiration_date_gte: addDays(day, V2.terms.F.min), expiration_date_lte: addDays(day, V2.terms.F.max), strike_price_gte: String(Math.floor(spot * 0.8)), strike_price_lte: String(Math.ceil(spot * 1.2)) } }));
            const icF = chooseCondorF(spot, fChain, day, cap);
            const baseF: TradeRecord = { v: "v2", kind: "condor", arm: armDef.id, underlying: und, label: "DIFFERS", version: "F", legs: [], spot, fees, cap, setupKey: `${day}:${und}:condor-F` };
            if ("reason" in icF) {
              await log(randomUUID(), "xo2_block", { ...baseF, reason: icF.reason }, null, "blocked");
              continue;
            }
            const limit = r2(floorTo(icF.midCredit, 0.01));
            const legs: Leg[] = [
              { symbol: icF.shortPut.symbol, side: "sell", strike: icF.shortPut.strike },
              { symbol: icF.longPut.symbol, side: "buy", strike: icF.longPut.strike },
              { symbol: icF.shortCall.symbol, side: "sell", strike: icF.shortCall.strike },
              { symbol: icF.longCall.symbol, side: "buy", strike: icF.longCall.strike },
            ];
            const timeExitDay = addDays(icF.expiry, -V2.finalWeekDays);
            const maxLoss = r2((icF.width - limit) * 100 + fees);
            const recF: TradeRecord = {
              ...baseF, legs, expiry: icF.expiry, width: icF.width, timeExitDay, entryMid: r4(icF.midCredit), natural: r4(icF.naturalCredit), limit, maxLoss,
              entryLegMids: Object.fromEntries([icF.shortPut, icF.longPut, icF.shortCall, icF.longCall].map((x) => [x.symbol, r4(mid(x))])),
              riskPctOfModel: armDef.start ? r4(maxLoss / armDef.start) : undefined,
              writeDown: { strikes: legs.map((l) => `${l.side} ${l.strike}`).join(" / "), credit: limit, breakevens: [r4(icF.shortPut.strike - limit), r4(icF.shortCall.strike + limit)], maxLoss, expectedMove: icF.em, basis: "logged only" },
            };
            const d = await datesFor(und, legs, timeExitDay, true, true);
            recF.dates = d.dates;
            if (d.block) {
              await log(randomUUID(), "xo2_block", { ...recF, reason: d.block }, null, "blocked");
              continue;
            }
            await tryEntry(recF, armDef).catch((err) => out.errors.push(`xo2 ${und} condor-F ${armDef.id}: ${err instanceof Error ? err.message : String(err)}`));
            continue;
          }
          if (puts == null) {
            const all = toQuotes(await fetchOptionSnapshots({ underlying: und, filters: { expiration_date: weekly, strike_price_gte: String(Math.floor(spot * 0.9)), strike_price_lte: String(Math.ceil(spot * 1.1)) } }));
            puts = all.filter((q) => q.type === "put");
            calls = all.filter((q) => q.type === "call");
          }
          const base: TradeRecord = { v: "v2", kind: "condor", arm: armDef.id, underlying: und, label: "DIFFERS", legs: [], expiry: weekly, width, spot, fees, setupKey: `${day}:${und}:condor` };
          const ic = chooseCondor(spot, puts, calls, width, cap);
          if (!ic) {
            await log(randomUUID(), "xo2_block", { ...base, cap, reason: `no condor within the $${cap} cap with fees` }, null, "blocked");
            continue;
          }
          const limit = r2(floorTo(ic.midCredit, 0.01));
          const rec: TradeRecord = {
            ...base, cap, entryMid: r4(ic.midCredit), entryLegMids: Object.fromEntries([ic.shortPut, ic.longPut, ic.shortCall, ic.longCall].map((x) => [x.symbol, r4(mid(x))])), natural: r4(ic.naturalCredit), limit, maxLoss: r2((width - limit) * 100 + fees), riskPctOfModel: armDef.start ? r4(((width - limit) * 100 + fees) / armDef.start) : undefined,
            legs: [
              { symbol: ic.shortPut.symbol, side: "sell", strike: ic.shortPut.strike },
              { symbol: ic.longPut.symbol, side: "buy", strike: ic.longPut.strike },
              { symbol: ic.shortCall.symbol, side: "sell", strike: ic.shortCall.strike },
              { symbol: ic.longCall.symbol, side: "buy", strike: ic.longCall.strike },
            ],
          };
          await tryEntry(rec, armDef).catch((err) => out.errors.push(`xo2 ${und} condor ${armDef.id}: ${err instanceof Error ? err.message : String(err)}`));
        }
      } catch (err) {
        out.errors.push(`xo2 ${und} condor: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return out;
}
