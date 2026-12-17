import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";

const { alpaca, data, kill } = vi.hoisted(() => ({
  alpaca: { cancelOrder: vi.fn(), getAsset: vi.fn(), getOrder: vi.fn(), getOrderByClientId: vi.fn(), getOptionEvents: vi.fn(), getPositions: vi.fn(), listOptionContracts: vi.fn(), placeOrder: vi.fn(), placeSpreadOrder: vi.fn() },
  data: { fetchBars: vi.fn(), fetchBarsBatch: vi.fn(), fetchCashDividendExDates: vi.fn(), fetchLatestPrice: vi.fn(), fetchOptionSnapshots: vi.fn() },
  kill: { tradingDisabled: vi.fn(() => false) },
}));
vi.mock("@/lib/brokers/alpaca", () => alpaca);
vi.mock("@/lib/data/alpaca", () => data);
vi.mock("@/lib/trade/kill-switch", () => kill);
const earn = vi.hoisted(() => ({ fetchEarningsDates: vi.fn() }));
vi.mock("@/lib/data/yahoo-earnings", async (orig) => ({ ...(await orig<typeof import("@/lib/data/yahoo-earnings")>()), fetchEarningsDates: earn.fetchEarningsDates }));

import {
  V2, allLegsUnbid, armCap, r2, chooseCondorF, chooseCredit, eligibility, expectedMove, inHorizon, realizedVol, relativeRuleB, termOf, timeExitFor, weeklyExpiry, planKey, liveCap, bsValue, netFillOf, toQuotes, chooseCondor, chooseStructure, condorWings, inRegularSession, netPnl, preTradeBlock, quoteTick, roundTripFees,
  runOptionPaperV2, scoreBand, stockROutcome, surgeStock, tradingDaysBefore, type Book, type Quote, type TradeRecord,
} from "@/lib/brokers/option-paper-test";
import { isTradingDay } from "@/lib/market/calendar";

const nyDateOf = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const occ = (und: string, exp: string, cp: "C" | "P", k: number) => `${und}${exp.slice(2).replace(/-/g, "")}${cp}${String(Math.round(k * 1000)).padStart(8, "0")}`;
const quote = (k: number, bid: number, ask: number, o: Partial<Quote> = {}): Quote => ({
  symbol: occ("ABC", "2027-01-15", "C", k), strike: k, expiry: "2027-01-15", type: "call", bid, ask, delta: null, iv: null, volume: 100, ...o,
});
// Calls on a $101.50 stock, 32 days out (from 2026-12-14).
const CHAIN: Quote[] = [
  quote(104, 1.0, 1.02), quote(105, 0.7, 0.72), quote(106, 0.41, 0.42), quote(107, 0.21, 0.22),
  quote(108, 0.11, 0.12), quote(109, 0.06, 0.07), quote(110, 0.03, 0.04),
];
const OI = new Map(CHAIN.map((q) => [q.symbol, 500]));

describe("fees, ticks, dates", () => {
  it("round-trip fees per contract per leg from the dated schedule", () => {
    // The owner's reported $0.12 a contract round trip is above the schedule's $0.0965, so it is used.
    expect(roundTripFees(1)).toBeCloseTo(0.12, 6);
    expect(roundTripFees(2)).toBeCloseTo(0.24, 6);
    expect(roundTripFees(4)).toBeCloseTo(0.48, 6);
  });
  it("reads the price step from the quote", () => {
    expect(quoteTick({ bid: 0.2, ask: 0.25 })).toBe(0.05);
    expect(quoteTick({ bid: 0.21, ask: 0.22 })).toBe(0.01);
    expect(quoteTick({ bid: 3.2, ask: 3.4 })).toBe(0.1);
    expect(quoteTick({ bid: 2.1, ask: 2.3 })).toBe(0.05);
  });
  it("2 trading days before expiry skips weekends and holidays", () => {
    expect(tradingDaysBefore("2027-01-15", 2)).toBe("2027-01-13");
    expect(tradingDaysBefore("2027-01-19", 2)).toBe("2027-01-14"); // Mon Jan 18 is MLK day
    expect(tradingDaysBefore("2026-12-28", 2)).toBe("2026-12-23"); // Dec 25 closed
  });
  it("New York session in EST and EDT", () => {
    expect(inRegularSession(Date.parse("2026-12-14T14:29:00Z"))).toBe(false); // 9:29 EST
    expect(inRegularSession(Date.parse("2026-12-14T14:30:00Z"))).toBe(true);
    expect(inRegularSession(Date.parse("2026-12-14T21:00:00Z"))).toBe(false); // 4:00 PM EST
    expect(inRegularSession(Date.parse("2027-06-18T13:30:00Z"))).toBe(true); // 9:30 EDT
    expect(inRegularSession(Date.parse("2027-06-18T20:00:00Z"))).toBe(false); // 4:00 PM EDT
  });
  it("Black-Scholes value is sane", () => {
    expect(bsValue("call", 100, 100, 0.25, 0.2)!).toBeCloseTo(3.99, 1);
    expect(bsValue("put", 100, 100, 0.25, 0.2)!).toBeCloseTo(3.99, 1);
    expect(bsValue("call", 100, 100, 0, 0.2)).toBeNull();
  });
});

// Builds 15-minute session bars (EST dates only) and daily bars.
function sessionBars(day: string, n: number, f: (i: number) => Partial<Bar>): Bar[] {
  return Array.from({ length: n }, (_, i) => ({ t: new Date(Date.parse(`${day}T14:30:00Z`) + i * 15 * 60_000).toISOString(), o: 100, h: 100.5, l: 99.5, c: 100, v: 100, ...f(i) }));
}
function priorDays(before: string, n: number): string[] {
  const out: string[] = [];
  let d = before;
  while (out.length < n) {
    d = new Date(Date.parse(`${d}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    if (isTradingDay(new Date(`${d}T17:00:00Z`))) out.unshift(d);
  }
  return out;
}
const TODAY = "2026-12-14";
const prior = priorDays(TODAY, 20);
const history = prior.flatMap((d) => sessionBars(d, 26, () => ({})));
const daily: Bar[] = priorDays(TODAY, 15).map((d) => ({ t: `${d}T05:00:00Z`, o: 100, h: 101, l: 99, c: 100, v: 2600 }));
const todayBars = sessionBars(TODAY, 6, (i) => (i < 2 ? { h: 101, l: 99, v: 200 } : { h: 102, l: 100.5, c: 101.5, v: 200 }));

describe("live cap", () => {
  it("floor(25% of (equity - 18)) to the cent, rounding down", () => {
    expect(liveCap(38.87)).toBe(5.21);
    expect(liveCap(38.88)).toBe(5.22);
    expect(liveCap(38.899)).toBe(5.22);
    expect(liveCap(18)).toBe(0);
    expect(liveCap(10)).toBe(0);
    expect(liveCap(NaN)).toBe(0);
    expect(armCap(V2.arms[0], -2)).toBe(4.71); // $36.87 after a $2 loss
    expect(armCap(V2.arms[1], -2)).toBe(25);
  });
});

describe("setup log helpers", () => {
  it("bands", () => {
    expect([scoreBand(0), scoreBand(3), scoreBand(4), scoreBand(6), scoreBand(7), scoreBand(9)]).toEqual(["0-3", "0-3", "4-6", "4-6", "7-9", "7-9"]);
  });
  it("stock-R shadow: first of stop or TP1; both in one bar reads as the stop", () => {
    const b = (h: number, l: number, t = "2026-12-14T15:00:00Z"): Bar => ({ t, o: 100, h, l, c: 100, v: 1 });
    expect(stockROutcome("bullish", 100, 98, 104, [b(101, 99), b(104.5, 100)])).toMatchObject({ r: 2, hit: "tp1" });
    expect(stockROutcome("bullish", 100, 98, 104, [b(104.5, 97.5)])).toMatchObject({ r: -1, hit: "stop" });
    expect(stockROutcome("bearish", 100, 102, 97, [b(101, 96.5)])).toMatchObject({ r: 1.5, hit: "tp1" });
    expect(stockROutcome("bullish", 100, 98, 104, [b(101, 99)])).toBeNull();
    expect(stockROutcome("bullish", 100, 101, 104, [b(101, 99)])).toBeNull(); // stop on the wrong side
  });
});

describe("surge gate (stock half)", () => {
  it("time-of-day volume, range and opening range", () => {
    const s = surgeStock([...history, ...todayBars], daily, TODAY, "bullish");
    expect(s.bars).toBe(6);
    expect(s.volumeRatio).toBeCloseTo(2, 6); // 1200 vs 600 over the same six bars
    expect(s.rangeRatio).toBeCloseTo(1.5, 6); // 3 vs a true range of 2
    expect([s.orHigh, s.orLow, s.lastClose]).toEqual([101, 99, 101.5]);
    expect(s.beyond && s.volumeOk && s.rangeOk).toBe(true);
    expect(surgeStock([...history, ...todayBars], daily, TODAY, "bearish").beyond).toBe(false);
  });
  it("no verdict before the opening range is complete or without 20 sessions", () => {
    expect(surgeStock([...history, ...todayBars.slice(0, 1)], daily, TODAY, "bullish").orHigh).toBeNull();
    expect(surgeStock([...history.slice(26), ...todayBars], daily, TODAY, "bullish").volumeRatio).toBeNull();
  });
});

describe("chooseStructure", () => {
  const base = { type: "call" as const, spot: 101.5, tp1: 108, quotes: CHAIN, openInterest: OI, today: TODAY };
  it("single: closest to the money that fits the cap and every check", () => {
    const p = chooseStructure({ ...base, kind: "single", cap: 25 });
    expect("reason" in p).toBe(false);
    if ("reason" in p) return;
    expect(p.legs[0].strike).toBe(107);
    expect(p.limit).toBe(0.21);
    expect(p.maxLoss).toBeCloseTo(22.12, 2); // the ask (natural) 0.22 x 100 + $0.12 fees
    expect(p.reach.intrinsic).toBe(1);
  });
  it("single under the $5.22 cap: the cheap strike fails rule A, so it is blocked with the nearest reason", () => {
    const p = chooseStructure({ ...base, kind: "single", cap: 5.22 });
    expect("reason" in p && p.reason).toMatch(/cap/);
  });
  it("vertical: one strike step, rule B, cap, reachability", () => {
    const p = chooseStructure({ ...base, kind: "vertical", cap: 25 });
    if ("reason" in p) throw new Error(p.reason);
    expect(p.legs.map((l) => [l.strike, l.side])).toEqual([[106, "buy"], [107, "sell"]]);
    expect(p.limit).toBe(0.2);
    expect(p.naturalMinusMid).toBeCloseTo(0.01, 6);
    const a = chooseStructure({ ...base, kind: "vertical", cap: 5.22 });
    expect("reason" in a).toBe(true);
  });
  it("refuses a TP1 on the wrong side, and expiries outside 7-45 days", () => {
    expect("reason" in chooseStructure({ ...base, kind: "single", cap: 25, tp1: 100 })).toBe(true);
    const short = CHAIN.map((q) => ({ ...q, expiry: "2026-12-18" }));
    const r = chooseStructure({ ...base, kind: "single", cap: 25, quotes: short });
    expect("reason" in r && r.candidates).toBe(0);
  });
  it("needs option volume and open interest on the long leg", () => {
    const r = chooseStructure({ ...base, kind: "single", cap: 25, openInterest: new Map() });
    expect("reason" in r && r.reason).toMatch(/open interest/);
  });
});

describe("pre-trade and P&L", () => {
  const A = V2.arms[0];
  const B = V2.arms[1];
  const empty = (): Book => ({ realised: { A: 0, B: 0, C: 0, AF: 0, BF: 0, CF: 0, S: 0 }, open: [], closed: [] });
  it("cap, floor, open count", () => {
    expect(preTradeBlock(empty(), A, "single", 5.22, TODAY)).toMatch(/\$5.21 cap/);
    const b = empty();
    b.open = [1, 2, 3, 4].map(() => ({ arm: "A" as const, kind: "vertical" as const, maxLoss: 5, underlying: "X" }));
    expect(preTradeBlock(b, A, "single", 5, TODAY)).toMatch(/floor/); // 38.87 - 20 - 5 < 18
    const c = empty();
    c.open = [1, 2].map(() => ({ arm: "B" as const, kind: "single" as const, maxLoss: 20, underlying: "X" }));
    expect(preTradeBlock(c, B, "single", 20, TODAY)).toMatch(/already open/);
    expect(preTradeBlock(c, B, "vertical", 20, TODAY)).toBeNull();
  });
  it("G10: two losses in a row stop the day; a full-size loss stops the day", () => {
    const b = empty();
    b.closed = [{ arm: "B", kind: "single", pnl: -5, maxLoss: 20, day: TODAY }, { arm: "B", kind: "single", pnl: -3, maxLoss: 20, day: TODAY }];
    expect(preTradeBlock(b, B, "single", 10, TODAY)).toMatch(/2 losses/);
    expect(preTradeBlock(b, B, "single", 10, "2026-12-15")).toBeNull();
    b.closed = [{ arm: "B", kind: "single", pnl: -20, maxLoss: 20, day: TODAY }];
    expect(preTradeBlock(b, B, "single", 10, TODAY)).toMatch(/full-size/);
  });
  it("net P&L includes fees, both signs", () => {
    expect(netPnl("single", 0.2, 0.62, 0.1)).toBeCloseTo(41.9, 6);
    expect(netPnl("condor", 0.9, 0.4, 0.39)).toBeCloseTo(49.61, 6);
  });
  it("condor wings from leg fills, per R and per capital", () => {
    const held: TradeRecord = {
      v: "v2", kind: "condor", arm: "B", underlying: "SPY", width: 1, maxLoss: 25, entryFill: 0.8,
      legs: [{ symbol: "SP", side: "sell", strike: 98 }, { symbol: "LP", side: "buy", strike: 97 }, { symbol: "SC", side: "sell", strike: 102 }, { symbol: "LC", side: "buy", strike: 103 }],
      entryLegFills: { SP: 0.6, LP: 0.2, SC: 0.6, LC: 0.2 },
    };
    const w = condorWings(held, { SP: 0.1, LP: 0.05, SC: 0.9, LC: 0.3 }, null);
    expect(w.map((x) => x.wing)).toEqual(["put", "call"]);
    expect(w[0].pnl).toBeCloseTo(34.76, 2); // (0.40 - 0.05) x 100 - 0.24
    expect(w[1].pnl).toBeCloseTo(-20.24, 2); // (0.40 - 0.60) x 100 - 0.24
    expect(w[0].maxLoss).toBeCloseTo(60.24, 2);
    expect(w[1].capitalHeld).toBe(25);
  });
  it("condor wings fall back to the logged mids when leg fills are missing", () => {
    const held: TradeRecord = {
      v: "v2", kind: "condor", arm: "B", underlying: "SPY", width: 1, maxLoss: 25, entryFill: 0.8,
      legs: [{ symbol: "SP", side: "sell", strike: 98 }, { symbol: "LP", side: "buy", strike: 97 }, { symbol: "SC", side: "sell", strike: 102 }, { symbol: "LC", side: "buy", strike: 103 }],
      entryLegMids: { SP: 0.6, LP: 0.2, SC: 0.6, LC: 0.2 },
    };
    const w = condorWings(held, null, { SP: 0.1, LP: 0.05, SC: 0.9, LC: 0.3 });
    expect(w.map((x) => x.wingBasis)).toEqual(["MODELED-MID", "MODELED-MID"]);
    expect(w[0].pnl).toBeCloseTo(34.76, 2);
  });
  it("a missing quote is never read as no bid; stale daily volume does not count", () => {
    const sym = occ("ABC", "2027-01-15", "C", 107);
    expect(toQuotes({ [sym]: { greeks: { delta: 0.3 } } })).toEqual([]);
    expect(toQuotes({ [sym]: { latestQuote: { bp: 0, ap: 0 } } })).toEqual([]);
    const [q] = toQuotes({ [sym]: { latestQuote: { bp: 0, ap: 0.05 }, dailyBar: { v: 900, t: "2026-12-11T05:00:00Z" } } }, TODAY);
    expect(q.volume).toBe(0);
    expect(allLegsUnbid([{ symbol: sym, side: "buy", strike: 107 }], new Map([[sym, q]]))).toBe(true);
    expect(allLegsUnbid([{ symbol: sym, side: "buy", strike: 107 }], new Map())).toBe(false);
  });
  it("netFillOf checks the sign of multi-leg fills", async () => {
    const legs = [{ symbol: "L", side: "buy" as const, strike: 106 }, { symbol: "S", side: "sell" as const, strike: 107 }];
    const o = (l: [string, string, string][]) => ({ id: "o", status: "filled", legs: l.map(([symbol, side, px]) => ({ symbol, side, filled_avg_price: px })) }) as never;
    const nested = async () => { throw new Error("no nested read expected"); };
    expect(await netFillOf(o([["L", "buy", "0.42"], ["S", "sell", "0.21"]]), { legs, kind: "vertical" }, true, nested)).toBeCloseTo(0.21, 6);
    expect(await netFillOf(o([["L", "sell", "0.85"], ["S", "buy", "0.40"]]), { legs, kind: "vertical" }, false, nested)).toBeCloseTo(0.45, 6);
    await expect(netFillOf(o([["L", "buy", "0.10"], ["S", "sell", "0.21"]]), { legs, kind: "vertical" }, true, nested)).rejects.toThrow(/wrong sign/);
  });
  it("chooseCondor keeps max loss with fees inside the cap", () => {
    const P = (k: number, b: number, a: number) => quote(k, b, a, { type: "put", symbol: `P${k}` });
    const C = (k: number, b: number, a: number) => quote(k, b, a, { symbol: `C${k}` });
    const puts = [P(97, 0.5, 0.52), P(98, 0.9, 0.92)];
    const calls = [C(102, 0.9, 0.92), C(103, 0.5, 0.52)];
    const ic = chooseCondor(100, puts, calls, 1, 25)!;
    expect(ic.midCredit).toBeCloseTo(0.8, 6);
    expect((1 - ic.midCredit) * 100 + roundTripFees(4)).toBeLessThanOrEqual(25);
    expect(chooseCondor(100, puts, calls, 1, 5.22)).toBeNull();
  });
});

// ---------- Runner ----------
type Row = Record<string, unknown> & { id: number; created_at: string; action: string; position_id: string; note: string | null };
/**
 * A fake that applies the filters the runner uses (eq, in, gte, order, range, limit) and records every
 * select, so the bounded reads are tested. A row's `symbol` defaults to its record's underlying, and a
 * filter on a column a fixture row leaves out (mode) passes.
 */
function fakeSupabase(rows: Row[], scans: Record<string, unknown>[]) {
  const inserted: Record<string, unknown>[] = [];
  const selects: { cols: string; filters: string[]; returned: number }[] = [];
  const field = (r: Row, k: string): unknown => {
    if (k === "symbol" && r.symbol === undefined) { const n = String(r.note ?? ""); try { return JSON.parse(n.slice(n.indexOf("{"))).underlying; } catch { return undefined; } }
    return r[k];
  };
  const builder = (table: string) => {
    const preds: ((r: Row) => boolean)[] = [];
    const names: string[] = [];
    let cols = "";
    let lim = Infinity;
    let from = 0;
    let to = Infinity;
    const result = () => {
      if (table === "daily_scans") return { data: scans, error: null };
      const data = rows.filter((r) => preds.every((p) => p(r))).sort((a, b) => a.id - b.id).slice(from, Math.min(to + 1, from + lim));
      selects.push({ cols, filters: names, returned: data.length });
      return { data, error: null };
    };
    const b: Record<string, unknown> = {};
    b.select = (c: string) => { cols = c; return b; };
    b.eq = (k: string, v: unknown) => { names.push(`${k}=${v}`); preds.push((r) => field(r, k) === undefined || field(r, k) === v); return b; };
    b.in = (k: string, v: unknown[]) => { names.push(`${k} in`); preds.push((r) => field(r, k) === undefined || v.includes(field(r, k))); return b; };
    b.gte = (k: string, v: string) => { names.push(`${k}>=`); preds.push((r) => String(field(r, k)) >= v); return b; };
    b.order = () => b;
    b.limit = (n: number) => { lim = n; return b; };
    b.range = (f: number, t: number) => { from = f; to = t; return Promise.resolve(result()); };
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej);
    b.insert = (r: Record<string, unknown>) => { inserted.push(r); return Promise.resolve({ error: null }); };
    return b;
  };
  return { client: { from: builder } as unknown as SupabaseClient, inserted, selects };
}
const creds = { key: "k", secret: "s", mode: "paper" as const };
const NOW = Date.parse("2026-12-14T16:20:00Z"); // 11:20 AM EST
const SETUP = { id: "s1", scan_date: TODAY, symbol: "ABC", direction: "bullish", score: 7, output_state: "Execute", entry: 101, stop_loss: 99, take_profit_1: 108, master_profit: 112 };
const snapOf = (q: Quote) => ({ latestQuote: { bp: q.bid, ap: q.ask }, dailyBar: { v: q.volume, t: "2026-12-14T05:00:00Z" } });

describe("A2 setup identity and rolling window", () => {
  it("the same symbol, direction, entry and stop is one plan", () => {
    expect(planKey("abc", "bullish", 101, 99)).toBe("ABC:bullish:101:99");
    expect(planKey("ABC", "bullish", 101, 99)).not.toBe(planKey("ABC", "bullish", 101.5, 99));
    expect(planKey("ABC", "bearish", null, null)).toBe("ABC:bearish:-:-");
  });
  it("eligible 10:00 AM-3:30 PM ET for at most 5 sessions from the scan date", () => {
    // Scan Fri Dec 11: sessions Dec 11, 14, 15, 16, 17; Dec 18 is the sixth.
    expect(eligibility("2026-12-11", "2026-12-17", 11 * 60, 16 * 60)).toEqual({ ok: true, session: 5 });
    expect(eligibility("2026-12-11", "2026-12-18", 11 * 60, 16 * 60)).toMatchObject({ ok: false, session: 6 });
    // A weekend scan date starts on the next session.
    expect(eligibility("2026-12-12", "2026-12-14", 11 * 60, 16 * 60)).toEqual({ ok: true, session: 1 });
    expect(eligibility("2026-12-14", "2026-12-11", 11 * 60, 16 * 60)).toMatchObject({ ok: false, session: 0 });
    // The window edges, and an early close moves the end to 30 minutes before it.
    expect(eligibility("2026-12-14", "2026-12-14", 599, 960).ok).toBe(false);
    expect(eligibility("2026-12-14", "2026-12-14", 600, 960).ok).toBe(true);
    expect(eligibility("2026-12-14", "2026-12-14", 929, 960).ok).toBe(true);
    expect(eligibility("2026-12-14", "2026-12-14", 930, 960).ok).toBe(false);
    expect(eligibility("2026-12-14", "2026-12-14", 750, 780).ok).toBe(false);
    expect(eligibility("2026-12-14", "2026-12-14", 749, 780).ok).toBe(true);
  });
});

describe("runOptionPaperV2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (V2 as { preregSha256: string | null }).preregSha256 = "test-hash";
    alpaca.getAsset.mockResolvedValue({ symbol: "ABC", exchange: "NYSE" });
    alpaca.getOrderByClientId.mockResolvedValue(null);
    alpaca.placeOrder.mockResolvedValue({ id: "o1", status: "new" });
    alpaca.placeSpreadOrder.mockResolvedValue({ id: "o2", status: "new" });
    alpaca.listOptionContracts.mockResolvedValue(CHAIN.map((q) => ({ symbol: q.symbol, open_interest: "500" })));
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? daily : [...history, ...todayBars]));
    data.fetchBarsBatch.mockResolvedValue(new Map());
    data.fetchLatestPrice.mockResolvedValue(101.5);
    data.fetchOptionSnapshots.mockResolvedValue(Object.fromEntries(CHAIN.map((q) => [q.symbol, snapOf(q)])));
    kill.tradingDisabled.mockReturnValue(false);
    alpaca.getPositions.mockResolvedValue([]);
    alpaca.getOptionEvents.mockResolvedValue([]);
    data.fetchCashDividendExDates.mockResolvedValue([]);
    earn.fetchEarningsDates.mockResolvedValue(null);
  });

  it("refuses live keys, an unfrozen pre-registration, the kill switch and passes outside the session", async () => {
    const { client } = fakeSupabase([], [SETUP]);
    expect((await runOptionPaperV2(client, { ...creds, mode: "live" }, NOW)).notes[0]).toMatch(/not paper/);
    kill.tradingDisabled.mockReturnValue(true);
    expect((await runOptionPaperV2(client, creds, NOW)).notes[0]).toMatch(/kill switch/);
    kill.tradingDisabled.mockReturnValue(false);
    expect((await runOptionPaperV2(client, creds, Date.parse("2026-12-14T21:05:00Z"))).notes[0]).toMatch(/outside/);
    (V2 as { preregSha256: string | null }).preregSha256 = null;
    expect((await runOptionPaperV2(client, creds, NOW)).notes[0]).toMatch(/not frozen/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("first pass beyond the opening range only logs the gate; no order", async () => {
    const { client, inserted } = fakeSupabase([], [SETUP]);
    const r = await runOptionPaperV2(client, creds, NOW);
    expect(r.errors).toEqual([]);
    const gate = inserted.filter((x) => x.action === "xo2_gate");
    expect(gate).toHaveLength(1);
    expect(gate[0].status).toBe("blocked");
    expect(String(gate[0].note)).toMatch(/this pass only/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("second consecutive pass: every structure and arm logged; arms B, C, B-F and C-F bought, A and A-F blocked, C-F shares C's contract, S has no puts", async () => {
    const prevGate: Row = {
      id: 1, created_at: "2026-12-14T15:50:00Z", action: "xo2_gate", position_id: "g1", status: "blocked", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:101:99", legs: [], surge: { beyond: true } })}`,
    };
    const { client, inserted } = fakeSupabase([prevGate], [SETUP]);
    const r = await runOptionPaperV2(client, creds, NOW);
    expect(r.errors).toEqual([]);
    expect(inserted.find((x) => x.action === "xo2_gate")!.status).toBe("pass");
    // Arm B at the mid: the 107 call; arm C at the natural side; arm B-F (A4.1) the same 107 call on its own row; C-F C's 104.
    expect(alpaca.placeOrder).toHaveBeenCalledTimes(4);
    expect(alpaca.placeOrder.mock.calls[2][1]).toMatchObject({ symbol: occ("ABC", "2027-01-15", "C", 107), side: "buy", limitPrice: 0.21 });
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ symbol: occ("ABC", "2027-01-15", "C", 107), side: "buy", limitPrice: 0.21 });
    // Arm C, uncapped, at the natural side: the call closest to the money that passes (104, at its 1.02 ask).
    expect(alpaca.placeOrder.mock.calls[1][1]).toMatchObject({ symbol: occ("ABC", "2027-01-15", "C", 104), side: "buy", limitPrice: 1.02 });
    // A2: one open position per name per arm, so the vertical is logged as held in B and C.
    expect(alpaca.placeSpreadOrder).not.toHaveBeenCalled();
    const held = inserted.filter((x) => x.action === "xo2_block" && x.status === "held");
    expect(held.map((x) => JSON.parse(String(x.note).slice(String(x.note).indexOf("{"))).arm)).toEqual(["B", "C", "BF", "CF"]);
    // A3.4-R1 section 3: C-F long the contract C holds long is not an overlap; section 4: it is tagged for pairing.
    expect(inserted.filter((x) => x.action === "xo2_block" && x.status === "overlap")).toHaveLength(0);
    const cf = JSON.parse(String(inserted.find((x) => x.action === "xo2_entry" && x.status === "sending" && String(x.note).includes('"arm":"CF"'))!.note).replace(/^[^{]*/, ""));
    expect(cf.sharedContracts).toEqual([occ("ABC", "2027-01-15", "C", 104)]);
    expect(cf.sharedWith.map((h: { arm: string }) => h.arm)).toEqual(["C"]);
    // B-F's row carries F's term exit (7 calendar days before expiry), its write-down and its dates.
    const bf = inserted.find((x) => x.action === "xo2_entry" && x.status === "sending" && String(x.note).includes('"arm":"BF"'))!;
    expect(String(bf.note)).toMatch(/"timeExitDay":"2027-01-08"/);
    expect(String(bf.note)).toMatch(/"writeDown":\{/);
    expect(String(bf.note)).toMatch(/"earnings":"unknown"/);
    const cRow = inserted.find((x) => x.action === "xo2_entry" && String(x.note).includes('"arm":"C"'))!;
    expect(String(cRow.note)).toMatch(/"label":"DIFFERS"/);
    expect(String(cRow.note)).toMatch(/"fillAt":"natural"/);
    const blocks = inserted.filter((x) => x.action === "xo2_block" && x.status === "blocked" && !String(x.note).includes('"kind":"condor"'));
    expect(blocks.map((b) => JSON.parse(String(b.note).slice(String(b.note).indexOf("{"))).arm)).toEqual(["A", "A", "AF", "AF", "S"]);
    expect(String(blocks[4].note)).toMatch(/no put 30-45 days out/);
    // Every entry row is written before the order goes out, with its rules and time exit.
    const entry = inserted.find((x) => x.action === "xo2_entry" && x.status === "sending")!;
    expect(String(entry.note)).toMatch(/"timeExitDay":"2027-01-13"/);
  });

  it("a newer plan for the same name and direction supersedes the older one", async () => {
    const older: Row = {
      id: 2, created_at: "2026-12-11T15:00:00Z", action: "xo2_setup", position_id: "p0", status: "first", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:100:98", direction: "bullish", legs: [], signal: "Execute", band: "7-9", setup: { ...SETUP, scanDate: "2026-12-11", entry: 100, stop: 98, tp1: 108, mtp: 112 } })}`,
    };
    const { client, inserted } = fakeSupabase([older], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    const gated = inserted.filter((x) => x.action === "xo2_gate").map((x) => JSON.parse(String(x.note).slice(String(x.note).indexOf("{"))).setupKey);
    expect(gated).toEqual(["ABC:bullish:101:99"]);
  });

  it("logs every setup once, every band; gates only Execute and Watch", async () => {
    const reject = { ...SETUP, id: "s2", symbol: "XYZ", score: 2, output_state: "Reject" };
    const watch = { ...SETUP, id: "s3", symbol: "WWW", score: 5, output_state: "Watch" };
    const { client, inserted } = fakeSupabase([], [SETUP, reject, watch]);
    await runOptionPaperV2(client, creds, NOW);
    const setupRows = inserted.filter((x) => x.action === "xo2_setup").map((x) => JSON.parse(String(x.note).slice(String(x.note).indexOf("{"))));
    expect(setupRows.map((r) => [r.underlying, r.signal, r.band])).toEqual([["ABC", "Execute", "7-9"], ["XYZ", "Reject", "0-3"], ["WWW", "Watch", "4-6"]]);
    expect(setupRows[0].setupLog).toMatchObject({ timeframe: "1Day", score: 7, verdict: "Execute" });
    const gated = inserted.filter((x) => x.action === "xo2_gate").map((x) => x.symbol);
    expect(gated).toEqual(["ABC", "WWW"]);
  });

  it("no entries in the last 30 minutes before the close", async () => {
    const { client, inserted } = fakeSupabase([], [SETUP]);
    await runOptionPaperV2(client, creds, Date.parse("2026-12-14T20:35:00Z")); // 3:35 PM EST
    // The setup is still logged (every setup, every pass until logged once); nothing is gated or sent.
    expect(inserted.map((x) => x.action)).toEqual(["xo2_setup"]);
  });

  it("a held single leaves on the setup's stop, through the stock exit's rules", async () => {
    const sym = occ("ABC", "2027-01-15", "C", 107);
    const rec: TradeRecord = { v: "v2", kind: "single", arm: "B", underlying: "ABC", direction: "bullish", spot: 101.5, setup: { id: "s1", symbol: "ABC", direction: "bullish", score: 7, entry: 101, stop: 99, tp1: 108, mtp: 112, scanDate: TODAY }, legs: [{ symbol: sym, side: "buy", strike: 107 }], fees: 0.09649, limit: 0.21, timeExitDay: "2027-01-13" };
    const rows: Row[] = [
      { id: 1, created_at: "2026-12-14T15:00:00Z", action: "xo2_entry", position_id: "p1", status: "new", broker_order_id: "o1", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-12-14T15:10:00Z", action: "xo2_filled", position_id: "p1", status: "filled", broker_order_id: "o1", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.21, maxLoss: 21.1 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "o1", status: "filled" });
    data.fetchOptionSnapshots.mockResolvedValue({ [sym]: { latestQuote: { bp: 0.1, ap: 0.12 } } });
    const crash = sessionBars(TODAY, 6, (i) => (i === 4 ? { h: 100, l: 98.5, c: 98.8 } : {}));
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? daily : [...history, ...crash]));
    const { client, inserted } = fakeSupabase(rows, []);
    await runOptionPaperV2(client, creds, NOW);
    const exit = inserted.find((x) => x.action === "xo2_exit")!;
    expect(String(exit.note)).toMatch(/"exitReason":"stop \(setup stop/);
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ side: "sell", limitPrice: 0.1 });
  });

  it("a held single closes at 2:1 net and then watches for 3:1", async () => {
    const sym = occ("ABC", "2027-01-15", "C", 107);
    const rec: TradeRecord = { v: "v2", kind: "single", arm: "B", underlying: "ABC", direction: "bullish", setup: { id: "s1", symbol: "ABC", direction: "bullish", score: 7, entry: 101, stop: 99, tp1: 108, mtp: 112, scanDate: TODAY }, legs: [{ symbol: sym, side: "buy", strike: 107 }], fees: 0.09649, limit: 0.21, timeExitDay: "2027-01-13" };
    const filled = { ...rec, entryFill: 0.21, maxLoss: 21.1 };
    const rows: Row[] = [
      { id: 1, created_at: "2026-12-14T15:00:00Z", action: "xo2_entry", position_id: "p1", status: "new", broker_order_id: "o1", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-12-14T15:10:00Z", action: "xo2_filled", position_id: "p1", status: "filled", broker_order_id: "o1", note: `${V2.tag} ${JSON.stringify(filled)}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "o1", status: "filled" });
    // Net at a 0.85 bid: 64 - 0.10 = 63.90 >= 2 x 21.10.
    data.fetchOptionSnapshots.mockResolvedValue({ [sym]: { latestQuote: { bp: 0.85, ap: 0.87 } } });
    const { client, inserted } = fakeSupabase(rows, []);
    await runOptionPaperV2(client, creds, NOW);
    const exit = inserted.filter((x) => x.action === "xo2_exit");
    expect(exit.length).toBeGreaterThan(0);
    expect(String(exit[0].note)).toMatch(/target \(2:1 net\)/);
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ side: "sell", limitPrice: 0.85 });
  });

  it("A3.4-R1: a contract held outside the test is blocked as overlap, kind outside, holder plan; no fallback to the vertical", async () => {
    const prevGate: Row = {
      id: 1, created_at: "2026-12-14T15:50:00Z", action: "xo2_gate", position_id: "g1", status: "blocked", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:101:99", legs: [], surge: { beyond: true } })}`,
    };
    {
      const a = fakeSupabase([prevGate], [SETUP]);
      await runOptionPaperV2(a.client, creds, NOW);
      expect(alpaca.placeOrder.mock.calls.map((c: unknown[]) => (c[1] as { symbol: string }).symbol)).toContain(occ("ABC", "2027-01-15", "C", 104));
      expect(alpaca.placeOrder).toHaveBeenCalledTimes(4);
      vi.clearAllMocks();
      alpaca.getAsset.mockResolvedValue({ symbol: "ABC", exchange: "NYSE" });
      alpaca.getOrderByClientId.mockResolvedValue(null);
      alpaca.placeOrder.mockResolvedValue({ id: "o1", status: "new" });
      alpaca.listOptionContracts.mockResolvedValue(CHAIN.map((q) => ({ symbol: q.symbol, open_interest: "500" })));
      data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? daily : [...history, ...todayBars]));
      data.fetchBarsBatch.mockResolvedValue(new Map());
      data.fetchLatestPrice.mockResolvedValue(101.5);
      data.fetchOptionSnapshots.mockResolvedValue(Object.fromEntries(CHAIN.map((q) => [q.symbol, snapOf(q)])));
      data.fetchCashDividendExDates.mockResolvedValue([]);
      alpaca.getPositions.mockResolvedValue([{ symbol: occ("ABC", "2027-01-15", "C", 104), qty: "1", side: "long" }]);
      const b = fakeSupabase([prevGate], [SETUP]);
      await runOptionPaperV2(b.client, creds, NOW);
      const ov = b.inserted.filter((x) => x.action === "xo2_block" && x.status === "overlap");
      expect(ov.length).toBeGreaterThan(0);
      expect(String(ov[0].note)).toMatch(/held outside this test/);
      const rec = JSON.parse(String(ov[0].note).replace(/^[^{]*/, ""));
      expect(rec).toMatchObject({ arm: "C", overlapKind: "outside", overlapHolder: "plan" });
      // A6.1: C's and C-F's verticals are not tried after their singles' overlap blocks.
      const notTried = b.inserted.filter((x) => String(x.note).includes("not tried: an overlap block ended arm"));
      expect(notTried.map((x) => JSON.parse(String(x.note).replace(/^[^{]*/, "")).arm)).toEqual(["C", "CF"]);
      expect(alpaca.placeSpreadOrder).not.toHaveBeenCalled();
    }
  });

  it("no entries past the 26-week horizon from the first logged session; exits still run", async () => {
    const old: Row = {
      id: 1, created_at: "2026-06-01T15:00:00Z", action: "xo2_setup", position_id: "s0", status: "first", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "OLD", setupKey: "OLD:bullish:1:0.5", legs: [] })}`,
    };
    const { client } = fakeSupabase([old], [SETUP]);
    const r = await runOptionPaperV2(client, creds, NOW);
    expect(r.notes.join(" ")).toMatch(/past the 182-day entry horizon from 2026-06-01/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  const heldCredit = (shortBidAsk: [number, number], longBidAsk: [number, number], positions: unknown[]) => {
    const s = occ("ABC", "2027-01-15", "P", 91);
    const l = occ("ABC", "2027-01-15", "P", 90);
    const rec: TradeRecord = { v: "v2", kind: "credit", arm: "S", version: "S", label: "DIFFERS", underlying: "ABC", direction: "bullish", spot: 101.5, expiry: "2027-01-15", width: 1, timeExitDay: "2027-01-08",
      setup: { id: "s1", symbol: "ABC", direction: "bullish", score: 7, entry: 101, stop: 99, tp1: 108, mtp: 112, scanDate: TODAY }, legs: [{ symbol: s, side: "sell", strike: 91 }, { symbol: l, side: "buy", strike: 90 }], fees: 0.24, limit: 1 };
    const rows: Row[] = [
      { id: 1, created_at: "2026-12-14T15:00:00Z", action: "xo2_entry", position_id: "p9", status: "new", broker_order_id: "o9", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-12-14T15:10:00Z", action: "xo2_filled", position_id: "p9", status: "filled", broker_order_id: "o9", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.2, maxLoss: 80.24 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "o9", status: "filled" });
    alpaca.getPositions.mockResolvedValue(positions);
    data.fetchOptionSnapshots.mockResolvedValue({ [s]: { latestQuote: { bp: shortBidAsk[0], ap: shortBidAsk[1] } }, [l]: { latestQuote: { bp: longBidAsk[0], ap: longBidAsk[1] } } });
    return { s, l, ...fakeSupabase(rows, []) };
  };

  it("arm S: take profit when the buy-back is at most 50% of the credit; loss limit at 3x", async () => {
    let h = heldCredit([0.1, 0.11], [0.02, 0.03], [{ symbol: occ("ABC", "2027-01-15", "P", 91), qty: "-1", side: "short" }, { symbol: occ("ABC", "2027-01-15", "P", 90), qty: "1", side: "long" }]);
    await runOptionPaperV2(h.client, creds, NOW);
    expect(String(h.inserted.find((x) => x.action === "xo2_exit")!.note)).toMatch(/take profit \(buy-back at 50% of the credit\)/);
    expect(alpaca.placeSpreadOrder.mock.calls[0][1]).toMatchObject({ limitPrice: 0.09 });
    vi.clearAllMocks();
    alpaca.getOrderByClientId.mockResolvedValue(null);
    alpaca.placeSpreadOrder.mockResolvedValue({ id: "o2", status: "new" });
    h = heldCredit([0.7, 0.72], [0.1, 0.11], [{ symbol: occ("ABC", "2027-01-15", "P", 91), qty: "-1", side: "short" }, { symbol: occ("ABC", "2027-01-15", "P", 90), qty: "1", side: "long" }]);
    await runOptionPaperV2(h.client, creds, NOW);
    expect(String(h.inserted.find((x) => x.action === "xo2_exit")!.note)).toMatch(/loss limit \(buy-back at 3x the credit\)/);
  });

  it("arm S: a short leg assigned early (fewer shorts than the test holds, and the stock delivered) is closed and booked, MODELED", async () => {
    const h = heldCredit([0.3, 0.31], [0.05, 0.06], [{ symbol: occ("ABC", "2027-01-15", "P", 90), qty: "1", side: "long" }, { symbol: "ABC", qty: "100", side: "long" }]);
    alpaca.getOptionEvents.mockResolvedValue([{ activity_type: "OPASN", symbol: h.s, qty: "1", date: "2026-12-14" }]);
    data.fetchLatestPrice.mockResolvedValue(90.5);
    await runOptionPaperV2(h.client, creds, NOW);
    const closed = h.inserted.find((x) => x.action === "xo2_closed")!;
    expect(closed.status).toBe("assigned");
    const rec = JSON.parse(String(closed.note).replace(/^[^{]*/, ""));
    // Cost to close: the 91 put's intrinsic at $90.50 (0.50) less the long 90 put's bid (0.05) = 0.45; credit 0.20.
    expect(rec.pnl).toBe(r2((0.2 - 0.45) * 100 - 0.24));
    expect(rec.assignedStock).toMatchObject({ shares: 100, brokerShares: 100 });
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ symbol: h.l, side: "sell", limitPrice: 0.05 });
    expect(alpaca.placeOrder.mock.calls[1][1]).toMatchObject({ symbol: "ABC", side: "sell", qty: 100, type: "market" });
  });

  it("arm S: a short leg missing, with shares in the account but no broker assignment record, is not booked and sells nothing", async () => {
    const h = heldCredit([0.3, 0.31], [0.05, 0.06], [{ symbol: occ("ABC", "2027-01-15", "P", 90), qty: "1", side: "long" }, { symbol: "ABC", qty: "100", side: "long" }]);
    const r = await runOptionPaperV2(h.client, creds, NOW);
    expect(h.inserted.find((x) => x.action === "xo2_closed")).toBeUndefined();
    expect(r.errors.join(" ")).toMatch(/no broker assignment record; not booked/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("an F debit vertical closes at 50% of its max profit, net, before 2:1", async () => {
    const L = occ("ABC", "2027-01-15", "C", 104);
    const S = occ("ABC", "2027-01-15", "C", 105);
    const rec: TradeRecord = { v: "v2", kind: "vertical", arm: "CF", version: "F", underlying: "ABC", direction: "bullish", spot: 101.5, expiry: "2027-01-15", width: 1, timeExitDay: "2027-01-08",
      setup: { id: "s1", symbol: "ABC", direction: "bullish", score: 7, entry: 101, stop: 99, tp1: 108, mtp: 112, scanDate: TODAY }, legs: [{ symbol: L, side: "buy", strike: 104 }, { symbol: S, side: "sell", strike: 105 }], fees: 0.24, limit: 0.3 };
    const rows: Row[] = [
      { id: 1, created_at: "2026-12-14T15:00:00Z", action: "xo2_entry", position_id: "p8", status: "new", broker_order_id: "o8", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-12-14T15:10:00Z", action: "xo2_filled", position_id: "p8", status: "filled", broker_order_id: "o8", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.3, maxLoss: 30.24 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "o8", status: "filled" });
    // Natural 1.20 - 0.50 = 0.70: net 39.76 >= 50% of 69.76, under 2 x 30.24.
    data.fetchOptionSnapshots.mockResolvedValue({ [L]: { latestQuote: { bp: 1.2, ap: 1.22 } }, [S]: { latestQuote: { bp: 0.48, ap: 0.5 } } });
    const { client, inserted } = fakeSupabase(rows, []);
    await runOptionPaperV2(client, creds, NOW);
    expect(String(inserted.find((x) => x.action === "xo2_exit")!.note)).toMatch(/target \(50% of max profit, net\)/);
    expect(alpaca.placeSpreadOrder.mock.calls[0][1]).toMatchObject({ limitPrice: -0.7 });
  });

  const parse = (x: Record<string, unknown>) => JSON.parse(String(x.note).replace(/^[^{]*/, ""));
  const SETUP_REC = { id: "s1", symbol: "ABC", direction: "bullish", score: 7, entry: 101, stop: 99, tp1: 108, mtp: 112, scanDate: TODAY } as const;
  const prevGateRow = (): Row => ({
    id: 1, created_at: "2026-12-14T15:50:00Z", action: "xo2_gate", position_id: "g1", status: "blocked", broker_order_id: null,
    note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:101:99", legs: [], surge: { beyond: true } })}`,
  });

  it("B1: the baseline condor leaves one pass before an early close (Dec 24 closes at 1:00 PM ET: the 12:39 pass)", async () => {
    const legs = [
      { symbol: occ("SPY", "2026-12-24", "P", 99), side: "sell" as const, strike: 99 }, { symbol: occ("SPY", "2026-12-24", "P", 98), side: "buy" as const, strike: 98 },
      { symbol: occ("SPY", "2026-12-24", "C", 101), side: "sell" as const, strike: 101 }, { symbol: occ("SPY", "2026-12-24", "C", 102), side: "buy" as const, strike: 102 },
    ];
    const rec: TradeRecord = { v: "v2", kind: "condor", arm: "B", underlying: "SPY", label: "DIFFERS", legs, expiry: "2026-12-24", width: 1, fees: 0.39, limit: 0.8 };
    const rows: Row[] = [
      { id: 1, created_at: "2026-12-21T15:30:00Z", action: "xo2_entry", position_id: "pc", status: "new", broker_order_id: "oc", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-12-21T15:40:00Z", action: "xo2_filled", position_id: "pc", status: "filled", broker_order_id: "oc", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.8, maxLoss: 20.39 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "oc", status: "filled" });
    alpaca.getPositions.mockResolvedValue(legs.map((l) => ({ symbol: l.symbol, qty: l.side === "buy" ? "1" : "-1", side: l.side === "buy" ? "long" : "short" })));
    // Worth 0.6 to close: no target (half the credit), so only the clock can close it.
    data.fetchOptionSnapshots.mockResolvedValue(Object.fromEntries(legs.map((l) => [l.symbol, { latestQuote: l.side === "sell" ? { bp: 0.34, ap: 0.36 } : { bp: 0.04, ap: 0.06 } }])));
    const early = fakeSupabase(rows, []);
    await runOptionPaperV2(early.client, creds, Date.parse("2026-12-24T17:09:00Z")); // 12:09 PM EST
    expect(early.inserted.find((x) => x.action === "xo2_exit")).toBeUndefined();
    const late = fakeSupabase(rows, []);
    await runOptionPaperV2(late.client, creds, Date.parse("2026-12-24T17:39:00Z")); // 12:39 PM EST
    expect(parse(late.inserted.find((x) => x.action === "xo2_exit")!).exitReason).toBe("time");
  });

  it("B1: a credit spread past its expiry is settled at intrinsic from the expiry close, and the assigned stock is closed", async () => {
    const s91 = occ("ABC", "2026-12-11", "P", 91);
    const l90 = occ("ABC", "2026-12-11", "P", 90);
    const rec: TradeRecord = { v: "v2", kind: "credit", arm: "S", version: "S", underlying: "ABC", direction: "bullish", expiry: "2026-12-11", width: 1, fees: 0.24, limit: 0.2, timeExitDay: "2026-12-04",
      setup: SETUP_REC, legs: [{ symbol: s91, side: "sell", strike: 91 }, { symbol: l90, side: "buy", strike: 90 }] };
    const rows: Row[] = [
      { id: 1, created_at: "2026-11-10T15:00:00Z", action: "xo2_entry", position_id: "px", status: "new", broker_order_id: "ox", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-11-10T15:10:00Z", action: "xo2_filled", position_id: "px", status: "filled", broker_order_id: "ox", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.2, maxLoss: 80.24 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "ox", status: "filled" });
    alpaca.getPositions.mockResolvedValue([{ symbol: "ABC", qty: "100", side: "long" }]);
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? [{ t: "2026-12-11T05:00:00Z", o: 91, h: 91.5, l: 90, c: 90.5, v: 1 }] : []));
    // No broker record yet: wait (the paper mirror's own shares are never sold on the net figure alone).
    const wait = fakeSupabase(rows, []);
    const r0 = await runOptionPaperV2(wait.client, creds, NOW);
    expect(wait.inserted.find((x) => x.action === "xo2_closed")).toBeUndefined();
    expect(r0.errors.join(" ")).toMatch(/waiting for the broker's exercise or assignment record/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    alpaca.getOptionEvents.mockResolvedValue([{ activity_type: "OPASN", symbol: s91, qty: "1", date: "2026-12-11" }]);
    const { client, inserted } = fakeSupabase(rows, []);
    await runOptionPaperV2(client, creds, NOW);
    const closed = inserted.find((x) => x.action === "xo2_closed")!;
    expect(closed.status).toBe("assigned");
    const c = parse(closed);
    expect(c.exitFill).toBe(0.5);
    expect(c.pnl).toBe(r2((0.2 - 0.5) * 100 - 0.24));
    expect(c.assignedStock).toMatchObject({ shares: 100, brokerShares: 100 });
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ symbol: "ABC", side: "sell", qty: 100, type: "market" });
    // No wing shadow on an S spread (review round 3, item 2).
    expect(inserted.filter((x) => x.action === "xo2_wing")).toHaveLength(0);
  });

  it("B1: a single past expiry out of the money is settled at $0, with no stock and no endless 'quotes missing'", async () => {
    const sym = occ("ABC", "2026-12-11", "C", 107);
    const rec: TradeRecord = { v: "v2", kind: "single", arm: "B", underlying: "ABC", direction: "bullish", expiry: "2026-12-11", setup: SETUP_REC, legs: [{ symbol: sym, side: "buy", strike: 107 }], fees: 0.0965, limit: 0.21, timeExitDay: "2026-12-09" };
    const rows: Row[] = [
      { id: 1, created_at: "2026-11-20T15:00:00Z", action: "xo2_entry", position_id: "ps", status: "new", broker_order_id: "os", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 2, created_at: "2026-11-20T15:10:00Z", action: "xo2_filled", position_id: "ps", status: "filled", broker_order_id: "os", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.21, maxLoss: 21.1 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "os", status: "filled" });
    data.fetchOptionSnapshots.mockResolvedValue({});
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? [{ t: "2026-12-11T05:00:00Z", o: 100, h: 101, l: 99, c: 100, v: 1 }] : []));
    const { client, inserted } = fakeSupabase(rows, []);
    const r = await runOptionPaperV2(client, creds, NOW);
    const closed = inserted.find((x) => x.action === "xo2_closed")!;
    expect(closed.status).toBe("expired");
    expect(parse(closed).pnl).toBe(r2(-0.21 * 100 - 0.0965));
    expect(r.errors.join(" ")).not.toMatch(/quotes missing/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("A3.4-R1 2b: a contract this test holds short blocks a long entry as opposite, holder the arm", async () => {
    const c104 = occ("ABC", "2027-01-15", "C", 104);
    const c105 = occ("ABC", "2027-01-15", "C", 105);
    const rec: TradeRecord = { v: "v2", kind: "credit", arm: "S", version: "S", underlying: "XYZ", direction: "bearish", expiry: "2027-01-15", width: 1, fees: 0.24, limit: 0.3, timeExitDay: "2027-01-08",
      legs: [{ symbol: c104, side: "sell", strike: 104 }, { symbol: c105, side: "buy", strike: 105 }] };
    const rows: Row[] = [prevGateRow(),
      { id: 2, created_at: "2026-12-14T15:00:00Z", action: "xo2_entry", position_id: "po", status: "new", broker_order_id: "oo", note: `${V2.tag} ${JSON.stringify(rec)}` },
      { id: 3, created_at: "2026-12-14T15:10:00Z", action: "xo2_filled", position_id: "po", status: "filled", broker_order_id: "oo", note: `${V2.tag} ${JSON.stringify({ ...rec, entryFill: 0.3, maxLoss: 70.24 })}` },
    ];
    alpaca.getOrder.mockResolvedValue({ id: "oo", status: "filled" });
    alpaca.getPositions.mockResolvedValue([{ symbol: c104, qty: "-1", side: "short" }, { symbol: c105, qty: "1", side: "long" }]);
    const { client, inserted } = fakeSupabase(rows, [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    const ov = inserted.filter((x) => x.action === "xo2_block" && x.status === "overlap").map(parse);
    expect(ov.map((x) => [x.arm, x.overlapKind, x.overlapHolder])).toEqual([["C", "opposite", "S"], ["CF", "opposite", "S"]]);
  });

  it("item 3: a credit entry re-sent at natural takes the combo bid rounded down", async () => {
    const s91 = occ("ABC", "2027-01-15", "P", 91);
    const l90 = occ("ABC", "2027-01-15", "P", 90);
    const rec: TradeRecord = { v: "v2", kind: "credit", arm: "S", version: "S", underlying: "ABC", direction: "bullish", expiry: "2027-01-15", width: 1, fees: 0.24, limit: 0.25, fillAt: "natural", cap: null, attempt: 1,
      setup: SETUP_REC, legs: [{ symbol: s91, side: "sell", strike: 91 }, { symbol: l90, side: "buy", strike: 90 }] };
    const rows: Row[] = [{ id: 1, created_at: "2026-12-14T15:50:00Z", action: "xo2_entry", position_id: "pr", status: "new", broker_order_id: "or", note: `${V2.tag} ${JSON.stringify(rec)}` }];
    alpaca.getOrder.mockResolvedValueOnce({ id: "or", status: "new" }).mockResolvedValue({ id: "or", status: "canceled" });
    alpaca.cancelOrder.mockResolvedValue(undefined);
    data.fetchOptionSnapshots.mockResolvedValue({ [s91]: { latestQuote: { bp: 0.305, ap: 0.32 } }, [l90]: { latestQuote: { bp: 0.05, ap: 0.06 } } });
    const { client } = fakeSupabase(rows, []);
    await runOptionPaperV2(client, creds, NOW);
    // 0.305 - 0.06 = 0.245: a credit floors to 0.24 (a ceiling would ask 0.25, more than the market's bid).
    expect(alpaca.placeSpreadOrder.mock.calls[0][1]).toMatchObject({ limitPrice: -0.24 });
  });

  it("arm S opens a bull put spread as a credit: sell to open the short put, buy to open the long, negative limit", async () => {
    const puts: Quote[] = [92, 91, 90, 89].map((k, i) => ({ symbol: occ("ABC", "2027-01-15", "P", k), strike: k, expiry: "2027-01-15", type: "put" as const, bid: [0.75, 0.6, 0.4, 0.3][i], ask: [0.76, 0.61, 0.41, 0.31][i], delta: -0.1, iv: 0.3, volume: 0 }));
    const all = [...CHAIN, ...puts];
    data.fetchOptionSnapshots.mockResolvedValue(Object.fromEntries(all.map((q) => [q.symbol, { ...snapOf(q), impliedVolatility: q.iv ?? undefined }])));
    alpaca.listOptionContracts.mockResolvedValue(all.map((q) => ({ symbol: q.symbol, open_interest: "500" })));
    // 25 sessions of daily closes moving 0.5% a day: realized volatility well under the legs' 30% implied.
    const daily25: Bar[] = priorDays(TODAY, 25).map((d, i) => ({ t: `${d}T05:00:00Z`, o: 100, h: 101, l: 99, c: i % 2 ? 100.5 : 100, v: 2600 }));
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? daily25 : [...history, ...todayBars]));
    const { client, inserted } = fakeSupabase([prevGateRow()], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    const sRow = inserted.find((x) => x.action === "xo2_entry" && x.status === "sending" && parse(x).arm === "S");
    expect(sRow, JSON.stringify(inserted.filter((x) => String(x.note).includes('"arm":"S"')).map((x) => parse(x).reason))).toBeDefined();
    const call = alpaca.placeSpreadOrder.mock.calls.find((c: unknown[]) => (c[1] as { legs: { symbol: string }[] }).legs.some((l) => l.symbol.includes("P")))![1] as { limitPrice: number; legs: { side: string; positionIntent: string }[] };
    expect(call.limitPrice).toBeLessThan(0);
    expect(call.legs.map((l) => l.positionIntent)).toEqual(["sell_to_open", "buy_to_open"]);
  });

  it("A4.1: an ex-dividend date inside the hold blocks the F call entry; the baseline arms are unaffected", async () => {
    data.fetchCashDividendExDates.mockResolvedValue(["2026-12-31"]);
    const { client, inserted } = fakeSupabase([prevGateRow()], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    const exd = inserted.filter((x) => x.action === "xo2_block" && /ex-dividend 2026-12-31 inside the hold/.test(String(x.note))).map(parse);
    expect(exd.map((x) => x.arm)).toEqual(expect.arrayContaining(["BF", "CF"]));
    expect(alpaca.placeOrder.mock.calls.map((c: unknown[]) => (c[1] as { symbol: string }).symbol)).toContain(occ("ABC", "2027-01-15", "C", 104));
  });

  it("the weekly condor enters in arm B on Monday at the mid credit; condor-F logs its block when nothing fits the cap", async () => {
    const W = "2026-12-18";
    const wk: Quote[] = [[99, "P", 0.5, 0.52], [98, "P", 0.1, 0.12], [101, "C", 0.5, 0.52], [102, "C", 0.1, 0.12]].map(([k, t, b, a]) => ({ symbol: occ("SPY", W, t as "C" | "P", k as number), strike: k as number, expiry: W, type: (t === "C" ? "call" : "put") as "call" | "put", bid: b as number, ask: a as number, delta: null, iv: 0.2, volume: 10 }));
    data.fetchLatestPrice.mockResolvedValue(100);
    data.fetchOptionSnapshots.mockImplementation(async (a: { underlying?: string; filters?: Record<string, string> }) =>
      (a.underlying === "SPY" && a.filters?.expiration_date === W ? Object.fromEntries(wk.map((q) => [q.symbol, snapOf(q)])) : {}));
    const { client, inserted } = fakeSupabase([], []);
    await runOptionPaperV2(client, creds, NOW);
    const c = alpaca.placeSpreadOrder.mock.calls.map((x: unknown[]) => x[1] as { limitPrice: number; legs: { symbol: string }[] });
    expect(c).toHaveLength(1);
    expect(c[0].limitPrice).toBe(-0.8);
    expect(c[0].legs).toHaveLength(4);
    expect(parse(inserted.find((x) => x.action === "xo2_entry" && x.status === "sending")!).arm).toBe("B");
    const fBlocks = inserted.filter((x) => x.action === "xo2_block" && String(x.note).includes('"version":"F"') && String(x.note).includes('"underlying":"SPY"')).map(parse);
    expect(fBlocks.map((x) => x.arm)).toEqual(["AF", "BF"]);
  });

  it("B2: reads are bounded; old gate and block rows are never read with their notes, and a plan first seen before the window is not traded", async () => {
    const oldGate: Row = { id: 1, created_at: "2026-10-01T15:00:00Z", action: "xo2_gate", position_id: "og", status: "blocked", broker_order_id: null, note: `${V2.tag} {"underlying":"OLD"}` };
    const oldBlock: Row = { id: 2, created_at: "2026-10-01T15:00:00Z", action: "xo2_block", position_id: "ob", status: "blocked", broker_order_id: null, note: `${V2.tag} {"underlying":"OLD"}` };
    // A repeat inside the window whose first appearance is older than the window: its 5 sessions are over.
    const repeat: Row = {
      id: 3, created_at: "2026-12-11T15:00:00Z", action: "xo2_setup", position_id: "rp", status: "repeat", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "QQQ", setupKey: "QQQ:bullish:101:99", direction: "bullish", legs: [], signal: "Execute", band: "7-9", setup: { ...SETUP_REC, symbol: "QQQ", scanDate: "2026-12-11" } })}`,
    };
    const { client, inserted, selects } = fakeSupabase([oldGate, oldBlock, repeat], []);
    await runOptionPaperV2(client, creds, NOW);
    expect(inserted.filter((x) => x.action === "xo2_gate")).toHaveLength(0);
    const withNotes = selects.filter((x) => x.cols.includes("note"));
    expect(withNotes.length).toBeGreaterThan(0);
    for (const q of withNotes) expect(q.filters.some((f) => /created_at>=|position_id in|symbol in|action=xo2_closed/.test(f))).toBe(true);
    expect(selects.some((q) => !q.cols.includes("note") && q.filters.includes("action in"))).toBe(true);
  });

  it("A2(b): a setup whose TP1 is first seen touched on this pass is not entered on the same pass", async () => {
    // Today's 11:00 bar reaches TP1 (108); price then pulls back but stays beyond the opening range.
    const touched = sessionBars(TODAY, 6, (i) => (i < 2 ? { h: 101, l: 99, v: 200 } : i === 3 ? { h: 108.2, l: 100.5, c: 101.5, v: 200 } : { h: 102, l: 100.5, c: 101.5, v: 200 }));
    data.fetchBarsBatch.mockImplementation(async (syms: string[], tf: string) => new Map(syms.map((s) => [s, tf === "1Day" ? [] : touched])));
    data.fetchBars.mockImplementation(async (_s: string, tf: string) => (tf === "1Day" ? daily : [...history, ...touched]));
    const plan: Row = {
      id: 2, created_at: "2026-12-14T15:05:00Z", action: "xo2_setup", position_id: "sp", status: "first", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:101:99", direction: "bullish", legs: [], signal: "Execute", band: "7-9", setup: SETUP_REC })}`,
    };
    const { client, inserted } = fakeSupabase([prevGateRow(), plan], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    expect(parse(inserted.find((x) => x.action === "xo2_stockr")!).stockR).toMatchObject({ hit: "tp1" });
    expect(inserted.filter((x) => x.action === "xo2_entry" && x.status === "sending" && parse(x).setupKey === "ABC:bullish:101:99")).toHaveLength(0);
  });

  it("item 2: the broker's positions are read once, before this pass sends any order", async () => {
    const { client } = fakeSupabase([prevGateRow()], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    expect(alpaca.getPositions).toHaveBeenCalledTimes(1);
    expect(alpaca.getPositions.mock.invocationCallOrder[0]).toBeLessThan(alpaca.placeOrder.mock.invocationCallOrder[0]);
  });

  it("item 6: the stock-R shadow reads 15-minute bars only for days whose daily bar reached the stop or TP1, and today", async () => {
    const plan: Row = {
      id: 5, created_at: "2026-12-09T16:00:00Z", action: "xo2_setup", position_id: "sp", status: "first", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "QQQ", setupKey: "QQQ:bullish:101:99", direction: "bullish", legs: [], signal: "Watch", setup: { ...SETUP_REC, symbol: "QQQ", scanDate: "2026-12-09" } })}`,
    };
    const dailyQ: Bar[] = ["2026-12-09", "2026-12-10", "2026-12-11"].map((d, i) => ({ t: `${d}T05:00:00Z`, o: 100, h: i === 1 ? 108.5 : 102, l: 99.5, c: 100, v: 1 }));
    data.fetchBarsBatch.mockImplementation(async (_s: string[], tf: string, start: Date) => {
      if (tf === "1Day") return new Map([["QQQ", dailyQ]]);
      const d = nyDateOf(start.getTime() + 8 * 3600_000);
      return new Map([["QQQ", d === "2026-12-10" ? sessionBars("2026-12-10", 26, (i) => (i === 10 ? { h: 108.2, l: 104 } : {})) : []]]);
    });
    const { client, inserted } = fakeSupabase([plan], []);
    await runOptionPaperV2(client, creds, NOW);
    const days15 = data.fetchBarsBatch.mock.calls.filter((c: unknown[]) => c[1] === "15Min").map((c: unknown[]) => nyDateOf((c[2] as Date).getTime() + 8 * 3600_000));
    expect(days15).toEqual(["2026-12-10"]);
    expect(parse(inserted.find((x) => x.action === "xo2_stockr")!).stockR).toMatchObject({ hit: "tp1" });
  });

  it("A4.1 / A4.2: an earnings date from Yahoo inside the hold blocks the F and S entries; baseline arms are unaffected; dates are logged", async () => {
    earn.fetchEarningsDates.mockResolvedValue(["2027-01-05"]);
    const { client, inserted } = fakeSupabase([prevGateRow()], [SETUP]);
    await runOptionPaperV2(client, creds, NOW);
    const blocked = inserted.filter((x) => x.action === "xo2_block" && /earnings 2027-01-05 inside the hold/.test(String(x.note))).map(parse);
    expect(blocked.map((x) => x.arm)).toEqual(expect.arrayContaining(["BF", "CF"]));
    expect(blocked[0].dates).toMatchObject({ earnings: ["2027-01-05"], flagged: false });
    expect(inserted.some((x) => x.action === "xo2_entry" && parse(x).arm === "C")).toBe(true);
  });
});

describe("A3 and A4 helpers", () => {
  const P = (k: number, bid: number, ask: number, iv = 0.3): Quote => ({ symbol: occ("ABC", "2027-01-15", "P", k), strike: k, expiry: "2027-01-15", type: "put", bid, ask, delta: -0.1, iv, volume: 0 });
  const Cq = (k: number, bid: number, ask: number, iv = 0.3): Quote => ({ symbol: occ("ABC", "2027-01-15", "C", k), strike: k, expiry: "2027-01-15", type: "call", bid, ask, delta: 0.1, iv, volume: 0 });

  it("terms, time exits, horizon, weekly expiry, expected move, realized vol, relative rule B", () => {
    expect(termOf({})).toEqual({ min: 7, max: 45, pref: 30 });
    expect(termOf({ version: "F" })).toEqual({ min: 30, max: 45, pref: 30 });
    expect(termOf({ version: "S" })).toEqual({ min: 30, max: 45, pref: 35 });
    expect(timeExitFor({ version: "F" }, "2027-01-15")).toBe("2027-01-08");
    expect(timeExitFor({}, "2027-01-15")).toBe("2027-01-13");
    expect(inHorizon("2026-12-16", "2027-06-15")).toBe(true);
    expect(inHorizon("2026-12-16", "2027-06-16")).toBe(false);
    expect(inHorizon("2026-12-16", "2026-12-15")).toBe(false);
    expect(weeklyExpiry("2026-12-14")).toBe("2026-12-18");
    expect(weeklyExpiry("2026-12-21")).toBe("2026-12-24"); // Christmas Friday: the Thursday
    expect(expectedMove(100, 0.3, 365)).toBe(30);
    expect(expectedMove(100, null, 30)).toBeNull();
    const alt = Array.from({ length: 21 }, (_, i): Bar => ({ t: `2026-11-${String(i + 1).padStart(2, "0")}T21:00:00Z`, o: 100, h: 101, l: 99, c: i % 2 ? 101 : 100, v: 1 }));
    expect(realizedVol(alt.slice(1))).toBeNull();
    expect(realizedVol(alt)!).toBeGreaterThan(0.15);
    expect(relativeRuleB(0.32, 0.28)).toEqual({ ok: true, ratio: 0.125 });
    expect(relativeRuleB(0.32, 0.2).ok).toBe(false);
    expect(relativeRuleB(0.32, 0).ok).toBe(false);
  });

  it("A3 on chooseStructure: no option-volume minimum, rule B relative", () => {
    const thin = CHAIN.map((q) => ({ ...q, volume: 0 }));
    const base = chooseStructure({ kind: "single", type: "call", spot: 101.5, tp1: 108, quotes: thin, openInterest: OI, today: TODAY, cap: Infinity, fillAt: "natural" });
    expect("reason" in base && base.reason).toMatch(/option volume 0/);
    const c = chooseStructure({ kind: "single", type: "call", spot: 101.5, tp1: 108, quotes: thin, openInterest: OI, today: TODAY, cap: Infinity, fillAt: "natural", a3: true });
    expect("legs" in c && c.legs[0].strike).toBe(104);
    const v = chooseStructure({ kind: "vertical", type: "call", spot: 101.5, tp1: 108, quotes: thin, openInterest: OI, today: TODAY, cap: Infinity, fillAt: "natural", a3: true });
    expect("legs" in v && v.legs.map((l) => l.strike)).toEqual([104, 105]);
    expect("relB" in v && v.relB).toBe(0.125);
  });

  it("arm S: the short put is the first strike outside the 1-SD move; implied must beat realized; rule B relative", () => {
    // 32 days at 30% IV on $100: a move of 8.88, so the short is the 91 put and the long the 90.
    const puts = [P(95, 1.5, 1.52), P(94, 1.2, 1.22), P(93, 0.95, 0.97), P(92, 0.75, 0.77), P(91, 0.6, 0.61), P(90, 0.4, 0.41)];
    const oi = new Map(puts.map((q) => [q.symbol, 500]));
    const r = chooseCredit({ direction: "bullish", spot: 100, quotes: puts, openInterest: oi, today: TODAY, rv: 0.2, stop: 95 });
    expect("legs" in r && r.legs).toEqual([{ symbol: occ("ABC", "2027-01-15", "P", 91), side: "sell", strike: 91 }, { symbol: occ("ABC", "2027-01-15", "P", 90), side: "buy", strike: 90 }]);
    if (!("legs" in r)) throw new Error("no pick");
    expect(r.limit).toBe(0.19);
    expect(r.maxLoss).toBe(r2((1 - 0.19) * 100 + roundTripFees(2)));
    expect(r.breakeven).toBe(90.81);
    expect(r.beyondStop).toBe(true);
    const hot = chooseCredit({ direction: "bullish", spot: 100, quotes: puts, openInterest: oi, today: TODAY, rv: 0.35, stop: 95 });
    expect("reason" in hot && hot.reason).toMatch(/not above 20-day realized/);
    const wide = chooseCredit({ direction: "bullish", spot: 100, quotes: puts.map((q) => (q.strike === 91 ? { ...q, ask: 0.9 } : q)), openInterest: oi, today: TODAY, rv: 0.2, stop: 95 });
    expect("reason" in wide && wide.reason).toMatch(/relative rule B/);
  });

  it("condor-F: shorts outside the 1-SD move on each side, one-strike wings, inside the cap", () => {
    const q = [P(92, 0.75, 0.77), P(91, 0.6, 0.61), P(90, 0.4, 0.41), Cq(108, 0.75, 0.77), Cq(109, 0.6, 0.61), Cq(110, 0.4, 0.41)];
    const ic = chooseCondorF(100, q, TODAY, 100);
    if ("reason" in ic) throw new Error(ic.reason);
    expect([ic.shortPut.strike, ic.longPut.strike, ic.shortCall.strike, ic.longCall.strike]).toEqual([91, 90, 109, 110]);
    expect(ic.expiry).toBe("2027-01-15");
    expect("reason" in chooseCondorF(100, q, TODAY, 50)).toBe(true);
  });
});
