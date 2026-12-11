import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";

const { alpaca, data, kill } = vi.hoisted(() => ({
  alpaca: { cancelOrder: vi.fn(), getAsset: vi.fn(), getOrder: vi.fn(), getOrderByClientId: vi.fn(), listOptionContracts: vi.fn(), placeOrder: vi.fn(), placeSpreadOrder: vi.fn() },
  data: { fetchBars: vi.fn(), fetchBarsBatch: vi.fn(), fetchLatestPrice: vi.fn(), fetchOptionSnapshots: vi.fn() },
  kill: { tradingDisabled: vi.fn(() => false) },
}));
vi.mock("@/lib/brokers/alpaca", () => alpaca);
vi.mock("@/lib/data/alpaca", () => data);
vi.mock("@/lib/trade/kill-switch", () => kill);

import {
  V2, allLegsUnbid, armCap, eligibility, planKey, liveCap, bsValue, netFillOf, toQuotes, chooseCondor, chooseStructure, condorWings, inRegularSession, netPnl, preTradeBlock, quoteTick, roundTripFees,
  runOptionPaperV2, scoreBand, stockROutcome, surgeStock, tradingDaysBefore, type Book, type Quote, type TradeRecord,
} from "@/lib/brokers/option-paper-test";
import { isTradingDay } from "@/lib/market/calendar";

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
  const empty = (): Book => ({ realised: { A: 0, B: 0, C: 0 }, open: [], closed: [] });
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
function fakeSupabase(rows: Row[], scans: Record<string, unknown>[]) {
  const inserted: Record<string, unknown>[] = [];
  const builder = (table: string) => {
    const result = () => (table === "daily_scans" ? { data: scans, error: null } : { data: rows, error: null });
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order"]) b[m] = () => b;
    b.range = () => Promise.resolve(result());
    b.then = (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res);
    b.insert = (r: Record<string, unknown>) => { inserted.push(r); return Promise.resolve({ error: null }); };
    return b;
  };
  return { client: { from: builder } as unknown as SupabaseClient, inserted };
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

  it("second consecutive pass: every structure and arm logged; arms B and C bought, arm A blocked", async () => {
    const prevGate: Row = {
      id: 1, created_at: "2026-12-14T15:50:00Z", action: "xo2_gate", position_id: "g1", status: "blocked", broker_order_id: null,
      note: `${V2.tag} ${JSON.stringify({ v: "v2", kind: "single", arm: "A", underlying: "ABC", setupKey: "ABC:bullish:101:99", legs: [], surge: { beyond: true } })}`,
    };
    const { client, inserted } = fakeSupabase([prevGate], [SETUP]);
    const r = await runOptionPaperV2(client, creds, NOW);
    expect(r.errors).toEqual([]);
    expect(inserted.find((x) => x.action === "xo2_gate")!.status).toBe("pass");
    // Arm B at the mid: the 107 call and the 106/107 spread.
    expect(alpaca.placeOrder).toHaveBeenCalledTimes(2);
    expect(alpaca.placeOrder.mock.calls[0][1]).toMatchObject({ symbol: occ("ABC", "2027-01-15", "C", 107), side: "buy", limitPrice: 0.21 });
    // Arm C, uncapped, at the natural side: the call closest to the money that passes (104, at its 1.02 ask).
    expect(alpaca.placeOrder.mock.calls[1][1]).toMatchObject({ symbol: occ("ABC", "2027-01-15", "C", 104), side: "buy", limitPrice: 1.02 });
    // A2: one open position per name per arm, so the vertical is logged as held in B and C.
    expect(alpaca.placeSpreadOrder).not.toHaveBeenCalled();
    const held = inserted.filter((x) => x.action === "xo2_block" && x.status === "held");
    expect(held.map((x) => JSON.parse(String(x.note).slice(String(x.note).indexOf("{"))).arm)).toEqual(["B", "C"]);
    const cRow = inserted.find((x) => x.action === "xo2_entry" && String(x.note).includes('"arm":"C"'))!;
    expect(String(cRow.note)).toMatch(/"label":"DIFFERS"/);
    expect(String(cRow.note)).toMatch(/"fillAt":"natural"/);
    const blocks = inserted.filter((x) => x.action === "xo2_block" && x.status === "blocked" && !String(x.note).includes('"kind":"condor"'));
    expect(blocks).toHaveLength(2);
    expect(blocks.every((b) => String(b.note).includes('"arm":"A"'))).toBe(true);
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
});
