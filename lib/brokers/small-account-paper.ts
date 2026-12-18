/**
 * EXP-OPT SA1: the owner's small-account SPY option test (owner, 2026-12-17). PAPER ONLY.
 *
 * The rules are the owner's private pre-registration
 * (options-small-account/EXP-OPT-SA1.frozen-c4cc0845.md in project files), frozen on his
 * decision card of 2026-12-17 1:06 PM ET. A change to the rules is a new variant. It never edits
 * or reads the v2 test's rules (`option-paper-test.ts`); it reuses only that file's exported
 * helpers (fees aside, which are SA1's own figure).
 *
 * What a pass does (one a minute, 9:30 AM-4:00 PM New York time):
 * - Reads SPY's closed bars usable at the pass's clock (the feed's delay applied), and scores five
 *   inputs +1/-1/0: D1 (prior close vs the 20-session average of closes), D2 (prior session's
 *   close vs open and range half), I1 (opening-range break), I2 (session VWAP), I3 (gap held or
 *   filled). Grade A or B, or no trade; every pass's inputs are logged.
 * - Entries 10:00-11:30 AM ET: Grade A buys two contracts (both of the day's slots); Grade B buys
 *   one (a second needs a fresh Grade B). Adds after 11:30 only to a single open winner.
 * - Sizing from a modeled cash account's settled cash (T+1), never from same-day proceeds.
 * - Exits per contract: a resting target at the broker; the runner holds the stops (Alpaca has
 *   no OCO for options): SPY invalidation, the -$6 premium stop, the -$10 backstop, the 90-minute
 *   stall from the first fill, the 3:30 PM hard exit (30 minutes before an early close). A
 *   runner close cancels the target, waits for the cancel, then sells; a target that filled
 *   during the cancel is reconciled, never sold again.
 *
 * Inputs D1 (an average of closes) and I2 (VWAP) are outside the method; they live only in this
 * paper test, on the owner's written instruction, and reach no scan, score, gate, plan or live
 * order (pre-registration section 9).
 *
 * Hard limits: paper keys only, the kill switch honoured, nothing user-facing, never through
 * `lib/trade/place-order.ts` (the owner's paper-only option exception, 2026-12-11). On the shared
 * paper account it skips any contract it did not open (section 10). State lives in
 * `paper_mirror_events` (mode `paper`, actions `xsa_*`). Instants are UTC; New York rules are read
 * through America/New_York.
 *
 * EXP-OPT SA2 (frozen 0a89ddd9 on the owner's card of 2026-12-18 5:52 PM ET) runs through the same
 * pass. It is SA1 except section 6A: every premium trigger (the -$6 stop, the break-even stop, the
 * -$10 backstop) is judged on a Black-Scholes mark from SPY's latest usable 1-minute close, with the
 * volatility solved from the fill (rate 0, expiry at 4:00 PM ET, 365-day years), and a runner close
 * is a limit at max($0.01, min(quoted bid, model) - $0.02), re-sent each minute. Its rows are
 * `xsb_*` (plus `xsb_mark`, the model mark beside the quote on every pass). Section 11: from SA2's
 * first session SA1 takes no new entries and only manages the positions it holds; the two are never
 * pooled.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelOrder,
  getOrder,
  getOrderByClientId,
  getOrders,
  getPositions,
  listOptionContracts,
  placeOrder,
  type AlpacaCreds,
  type AlpacaOrder,
} from "@/lib/brokers/alpaca";
import { fetchBars, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { nyDate, nyMinutes } from "@/lib/brokers/live-momentum";
import { settlementDate } from "@/lib/brokers/settled-cash";
import { bsValue, toQuotes, type Quote } from "@/lib/brokers/option-paper-test";
import { availableBars, etInstant, resolveFeedPolicy, sessionCloseAt } from "@/lib/data/timeliness";
import { tradingDisabled } from "@/lib/trade/kill-switch";
import type { Bar } from "@/lib/types";

export const SA1 = {
  tag: "EXP-OPT SA1",
  /** The frozen pre-registration's sha256 (options-small-account/FREEZE.md, 2026-12-17T18:06:44Z). Null: nothing runs. */
  preregSha256: "c4cc0845c23dd9ef037b96ca81452a221c7421aadf7ba25c77956a1060daf4a9" as string | null,
  underlying: "SPY",
  /** Section 1.1: the owner's cash account, $38.87. */
  startCash: 38.87,
  /** Section 1.5: no new entries at or below this model equity. */
  equityFloor: 18,
  /** Section 1.3: each slot is 50% of the day's opening settled cash. */
  slotFrac: 0.5,
  maxTradesPerDay: 2,
  /** Section 5: v2's per-contract round trip ($0.12, owner-reported), half charged on each side. */
  feeRoundTrip: 0.12,
  /** Section 4: entries 10:00-11:30 AM ET. */
  entryFromMin: 10 * 60,
  entryUntilMin: 11 * 60 + 30,
  /** Section 2: the opening range is 9:30-10:00 AM ET. */
  openMin: 9 * 60 + 30,
  orEndMin: 10 * 60,
  avgDays: 20,
  /** Section 6. */
  stopNet: -6,
  targetNet: 6,
  targetNetA2: 12,
  backstopNet: -10,
  stallMin: 90,
  hardExitMin: 15 * 60 + 30,
  earlyCloseLeadMin: 30,
  /** Section 5: v2's execution checks. */
  spreadA: 0.2,
  legMinVolume: 50,
  legMinOpenInterest: 100,
  /** Engineering choice: an entry limit not filled within this many minutes is cancelled (logged). */
  entryCancelMin: 5,
  /** Engineering choice: a close not filled within this many minutes is cancelled and re-sent at the new bid. */
  exitResendMin: 1,
  /** Engineering choice: next listed expiry is looked for within this many calendar days. */
  expiryLookaheadDays: 5,
  /** Section 4: an add's own maximum loss. A long option can lose its whole premium, so the add's all-in cost must be at most this. */
  addMaxLoss: 10,
  /** Engineering choice: a target the broker keeps refusing is re-placed at most this many times; the runner-held stops still apply. */
  maxTargetSends: 3,
  /** Engineering choice: an option quote older than this is stale and is not used for a stop or an entry. */
  quoteMaxAgeMs: 5 * 60_000,
  /** Engineering choice: state rows are read this many calendar days back (positions close the same day; older ones come from closed rows). */
  stateWindowDays: 10,
} as const;

/** Section 7's actions, plus `xsa_state` (each position's full state after every change; implementation, not a rule). */
export const XSA_ACTIONS = ["xsa_inputs", "xsa_block", "xsa_candidate", "xsa_entry", "xsa_filled", "xsa_bracket", "xsa_exit", "xsa_closed", "xsa_ledger", "xsa_error", "xsa_state"] as const;

/**
 * What differs between the variants that share this pass. Every number in `SA1` above is identical in SA2
 * (SA2's pre-registration changes only section 6A, section 7's tag and section 11).
 */
export interface Variant {
  tag: string;
  /** The frozen pre-registration's sha256. Null: nothing runs. */
  preregSha256: string | null;
  /** Row action prefix: `xsa` (SA1) or `xsb` (SA2). */
  prefix: "xsa" | "xsb";
  /** Logical id prefix of a day's rows and positions. */
  dayPrefix: string;
  /** False: manage the positions held, take no new entry or add (SA2 section 11). */
  newEntries: boolean;
  /** `quote`: premium stops on the quoted bid (SA1). `model`: on the modeled mark (SA2 section 6A). */
  stopMark: "quote" | "model";
}

/** SA1 from SA2's first session: manages what it holds, never enters again (SA2 section 11). */
export const VARIANT_SA1: Variant = { tag: SA1.tag, preregSha256: SA1.preregSha256, prefix: "xsa", dayPrefix: "sa1", newEntries: false, stopMark: "quote" };

/** EXP-OPT SA2 (options-small-account/FREEZE.md, frozen 2026-12-18T22:52:21Z on the owner's card). */
export const VARIANT_SA2: Variant = {
  tag: "EXP-OPT SA2",
  preregSha256: "0a89ddd935f3eb5b32c83c62c6ec392da2f899f67da55fd8bdfdbfe4bfdce012",
  prefix: "xsb",
  dayPrefix: "sa2",
  newEntries: true,
  stopMark: "model",
};

/** Section 6A's fixed inputs: the close is a limit this far under min(quoted bid, model). */
export const SA2_CLOSE_UNDER = 0.02;
const YEAR_MS = 365 * 86_400_000;

/** Section 6A: years from an instant to 4:00 PM ET on the expiry date (365-day years); 0 or less once past. */
export function yearsToExpiry(expiry: string, at: number): number {
  return (etInstant(expiry, 16 * 60).getTime() - at) / YEAR_MS;
}

/**
 * Section 6A: the volatility at which Black-Scholes (rate 0) prices the option at `price`. Null when it cannot be
 * solved: no time left, a price at or under the near-zero-volatility value (intrinsic), or above the highest volatility
 * tried. Bisection; the value rises with volatility.
 */
export function solveIv(type: "call" | "put", spot: number, strike: number, years: number, price: number): number | null {
  if (!(spot > 0) || !(strike > 0) || !(years > 0) || !(price > 0)) return null;
  let lo = 1e-4, hi = 20;
  const vLo = bsValue(type, spot, strike, years, lo), vHi = bsValue(type, spot, strike, years, hi);
  if (vLo == null || vHi == null || !(price > vLo) || !(price < vHi)) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const v = bsValue(type, spot, strike, years, mid)!;
    if (v < price) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Section 6A: the modeled mark from SPY's latest usable close and the entry volatility; null when it cannot be priced. */
export function modelMark(type: "call" | "put", spot: number | null, strike: number, years: number, iv: number): number | null {
  if (spot == null) return null;
  const v = bsValue(type, spot, strike, years, iv);
  return v == null || !Number.isFinite(v) ? null : r4(v);
}

/** Section 6A: a runner close's limit, max($0.01, min(quoted bid, model) - $0.02), from whichever of the two exists. */
export function modelCloseLimit(bid: number | null, model: number | null): number {
  const parts = [bid, model].filter((x): x is number => x != null && Number.isFinite(x));
  return r2(Math.max(0.01, (parts.length ? Math.min(...parts) : 0.01) - SA2_CLOSE_UNDER));
}

type Sign = -1 | 0 | 1;
const sign = (x: number): Sign => (x > 0 ? 1 : x < 0 ? -1 : 0);
const r2 = (x: number) => Math.round(x * 100) / 100;
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const feeSide = () => SA1.feeRoundTrip / 2;

// ---------------------------------------------------------------- inputs and grade

export interface Inputs {
  d1: Sign; d2: Sign; i1: Sign; i2: Sign; i3: Sign;
  priorClose: number; avg20: number; todayOpen: number; orHigh: number; orLow: number; vwap: number; last: number; lastBarAt: string;
  gap: Sign; gapFilled: boolean;
}

/**
 * The five inputs (pre-registration section 2). `daily`: closed prior sessions, oldest first.
 * `bars1`: today's regular-session 1-minute bars usable at the clock, oldest first.
 * Returns a reason when an input cannot be read yet (the opening range is not complete and usable).
 */
export function computeInputs(daily: readonly Bar[], bars1: readonly Bar[]): Inputs | { reason: string } {
  if (daily.length < SA1.avgDays) return { reason: `only ${daily.length} prior sessions (need ${SA1.avgDays})` };
  const prior = daily[daily.length - 1];
  const closes = daily.slice(-SA1.avgDays).map((b) => b.c);
  const avg20 = closes.reduce((s, c) => s + c, 0) / closes.length;
  const d1 = sign(prior.c - avg20);
  const mid = (prior.h + prior.l) / 2;
  const d2: Sign = prior.c > prior.o && prior.c > mid ? 1 : prior.c < prior.o && prior.c < mid ? -1 : 0;

  const minuteOf = (b: Bar) => nyMinutes(Date.parse(b.t));
  const or = bars1.filter((b) => { const m = minuteOf(b); return m >= SA1.openMin && m < SA1.orEndMin; });
  const after = bars1.filter((b) => minuteOf(b) >= SA1.orEndMin);
  if (!or.length || !after.length) return { reason: "opening range not complete in usable bars yet" };
  const orHigh = Math.max(...or.map((b) => b.h));
  const orLow = Math.min(...or.map((b) => b.l));
  const lastBar = after[after.length - 1];
  const last = lastBar.c;
  const i1: Sign = last > orHigh ? 1 : last < orLow ? -1 : 0;
  let pv = 0, vol = 0;
  for (const b of bars1) { pv += ((b.h + b.l + b.c) / 3) * b.v; vol += b.v; }
  if (!(vol > 0)) return { reason: "no volume for VWAP" };
  const vwap = pv / vol;
  const i2 = sign(last - vwap);
  const todayOpen = bars1[0].o;
  const gap = sign(todayOpen - prior.c);
  const gapFilled = gap === 1 ? bars1.some((b) => b.l <= prior.c) : gap === -1 ? bars1.some((b) => b.h >= prior.c) : false;
  const i3: Sign = gap === 0 ? 0 : ((gapFilled ? -gap : gap) as Sign);
  return { d1, d2, i1, i2, i3, priorClose: prior.c, avg20: r4(avg20), todayOpen, orHigh, orLow, vwap: r4(vwap), last, lastBarAt: lastBar.t, gap, gapFilled };
}

export type Grade = "A" | "B";
/** Section 3. */
export function gradeOf(x: Pick<Inputs, "d1" | "d2" | "i1" | "i2" | "i3">): { grade: Grade; dir: 1 | -1 } | null {
  const intraday = [x.i1, x.i2, x.i3];
  if (x.d1 !== 0 && x.d1 === x.d2 && intraday.filter((v) => v === x.d1).length >= 2) return { grade: "A", dir: x.d1 };
  if (x.i1 !== 0 && x.i1 === x.i2 && x.i2 === x.i3 && x.d1 !== -x.i1 && x.d2 !== -x.i1) return { grade: "B", dir: x.i1 };
  return null;
}

/**
 * Section 3: a second Grade B is "its own signal" when the grade is Grade B in the opposite direction,
 * or Grade B again after at least one pass since the last entry where it was not Grade B that way.
 * `since`: the grades of every pass after the last entry, oldest first.
 */
export function freshGradeB(dir: 1 | -1, lastEntryDir: 1 | -1, since: readonly ({ grade: Grade; dir: 1 | -1 } | null)[]): boolean {
  if (dir !== lastEntryDir) return true;
  return since.some((g) => !(g && g.grade === "B" && g.dir === dir));
}

// ---------------------------------------------------------------- ledger (sections 1.2-1.6)

export interface Fill { day: string; price: number; qty: number }
export interface Contract {
  n: number; symbol: string; target: number; stopNet: number;
  buy: Fill | null; sell: Fill | null;
  targetOrderId: string | null; exitOrderId: string | null; exitSentAt: number | null; exitSends: number;
  /** Times the target was re-placed after a cancel (its client id suffix); absent means 0. */
  targetSends?: number;
  exitReason: string | null; triggerBid: number | null;
  /** SA2 section 6A: the modeled mark when a runner close was triggered (absent for SA1). */
  triggerMark?: number | null;
}
export interface Position {
  id: string; day: string; grade: Grade; dir: 1 | -1; symbol: string; expiry: string; strike: number;
  entryOrderId: string | null; entryCid: string; entryLimit: number; entrySentAt: number; entryDone: boolean;
  firstFillAt: number | null; inputs: Inputs; contracts: Contract[]; isAdd: boolean; addTo: string | null; closed: boolean;
  /** The last day a still-open prior-day position's state was re-saved after an error. */
  refreshedDay?: string;
  /** SA2 section 6A: how premium stops are judged, and the volatility solved from the fill (absent for SA1). */
  stopMode?: "model" | "quote-fallback";
  stopModel?: { iv: number; spot: number; years: number } | null;
}

const allIn = (price: number) => price * 100 + feeSide();
const proceeds = (price: number) => price * 100 - feeSide();

/** Settled cash at the open of `day`, the unsettled sale proceeds, and today's spending. */
export function ledger(positions: readonly Position[], day: string, pendingReserve = 0): { settledAtOpen: number; spentToday: number; available: number; unsettled: number; cash: number } {
  let settledAtOpen = SA1.startCash, spentToday = 0, unsettled = 0, cash = SA1.startCash;
  for (const p of positions) for (const c of p.contracts) {
    if (c.buy) {
      const cost = allIn(c.buy.price) * c.buy.qty;
      cash -= cost;
      if (c.buy.day < day) settledAtOpen -= cost; else if (c.buy.day === day) spentToday += cost;
    }
    if (c.sell) {
      const got = proceeds(c.sell.price) * c.sell.qty;
      cash += got;
      if (settlementDate(c.sell.day) <= day) settledAtOpen += got; else unsettled += got;
    }
  }
  return { settledAtOpen: r2(settledAtOpen), spentToday: r2(spentToday), available: r2(settledAtOpen - spentToday - pendingReserve), unsettled: r2(unsettled), cash: r2(cash) };
}

/** Net P&L of one contract at a price, fees included. */
export const netAt = (entry: number, price: number) => r2((price - entry) * 100 - SA1.feeRoundTrip);
/** The target's limit price: the lowest cent whose net is at least the target. */
export const targetPrice = (entry: number, net: number) => Math.ceil(r4(entry + (net + SA1.feeRoundTrip) / 100) * 100 - 1e-7) / 100;

// ---------------------------------------------------------------- contract choice (section 5)

export interface Candidate { symbol: string; strike: number; expiry: string; bid: number; ask: number; spread: number; volume: number; openInterest: number | null; cost: number; ok: boolean; reason?: string }

export function chooseContract(quotes: readonly Quote[], oi: ReadonlyMap<string, number>, dir: 1 | -1, spot: number, budget: number, expiries: readonly string[], skip: ReadonlySet<string>):
  { pick: Candidate | null; candidates: Candidate[] } {
  const type = dir === 1 ? "call" : "put";
  const candidates: Candidate[] = [];
  for (const expiry of expiries) {
    // Nearest the money first, walking out of the money (affordable strikes lie that way).
    const chain = quotes.filter((q) => q.type === type && q.expiry === expiry && (dir === 1 ? q.strike >= spot - 1 : q.strike <= spot + 1))
      .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot) || (dir === 1 ? a.strike - b.strike : b.strike - a.strike));
    for (const q of chain) {
      const cost = r2(allIn(q.ask) + feeSide());
      const c: Candidate = { symbol: q.symbol, strike: q.strike, expiry, bid: q.bid, ask: q.ask, spread: r4((q.ask - q.bid) / q.ask), volume: q.volume, openInterest: oi.get(q.symbol) ?? null, cost, ok: false };
      if (cost > budget) { c.reason = `all-in $${cost} over budget $${r2(budget)}`; candidates.push(c); continue; }
      if (!(q.bid > 0)) c.reason = "bid 0";
      else if (!(c.spread < SA1.spreadA)) c.reason = `spread ${(c.spread * 100).toFixed(1)}% not under 20%`;
      else if (!(q.volume >= SA1.legMinVolume)) c.reason = `volume ${q.volume} under ${SA1.legMinVolume}`;
      else if (!(c.openInterest != null && c.openInterest >= SA1.legMinOpenInterest)) c.reason = `open interest ${c.openInterest ?? "unknown"} under ${SA1.legMinOpenInterest}`;
      else if (skip.has(q.symbol)) c.reason = "held outside this test (shared paper account)";
      else c.ok = true;
      candidates.push(c);
      if (c.ok) return { pick: c, candidates };
    }
  }
  return { pick: null, candidates };
}

/** Section 1.6: the all-in cost of the cheapest contract that passes every check but the budget; null when none does. */
export function cheapestEligible(quotes: readonly Quote[], oi: ReadonlyMap<string, number>, skip: ReadonlySet<string>): number | null {
  let best: number | null = null;
  for (const q of quotes) {
    const o = oi.get(q.symbol);
    if (!(q.bid > 0) || !((q.ask - q.bid) / q.ask < SA1.spreadA) || !(q.volume >= SA1.legMinVolume) || !(o != null && o >= SA1.legMinOpenInterest) || skip.has(q.symbol)) continue;
    const cost = r2(allIn(q.ask) + feeSide());
    if (best == null || cost < best) best = cost;
  }
  return best;
}

/** A deterministic UUID for a logical id (`position_id` is a uuid column); overlapping passes collide on purpose. */
export function uuidOf(logical: string, tag: string = SA1.tag): string {
  const h = createHash("sha1").update(`${tag}/${logical}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

// ---------------------------------------------------------------- exits (section 6)

/** The hard exit minute: 3:30 PM, or 30 minutes before an early close. */
export function hardExitMin(day: string): number {
  return Math.min(SA1.hardExitMin, nyMinutes(sessionCloseAt(day).getTime()) - SA1.earlyCloseLeadMin);
}

/** Calls: a usable SPY close below the opening-range low, or below the prior close when I3 was +1 on a gap up. Puts mirror. */
export function invalidated(dir: 1 | -1, atEntry: Pick<Inputs, "orHigh" | "orLow" | "priorClose" | "i3" | "gap">, lastClose: number): boolean {
  if (dir === 1) return lastClose < atEntry.orLow || (atEntry.i3 === 1 && atEntry.gap === 1 && lastClose < atEntry.priorClose);
  return lastClose > atEntry.orHigh || (atEntry.i3 === -1 && atEntry.gap === -1 && lastClose > atEntry.priorClose);
}

/** Which exit fires for one open contract, first in the pre-registered order (invalidation, backstop, premium stop, hard, stall); null when none. */
export function exitTrigger(args: { entry: number; bid: number | null; stopNet: number; spyInvalid: boolean; nowMin: number; hardMin: number; stallDue: boolean }): string | null {
  const net = args.bid == null ? null : netAt(args.entry, args.bid);
  // Section 6: SPY invalidation is the primary stop, checked first.
  if (args.spyInvalid) return "stop-invalidation";
  if (net != null && net <= SA1.backstopNet) return "backstop";
  if (net != null && net <= args.stopNet) return args.stopNet >= 0 ? "stop-breakeven" : "stop-premium";
  if (args.nowMin >= args.hardMin) return "hard";
  if (args.stallDue) return "stall";
  return null;
}

// ---------------------------------------------------------------- the pass

export interface SAResult { placed: number; notes: string[]; errors: string[] }

interface Row { id: number; created_at: string; position_id: string; action: string; note: string | null }
const parse = <T>(note: string | null): T | null => {
  if (!note) return null;
  const i = note.indexOf("{");
  try { return i < 0 ? null : (JSON.parse(note.slice(i)) as T); } catch { return null; }
};
interface ClosedNote { id: string; contract: number; buyDay: string; entry: number; sellDay: string; exit: number }

/** Final statuses only: "stopped", "suspended" and "done_for_day" can still fill, so they are treated as working. */
const TERMINAL = ["filled", "canceled", "expired", "rejected", "replaced"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The SA1 paper account's keys, if the owner set them (section 10); otherwise the shared paper keys. */
export function saCreds(shared: AlpacaCreds | null): { creds: AlpacaCreds | null; own: boolean } {
  const key = process.env.ALPACA_SA1_PAPER_API_KEY, secret = process.env.ALPACA_SA1_PAPER_API_SECRET;
  if (key && secret) return { creds: { key, secret, mode: "paper" }, own: true };
  return { creds: shared, own: false };
}

/** Option snapshots whose latest quote is no older than the limit (a stale quote fires no stop and buys nothing). */
export function freshSnapshots(raw: Record<string, unknown>, now: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const t = Date.parse(String((v as { latestQuote?: { t?: string } })?.latestQuote?.t ?? ""));
    if (Number.isFinite(t) && now - t <= SA1.quoteMaxAgeMs) out[k] = v;
  }
  return out;
}

/** Ledger input: recent positions' full state, plus closed contracts of older positions from their closed rows. */
export function ledgerPositions(recent: readonly Position[], closed: readonly ClosedNote[]): Position[] {
  const ids = new Set(recent.map((p) => p.id));
  const seen = new Set<string>();
  const older: Position[] = [];
  for (const c of closed) {
    const k = `${c.id}#${c.contract}`;
    if (ids.has(c.id) || seen.has(k)) continue;
    seen.add(k);
    older.push({ id: c.id, contracts: [{ buy: { day: c.buyDay, price: c.entry, qty: 1 }, sell: { day: c.sellDay, price: c.exit, qty: 1 } }] } as unknown as Position);
  }
  return [...recent, ...older];
}

export async function runSmallAccountPaper(supabase: SupabaseClient, creds: AlpacaCreds, ownAccount: boolean, now: number, deadline = Number.POSITIVE_INFINITY, V: Variant = VARIANT_SA1): Promise<SAResult> {
  const out: SAResult = { placed: 0, notes: [], errors: [] };
  if (creds.mode !== "paper") return { ...out, notes: ["not paper: refused"] };
  if (!V.preregSha256) return { ...out, notes: [`${V.tag} pre-registration not frozen: nothing runs`] };
  const act = (a: string) => a.replace(/^xsa_/, `${V.prefix}_`);
  const model = V.stopMark === "model";
  if (tradingDisabled()) return { ...out, notes: ["kill switch on: nothing runs"] };
  const day = nyDate(now);
  const nowMin = nyMinutes(now);
  const hardMin = hardExitMin(day);
  if (nowMin < SA1.openMin || nowMin >= nyMinutes(sessionCloseAt(day).getTime())) return { ...out, notes: ["outside the session: skipped"] };

  const pm = () => supabase.from("paper_mirror_events");
  /** One row; `position_id` is the uuid of the logical id, which the note carries as `id`. */
  const log = async (logical: string, action: (typeof XSA_ACTIONS)[number] | "xsa_mark", body: Record<string, unknown>) => {
    const { error } = await pm().insert({
      mode: "paper", position_id: uuidOf(logical, V.tag), symbol: SA1.underlying, side: "long", action: act(action), qty: 1, sim_price: null, stop_price: null,
      broker_order_id: null, status: "logged", note: `${V.tag} ${JSON.stringify({ id: logical, ...body })}`,
    });
    if (error) throw new Error(`paper_mirror_events: ${error.message}`);
  };
  const readRows = async (action: string, sinceIso: string | null, logical?: string): Promise<Row[]> => {
    const rows: Row[] = [];
    for (let from = 0; ; from += 1000) {
      let q = pm().select("id, created_at, position_id, action, note").eq("mode", "paper").eq("action", act(action));
      if (logical) q = q.eq("position_id", uuidOf(logical, V.tag));
      if (sinceIso) q = q.gte("created_at", sinceIso);
      const { data, error } = await q.order("id", { ascending: true }).range(from, from + 999);
      if (error) throw new Error(`read ${action}: ${error.message}`);
      rows.push(...((data ?? []) as Row[]));
      if (!data || data.length < 1000) break;
    }
    return rows;
  };

  // State: recent xsa_state rows (newest per position wins) and every closed contract (small rows).
  let stateRows: Row[], closedRows: Row[];
  try {
    [stateRows, closedRows] = await Promise.all([readRows("xsa_state", new Date(now - SA1.stateWindowDays * DAY_MS).toISOString()), readRows("xsa_closed", null)]);
  } catch (err) { out.errors.push(err instanceof Error ? err.message : String(err)); return out; }
  const latest = new Map<string, Position>();
  for (const r of stateRows) { const p = parse<Position>(r.note); if (p?.id) latest.set(p.id, p); }
  const closedNotes = closedRows.map((r) => parse<ClosedNote>(r.note)).filter((c): c is ClosedNote => c != null && typeof c.buyDay === "string");
  /** Contracts that already have their closed row: one row per contract, and a missing one is written (repair). */
  const closedKeys = new Set(closedNotes.map((c) => `${c.id}#${c.contract}`));
  const save = async (p: Position) => { latest.set(p.id, p); await log(p.id, "xsa_state", p as unknown as Record<string, unknown>); };
  for (const p of latest.values()) for (const c of p.contracts) {
    if (c.buy && c.sell && !closedKeys.has(`${p.id}#${c.n}`)) await closedLog(p, c).catch((err: unknown) => out.errors.push(`repair ${p.id}#${c.n}: ${String(err)}`));
  }
  // Manage-only (SA1 from SA2's first session): nothing held, nothing to do.
  if (!V.newEntries && ![...latest.values()].some((p) => !p.closed)) return { ...out, notes: ["manage-only: no open position"] };

  // Bars: SPY's usable 1-minute bars today and closed daily bars.
  const delayMs = resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).contractualDelayMs;
  const [raw1, rawDay] = await Promise.all([
    fetchBars(SA1.underlying, "1Min", new Date(`${day}T12:00:00Z`), new Date(now), "us_equity"),
    fetchBars(SA1.underlying, "1Day", new Date(now - 45 * DAY_MS), new Date(now), "us_equity"),
  ]);
  const session = raw1.filter((b) => nyDate(Date.parse(b.t)) === day && nyMinutes(Date.parse(b.t)) >= SA1.openMin);
  const bars1 = availableBars(session, { timeframe: "1Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(now) });
  const daily = rawDay.filter((b) => nyDate(Date.parse(b.t)) < day);
  const lastClose = bars1.length ? bars1[bars1.length - 1].c : null;

  // Marks for every open contract, from fresh quotes only.
  const openPos = [...latest.values()].filter((p) => !p.closed);
  const heldSymbols = [...new Set(openPos.map((p) => p.symbol))];
  const marks = heldSymbols.length ? toQuotes(freshSnapshots(await fetchOptionSnapshots({ symbols: heldSymbols }), now), day) : [];
  const bidOf = (s: string) => { const q = marks.find((m) => m.symbol === s); return q ? q.bid : null; };
  const askOf = (s: string) => { const q = marks.find((m) => m.symbol === s); return q ? q.ask : null; };
  /** Section 6A: SPY's latest usable 1-minute close at an instant (the feed's delay applied). */
  const spyAt = (t: number) => { const b = availableBars(session, { timeframe: "1Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(t) }); return b.length ? b[b.length - 1].c : null; };
  const fillDay = (o: AlpacaOrder) => (o.filled_at ? nyDate(Date.parse(o.filled_at)) : day);

  // ---- manage every open position, any day (a prior day's position is past its hard exit)
  for (const p of openPos) {
    if (Date.now() > deadline) { out.notes.push("deadline: stopped managing"); break; }
    try {
      await manage(p);
    } catch (err) {
      const reason = `${p.id}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      out.errors.push(reason);
      await log(p.id, "xsa_error", { reason }).catch(() => null);
    }
  }

  // ---- inputs, every pass from 10:00 to the hard exit
  if (!V.newEntries) return out;
  if (nowMin < SA1.entryFromMin || nowMin >= hardMin) return out;
  const inputs = computeInputs(daily, bars1);
  const g = "reason" in inputs ? null : gradeOf(inputs);
  const dayId = `${V.dayPrefix}-${day}`;
  await log(dayId, "xsa_inputs", { at: new Date(now).toISOString(), inputs, grade: g });
  if ("reason" in inputs) { out.notes.push(inputs.reason); return out; }
  if (!g) return out;
  try {
    await enter(inputs, g);
  } catch (err) {
    const reason = `entry: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    out.errors.push(reason);
    await log(dayId, "xsa_error", { reason }).catch(() => null);
  }
  return out;

  async function manage(p: Position) {
    const prior = p.day < day;
    const after: (() => Promise<void>)[] = [];
    let changed = false;
    // Entry order.
    if (!p.entryDone) {
      let o = p.entryOrderId ? await getOrder(creds, p.entryOrderId) : await getOrderByClientId(creds, p.entryCid);
      const aged = prior || nowMin >= hardMin || now - p.entrySentAt >= SA1.entryCancelMin * 60_000;
      if (!o) {
        if (aged) { p.entryDone = true; p.closed = true; await save(p); await log(p.id, "xsa_block", { reason: "entry order not found at the broker" }); }
        return;
      }
      if (p.entryOrderId !== o.id) { p.entryOrderId = o.id; changed = true; }
      if (!TERMINAL.includes(o.status)) {
        if (!aged) { if (changed) await save(p); return; }
        await cancelOrder(creds, o.id).catch(() => null);
        const done = await waitTerminal(creds, o.id);
        if (!done) { if (changed) await save(p); out.notes.push(`${p.id}: entry cancel not confirmed yet`); return; }
        o = done;
      }
      const q = Math.min(Number(o.filled_qty ?? 0), p.contracts.length);
      const price = Number(o.filled_avg_price ?? 0);
      p.entryDone = true;
      if (!(q > 0 && price > 0)) {
        p.closed = true;
        await save(p);
        await log(p.id, "xsa_block", { reason: `entry not filled (${o.status})` });
        return;
      }
      p.firstFillAt = p.firstFillAt ?? Date.parse(o.filled_at ?? o.updated_at ?? new Date(now).toISOString());
      p.contracts = p.contracts.slice(0, q).map((c) => ({ ...c, buy: { day: fillDay(o), price, qty: 1 } }));
      let fallback: string | null = null;
      if (model) {
        // Section 6A: the volatility solved from this order's fill (an add's own fill, not the first fill the stall counts from),
        // SPY at the fill from its latest usable 1-minute close.
        const at = Date.parse(o.filled_at ?? o.updated_at ?? new Date(now).toISOString());
        const spot = spyAt(at);
        const years = yearsToExpiry(p.expiry, at);
        const iv = spot == null ? null : solveIv(p.dir === 1 ? "call" : "put", spot, p.strike, years, price);
        if (iv != null && spot != null) { p.stopMode = "model"; p.stopModel = { iv: r4(iv), spot, years }; }
        else { p.stopMode = "quote-fallback"; p.stopModel = null; fallback = spot == null ? "no usable SPY close at the fill" : "volatility not solvable from the fill (price at or under intrinsic, or no solution)"; }
      }
      await save(p);
      await log(p.id, "xsa_filled", { qty: q, price, limit: p.entryLimit, slippage: r2(price - p.entryLimit), at: o.filled_at ?? null,
        ...(model ? { stopMode: p.stopMode, stopModel: p.stopModel, fallback } : {}) });
      await log(p.id, "xsa_ledger", { at: "open", ledger: ledger(ledgerPositions([...latest.values()], closedNotes), day) });
      // Resting targets at the broker, one per contract.
      for (const c of p.contracts) {
        const t = await sendOnce(creds, `${p.id}-t${c.n}`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: targetPrice(price, c.target) });
        c.targetOrderId = t.id;
        out.placed++;
        await save(p);
      }
      await log(p.id, "xsa_bracket", { kind: "targets", targets: p.contracts.map((c) => ({ contract: c.n, limit: targetPrice(price, c.target), stopNet: c.stopNet, backstopNet: SA1.backstopNet })) });
      return;
    }
    // A position still open on a later day is re-saved once that day, so it never leaves the state read window.
    if (prior && p.refreshedDay !== day) { p.refreshedDay = day; await save(p); }
    // Open contracts.
    const bid = bidOf(p.symbol);
    // Section 6A: a modeled trade's premium stops read the model mark, and its closes the min of bid and model less $0.02; a fallback trade is SA1's.
    const modeled = model && p.stopMode === "model" && p.stopModel != null;
    const mark = modeled ? modelMark(p.dir === 1 ? "call" : "put", lastClose, p.strike, yearsToExpiry(p.expiry, now), p.stopModel!.iv) : null;
    const stopPx = modeled ? mark : bid;
    const closeLimit = () => (modeled ? modelCloseLimit(bid, mark) : Math.max(0.01, bid ?? 0.01));
    if (model && !prior && p.contracts.some((c) => c.buy && !c.sell)) {
      after.push(() => log(p.id, "xsa_mark", { at: new Date(now).toISOString(), stopMode: p.stopMode, model: mark, bid, ask: askOf(p.symbol), spy: lastClose, iv: p.stopModel?.iv ?? null, label: "MODELED" }));
    }
    const stallDue = p.firstFillAt != null && now - p.firstFillAt >= SA1.stallMin * 60_000;
    const spyInvalid = !prior && lastClose != null && invalidated(p.dir, p.inputs, lastClose);
    const closeAt = (c: Contract, o: AlpacaOrder, reason?: string) => {
      c.sell = { day: fillDay(o), price: Number(o.filled_avg_price), qty: 1 };
      if (reason) c.exitReason = reason;
      changed = true;
      after.push(() => closedLog(p, c));
      if (c.exitReason === "target" && p.grade === "A" && c.n === 1) {
        // Grade A: contract 1's target moves contract 2's stop to break-even net of fees (a runner-held stop).
        const c2 = p.contracts.find((x) => x.n === 2 && x.buy && !x.sell);
        if (c2 && c2.stopNet < 0) { c2.stopNet = 0; after.push(() => log(p.id, "xsa_bracket", { kind: "stop-moved", contract: 2, stopNet: 0, note: "runner-held stop; no broker order to replace" })); }
      }
    };
    const expired = p.expiry < day;
    for (const c of p.contracts) {
      if (!c.buy || c.sell) continue;
      // Adopt any order the broker holds under this contract's client ids that the saved state lost (a failed send or save).
      if (await adopt(p, c)) changed = true;
      if (expired) {
        // Past its expiry: a close or target that filled stands (broker errors throw, so the next pass retries).
        const e = c.exitOrderId ? await orderOrGone(creds, c.exitOrderId) : null;
        const t = c.targetOrderId ? await orderOrGone(creds, c.targetOrderId) : null;
        if (e?.status === "filled") { closeAt(c, e); continue; }
        if (t?.status === "filled") { closeAt(c, t, "target"); continue; }
        // Expired unsold: booked at its intrinsic value from SPY's close on the expiry day; no order. In the money, the broker may exercise it.
        const close = daily.find((b) => nyDate(Date.parse(b.t)) === p.expiry)?.c;
        if (close == null) { out.notes.push(`${p.id}#${c.n}: expired, waiting for the expiry day's close`); continue; }
        const intrinsic = r2(Math.max(0, p.dir === 1 ? close - p.strike : p.strike - close));
        c.sell = { day: p.expiry, price: intrinsic, qty: 1 };
        c.exitReason = c.exitReason ? `${c.exitReason}; expired unsold` : "expired";
        changed = true;
        after.push(() => closedLog(p, c));
        if (intrinsic > 0) after.push(() => log(p.id, "xsa_error", { reason: `contract ${c.n} expired in the money (SPY ${close}): check the paper account for an exercise`, intrinsic }));
        continue;
      }
      let targetDead = false;
      if (c.targetOrderId && !c.exitOrderId) {
        const t = await getOrder(creds, c.targetOrderId);
        if (t.status === "filled") { closeAt(c, t, "target"); continue; }
        targetDead = TERMINAL.includes(t.status);
      }
      if (c.exitOrderId) {
        const e = await getOrder(creds, c.exitOrderId);
        if (e.status === "filled") { closeAt(c, e); continue; }
        if (c.exitSentAt != null && now - c.exitSentAt >= SA1.exitResendMin * 60_000) {
          if (!TERMINAL.includes(e.status)) await cancelOrder(creds, e.id).catch(() => null);
          const done = await waitTerminal(creds, e.id);
          if (done?.status === "filled") closeAt(c, done);
          else if (done) {
            c.exitSends++;
            const px = closeLimit();
            const n = await sendOnce(creds, `${p.id}-x${c.n}-${c.exitSends}`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: px });
            c.exitOrderId = n.id; c.exitSentAt = now; out.placed++; changed = true;
            await save(p);
            after.push(() => log(p.id, "xsa_exit", { kind: "re-sent", contract: c.n, reason: c.exitReason, bid, limit: px, sends: c.exitSends, ...(model ? { model: mark, ask: askOf(p.symbol) } : {}) }));
          }
        }
        continue;
      }
      const reason = prior ? "hard" : exitTrigger({ entry: c.buy.price, bid: stopPx, stopNet: c.stopNet, spyInvalid, nowMin, hardMin, stallDue });
      if (!reason) {
        // No exit due: make sure a target rests. A missing one (a failed send) adopts the first client id; a cancelled one is re-placed under a new id.
        if ((!c.targetOrderId || targetDead) && (c.targetSends ?? 0) < SA1.maxTargetSends) {
          if (targetDead) c.targetSends = (c.targetSends ?? 0) + 1;
          const k = c.targetSends ?? 0;
          const t = await sendOnce(creds, targetCid(p, c), { symbol: p.symbol, side: "sell", qty: 1, limitPrice: targetPrice(c.buy.price, c.target) });
          c.targetOrderId = t.id; out.placed++; changed = true;
          await save(p);
          after.push(() => log(p.id, "xsa_bracket", { kind: "target-restored", contract: c.n, limit: targetPrice(c.buy!.price, c.target), sends: k }));
        }
        continue;
      }
      // Cancel the resting target, wait for the confirmation, then close; a target that filled in between is reconciled.
      if (c.targetOrderId) {
        await cancelOrder(creds, c.targetOrderId).catch(() => null);
        const done = await waitTerminal(creds, c.targetOrderId);
        if (!done) { out.notes.push(`${p.id}#${c.n}: target cancel not confirmed; retry next pass`); continue; }
        if (done.status === "filled") { closeAt(c, done, "target"); continue; }
      }
      c.exitReason = reason; c.triggerBid = bid;
      if (model) c.triggerMark = mark;
      const px = closeLimit();
      const e = await sendOnce(creds, `${p.id}-x${c.n}-${c.exitSends}`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: px });
      c.exitOrderId = e.id; c.exitSentAt = now; out.placed++; changed = true;
      await save(p);
      after.push(() => log(p.id, "xsa_exit", { contract: c.n, reason, bid, bidStale: bid == null, spyLast: lastClose, limit: px, ...(model ? { model: mark, ask: askOf(p.symbol), stopMode: p.stopMode } : {}) }));
    }
    if (p.contracts.every((c) => !c.buy || c.sell)) { p.closed = true; changed = true; }
    // State first, then the rows that describe it (a failed log never loses a fill).
    if (changed) await save(p);
    for (const f of after) await f();
  }

  async function enter(inputs: Inputs, g: { grade: Grade; dir: 1 | -1 }) {
    const nowPositions = [...latest.values()].filter((p) => p.day === day);
    const slotsUsed = nowPositions.reduce((s, p) => s + p.contracts.filter((c) => c.buy || !p.entryDone).length, 0);
    const pending = nowPositions.filter((p) => !p.entryDone).reduce((s, p) => s + (allIn(p.entryLimit) + feeSide()) * p.contracts.length, 0);
    const led = ledger(ledgerPositions([...latest.values()], closedNotes), day, pending);
    const block = (reason: string, extra: Record<string, unknown> = {}) => log(dayId, "xsa_block", { reason, grade: g, ledger: led, ...extra });

    const inWindow = nowMin <= SA1.entryUntilMin;
    const openToday = nowPositions.filter((p) => !p.closed);
    let addTo: Position | null = null;
    if (!inWindow) {
      // Adds after 11:30: one open Grade B winner (mark above its entry), same direction, a free slot.
      if (openToday.length !== 1 || slotsUsed !== 1) return;
      const base = openToday[0];
      const c = base.contracts[0];
      const bid = bidOf(base.symbol);
      if (base.grade !== "B" || !c?.buy || c.sell || base.dir !== g.dir || bid == null || !(bid > c.buy.price)) return;
      addTo = base;
    }
    if (slotsUsed >= SA1.maxTradesPerDay) return;
    if (g.grade === "A" && slotsUsed > 0 && !addTo) { await block("Grade A needs both of the day's slots; one is used"); return; }
    if (g.grade === "B" && !addTo && slotsUsed > 0) {
      const last = [...nowPositions].sort((a, b) => b.entrySentAt - a.entrySentAt)[0];
      const since = (await readRows("xsa_inputs", new Date(last.entrySentAt + 1).toISOString(), dayId))
        .map((r) => parse<{ grade: { grade: Grade; dir: 1 | -1 } | null }>(r.note)?.grade ?? null);
      if (!freshGradeB(g.dir, last.dir, since)) return;
    }

    // Equity floor and settled cash.
    const markValue = [...latest.values()].filter((p) => !p.closed)
      .reduce((s, p) => s + p.contracts.filter((c) => c.buy && !c.sell).length * (bidOf(p.symbol) ?? 0) * 100, 0);
    const equity = r2(led.cash + markValue);
    if (equity <= SA1.equityFloor) { await block("EQUITY_FLOOR", { equity }); return; }
    const qty = g.grade === "A" && !addTo ? 2 : 1;
    const perContract = Math.min(led.settledAtOpen * SA1.slotFrac, led.available / qty, addTo ? SA1.addMaxLoss : Number.POSITIVE_INFINITY);

    // Contract: today's expiry first, then the next listed one; strikes within 5% of SPY.
    const spot = lastClose ?? inputs.last;
    const type = g.dir === 1 ? "call" : "put";
    const raw = await fetchOptionSnapshots({ underlying: SA1.underlying, filters: { expiration_date_gte: day, expiration_date_lte: addDays(day, SA1.expiryLookaheadDays), type, strike_price_gte: (spot * 0.95).toFixed(2), strike_price_lte: (spot * 1.05).toFixed(2) } });
    const quotes = toQuotes(freshSnapshots(raw, now), day);
    const expiries = [...new Set(quotes.map((q) => q.expiry))].sort().slice(0, 2);
    if (!expiries.length) { await block("no fresh option quotes"); return; }
    const contracts = await listOptionContracts(creds, { underlying: SA1.underlying, type, expirationBefore: expiries[expiries.length - 1], price: spot, pct: 0.05 });
    const oi = new Map(contracts.map((c) => [String(c.symbol).toUpperCase(), Number(c.open_interest)] as const).filter(([, v]) => Number.isFinite(v)));
    const skip = new Set<string>();
    if (!ownAccount || V.prefix !== "xsa") {
      // Shared paper account (section 10): skip any contract held or ordered that this test did not open. SA2 always
      // skips them, since SA1's positions sit in the same account (implementation; it can only block an entry).
      const ours = new Set([...latest.values()].map((p) => p.symbol));
      const theirs = [...(await getPositions(creds)).map((x) => String(x.symbol)), ...((await getOrders(creds, "open")) as AlpacaOrder[]).map((x) => String(x.symbol))];
      for (const s of theirs) if (!ours.has(s.toUpperCase())) skip.add(s.toUpperCase());
    }
    let pick: Candidate | null;
    let candidates: Candidate[];
    if (addTo) {
      const base = addTo;
      const q = quotes.find((x) => x.symbol === base.symbol);
      const cost = q ? r2(allIn(q.ask) + feeSide()) : Number.POSITIVE_INFINITY;
      const c: Candidate | null = q ? { symbol: q.symbol, strike: q.strike, expiry: q.expiry, bid: q.bid, ask: q.ask, spread: r4((q.ask - q.bid) / q.ask), volume: q.volume, openInterest: oi.get(q.symbol) ?? null, cost, ok: cost <= perContract } : null;
      if (c && !c.ok) c.reason = `add all-in $${cost} over $${r2(perContract)} (slot, settled cash, or the add's $${SA1.addMaxLoss} maximum loss)`;
      pick = c?.ok ? c : null;
      candidates = c ? [c] : [];
    } else ({ pick, candidates } = chooseContract(quotes, oi, g.dir, spot, perContract, expiries, skip));
    const compact = candidates.map((c) => [c.symbol, c.bid, c.ask, c.volume, c.openInterest, c.cost, c.reason ?? "ok"]);
    await log(dayId, "xsa_candidate", { grade: g, add: addTo?.id ?? null, perContract: r2(perContract), sharedAccount: !ownAccount || V.prefix !== "xsa", candidates: compact });
    if (!pick) {
      const cheapest = cheapestEligible(quotes, oi, skip);
      const reason = cheapest == null ? "no contract passes the checks" : cheapest > led.available ? "NO SETTLED CASH" : "no contract passes the checks at this budget";
      await block(reason, { perContract: r2(perContract), cheapestEligible: cheapest });
      return;
    }
    const id = `${dayId}-p${nowPositions.length + 1}`;
    const pos: Position = {
      id, day, grade: addTo ? "B" : g.grade, dir: g.dir, symbol: pick.symbol, expiry: pick.expiry, strike: pick.strike,
      entryOrderId: null, entryCid: `${id}-e`, entryLimit: pick.ask, entrySentAt: now, entryDone: false, firstFillAt: addTo ? addTo.firstFillAt : null,
      inputs, isAdd: addTo != null, addTo: addTo?.id ?? null, closed: false,
      contracts: Array.from({ length: qty }, (_, i) => ({ n: i + 1, symbol: pick.symbol, target: g.grade === "A" && !addTo && i === 1 ? SA1.targetNetA2 : SA1.targetNet, stopNet: SA1.stopNet, buy: null, sell: null, targetOrderId: null, exitOrderId: null, exitSentAt: null, exitSends: 0, exitReason: null, triggerBid: null })),
    };
    await save(pos);
    await log(id, "xsa_ledger", { at: "entry", ledger: led, equity, perContract: r2(perContract) });
    await log(id, "xsa_entry", { grade: g.grade, add: pos.isAdd, qty, symbol: pick.symbol, limit: pick.ask, cost: pick.cost, sharedAccount: !ownAccount });
    try {
      const o = await sendOnce(creds, pos.entryCid, { symbol: pick.symbol, side: "buy", qty, limitPrice: pick.ask });
      pos.entryOrderId = o.id; out.placed++;
    } catch (err) {
      // The broker may have taken it (a timeout, or an overlapping pass's duplicate id): track whatever it holds.
      const held = await getOrderByClientId(creds, pos.entryCid).catch(() => null);
      if (held) pos.entryOrderId = held.id;
      await log(id, "xsa_error", { reason: `entry send: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300), tracked: held?.id ?? null });
    }
    await save(pos);
  }

  /**
   * Adopts orders the broker holds under this contract's client ids that the saved state does not know: the newest
   * target (`-t{n}`, `-t{n}-{k}`) and the newest exit (`-x{n}-{k}`). True when anything was adopted.
   */
  async function adopt(p: Position, c: Contract): Promise<boolean> {
    let changed = false;
    // Exits: walk the client ids from the saved count up; the last that exists is the working one.
    let found: AlpacaOrder | null = null;
    const start = c.exitSends;
    for (let k = start; k < start + 5; k++) {
      const o = await getOrderByClientId(creds, `${p.id}-x${c.n}-${k}`);
      if (!o) break;
      found = o;
      if (k > c.exitSends) { c.exitSends = k; changed = true; }
    }
    if (found && c.exitOrderId !== found.id) {
      c.exitOrderId = found.id;
      c.exitSentAt = Date.parse(found.submitted_at ?? found.created_at ?? new Date(now).toISOString());
      c.exitReason = c.exitReason ?? "recovered exit";
      changed = true;
    }
    // Targets: the same walk.
    let t: AlpacaOrder | null = null;
    for (let k = c.targetSends ?? 0; k <= SA1.maxTargetSends; k++) {
      const o = await getOrderByClientId(creds, k ? `${p.id}-t${c.n}-${k}` : `${p.id}-t${c.n}`);
      if (!o) break;
      t = o;
      if (k > (c.targetSends ?? 0)) { c.targetSends = k; changed = true; }
    }
    if (t && c.targetOrderId !== t.id) { c.targetOrderId = t.id; changed = true; }
    return changed;
  }

  /** Fill minus the trigger price: the model mark for a modeled trade (SA2 section 6A), else the quoted bid. */
  function slip(p: Position, c: Contract): number | null {
    const trig = model && p.stopMode === "model" ? c.triggerMark ?? null : c.triggerBid;
    return trig == null || !c.sell ? null : r2(c.sell.price - trig);
  }

  async function closedLog(p: Position, c: Contract) {
    if (!c.buy || !c.sell || closedKeys.has(`${p.id}#${c.n}`)) return;
    closedKeys.add(`${p.id}#${c.n}`);
    await log(p.id, "xsa_closed", {
      contract: c.n, grade: p.grade, dir: p.dir, symbol: p.symbol, reason: c.exitReason, buyDay: c.buy.day, entry: c.buy.price, sellDay: c.sell.day, exit: c.sell.price,
      net: netAt(c.buy.price, c.sell.price), slippage: slip(p, c), ...(model ? { triggerMark: c.triggerMark ?? null, triggerBid: c.triggerBid, stopMode: p.stopMode ?? null } : {}), settles: settlementDate(c.sell.day), label: "PAPER-FILL / MODELED",
    });
  }
}

/** The client id of a contract's current target: `-t{n}`, then `-t{n}-{k}` after each re-place. */
const targetCid = (p: Position, c: Contract) => ((c.targetSends ?? 0) ? `${p.id}-t${c.n}-${c.targetSends}` : `${p.id}-t${c.n}`);

/** Sends a day limit once per client order id (a re-run finds the first). */
async function sendOnce(creds: AlpacaCreds, cid: string, o: { symbol: string; side: "buy" | "sell"; qty: number; limitPrice: number }): Promise<AlpacaOrder> {
  const existing = await getOrderByClientId(creds, cid);
  if (existing) return existing;
  return (await placeOrder(creds, { symbol: o.symbol, side: o.side, qty: o.qty, type: "limit", limitPrice: r2(o.limitPrice), clientOrderId: cid })) as AlpacaOrder;
}

/** An order, or null when the broker no longer has it (404); any other error throws so the next pass retries. */
async function orderOrGone(creds: AlpacaCreds, id: string): Promise<AlpacaOrder | null> {
  try { return await getOrder(creds, id); } catch (err) {
    if (err instanceof Error && /\(404\)/.test(err.message)) return null;
    throw err;
  }
}

/** Polls an order until it is terminal (about 3 s), or null. */
async function waitTerminal(creds: AlpacaCreds, id: string): Promise<AlpacaOrder | null> {
  for (let i = 0; i < 6; i++) {
    const o = await getOrder(creds, id).catch(() => null);
    if (o && TERMINAL.includes(o.status)) return o;
    await sleep(500);
  }
  return null;
}
