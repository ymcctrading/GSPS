/**
 * EXP-OPT v2: the paper-only option test (owner, 2026-12-11). It replaces v1
 * (the one-week iron condor test), which was frozen but never traded.
 *
 * The rules are the owner's private pre-registration
 * (options-ic-test/EXP-OPT-v2-prereg-DRAFT.md in project files). Its hash
 * goes into `V2.preregSha256` only on the owner's word (FREEZE-v2.md); the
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
  listOptionContracts,
  placeOrder,
  placeSpreadOrder,
  type AlpacaCreds,
  type AlpacaOrder,
  type SpreadLeg,
} from "@/lib/brokers/alpaca";
import { fetchBars, fetchBarsBatch, fetchLatestPrice, fetchOptionSnapshots } from "@/lib/data/alpaca";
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

export type ArmId = "A" | "B" | "C";
export type Kind = "single" | "vertical" | "condor";
/**
 * `cap` is fixed, "live" (floor(25% of (model equity - $18)) to the cent, recomputed at each order),
 * or "none". `fillAt` "natural" sends every order at the natural side (the ask to buy, the bid to
 * sell) instead of the mid.
 */
export interface Arm { id: ArmId; cap: number | "live" | "none"; start: number | null; floor: number | null; fillAt: "mid" | "natural"; condor: boolean; label?: "DIFFERS" }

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
  /** The frozen pre-registration's sha256, written here only once the owner freezes it (FREEZE-v2.md). Null: nothing runs. Null: not frozen, so the runner does nothing. */
  preregSha256: null as string | null,
  /** The batch's entry days (Mon-Fri 2026-12-14..18); positions run to their own exits. A2's rolling window applies inside them. */
  entryDays: ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"] as readonly string[],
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
    { id: "C", cap: "none", start: null, floor: null, fillAt: "natural", condor: false, label: "DIFFERS" },
  ] as readonly Arm[],
  minDays: 7,
  maxDays: 45,
  /** The 30-day term (ref: SRC-001), the tie-break between expiries. */
  preferredDays: GANN_OPTION_DAYS,
  /** Spread rule A (singles): (ask - bid) / ask under 20%. */
  spreadA: 0.2,
  /** Spread rule B (verticals): natural debit - mid debit at most $0.01. */
  spreadB: 0.01,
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
  preference: { A: { order: ["single", "vertical"], exclusive: true }, B: { order: ["single", "vertical"], exclusive: true }, C: { order: ["single", "vertical"], exclusive: true } } as Readonly<Record<ArmId, { order: readonly ("single" | "vertical")[]; exclusive: boolean }>>,
  condor: {
    underlyings: { SPY: 1, IWM: 1, GLD: 1, SLV: 0.5 } as Readonly<Record<string, number>>,
    expiry: "2026-12-18",
    entryDays: ["2026-12-14", "2026-12-15", "2026-12-16"] as readonly string[],
    entryFromMin: 10 * 60,
    entryUntilMin: 12 * 60,
    retryStep: 0.02,
    /** PROPOSED reading: 2:1 cannot exist on a credit structure; v1's half-the-credit target, net of fees. */
    targetFracOfCredit: 0.5,
    timeExitDay: "2026-12-18",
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
  kind: "single" | "vertical"; legs: Leg[]; expiry: string; width?: number;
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
}): Pick | { reason: string; candidates: number } {
  const { kind, type, spot, tp1, today, cap } = args;
  if (!(spot > 0)) return { reason: "no price for the stock", candidates: 0 };
  if (tp1 == null || !(type === "call" ? tp1 > spot : tp1 < spot)) return { reason: `setup TP1 ${tp1 ?? "missing"} is not on the trade's side of $${spot}`, candidates: 0 };
  const inWindow = args.quotes.filter((q) => q.type === type && daysBetween(today, q.expiry) >= V2.minDays && daysBetween(today, q.expiry) <= V2.maxDays);
  const byExp = new Map<string, Quote[]>();
  for (const q of inWindow) byExp.set(q.expiry, [...(byExp.get(q.expiry) ?? []), q]);
  for (const list of byExp.values()) list.sort((a, b) => a.strike - b.strike);
  const fees = roundTripFees(kind === "single" ? 1 : 2);
  const order = [...inWindow].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot) || Math.abs(daysBetween(today, a.expiry) - V2.preferredDays) - Math.abs(daysBetween(today, b.expiry) - V2.preferredDays));
  let firstReason: string | null = null;
  const fail = (why: string) => { firstReason ??= why; };
  for (const L of order) {
    const days = daysBetween(today, L.expiry);
    const oi = args.openInterest.get(L.symbol) ?? null;
    if (!(L.bid > 0) || !(L.ask >= L.bid)) { fail(`${L.symbol}: long leg has no bid`); continue; }
    if (!(L.volume >= V2.surge.legMinVolume)) { fail(`${L.symbol}: option volume ${L.volume} under ${V2.surge.legMinVolume}`); continue; }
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
    if (!(naturalMinusMid <= V2.spreadB + 1e-9)) { fail(`${L.symbol}/${S.strike}: natural - mid $${naturalMinusMid.toFixed(3)} (rule B: at most $0.01)`); continue; }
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
      entryMid: r4(midDebit), limit, natural: r4(natural), tick: 0.01, fees, maxLoss, spreadRatio: r4((L.ask - L.bid) / L.ask), naturalMinusMid: r4(naturalMinusMid),
      reach: { tp1, intrinsic: r4(intrinsic), need: r4(2 * limit), model: mL != null && mS != null ? r4(mL - mS) : null },
      leg: { bid: L.bid, volume: L.volume, openInterest: oi, delta: L.delta }, days,
    };
  }
  return { reason: firstReason ?? `no ${type} ${V2.minDays}-${V2.maxDays} days out`, candidates: inWindow.length };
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
  const wantCredit = rec.kind === "condor" ? opening : !opening;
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
  return r2((kind === "condor" ? entry - exit : exit - entry) * 100 - fees);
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

// ---------- Pre-trade (section 7) ----------
export interface Book {
  /** Realised net P&L by arm. */
  realised: Record<ArmId, number>;
  /** Open trades (entries working, held, exiting). */
  open: { arm: ArmId; kind: Kind; maxLoss: number; underlying: string; direction?: string; signal?: string }[];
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
const clientId = (...parts: string[]) => `xo2-${createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 20)}`;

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
  if (day < V2.entryDays[0]) return { ...out, notes: ["before the batch"] };

  const rows: EventRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("paper_mirror_events")
      .select("id, created_at, position_id, action, status, broker_order_id, note")
      .eq("mode", "paper")
      .in("action", XO2_ACTIONS as unknown as string[])
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`paper_mirror_events: ${error.message}`);
    const page = (data ?? []) as EventRow[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  const trades = new Map<string, EventRow[]>();
  for (const r of rows) trades.set(r.position_id, [...(trades.get(r.position_id) ?? []), r]);

  const log = async (positionId: string, action: string, rec: TradeRecord, o: AlpacaOrder | null, status?: string, extra: Record<string, unknown> = {}) => {
    const { error: e } = await supabase.from("paper_mirror_events").insert({
      mode: "paper", position_id: positionId, symbol: rec.legs.map((l) => l.symbol).join("/") || rec.underlying,
      side: rec.kind === "condor" ? "short" : "long", action, qty: 1, sim_price: rec.limit ?? null, stop_price: rec.setup?.stop ?? null,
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

  // 1. Manage every trade already started (entries, holdings, exits, 3:1 shadows).
  for (const [positionId, list] of trades) {
    if (list[0].action !== "xo2_entry") continue;
    if (Date.now() > deadline) { out.errors.push("xo2: run deadline reached"); return out; }
    try {
      const last = list[list.length - 1];
      const first = parseRecord(list[0].note);
      if (!first) continue;
      const lastRec = parseRecord(last.note) ?? first;
      const credit = first.kind === "condor";
      if (["xo2_skip", "xo2_error"].includes(last.action)) continue;
      if (last.action === "xo2_shadow" || last.action === "xo2_wing") continue;

      if (last.action === "xo2_closed") {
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
          : first.fillAt === "natural" ? (openNat == null || !(openNat > 0) ? null : r2(ceilTo(openNat, first.legs.length === 1 ? tick : 0.01)))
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
      const settle = async (fill: number, o: AlpacaOrder | null, reason: string, exitMid: number | null, exitNatural: number | null, exitMids: Record<string, number> | null) => {
        const pnl = netPnl(held.kind, held.entryFill!, fill, fees);
        const exitSlippage = exitMid == null ? undefined : r2((credit ? fill - exitMid : exitMid - fill) * 100);
        const pnlNatural = held.entryNatural != null && exitNatural != null ? netPnl(held.kind, held.entryNatural, exitNatural, fees) : undefined;
        const exitLegFills = o && held.legs.length > 1 ? (await legFillsOf(o, (id) => getOrder(creds, id, { nested: true }))) ?? undefined : undefined;
        const closed: TradeRecord = { ...held, exitReason: reason, exitMid: exitMid ?? undefined, exitFill: fill, exitSlippage, exitNatural: exitNatural ?? undefined, exitLegFills, pnl, pnlNatural, pnlR: held.maxLoss! > 0 ? r4(pnl / held.maxLoss!) : undefined, capitalHeld: credit ? held.maxLoss : undefined };
        await log(positionId, "xo2_closed", closed, o, o?.status ?? "expired_worthless", o ? { fill_price: fill, filled_qty: Number(o.filled_qty), filled_at: o.filled_at ?? null } : {});
        if (credit) {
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

      const q = await quotesFor(held.legs.map((l) => l.symbol));
      const valueMid = markValue(credit, held.legs, q, "mid");
      const natural = markValue(credit, held.legs, q, "natural");
      if (valueMid == null || natural == null) { out.errors.push(`xo2 ${positionId}: quotes missing`); continue; }
      const legMids = Object.fromEntries(held.legs.map((l) => { const x = q.get(l.symbol)!; return [l.symbol, r4((x.bid + x.ask) / 2)]; }));
      // A stop or time exit, once decided, stands; a target is re-read each pass (its price can go away).
      let reason: string | null = last.action === "xo2_exit" && !String(lastRec.exitReason ?? "").startsWith("target") ? lastRec.exitReason ?? null : null;
      if (!reason) {
        if (credit) {
          if (netPnl("condor", held.entryFill, natural, fees) >= V2.condor.targetFracOfCredit * held.entryFill * 100 - 1e-9) reason = "target (half the credit, net)";
          else if (day > V2.condor.timeExitDay || (day === V2.condor.timeExitDay && minutes >= V2.condor.timeExitMin)) reason = "time";
        } else if (netPnl(held.kind, held.entryFill, natural, fees) >= V2.targetR * held.maxLoss - 1e-9) {
          reason = "target (2:1 net)";
        } else if ((reason = await stockExit(held, Date.parse(filledRow!.created_at))) != null) {
          // the setup's own exit or stop
        } else if (day >= (held.timeExitDay ?? "9999")) {
          reason = "time (2 trading days before expiry)";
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
  type Logged = { rec: TradeRecord; at: string; days: Set<string>; dropped: boolean };
  const plans = new Map<string, Logged>();
  const resolved = new Set<string>();
  for (const list of trades.values()) {
    const first = list[0];
    const rec = parseRecord(first.note);
    if (!rec?.setupKey) continue;
    if (first.action === "xo2_setup") {
      const day0 = nyDate(Date.parse(first.created_at));
      const known = plans.get(rec.setupKey);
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
      if (!known) plans.set(key, { rec, at: new Date(now).toISOString(), days: new Set([day]), dropped: false });
      else { known.days.add(day); if (status === "dropped") known.dropped = true; }
    } catch (err) {
      out.errors.push(`xo2 setup log ${t.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const pending = [...plans.entries()].filter(([k]) => !resolved.has(k));
  if (pending.length && Date.now() < deadline) {
    try {
      const fromMs = Math.min(...pending.map(([, v]) => Date.parse(v.at)));
      const delayMs = resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).contractualDelayMs;
      const bars = await fetchBarsBatch([...new Set(pending.map(([, v]) => v.rec.underlying))], "15Min", new Date(fromMs - 15 * 60_000), new Date(now), "us_equity");
      for (const [, v] of pending) {
        const signalMs = Date.parse(v.at);
        const session = (bars.get(v.rec.underlying) ?? []).filter((b) => { const m = nyMinutes(Date.parse(b.t)); return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN; });
        // Bars that opened after the signal and were usable by now.
        const usable = availableBars(session, { timeframe: "15Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(now) }).filter((b) => Date.parse(b.t) >= signalMs);
        const st = v.rec.setup;
        const o = st ? stockROutcome(v.rec.direction ?? "bullish", st.entry, st.stop, st.tp1, usable) : null;
        if (o) await log(randomUUID(), "xo2_stockr", { ...v.rec, stockR: { ...o, basis: "MODELED: entered at the plan's entry at signal time; stop or TP1, first usable 15-minute bar; both in one bar read as the stop" } }, null, o.hit);
      }
    } catch (err) {
      out.errors.push(`xo2 stock-R shadow: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. New entries.
  const closeMin = nyMinutes(sessionCloseAt(day).getTime());
  if (!V2.entryDays.includes(day) || minutes < V2.entryFromMin || minutes >= Math.min(V2.entryUntilMin, closeMin - V2.noEntryBeforeCloseMin)) return out;

  const book: Book = { realised: { A: 0, B: 0, C: 0 }, open: [], closed: [] };
  const attempted = new Set<string>();
  const gatePrev = new Map<string, { at: number; beyond: boolean }>();
  const condorToday = new Set<string>();
  for (const list of trades.values()) {
    const first = parseRecord(list[0].note);
    if (!first) continue;
    const last = list[list.length - 1];
    if (list[0].action === "xo2_gate") {
      if (nyDate(Date.parse(list[0].created_at)) === day && first.setupKey) {
        const at = Date.parse(list[0].created_at);
        const prev = gatePrev.get(first.setupKey);
        if (!prev || at > prev.at) gatePrev.set(first.setupKey, { at, beyond: Boolean(first.surge?.beyond) });
      }
      continue;
    }
    if (list[0].action !== "xo2_entry") continue;
    if (first.setupKey) attempted.add(`${first.setupKey}|${first.arm}|${first.kind}`);
    if (first.kind === "condor" && nyDate(Date.parse(list[0].created_at)) === day) condorToday.add(`${first.underlying}|${first.arm}`);
    const lastRec = parseRecord(last.note) ?? first;
    if (OPEN_ACTIONS.has(last.action)) book.open.push({ arm: first.arm, kind: first.kind, maxLoss: lastRec.maxLoss ?? first.maxLoss ?? 0, underlying: first.underlying, direction: first.direction, signal: first.signal });
    const closedRow = list.find((r) => r.action === "xo2_closed");
    const closedRec = closedRow ? parseRecord(closedRow.note) : null;
    if (closedRec?.pnl != null) {
      book.realised[first.arm] += closedRec.pnl;
      book.closed.push({ arm: first.arm, kind: first.kind, pnl: closedRec.pnl, maxLoss: closedRec.maxLoss ?? 0, day: nyDate(Date.parse(closedRow!.created_at)), seq: closedRow!.id, signal: first.signal });
    }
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
    await sendLogged(positionId, "xo2_entry", { ...rec, attempt: 1 }, clientId(rec.setupKey ?? `${rec.underlying}|${day}`, rec.arm, rec.kind, "e1"), true, rec.kind === "condor" ? -limit : limit);
    book.open.push({ arm: rec.arm, kind: rec.kind, maxLoss: rec.maxLoss ?? 0, underlying: rec.underlying, direction: rec.direction, signal: rec.signal });
    return true;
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
    .filter(([, v]) => V2.tradedVerdicts.includes(v.rec.signal ?? "") && v.rec.setupLog?.invalidatedOrIncomplete !== true)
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

      // Structures, each under both arms; the option-leg half of the gate is checked on each.
      const spot = await fetchLatestPrice(s.symbol, "us_equity");
      const type = s.direction === "bullish" ? "call" : "put";
      const lo = Math.floor(spot * 0.75);
      const hi = Math.ceil(spot * 1.25);
      const snaps = await fetchOptionSnapshots({ underlying: s.symbol, filters: { type, expiration_date_gte: addDays(day, V2.minDays), expiration_date_lte: addDays(day, V2.maxDays), strike_price_gte: String(lo), strike_price_lte: String(hi) } });
      const contracts = await listOptionContracts(creds, { underlying: s.symbol, type, price: spot, pct: 0.25, expirationBefore: addDays(day, V2.maxDays) });
      const oi = new Map(contracts.map((c) => [String(c.symbol).toUpperCase(), Number(c.open_interest)] as const).filter(([, v]) => Number.isFinite(v)));
      const quotes = toQuotes(snaps, day);
      for (const armDef of V2.arms) {
        // The preferred structure first; once one is bought, the other is logged as not taken.
        let bought: string | null = null;
        const pref = V2.preference[armDef.id];
        for (const kind of pref.order) {
          const tag = `${setupKey}|${armDef.id}|${kind}`;
          if (attempted.has(tag)) { if (pref.exclusive) bought ??= kind; continue; }
          const rec: TradeRecord = { ...base, kind, arm: armDef.id, spot, surge };
          if (book.open.some((o) => o.arm === armDef.id && o.underlying === s.symbol)) {
            await log(randomUUID(), "xo2_block", { ...rec, reason: "held: one open position per name per arm (A1)" }, null, "held");
            continue;
          }
          const cap = capNow(armDef, verdict);
          const p = chooseStructure({ kind, type, spot, tp1: s.tp1, quotes, openInterest: oi, today: day, cap, fillAt: armDef.fillAt });
          if ("reason" in p) {
            await log(randomUUID(), "xo2_block", { ...rec, reason: `${p.reason} (${p.candidates} contracts read)` }, null, "blocked");
            continue;
          }
          const full: TradeRecord = {
            ...rec, cap: Number.isFinite(cap) ? cap : null, fillAt: armDef.fillAt, label: armDef.label, legs: p.legs, expiry: p.expiry, width: p.width, entryMid: p.entryMid, limit: p.limit, natural: p.natural, tick: p.tick, fees: p.fees, maxLoss: p.maxLoss,
            riskPctOfModel: armDef.start ? r4(p.maxLoss / armDef.start) : undefined, spreadRatio: p.spreadRatio, naturalMinusMid: p.naturalMinusMid, reach: p.reach, leg: p.leg,
            timeExitDay: tradingDaysBefore(p.expiry, V2.timeExitTradingDays),
            rules: { setup: true, nyse: true, surge: true, legBid: true, legVolume: true, legOpenInterest: true, spreadRule: true, days7to45: true, reachability: true, cap: true, feesInWorstCase: true, notLast30Min: true, session: true },
          };
          if (bought) {
            await log(randomUUID(), "xo2_block", { ...full, reason: `not taken: the preferred ${bought} was bought for this setup in arm ${armDef.id}` }, null, "blocked");
            continue;
          }
          const sent = await tryEntry(full, armDef).catch((err) => { out.errors.push(`xo2 ${s.symbol} ${kind} ${armDef.id}: ${err instanceof Error ? err.message : String(err)}`); return true; });
          if (sent) { attempted.add(tag); if (pref.exclusive) bought = kind; }
        }
      }
    } catch (err) {
      out.errors.push(`xo2 ${s.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2b. Condor comparator (DIFFERS), v1's schedule and selection.
  const c = V2.condor;
  if (c.entryDays.includes(day) && minutes >= c.entryFromMin && minutes < c.entryUntilMin) {
    for (const [und, width] of Object.entries(c.underlyings)) {
      if (Date.now() > deadline) { out.errors.push("xo2: run deadline reached before the condors"); break; }
      try {
        let spot: number | null = null;
        let puts: Quote[] = [];
        let calls: Quote[] = [];
        for (const armDef of V2.arms.filter((a) => a.condor)) {
          if (condorToday.has(`${und}|${armDef.id}`) || book.open.some((o) => o.arm === armDef.id && o.kind === "condor" && o.underlying === und)) continue;
          if (spot == null) {
            spot = await fetchLatestPrice(und, "us_equity");
            const all = toQuotes(await fetchOptionSnapshots({ underlying: und, filters: { expiration_date: c.expiry, strike_price_gte: String(Math.floor(spot * 0.9)), strike_price_lte: String(Math.ceil(spot * 1.1)) } }));
            puts = all.filter((q) => q.type === "put");
            calls = all.filter((q) => q.type === "call");
          }
          const fees = roundTripFees(4);
          const base: TradeRecord = { v: "v2", kind: "condor", arm: armDef.id, underlying: und, label: "DIFFERS", legs: [], expiry: c.expiry, width, spot, fees, setupKey: `${day}:${und}:condor` };
          const cap = capNow(armDef, undefined);
          const ic = chooseCondor(spot, puts, calls, width, cap);
          condorToday.add(`${und}|${armDef.id}`);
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
