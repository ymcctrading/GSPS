/**
 * EXP-OPT-IC v1: a one-week, paper-only test of a short iron condor against
 * single long options and debit spreads (owner, 2026-12-11: "for testing
 * purposes only (to determine if worthwhile)").
 *
 * The rules are frozen in the owner's private pre-registration
 * (options-ic-test/EXP-OPT-IC-prereg.md in project files, sha256 in
 * PREREG_SHA256 below). This module carries them one for one; a change is a
 * new version, never an edit of v1.
 *
 * Hard limits: paper keys only (refuses any other account), the batch dates
 * only, nothing user-facing. It never goes through `lib/trade/place-order.ts`,
 * under the owner's written exception for paper-only option orders (2026-12-11
 * 11:26 AM ET, project thread message cmsg_014WTDmHdqsoevabx7gCtnsm4iXiX5tLhS38YTV5uQ599T:
 * "yes"). Live orders still go through place-order.ts. It touches only
 * contracts it opened itself.
 *
 * State lives in `paper_mirror_events` (mode `paper`, actions `xic_*`): each
 * trade is one `position_id`; its rows carry a JSON record in `note`.
 * Prices: a "mid" is the indicative feed's (bid + ask) / 2. Targets and stops
 * are checked once a runner pass (about every 30 minutes).
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelOrder,
  getOrder,
  getOrderByClientId,
  placeOrder,
  placeSpreadOrder,
  type AlpacaCreds,
  type AlpacaOrder,
  type SpreadLeg,
} from "@/lib/brokers/alpaca";
import { fetchLatestPrice, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { nyDate, nyMinutes } from "@/lib/brokers/live-momentum";

export const PREREG_SHA256 = "71e91f4144cad32aa57638dd3d699f7061d23c07aa473dd6f245ad0879c5fb56";

export const XIC = {
  version: "v1",
  tag: "EXP-OPT-IC v1",
  expiry: "2026-12-18",
  entryDays: ["2026-12-14", "2026-12-15", "2026-12-16"] as readonly string[],
  batchDays: ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"] as readonly string[],
  entryFromMin: 10 * 60,
  entryUntilMin: 12 * 60,
  timeExitDay: "2026-12-18",
  timeExitMin: 15 * 60,
  /** $500 model account, at most 5% a trade. */
  maxLossDollars: 25,
  underlyings: { SPY: 1, IWM: 1, GLD: 1, SLV: 0.5 } as Readonly<Record<string, number>>,
  /** Comparators: premium or debit at most this (so max loss <= $25). */
  maxDebit: 0.25,
  retryStep: 0.02,
  icTargetFrac: 0.5,
  stopFracOfMaxLoss: 0.5,
  longTargetMultiple: 2,
} as const;

/**
 * Time handling (owner, 2026-12-11): instants are UTC (epoch ms); every rule written in New York
 * time is read through the America/New_York zone (`nyDate`, `nyMinutes`, Intl), never a fixed
 * offset, so EST (UTC-5) and EDT (UTC-4) give the same wall-clock result.
 */
export function etClock(nowMs: number): { day: string; minutes: number } {
  return { day: nyDate(nowMs), minutes: nyMinutes(nowMs) };
}

/** Regular session, 9:30 AM to 4:00 PM New York time (the cron runs on UTC hours, which shift with DST). */
export const SESSION_OPEN_MIN = 9 * 60 + 30;
export const SESSION_CLOSE_MIN = 16 * 60;
export function inRegularSession(nowMs: number): boolean {
  const m = nyMinutes(nowMs);
  return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN;
}

export type Structure = "IC" | "LC" | "LP" | "CDS" | "PDS";

export interface Quote { symbol: string; strike: number; bid: number; ask: number; delta: number | null }
const mid = (q: Quote) => (q.bid + q.ask) / 2;
const r2 = (x: number) => Math.round(x * 100) / 100;
const floorCent = (x: number) => Math.floor(x * 100 + 1e-9) / 100;
const ceilCent = (x: number) => Math.ceil(x * 100 - 1e-9) / 100;

export interface CondorPick {
  shortPut: Quote; longPut: Quote; shortCall: Quote; longCall: Quote;
  width: number; midCredit: number; naturalCredit: number; distancePct: number;
}

/**
 * Pre-registration §4: the qualifying pair whose nearer short strike is
 * farthest from spot (ties: larger mid credit, then the lower short put). Qualifies when every leg has
 * a bid above 0 and an ask, the natural credit is above 0, and the mid credit
 * is at least width - $0.25 (max loss <= $25).
 */
export function chooseCondor(spot: number, puts: Quote[], calls: Quote[], width: number): CondorPick | null {
  if (!(spot > 0) || !(width > 0)) return null;
  const byStrike = (qs: Quote[]) => new Map(qs.filter((q) => q.bid > 0 && q.ask > 0 && q.ask >= q.bid).map((q) => [r2(q.strike), q]));
  const P = byStrike(puts);
  const C = byStrike(calls);
  const minCredit = width - XIC.maxLossDollars / 100;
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
      if (!(naturalCredit > 0) || midCredit + 1e-9 < minCredit || !(midCredit < width)) continue;
      const distancePct = (Math.min(spot - sp.strike, sc.strike - spot) / spot) * 100;
      const tie = best != null && Math.abs(distancePct - best.distancePct) <= 1e-9;
      const better = !best || distancePct > best.distancePct + 1e-9
        || (tie && midCredit > best.midCredit + 1e-9)
        || (tie && Math.abs(midCredit - best.midCredit) <= 1e-9 && sp.strike < best.shortPut.strike);
      if (better) {
        best = { shortPut: sp, longPut: lp, shortCall: sc, longCall: lc, width, midCredit, naturalCredit, distancePct };
      }
    }
  }
  return best;
}

/** §5: the out-of-the-money strike nearest spot whose mid is at most $0.25. */
export function chooseLongOption(spot: number, quotes: Quote[], type: "call" | "put"): Quote | null {
  const otm = quotes
    .filter((q) => q.ask > 0 && q.bid >= 0 && (type === "call" ? q.strike > spot : q.strike < spot) && mid(q) <= XIC.maxDebit + 1e-9 && mid(q) > 0)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  return otm[0] ?? null;
}

/** §5: one step wide; long strike nearest spot (OTM or ATM) whose mid debit is at most $0.25; short one step further out. */
export function chooseDebitSpread(spot: number, quotes: Quote[], type: "call" | "put", width: number): { long: Quote; short: Quote; midDebit: number } | null {
  const by = new Map(quotes.filter((q) => q.ask > 0 && q.bid >= 0).map((q) => [r2(q.strike), q]));
  const cands = [...by.values()]
    .filter((q) => (type === "call" ? q.strike >= spot : q.strike <= spot))
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  for (const long of cands) {
    const short = by.get(r2(type === "call" ? long.strike + width : long.strike - width));
    if (!short) continue;
    const midDebit = mid(long) - mid(short);
    if (midDebit > 0 && midDebit <= XIC.maxDebit + 1e-9) return { long, short, midDebit };
  }
  return null;
}

export interface Leg { symbol: string; side: "buy" | "sell"; strike: number }

/** Value of a held structure per share: for IC the debit to close, else the credit a sale brings. */
export function markValue(structure: Structure, legs: Leg[], q: Map<string, Quote>, kind: "mid" | "natural" | "openNatural"): number | null {
  let v = 0;
  for (const l of legs) {
    const x = q.get(l.symbol);
    if (!x) return null;
    // "natural" closes: an opened sell is bought back at the ask, an opened buy sold at the bid.
    // "openNatural" opens: sells at the bid, buys at the ask (the IC's natural credit, the others' natural debit).
    const px = kind === "mid" ? mid(x) : kind === "natural" ? (l.side === "sell" ? x.ask : x.bid) : l.side === "sell" ? x.bid : x.ask;
    v += structure === "IC" ? (l.side === "sell" ? px : -px) : l.side === "buy" ? px : -px;
  }
  return v;
}

/** True when every leg is quoted with no bid (nothing can be sold). A missing quote is not "unbid". */
export function allLegsUnbid(legs: Leg[], q: Map<string, Quote>): boolean {
  return legs.length > 0 && legs.every((l) => {
    const x = q.get(l.symbol);
    return x != null && !(x.bid > 0);
  });
}

/** §4/§5 exits, first met. `entry` is the credit (IC) or cost (others) per share; `value` is markValue at mid. */
export function exitReason(structure: Structure, entry: number, maxLoss: number, value: number, day: string, minutes: number): "target" | "stop" | "time" | null {
  if (day === XIC.timeExitDay && minutes >= XIC.timeExitMin) return "time";
  if (structure === "IC") {
    if (value <= entry * XIC.icTargetFrac + 1e-9) return "target";
    if ((value - entry) * 100 >= XIC.stopFracOfMaxLoss * maxLoss - 1e-9) return "stop";
    return null;
  }
  if (value >= entry * XIC.longTargetMultiple - 1e-9) return "target";
  if (value <= entry * (1 - XIC.stopFracOfMaxLoss) + 1e-9) return "stop";
  return null;
}

export interface TradeRecord {
  structure: Structure;
  underlying: string;
  expiry: string;
  legs: Leg[];
  attempt?: number;
  spot?: number;
  distancePct?: number;
  deltas?: (number | null)[];
  entryMid?: number;
  limit?: number;
  natural?: number;
  width?: number;
  entryFill?: number;
  /** The client order id of the newest order (written before it is sent, so an order the log missed is found again). */
  clientOrderId?: string;
  /** The broker's filled_avg_price as sent (its sign shows credit or debit). */
  rawFill?: string;
  maxLoss?: number;
  slippage?: number;
  exitReason?: string;
  exitMid?: number;
  exitFill?: number;
  exitSlippage?: number;
  pnl?: number;
  pnlR?: number;
  reason?: string;
}

interface EventRow { id: number; created_at: string; position_id: string; action: string; status: string; broker_order_id: string | null; note: string | null }

function parseRecord(note: string | null): TradeRecord | null {
  if (!note) return null;
  const i = note.indexOf("{");
  if (i < 0) return null;
  try { return JSON.parse(note.slice(i)) as TradeRecord; } catch { return null; }
}

function toQuotes(snaps: Record<string, unknown>): { puts: Quote[]; calls: Quote[]; all: Map<string, Quote> } {
  const puts: Quote[] = [];
  const calls: Quote[] = [];
  const all = new Map<string, Quote>();
  for (const [symbol, raw] of Object.entries(snaps)) {
    const s = raw as { latestQuote?: { bp?: number; ap?: number }; greeks?: { delta?: number } };
    const m = /([CP])(\d{8})$/.exec(symbol);
    if (!m) continue;
    const q: Quote = { symbol, strike: Number(m[2]) / 1000, bid: Number(s.latestQuote?.bp ?? 0), ask: Number(s.latestQuote?.ap ?? 0), delta: Number.isFinite(Number(s.greeks?.delta)) ? Number(s.greeks?.delta) : null };
    if (!Number.isFinite(q.bid) || !Number.isFinite(q.ask)) continue;
    all.set(symbol, q);
    (m[1] === "P" ? puts : calls).push(q);
  }
  return { puts, calls, all };
}

/** Every action this module writes. */
export const XIC_ACTIONS = ["xic_entry", "xic_cancel", "xic_filled", "xic_exit", "xic_closed", "xic_skip", "xic_error"] as const;
const XIC_PAGE = 1000;

/**
 * The net price per share of a filled order, as a positive number, after checking its sign against
 * what the structure must be: opening an IC and closing a debit spread take a credit; opening a
 * debit spread and closing an IC pay a debit. A single leg's price is unsigned. A multi-leg price
 * is rebuilt from its legs (sells less buys) when they carry fills, else read from the parent
 * (Alpaca: positive is a debit, negative a credit). A wrong sign throws instead of being hidden.
 */
export async function netFillOf(o: AlpacaOrder, rec: TradeRecord, opening: boolean, nested: (id: string) => Promise<AlpacaOrder>): Promise<number> {
  const num = (x: unknown) => (x == null || String(x).trim() === "" ? NaN : Number(x));
  if (rec.legs.length === 1) {
    const p = num(o.filled_avg_price);
    if (!(p > 0)) throw new Error(`order ${o.id}: no fill price yet`);
    return p;
  }
  const wantCredit = rec.structure === "IC" ? opening : !opening;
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
    throw new Error(`order ${o.id}: fill ${credit.toFixed(4)} has the wrong sign for ${rec.structure} ${opening ? "open" : "close"} (expected a ${wantCredit ? "credit" : "debit"})`);
  }
  return Math.round(Math.abs(credit) * 10_000) / 10_000;
}

const FINAL = new Set(["filled", "canceled", "expired", "rejected", "done_for_day", "replaced", "stopped", "suspended"]);

export interface XicResult { placed: number; notes: string[]; errors: string[] }

/** One runner pass. Paper only; does nothing outside the batch days or while the market is closed (the caller checks the clock). */
export async function runIcExperiment(supabase: SupabaseClient, creds: AlpacaCreds, now: number, deadline: number = Number.POSITIVE_INFINITY): Promise<XicResult> {
  const out: XicResult = { placed: 0, notes: [], errors: [] };
  if (creds.mode !== "paper") return { ...out, notes: ["not paper: refused"] };
  const day = nyDate(now);
  if (!XIC.batchDays.includes(day)) return out;
  const { minutes } = etClock(now);
  // The runner's cron is on UTC hours (13-21 UTC is 8:09 AM-4:39 PM EST but 9:09 AM-5:39 PM EDT):
  // a pass outside the New York regular session does nothing, whatever the broker clock says.
  if (!inRegularSession(now)) return { ...out, notes: ["outside 9:30 AM-4:00 PM ET: skipped"] };

  // Exact actions (a LIKE pattern's "_" is a wildcard), read in pages (the API caps a read at 1,000 rows).
  const rows: EventRow[] = [];
  for (let from = 0; ; from += XIC_PAGE) {
    const { data, error } = await supabase
      .from("paper_mirror_events")
      .select("id, created_at, position_id, action, status, broker_order_id, note")
      .eq("mode", "paper")
      .in("action", XIC_ACTIONS as unknown as string[])
      .order("id", { ascending: true })
      .range(from, from + XIC_PAGE - 1);
    if (error) throw new Error(`paper_mirror_events: ${error.message}`);
    const page = (data ?? []) as EventRow[];
    rows.push(...page);
    if (page.length < XIC_PAGE) break;
  }
  const trades = new Map<string, EventRow[]>();
  for (const r of rows) trades.set(r.position_id, [...(trades.get(r.position_id) ?? []), r]);

  const log = async (positionId: string, action: string, rec: TradeRecord, o: AlpacaOrder | null, status?: string, extra: Record<string, unknown> = {}) => {
    const { error: e } = await supabase.from("paper_mirror_events").insert({
      mode: "paper", position_id: positionId, symbol: rec.legs.map((l) => l.symbol).join("/") || rec.underlying,
      side: rec.structure === "IC" ? "short" : "long", action, qty: 1, sim_price: rec.limit ?? null, stop_price: null,
      broker_order_id: o?.id ?? null, status: status ?? o?.status ?? "logged", note: `${XIC.tag} ${JSON.stringify(rec)}`, ...extra,
    });
    if (e) throw new Error(`paper_mirror_events: ${e.message}`);
  };

  const send = async (rec: TradeRecord, clientOrderId: string, opening: boolean, limit: number): Promise<AlpacaOrder> => {
    const existing = await getOrderByClientId(creds, clientOrderId);
    if (existing) return existing;
    if (rec.legs.length === 1) {
      const l = rec.legs[0];
      return (await placeOrder(creds, { symbol: l.symbol, qty: 1, side: opening ? l.side : l.side === "buy" ? "sell" : "buy", type: "limit", limitPrice: limit, clientOrderId })) as AlpacaOrder;
    }
    const legs: SpreadLeg[] = rec.legs.map((l) => {
      const side: "buy" | "sell" = opening ? l.side : l.side === "buy" ? "sell" : "buy";
      const positionIntent: SpreadLeg["positionIntent"] = opening ? (l.side === "buy" ? "buy_to_open" : "sell_to_open") : l.side === "buy" ? "sell_to_close" : "buy_to_close";
      return { symbol: l.symbol, side, positionIntent };
    });
    // Alpaca mleg: a positive limit is a debit, a negative one a credit.
    return (await placeSpreadOrder(creds, { legs, qty: 1, limitPrice: limit, clientOrderId })) as AlpacaOrder;
  };

  /**
   * Writes the row (with its client order id) before sending, then the broker's answer. A run cut
   * off between the two leaves a row the next pass resolves by client order id, so an order is
   * never sent twice nor left untracked.
   */
  const sendLogged = async (positionId: string, action: "xic_entry" | "xic_exit", rec: TradeRecord, clientOrderId: string, opening: boolean, limit: number) => {
    const r = { ...rec, clientOrderId };
    await log(positionId, action, r, null, "sending");
    let o: AlpacaOrder;
    try {
      o = await send(r, clientOrderId, opening, limit);
    } catch (err) {
      // A send that throws may still have reached the broker (a timeout after acceptance): look first.
      const accepted = await getOrderByClientId(creds, clientOrderId).catch(() => null);
      if (accepted) {
        out.placed++;
        await log(positionId, action, r, accepted);
        return;
      }
      const reason = `broker refused: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      if (action === "xic_entry") await log(positionId, "xic_error", { ...r, reason }, null, "error");
      throw err;
    }
    out.placed++;
    await log(positionId, action, r, o);
  };

  const netFill = async (o: AlpacaOrder, rec: TradeRecord, opening: boolean): Promise<number> => netFillOf(o, rec, opening, (id) => getOrder(creds, id, { nested: true }));

  // Cancel, then wait a few seconds for the broker to settle it, so a re-send can follow in the same pass.
  const cancelAndSettle = async (id: string): Promise<AlpacaOrder> => {
    await cancelOrder(creds, id).catch(() => undefined);
    let after = await getOrder(creds, id);
    for (let i = 0; i < 5 && !FINAL.has(after.status) && Date.now() < deadline; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      after = await getOrder(creds, id);
    }
    return after;
  };

  const quotesFor = async (symbols: string[]) => toQuotes(await fetchOptionSnapshots({ symbols })).all;

  // 1. Manage every trade already started.
  for (const [positionId, list] of trades) {
    if (Date.now() > deadline) { out.errors.push("xic: run deadline reached"); return out; }
    try {
      const last = list[list.length - 1];
      const first = parseRecord(list[0].note);
      if (!first) continue;
      const lastRec = parseRecord(last.note) ?? first;
      if (["xic_closed", "xic_skip", "xic_error"].includes(last.action)) continue;
      let order = last.broker_order_id ? await getOrder(creds, last.broker_order_id) : null;
      if (!order && (last.action === "xic_entry" || last.action === "xic_exit") && lastRec.clientOrderId) {
        // Written before sending: the order went out (adopt it) or it never did.
        order = await getOrderByClientId(creds, lastRec.clientOrderId);
        if (order) {
          await log(positionId, last.action, lastRec, order);
          continue;
        }
        if (last.action === "xic_entry") {
          await log(positionId, "xic_error", { ...lastRec, reason: "order not sent" }, null, "error");
          continue;
        }
      }
      const age = (now - Date.parse(last.created_at)) / 60000;

      if (last.action === "xic_entry" || last.action === "xic_cancel") {
        if (order?.status === "filled") {
          const fill = await netFill(order, lastRec, true);
          const isIC = first.structure === "IC";
          const maxLoss = r2((isIC ? (lastRec.width ?? 0) - fill : fill) * 100);
          const slippage = r2((isIC ? (lastRec.entryMid ?? fill) - fill : fill - (lastRec.entryMid ?? fill)) * 100);
          await log(positionId, "xic_filled", { ...lastRec, entryFill: fill, rawFill: String(order.filled_avg_price), maxLoss, slippage }, order, "filled", { fill_price: fill, filled_qty: Number(order.filled_qty), filled_at: order.filled_at ?? null });
          continue;
        }
        if (order && !FINAL.has(order.status) && age < 20) continue;
        if (order && !FINAL.has(order.status)) {
          const after = await cancelAndSettle(order.id);
          // Filled meanwhile (the next pass logs it), or the cancel is still pending: never send a second order beside a live one.
          if (after.status === "filled" || !FINAL.has(after.status)) continue;
          await log(positionId, "xic_cancel", lastRec, after, after.status);
        }
        // One re-send only, and only on the day the trade was started.
        if ((lastRec.attempt ?? 1) >= 2 || nyDate(Date.parse(list[0].created_at)) !== day) {
          await log(positionId, "xic_skip", { ...lastRec, reason: "no fill" }, null, "skipped");
          continue;
        }
        const q = await quotesFor(first.legs.map((l) => l.symbol));
        const isIC = first.structure === "IC";
        // At mid, markValue is the IC's credit (shorts less wings) or the others' debit (longs less shorts).
        const entryMid = markValue(first.structure, first.legs, q, "mid");
        const limit = entryMid == null ? null : isIC ? floorCent(entryMid - XIC.retryStep) : floorCent(entryMid + XIC.retryStep);
        const natural = markValue(first.structure, first.legs, q, "openNatural");
        const ok = limit != null && (isIC
          ? limit + 1e-9 >= (first.width ?? 0) - XIC.maxLossDollars / 100 && limit < (first.width ?? 0) && natural != null && natural > 0
          : limit >= 0.01 && limit <= XIC.maxDebit + 1e-9);
        if (!ok || limit == null) {
          const reason = entryMid == null ? "quotes missing at re-send" : isIC && !(natural != null && natural > 0) ? "natural credit not above 0 at re-send" : "re-send price fails the $25 cap";
          await log(positionId, "xic_skip", { ...lastRec, attempt: 2, entryMid: entryMid ?? undefined, reason }, null, "skipped");
          continue;
        }
        const rec2: TradeRecord = { ...first, attempt: 2, entryMid: r2(entryMid!), limit };
        await sendLogged(positionId, "xic_entry", rec2, `xic1-${positionId.slice(0, 8)}-e2`, true, isIC ? -limit : limit);
        continue;
      }

      // Held (xic_filled) or closing (xic_exit).
      const filledRow = [...list].reverse().find((r) => r.action === "xic_filled");
      const held = filledRow ? parseRecord(filledRow.note) : null;
      if (!held || held.entryFill == null || held.maxLoss == null) continue;
      const isIC = held.structure === "IC";
      const settle = async (fill: number, o: AlpacaOrder | null, reason: string, exitMid: number | null) => {
        const pnl = r2((isIC ? held.entryFill! - fill : fill - held.entryFill!) * 100);
        const exitSlippage = exitMid == null ? undefined : r2((isIC ? fill - exitMid : exitMid - fill) * 100);
        await log(positionId, "xic_closed", { ...held, exitReason: reason, exitMid: exitMid ?? undefined, exitFill: fill, exitSlippage, pnl, pnlR: held.maxLoss! > 0 ? r2(pnl / held.maxLoss!) : undefined }, o, o?.status ?? "expired_worthless", o ? { fill_price: fill, filled_qty: Number(o.filled_qty), filled_at: o.filled_at ?? null } : {});
      };

      if (last.action === "xic_exit") {
        if (order?.status === "filled") {
          await settle(await netFill(order, held, false), order, lastRec.exitReason ?? "?", lastRec.exitMid ?? null);
          continue;
        }
        if (order && !FINAL.has(order.status)) {
          const after = await cancelAndSettle(order.id);
          if (after.status === "filled" || !FINAL.has(after.status)) continue;
        }
      }

      const q = await quotesFor(held.legs.map((l) => l.symbol));
      const valueMid = markValue(held.structure, held.legs, q, "mid");
      const natural = markValue(held.structure, held.legs, q, "natural");
      if (valueMid == null || natural == null) { out.errors.push(`xic ${positionId}: quotes missing`); continue; }
      const reason = last.action === "xic_exit" ? lastRec.exitReason ?? "time" : exitReason(held.structure, held.entryFill, held.maxLoss, valueMid, day, minutes);
      if (!reason) continue;
      const n = list.filter((r) => r.action === "xic_exit").length + 1;
      let limit: number;
      if (isIC) {
        limit = Math.min(ceilCent(Math.max(natural, 0.01)), held.width ?? Infinity);
      } else if (natural > 0) {
        limit = floorCent(natural);
        if (!(limit > 0)) limit = 0.01;
      } else {
        // Settled at 0 only when every leg is worthless (no bid on any leg): then nothing is left
        // to sell and every leg is left to expire. While any leg still has a bid the position is
        // not worthless, so a closing order goes out at one cent of credit and is re-sent each
        // pass until it fills or the legs lose their bids.
        if (allLegsUnbid(held.legs, q)) {
          if (reason === "time" || reason === "stop") await settle(0, null, `${reason} (no bid on any leg: left to expire)`, r2(valueMid));
          continue;
        }
        limit = 0.01;
      }
      const recX: TradeRecord = { ...held, exitReason: reason, exitMid: r2(valueMid), natural: r2(natural), limit };
      await sendLogged(positionId, "xic_exit", recX, `xic1-${positionId.slice(0, 8)}-x${n}`, false, isIC ? limit : held.legs.length === 1 ? limit : -limit);
    } catch (err) {
      out.errors.push(`xic ${positionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. New entries (§4 entry window).
  if (!XIC.entryDays.includes(day) || minutes < XIC.entryFromMin || minutes >= XIC.entryUntilMin) return out;
  const startedToday = new Set<string>();
  const openIC = new Set<string>();
  for (const list of trades.values()) {
    const rec = parseRecord(list[0].note);
    if (!rec) continue;
    if (nyDate(Date.parse(list[0].created_at)) === day) startedToday.add(rec.underlying);
    const lastAction = list[list.length - 1].action;
    if (rec.structure === "IC" && !["xic_closed", "xic_skip", "xic_error"].includes(lastAction)) openIC.add(rec.underlying);
  }
  for (const [und, width] of Object.entries(XIC.underlyings)) {
    // Decided (review finding 4, 2026-12-11): the comparators are placed "at the same pass as
    // each IC entry" (pre-registration §5), so a pass with no IC entry for an underlying (one
    // already started today, or an IC still open) places no comparators for it either.
    if (startedToday.has(und) || openIC.has(und)) continue;
    if (Date.now() > deadline) { out.errors.push("xic: run deadline reached before entries"); break; }
    try {
      const spot = await fetchLatestPrice(und, "us_equity");
      const snaps = await fetchOptionSnapshots({ underlying: und, filters: { expiration_date: XIC.expiry, strike_price_gte: String(Math.floor(spot * 0.9)), strike_price_lte: String(Math.ceil(spot * 1.1)) } });
      const { puts, calls } = toQuotes(snaps);
      const picks: TradeRecord[] = [];
      const ic = chooseCondor(spot, puts, calls, width);
      if (ic) {
        const limit = floorCent(ic.midCredit);
        picks.push({
          structure: "IC", underlying: und, expiry: XIC.expiry, attempt: 1, spot, width, distancePct: r2(ic.distancePct),
          deltas: [ic.shortPut.delta, ic.shortCall.delta], entryMid: r2(ic.midCredit), natural: r2(ic.naturalCredit), limit,
          legs: [
            { symbol: ic.shortPut.symbol, side: "sell", strike: ic.shortPut.strike },
            { symbol: ic.longPut.symbol, side: "buy", strike: ic.longPut.strike },
            { symbol: ic.shortCall.symbol, side: "sell", strike: ic.shortCall.strike },
            { symbol: ic.longCall.symbol, side: "buy", strike: ic.longCall.strike },
          ],
        });
      } else {
        picks.push({ structure: "IC", underlying: und, expiry: XIC.expiry, legs: [], spot, width, reason: "no condor meets the $25 cap and quote checks" });
      }
      for (const [structure, type] of [["LC", "call"], ["LP", "put"]] as const) {
        const q = chooseLongOption(spot, type === "call" ? calls : puts, type);
        picks.push(q
          ? { structure, underlying: und, expiry: XIC.expiry, attempt: 1, spot, entryMid: r2(mid(q)), limit: floorCent(mid(q)), natural: q.ask, deltas: [q.delta], legs: [{ symbol: q.symbol, side: "buy", strike: q.strike }] }
          : { structure, underlying: und, expiry: XIC.expiry, legs: [], spot, reason: "no contract at a mid of $0.25 or less" });
      }
      for (const [structure, type] of [["CDS", "call"], ["PDS", "put"]] as const) {
        const d = chooseDebitSpread(spot, type === "call" ? calls : puts, type, width);
        picks.push(d
          ? { structure, underlying: und, expiry: XIC.expiry, attempt: 1, spot, width, entryMid: r2(d.midDebit), limit: floorCent(d.midDebit), natural: r2(d.long.ask - d.short.bid), deltas: [d.long.delta, d.short.delta],
              legs: [{ symbol: d.long.symbol, side: "buy", strike: d.long.strike }, { symbol: d.short.symbol, side: "sell", strike: d.short.strike }] }
          : { structure, underlying: und, expiry: XIC.expiry, legs: [], spot, reason: "no spread at a mid debit of $0.25 or less" });
      }
      // Each pick on its own: a refused condor never stops the comparators (§5).
      for (const rec of picks) {
        const positionId = randomUUID();
        try {
          if (rec.legs.length === 0 || !(rec.limit != null && rec.limit >= 0.01)) {
            await log(positionId, "xic_skip", { ...rec, reason: rec.reason ?? "price under one cent" }, null, "skipped");
            continue;
          }
          await sendLogged(positionId, "xic_entry", rec, `xic1-${positionId.slice(0, 8)}-e1`, true, rec.structure === "IC" ? -rec.limit : rec.limit);
        } catch (err) {
          out.errors.push(`xic ${und} ${rec.structure}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      out.errors.push(`xic ${und}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
