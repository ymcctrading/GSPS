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
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelOrder,
  getOrder,
  getOrderByClientId,
  getPositions,
  listOptionContracts,
  placeOrder,
  type AlpacaCreds,
  type AlpacaOrder,
} from "@/lib/brokers/alpaca";
import { fetchBars, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { nyDate, nyMinutes } from "@/lib/brokers/live-momentum";
import { settlementDate } from "@/lib/brokers/settled-cash";
import { toQuotes, type Quote } from "@/lib/brokers/option-paper-test";
import { availableBars, resolveFeedPolicy, sessionCloseAt } from "@/lib/data/timeliness";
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
} as const;

export const XSA_ACTIONS = ["xsa_inputs", "xsa_block", "xsa_state", "xsa_order", "xsa_closed", "xsa_error"] as const;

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
  exitReason: string | null; triggerBid: number | null;
}
export interface Position {
  id: string; day: string; grade: Grade; dir: 1 | -1; symbol: string; expiry: string; strike: number;
  entryOrderId: string | null; entryCid: string; entryLimit: number; entrySentAt: number; entryDone: boolean;
  firstFillAt: number | null; inputs: Inputs; contracts: Contract[]; isAdd: boolean; addTo: string | null; closed: boolean;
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
      .sort((a, b) => (dir === 1 ? a.strike - b.strike : b.strike - a.strike));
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

/** Which exit fires for one open contract, first in the pre-registered order; null when none. */
export function exitTrigger(args: { entry: number; bid: number | null; stopNet: number; spyInvalid: boolean; nowMin: number; hardMin: number; stallDue: boolean }): string | null {
  const net = args.bid == null ? null : netAt(args.entry, args.bid);
  if (net != null && net <= SA1.backstopNet) return "backstop";
  if (args.spyInvalid) return "stop-invalidation";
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

const TERMINAL = ["filled", "canceled", "expired", "rejected", "done_for_day", "replaced"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The SA1 paper account's keys, if the owner set them (section 10); otherwise the shared paper keys. */
export function saCreds(shared: AlpacaCreds | null): { creds: AlpacaCreds | null; own: boolean } {
  const key = process.env.ALPACA_SA1_PAPER_API_KEY, secret = process.env.ALPACA_SA1_PAPER_API_SECRET;
  if (key && secret) return { creds: { key, secret, mode: "paper" }, own: true };
  return { creds: shared, own: false };
}

export async function runSmallAccountPaper(supabase: SupabaseClient, creds: AlpacaCreds, ownAccount: boolean, now: number, deadline = Number.POSITIVE_INFINITY): Promise<SAResult> {
  const out: SAResult = { placed: 0, notes: [], errors: [] };
  if (creds.mode !== "paper") return { ...out, notes: ["not paper: refused"] };
  if (!SA1.preregSha256) return { ...out, notes: ["SA1 pre-registration not frozen: nothing runs"] };
  if (tradingDisabled()) return { ...out, notes: ["kill switch on: nothing runs"] };
  const day = nyDate(now);
  const nowMin = nyMinutes(now);
  const hardMin = hardExitMin(day);
  if (nowMin < SA1.openMin || nowMin >= nyMinutes(sessionCloseAt(day).getTime())) return { ...out, notes: ["outside the session: skipped"] };

  const pm = () => supabase.from("paper_mirror_events");
  const log = async (positionId: string, action: (typeof XSA_ACTIONS)[number], body: unknown, extra: Record<string, unknown> = {}) => {
    const { error } = await pm().insert({
      mode: "paper", position_id: positionId, symbol: SA1.underlying, side: "long", action, qty: 1, sim_price: null, stop_price: null,
      broker_order_id: null, status: "logged", note: `${SA1.tag} ${JSON.stringify(body)}`, ...extra,
    });
    if (error) throw new Error(`paper_mirror_events: ${error.message}`);
  };

  // State: the newest xsa_state row of each position (all days: the ledger needs every fill).
  // Inputs rows are read for today only (one a minute); state rows for every day (a few a trade).
  const rows: Row[] = [];
  const dayStartIso = new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString();
  for (const [action, since] of [["xsa_state", null], ["xsa_inputs", dayStartIso]] as const) {
    for (let from = 0; ; from += 1000) {
      let q = pm().select("id, created_at, position_id, action, note").eq("mode", "paper").eq("action", action);
      if (since) q = q.gte("created_at", since);
      const { data, error } = await q.order("id", { ascending: true }).range(from, from + 999);
      if (error) { out.errors.push(`read: ${error.message}`); return out; }
      rows.push(...((data ?? []) as Row[]));
      if (!data || data.length < 1000) break;
    }
  }
  rows.sort((a, b) => a.id - b.id);
  const latest = new Map<string, Position>();
  for (const r of rows) if (r.action === "xsa_state") { const p = parse<Position>(r.note); if (p) latest.set(r.position_id, p); }
  const positions = [...latest.values()];
  const todays = positions.filter((p) => p.day === day);
  const save = async (p: Position) => { latest.set(p.id, p); await log(p.id, "xsa_state", p); };

  // Bars: SPY's usable 1-minute bars today and closed daily bars.
  const delayMs = resolveFeedPolicy({ assetClass: "us_equity", isLive: true, source: "alpaca" }).contractualDelayMs;
  const openAt = Date.parse(`${day}T00:00:00Z`) - DAY_MS;
  const [raw1, rawDay] = await Promise.all([
    fetchBars(SA1.underlying, "1Min", new Date(openAt), new Date(now), "us_equity"),
    fetchBars(SA1.underlying, "1Day", new Date(now - 45 * DAY_MS), new Date(now), "us_equity"),
  ]);
  const session = raw1.filter((b) => nyDate(Date.parse(b.t)) === day && nyMinutes(Date.parse(b.t)) >= SA1.openMin);
  const bars1 = availableBars(session, { timeframe: "1Min", assetClass: "us_equity", delayMs, evaluatedAt: new Date(now) });
  const daily = rawDay.filter((b) => nyDate(Date.parse(b.t)) < day);
  const lastClose = bars1.length ? bars1[bars1.length - 1].c : null;

  // Marks for every open contract (and the chain later, when entering).
  const openPos = todays.filter((p) => !p.closed);
  const heldSymbols = [...new Set(openPos.map((p) => p.symbol))];
  const marks = heldSymbols.length ? toQuotes(await fetchOptionSnapshots({ symbols: heldSymbols }), day) : [];
  const bidOf = (s: string) => { const q = marks.find((m) => m.symbol === s); return q ? q.bid : null; };

  // ---- manage open positions
  for (const p of openPos) {
    if (Date.now() > deadline) { out.notes.push("deadline: stopped managing"); break; }
    let changed = false;
    // Entry order.
    if (!p.entryDone) {
      const o = p.entryOrderId ? await getOrder(creds, p.entryOrderId) : await getOrderByClientId(creds, p.entryCid);
      if (o) {
        p.entryOrderId = o.id;
        const filled = Number(o.filled_qty ?? 0);
        const aged = now - p.entrySentAt >= SA1.entryCancelMin * 60_000 || nowMin >= hardMin;
        if (o.status === "filled" || (TERMINAL.includes(o.status) && filled > 0) || (aged && !TERMINAL.includes(o.status))) {
          if (o.status !== "filled" && !TERMINAL.includes(o.status)) {
            await cancelOrder(creds, o.id).catch(() => null);
            const after = await waitTerminal(creds, o.id);
            if (!after) { out.notes.push(`${p.id}: entry cancel not confirmed yet`); continue; }
            Object.assign(o, after);
          }
          const q = Number(o.filled_qty ?? 0);
          const price = Number(o.filled_avg_price ?? 0);
          p.entryDone = true;
          if (q > 0 && price > 0) {
            p.firstFillAt = p.firstFillAt ?? Date.parse(o.filled_at ?? new Date(now).toISOString());
            p.contracts = p.contracts.slice(0, q).map((c) => ({ ...c, buy: { day, price, qty: 1 } }));
            // Resting targets at the broker, one per contract.
            for (const c of p.contracts) {
              const tp = targetPrice(price, c.target);
              const t = await sendOnce(creds, `${p.id}-t${c.n}`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: tp });
              c.targetOrderId = t.id;
              out.placed++;
            }
            await log(p.id, "xsa_order", { kind: "filled", qty: q, price, slippage: r2(price - p.entryLimit), targets: p.contracts.map((c) => targetPrice(price, c.target)) });
          } else {
            p.closed = true;
            await log(p.id, "xsa_block", { reason: `entry not filled (${o.status})` });
          }
          changed = true;
        }
      }
      if (changed) await save(p);
      continue;
    }
    // Open contracts.
    const bid = bidOf(p.symbol);
    const stallDue = p.firstFillAt != null && now - p.firstFillAt >= SA1.stallMin * 60_000;
    const spyInvalid = lastClose != null && invalidated(p.dir, p.inputs, lastClose);
    for (const c of p.contracts) {
      if (!c.buy || c.sell) continue;
      // A target that filled closes the contract.
      if (c.targetOrderId && !c.exitOrderId) {
        const t = await getOrder(creds, c.targetOrderId);
        if (t.status === "filled") {
          c.sell = { day, price: Number(t.filled_avg_price), qty: 1 };
          c.exitReason = "target";
          changed = true;
          await closedLog(p, c);
          // Grade A: contract 1's target moves contract 2's stop to break-even net of fees.
          if (p.grade === "A" && c.n === 1) {
            const c2 = p.contracts.find((x) => x.n === 2 && !x.sell);
            if (c2) { c2.stopNet = 0; await log(p.id, "xsa_order", { kind: "stop-moved", contract: 2, stopNet: 0, note: "runner-held stop; no broker order to replace" }); }
          }
          continue;
        }
      }
      // A close already working: filled, or re-sent at the new bid.
      if (c.exitOrderId) {
        const e = await getOrder(creds, c.exitOrderId);
        if (e.status === "filled") {
          c.sell = { day, price: Number(e.filled_avg_price), qty: 1 };
          changed = true;
          await closedLog(p, c);
        } else if (c.exitSentAt != null && now - c.exitSentAt >= SA1.exitResendMin * 60_000) {
          if (!TERMINAL.includes(e.status)) await cancelOrder(creds, e.id).catch(() => null);
          const after = await waitTerminal(creds, e.id);
          if (after?.status === "filled") { c.sell = { day, price: Number(after.filled_avg_price), qty: 1 }; await closedLog(p, c); }
          else if (after) {
            c.exitSends++;
            const px = Math.max(0.01, bid ?? 0.01);
            const n = await sendOnce(creds, `${p.id}-x${c.n}-${c.exitSends}`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: px });
            c.exitOrderId = n.id; c.exitSentAt = now; out.placed++;
          }
          changed = true;
        }
        continue;
      }
      const reason = exitTrigger({ entry: c.buy.price, bid, stopNet: c.stopNet, spyInvalid, nowMin, hardMin, stallDue });
      if (!reason) continue;
      // Cancel the resting target, wait for the confirmation, then close; a target that filled in between is reconciled.
      if (c.targetOrderId) {
        await cancelOrder(creds, c.targetOrderId).catch(() => null);
        const after = await waitTerminal(creds, c.targetOrderId);
        if (!after) { out.notes.push(`${p.id}#${c.n}: target cancel not confirmed; retry next pass`); continue; }
        if (after.status === "filled") {
          c.sell = { day, price: Number(after.filled_avg_price), qty: 1 }; c.exitReason = "target"; changed = true;
          await closedLog(p, c);
          continue;
        }
      }
      c.exitReason = reason; c.triggerBid = bid;
      const px = Math.max(0.01, bid ?? 0.01);
      const e = await sendOnce(creds, `${p.id}-x${c.n}-0`, { symbol: p.symbol, side: "sell", qty: 1, limitPrice: px });
      c.exitOrderId = e.id; c.exitSentAt = now; out.placed++; changed = true;
      await log(p.id, "xsa_order", { kind: "exit-sent", contract: c.n, reason, bid, spyLast: lastClose, limit: px });
    }
    if (p.contracts.every((c) => !c.buy || c.sell)) { p.closed = true; changed = true; }
    if (changed) await save(p);
  }

  // ---- inputs, every pass from the opening range's end to the hard exit
  if (nowMin < SA1.entryFromMin || nowMin >= hardMin) return out;
  const inputs = computeInputs(daily, bars1);
  const g = "reason" in inputs ? null : gradeOf(inputs);
  await log(`sa1-${day}`, "xsa_inputs", { at: new Date(now).toISOString(), inputs, grade: g });
  if ("reason" in inputs) { out.notes.push(inputs.reason); return out; }
  if (!g) return out;

  const nowPositions = [...latest.values()].filter((p) => p.day === day);
  const slotsUsed = nowPositions.reduce((s, p) => s + p.contracts.filter((c) => c.buy || !p.entryDone).length, 0);
  const pending = nowPositions.filter((p) => !p.entryDone).reduce((s, p) => s + (allIn(p.entryLimit) + feeSide()) * p.contracts.length, 0);
  const led = ledger([...latest.values()], day, pending);
  const block = (reason: string, extra: Record<string, unknown> = {}) => log(`sa1-${day}`, "xsa_block", { reason, grade: g, ledger: led, ...extra });

  const inWindow = nowMin <= SA1.entryUntilMin;
  const openToday = nowPositions.filter((p) => !p.closed);
  let isAdd = false, addTo: Position | null = null;
  if (!inWindow) {
    // Adds after 11:30: one open Grade B winner, same direction, a free slot.
    if (openToday.length !== 1 || slotsUsed !== 1) return out;
    const base = openToday[0];
    const c = base.contracts[0];
    const bid = bidOf(base.symbol);
    if (base.grade !== "B" || !c?.buy || c.sell || base.dir !== g.dir || bid == null || !(bid > c.buy.price)) return out;
    isAdd = true; addTo = base;
  }
  if (slotsUsed >= SA1.maxTradesPerDay) return out;
  if (g.grade === "A" && slotsUsed > 0 && !isAdd) { await block("Grade A needs both of the day's slots; one is used"); return out; }
  if (g.grade === "B" && !isAdd && slotsUsed > 0) {
    const last = [...nowPositions].sort((a, b) => b.entrySentAt - a.entrySentAt)[0];
    const since = rows.filter((r) => r.action === "xsa_inputs" && r.position_id === `sa1-${day}` && Date.parse(r.created_at) > last.entrySentAt)
      .map((r) => parse<{ grade: { grade: Grade; dir: 1 | -1 } | null }>(r.note)?.grade ?? null);
    if (!freshGradeB(g.dir, last.dir, since)) return out;
  }

  // Equity floor and settled cash.
  const markValue = openToday.reduce((s, p) => s + p.contracts.filter((c) => c.buy && !c.sell).length * (bidOf(p.symbol) ?? 0) * 100, 0);
  const equity = r2(led.cash + markValue);
  if (equity <= SA1.equityFloor) { await block("EQUITY_FLOOR", { equity }); return out; }
  const qty = g.grade === "A" && !isAdd ? 2 : 1;
  const perContract = Math.min(led.settledAtOpen * SA1.slotFrac, led.available / qty);

  // Contract: today's expiry first, then the next listed one.
  const spot = lastClose ?? inputs.last;
  const quotes = toQuotes(await fetchOptionSnapshots({ underlying: SA1.underlying, filters: { expiration_date_gte: day, expiration_date_lte: addDays(day, SA1.expiryLookaheadDays), type: g.dir === 1 ? "call" : "put" } }), day);
  const expiries = [...new Set(quotes.map((q) => q.expiry))].sort().slice(0, 2);
  if (expiries[0] !== day) out.notes.push(`no same-day expiry listed (${expiries[0] ?? "none"})`);
  const contracts = await listOptionContracts(creds, { underlying: SA1.underlying, type: g.dir === 1 ? "call" : "put", expirationBefore: expiries[expiries.length - 1] ?? day, price: spot, pct: 0.05 }).catch(() => []);
  const oi = new Map(contracts.map((c) => [String(c.symbol).toUpperCase(), Number(c.open_interest)] as const).filter(([, v]) => Number.isFinite(v)));
  const skip = new Set<string>();
  if (!ownAccount) {
    const ours = new Set(todays.map((p) => p.symbol));
    for (const pos of await getPositions(creds)) if (!ours.has(String(pos.symbol).toUpperCase())) skip.add(String(pos.symbol).toUpperCase());
  }
  let pick: Candidate | null;
  let candidates: Candidate[];
  if (isAdd && addTo) {
    const q = quotes.find((x) => x.symbol === addTo.symbol);
    const cost = q ? r2(allIn(q.ask) + feeSide()) : Infinity;
    pick = q && cost <= perContract ? { symbol: q.symbol, strike: q.strike, expiry: q.expiry, bid: q.bid, ask: q.ask, spread: r4((q.ask - q.bid) / q.ask), volume: q.volume, openInterest: oi.get(q.symbol) ?? null, cost, ok: true } : null;
    candidates = pick ? [pick] : [];
  } else ({ pick, candidates } = chooseContract(quotes, oi, g.dir, spot, perContract, expiries, skip));
  if (!pick) {
    const cheapest = Math.min(...quotes.filter((q) => q.ask > 0).map((q) => allIn(q.ask) + feeSide()));
    await block(Number.isFinite(cheapest) && cheapest > led.available ? "NO SETTLED CASH" : "no contract passes the checks at this budget", { perContract: r2(perContract), candidates: candidates.slice(0, 12) });
    return out;
  }
  const n = nowPositions.length + 1;
  const id = `sa1-${day}-p${n}`;
  const pos: Position = {
    id, day, grade: isAdd ? "B" : g.grade, dir: g.dir, symbol: pick.symbol, expiry: pick.expiry, strike: pick.strike,
    entryOrderId: null, entryCid: `${id}-e`, entryLimit: pick.ask, entrySentAt: now, entryDone: false, firstFillAt: isAdd && addTo ? addTo.firstFillAt : null,
    inputs, isAdd, addTo: addTo?.id ?? null, closed: false,
    contracts: Array.from({ length: qty }, (_, i) => ({ n: i + 1, symbol: pick.symbol, target: g.grade === "A" && !isAdd && i === 1 ? SA1.targetNetA2 : SA1.targetNet, stopNet: SA1.stopNet, buy: null, sell: null, targetOrderId: null, exitOrderId: null, exitSentAt: null, exitSends: 0, exitReason: null, triggerBid: null })),
  };
  await save(pos);
  await log(id, "xsa_order", { kind: "entry-sent", grade: g.grade, isAdd, qty, pick, ledger: led, equity, perContract: r2(perContract) });
  try {
    const o = await sendOnce(creds, pos.entryCid, { symbol: pick.symbol, side: "buy", qty, limitPrice: pick.ask });
    pos.entryOrderId = o.id; out.placed++;
    await save(pos);
  } catch (err) {
    pos.closed = true; pos.entryDone = true;
    await save(pos);
    await log(id, "xsa_error", { reason: `broker refused: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) });
  }
  return out;

  async function closedLog(p: Position, c: Contract) {
    if (!c.buy || !c.sell) return;
    await log(p.id, "xsa_closed", {
      contract: c.n, grade: p.grade, dir: p.dir, symbol: p.symbol, reason: c.exitReason, entry: c.buy.price, exit: c.sell.price,
      net: netAt(c.buy.price, c.sell.price), slippage: c.triggerBid == null ? null : r2(c.sell.price - c.triggerBid), settles: settlementDate(c.sell.day), label: "PAPER-FILL / MODELED",
    });
  }
}

/** Sends a day limit once per client order id (a re-run finds the first). */
async function sendOnce(creds: AlpacaCreds, cid: string, o: { symbol: string; side: "buy" | "sell"; qty: number; limitPrice: number }): Promise<AlpacaOrder> {
  const existing = await getOrderByClientId(creds, cid);
  if (existing) return existing;
  return (await placeOrder(creds, { symbol: o.symbol, side: o.side, qty: o.qty, type: "limit", limitPrice: r2(o.limitPrice), clientOrderId: cid })) as AlpacaOrder;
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
