import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const { alpaca, data } = vi.hoisted(() => ({
  alpaca: { cancelOrder: vi.fn(), getOrder: vi.fn(), getOrderByClientId: vi.fn(), placeOrder: vi.fn(), placeSpreadOrder: vi.fn() },
  data: { fetchLatestPrice: vi.fn(), fetchOptionSnapshots: vi.fn() },
}));
vi.mock("@/lib/brokers/alpaca", () => alpaca);
vi.mock("@/lib/data/alpaca", () => data);

import { allLegsUnbid, etClock, inRegularSession, chooseCondor, chooseDebitSpread, chooseLongOption, exitReason, markValue, netFillOf, runIcExperiment, XIC, type Quote, type TradeRecord } from "@/lib/brokers/ic-experiment";

const q = (strike: number, bid: number, ask: number, cp: "C" | "P" = "P", delta: number | null = null): Quote => ({
  symbol: `SPY261218${cp}${String(strike * 1000).padStart(8, "0")}`, strike, bid, ask, delta,
});

describe("chooseCondor", () => {
  const puts = [q(95, 0.1, 0.12), q(96, 0.3, 0.32), q(97, 0.55, 0.57), q(98, 0.9, 0.92)];
  const calls = [q(102, 0.9, 0.92, "C"), q(103, 0.55, 0.57, "C"), q(104, 0.3, 0.32, "C"), q(105, 0.1, 0.12, "C")];
  it("takes the farthest shorts whose mid credit keeps max loss at $25 or less", () => {
    const c = chooseCondor(100, puts, calls, 1)!;
    // 97/96 + 103/104: credit 0.25 + 0.25 = 0.50 < 0.75; 98/97 + 102/103: 0.35 + 0.35 = 0.70 < 0.75 → none qualify.
    expect(c).toBeNull();
    const rich = chooseCondor(100, [...puts.slice(0, 3), q(98, 1.2, 1.22)], [q(102, 1.2, 1.22, "C"), ...calls.slice(1)], 1)!;
    // 98/102 pays 1.30, more than the $1 width (a bad quote), so it is refused; 97/102 and 98/103 tie
    // at 2% and $0.90: the lower short put wins.
    expect([rich.shortPut.strike, rich.shortCall.strike]).toEqual([97, 102]);
    expect(rich.midCredit).toBeCloseTo(0.9, 6);
    expect((rich.width - rich.midCredit) * 100).toBeLessThanOrEqual(25);
  });
  it("refuses a pair whose natural credit is not above zero, and bad inputs", () => {
    const wide = [q(97, 0.0, 2), q(98, 0.1, 3)];
    expect(chooseCondor(100, wide, [q(102, 0.1, 3, "C"), q(103, 0, 2, "C")], 1)).toBeNull();
    expect(chooseCondor(NaN, puts, calls, 1)).toBeNull();
    expect(chooseCondor(100, puts, calls, 0)).toBeNull();
  });
});

describe("comparators", () => {
  it("long option: nearest OTM strike with mid at most $0.25", () => {
    const calls = [q(100, 1, 1.1, "C"), q(101, 0.3, 0.34, "C"), q(102, 0.2, 0.24, "C"), q(103, 0.05, 0.07, "C")];
    expect(chooseLongOption(100.5, calls, "call")!.strike).toBe(102);
    expect(chooseLongOption(100.5, [q(101, 0.5, 0.6, "C")], "call")).toBeNull();
  });
  it("debit spread: one step wide, long nearest spot with mid debit at most $0.25", () => {
    const puts = [q(97, 0.1, 0.12), q(98, 0.2, 0.22), q(99, 0.5, 0.52), q(100, 0.9, 0.92)];
    const d = chooseDebitSpread(100.2, puts, "put", 1)!;
    // 100/99 = 0.40 too dear; 99/98 = 0.30 too dear; 98/97 = 0.10.
    expect([d.long.strike, d.short.strike]).toEqual([98, 97]);
    expect(d.midDebit).toBeCloseTo(0.1, 6);
  });
});

describe("markValue and exitReason", () => {
  const legs = [
    { symbol: "SP", side: "sell" as const, strike: 98 },
    { symbol: "LP", side: "buy" as const, strike: 97 },
  ];
  const m = new Map<string, Quote>([["SP", { symbol: "SP", strike: 98, bid: 0.4, ask: 0.5, delta: null }], ["LP", { symbol: "LP", strike: 97, bid: 0.1, ask: 0.2, delta: null }]]);
  it("IC closing debit at mid and natural", () => {
    expect(markValue("IC", legs, m, "mid")).toBeCloseTo(0.3, 9);
    expect(markValue("IC", legs, m, "natural")).toBeCloseTo(0.4, 9);
    expect(markValue("IC", legs, new Map(), "mid")).toBeNull();
  });
  it("IC exits: target at half the credit, stop at half the max loss, Friday 3 PM time exit", () => {
    expect(exitReason("IC", 0.8, 20, 0.4, "2026-12-15", 700)).toBe("target");
    expect(exitReason("IC", 0.8, 20, 0.9, "2026-12-15", 700)).toBe("stop"); // loss $10 = 50% of $20
    expect(exitReason("IC", 0.8, 20, 0.85, "2026-12-15", 700)).toBeNull();
    expect(exitReason("IC", 0.8, 20, 0.85, XIC.timeExitDay, 15 * 60 + 9)).toBe("time");
  });
  it("long exits: double, half, time", () => {
    expect(exitReason("LC", 0.2, 20, 0.4, "2026-12-15", 700)).toBe("target");
    expect(exitReason("LC", 0.2, 20, 0.1, "2026-12-15", 700)).toBe("stop");
    expect(exitReason("CDS", 0.2, 20, 0.15, "2026-12-15", 700)).toBeNull();
  });
});

// --- runner ---
type Row = Record<string, unknown> & { id: number; created_at: string; action: string; position_id: string };
function fakeDb(rows: Row[]) {
  const supabase = {
    from: () => ({
      select: () => ({ eq: () => ({ in: (_c: string, acts: string[]) => ({ order: () => ({ range: async (f: number, t: number) => ({ data: rows.filter((r) => acts.includes(String(r.action))).slice(f, t + 1).map((r) => ({ ...r })), error: null }) }) }) }) }),
      insert: async (r: Row) => { rows.push({ ...r, id: rows.length + 1, created_at: new Date(now).toISOString() }); return { error: null }; },
    }),
  } as unknown as SupabaseClient;
  return supabase;
}
let now = Date.parse("2026-12-14T15:09:00Z"); // Mon 10:09 AM ET
const paper = { mode: "paper", key: "k", secret: "s" } as never;

function chain(): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  const add = (cp: "C" | "P", k: number, bp: number, ap: number) => { s[`SPY261218${cp}${String(k * 1000).padStart(8, "0")}`] = { latestQuote: { bp, ap }, greeks: { delta: cp === "P" ? -0.3 : 0.3 } }; };
  add("P", 96, 0.1, 0.12); add("P", 97, 0.3, 0.32); add("P", 98, 0.7, 0.72); add("P", 99, 1.6, 1.62);
  add("C", 102, 0.7, 0.72, ); add("C", 103, 0.3, 0.32); add("C", 104, 0.1, 0.12); add("C", 101, 1.6, 1.62);
  return s;
}

describe("runIcExperiment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    now = Date.parse("2026-12-14T15:09:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    data.fetchLatestPrice.mockResolvedValue(100);
    data.fetchOptionSnapshots.mockImplementation(async (a: { underlying?: string; symbols?: string[] }) => {
      if (a.symbols) return Object.fromEntries(Object.entries(chain()).filter(([k]) => a.symbols!.includes(k)));
      return a.underlying === "SPY" ? chain() : {};
    });
    alpaca.getOrderByClientId.mockResolvedValue(null);
    let n = 0;
    alpaca.placeSpreadOrder.mockImplementation(async () => ({ id: `o${++n}`, status: "new" }));
    alpaca.placeOrder.mockImplementation(async () => ({ id: `s${++n}`, status: "new" }));
  });

  it("refuses a non-paper account and days outside the batch", async () => {
    const rows: Row[] = [];
    expect((await runIcExperiment(fakeDb(rows), { mode: "live" } as never, now)).notes).toEqual(["not paper: refused"]);
    await runIcExperiment(fakeDb(rows), paper, Date.parse("2026-12-11T15:09:00Z"));
    expect(rows).toHaveLength(0);
  });

  it("places the condor at a negative (credit) limit and logs the comparators; other underlyings log skips", async () => {
    const rows: Row[] = [];
    await runIcExperiment(fakeDb(rows), paper, now);
    const icCall = alpaca.placeSpreadOrder.mock.calls.find((c) => c[1].legs.length === 4)!;
    // 98/97 put spread 0.40 + 102/103 call spread 0.40 = 0.80 >= 0.75; credit-above-width pairs (99/101) are refused.
    expect(icCall[1].limitPrice).toBeCloseTo(-0.8, 9);
    expect(icCall[1].legs.map((l: { positionIntent: string }) => l.positionIntent)).toEqual(["sell_to_open", "buy_to_open", "sell_to_open", "buy_to_open"]);
    // Long call 103 (mid 0.31 > 0.25) refused; 104 (0.11) taken at a positive limit.
    expect(alpaca.placeOrder.mock.calls.some((c) => c[1].symbol.endsWith("C00104000") && c[1].limitPrice === 0.11 && c[1].side === "buy")).toBe(true);
    expect(rows.filter((r) => r.action === "xic_skip" && String(r.note).includes('"underlying":"IWM"'))).toHaveLength(5);
    // A second pass the same day places nothing new while the orders work.
    const before = alpaca.placeSpreadOrder.mock.calls.length + alpaca.placeOrder.mock.calls.length;
    alpaca.getOrder.mockResolvedValue({ id: "x", status: "new" });
    await runIcExperiment(fakeDb(rows), paper, now + 5 * 60000);
    expect(alpaca.placeSpreadOrder.mock.calls.length + alpaca.placeOrder.mock.calls.length).toBe(before);
    expect(alpaca.cancelOrder).not.toHaveBeenCalled();
  });

  it("re-sends an unfilled entry once at the new mid less 2 cents, then gives up", async () => {
    const rows: Row[] = [];
    await runIcExperiment(fakeDb(rows), paper, now);
    alpaca.getOrder.mockResolvedValue({ id: "x", status: "canceled" });
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    const retry = alpaca.placeSpreadOrder.mock.calls.filter((c) => c[1].legs.length === 4);
    expect(retry).toHaveLength(2);
    expect(retry[1][1].limitPrice).toBeCloseTo(-0.78, 9);
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    expect(alpaca.placeSpreadOrder.mock.calls.filter((c) => c[1].legs.length === 4)).toHaveLength(2);
    expect(rows.some((r) => r.action === "xic_skip" && String(r.note).includes('"no fill"'))).toBe(true);
  });

  it("logs a fill with max loss and slippage, closes at the target, and books P&L in dollars and R", async () => {
    const rows: Row[] = [];
    await runIcExperiment(fakeDb(rows), paper, now);
    const ic = rows.find((r) => r.action === "xic_entry" && r.broker_order_id && String(r.note).includes('"structure":"IC"'))!;
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === ic.broker_order_id ? { id, status: "filled", filled_avg_price: "-0.79", filled_qty: "1", filled_at: "t" } : { id, status: "pending_cancel" }));
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    const rec = (r: Row) => JSON.parse(String(r.note).slice(String(r.note).indexOf("{")));
    const filled = rec(rows.find((r) => r.action === "xic_filled")!);
    expect(filled.entryFill).toBe(0.79);
    expect(filled.maxLoss).toBe(21);
    expect(filled.slippage).toBe(1); // mid 0.80, filled 0.79: $1 worse
    // Comparators whose cancel never settled were never re-sent beside a live order.
    expect(alpaca.placeOrder.mock.calls.filter((c) => String(c[1].clientOrderId).endsWith("-e2"))).toHaveLength(0);
    // Prices collapse: the debit to close at mid falls under half the credit.
    data.fetchOptionSnapshots.mockImplementation(async (a: { symbols?: string[] }) => {
      const s: Record<string, unknown> = {};
      for (const sym of a.symbols ?? []) s[sym] = { latestQuote: { bp: 0.05, ap: 0.07 } };
      return s;
    });
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    const exitCall = alpaca.placeSpreadOrder.mock.calls.filter((c) => c[1].clientOrderId.endsWith("-x1")).at(-1)!;
    expect(exitCall[1].limitPrice).toBeCloseTo(0.04, 9); // natural: 0.07 + 0.07 - 0.05 - 0.05
    expect(exitCall[1].legs.map((l: { positionIntent: string }) => l.positionIntent)).toEqual(["buy_to_close", "sell_to_close", "buy_to_close", "sell_to_close"]);
    const exitRow = rows.filter((r) => r.action === "xic_exit" && r.broker_order_id).at(-1)!;
    expect(exitRow.position_id).toBe(ic.position_id);
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === exitRow.broker_order_id ? { id, status: "filled", filled_avg_price: null, filled_qty: "1", filled_at: "t2", legs: [
      { side: "buy", filled_avg_price: "0.06" }, { side: "sell", filled_avg_price: "0.05" }, { side: "buy", filled_avg_price: "0.06" }, { side: "sell", filled_avg_price: "0.03" }] } : { id, status: "canceled" }));
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    const closed = rec(rows.find((r) => r.action === "xic_closed" && String(r.note).includes('"structure":"IC"'))!);
    expect(closed.exitReason).toBe("target");
    expect(closed.pnl).toBe(75);
    expect(closed.pnlR).toBeCloseTo(75 / 21, 2);
  });
  it("a refused condor is logged as an error and the comparators still go", async () => {
    const rows: Row[] = [];
    alpaca.placeSpreadOrder.mockImplementation(async (_c: unknown, a: { legs: unknown[] }) => {
      if (a.legs.length === 4) throw new Error("422 mleg not allowed");
      return { id: "d1", status: "new" };
    });
    const res = await runIcExperiment(fakeDb(rows), paper, now);
    expect(rows.some((r) => r.action === "xic_error" && String(r.note).includes("broker refused: 422"))).toBe(true);
    expect(alpaca.placeOrder).toHaveBeenCalled();
    expect(res.errors.some((e) => e.includes("SPY IC"))).toBe(true);
    // The error is terminal: the next pass does not try the condor again.
    alpaca.placeSpreadOrder.mockClear();
    alpaca.getOrder.mockResolvedValue({ id: "x", status: "new" });
    await runIcExperiment(fakeDb(rows), paper, now + 30 * 60000);
    expect(alpaca.placeSpreadOrder.mock.calls.filter((c) => c[1].legs.length === 4)).toHaveLength(0);
  });

  it("an order sent before the run was cut off is adopted by client order id, never sent twice", async () => {
    const rows: Row[] = [];
    alpaca.placeSpreadOrder.mockImplementationOnce(async () => { throw Object.assign(new Error("cut off"), {}); });
    // Simulate: the pre-row is written, the broker got the order, the run died before the answer was logged.
    const db = fakeDb(rows);
    await runIcExperiment(db, paper, now);
    const pre = rows.find((r) => r.action === "xic_entry" && r.status === "sending" && String(r.note).includes('"structure":"IC"'))!;
    // Drop the error row the refusal wrote, to stand for a run that stopped before it.
    rows.splice(rows.findIndex((r) => r.action === "xic_error"), 1);
    const cid = JSON.parse(String(pre.note).slice(String(pre.note).indexOf("{"))).clientOrderId;
    alpaca.getOrderByClientId.mockImplementation(async (_c: unknown, id: string) => (id === cid ? { id: "late", status: "new" } : null));
    alpaca.getOrder.mockResolvedValue({ id: "x", status: "new" });
    alpaca.placeSpreadOrder.mockClear();
    await runIcExperiment(db, paper, now + 5 * 60000);
    expect(alpaca.placeSpreadOrder.mock.calls.filter((c) => c[1].legs.length === 4)).toHaveLength(0);
    expect(rows.filter((r) => r.position_id === pre.position_id).at(-1)!.broker_order_id).toBe("late");
  });

  it("a send that throws after the broker accepted it is adopted, not marked an error", async () => {
    const rows: Row[] = [];
    let thrown = false;
    alpaca.placeSpreadOrder.mockImplementation(async (_c: unknown, a: { legs: unknown[]; clientOrderId: string }) => {
      if (a.legs.length === 4) { thrown = true; throw new Error("socket hang up"); }
      return { id: "d1", status: "new" };
    });
    alpaca.getOrderByClientId.mockImplementation(async (_c: unknown, id: string) => (thrown && id.endsWith("-e1") ? { id: "accepted", status: "new" } : null));
    await runIcExperiment(fakeDb(rows), paper, now);
    expect(rows.some((r) => r.action === "xic_error")).toBe(false);
    expect(rows.some((r) => r.action === "xic_entry" && r.broker_order_id === "accepted")).toBe(true);
  });

  it("a debit spread at its stop with no natural credit but a leg still bid sends a one-cent close, never books 0", async () => {
    const rows: Row[] = [];
    await runIcExperiment(fakeDb(rows), paper, now);
    const pds = rows.find((r) => r.action === "xic_entry" && r.broker_order_id && String(r.note).includes('"structure":"PDS"'))!;
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === pds.broker_order_id
      ? { id, status: "filled", filled_avg_price: "0.20", filled_qty: "1", filled_at: "t", legs: [{ side: "buy", filled_avg_price: "0.30" }, { side: "sell", filled_avg_price: "0.10" }] }
      : { id, status: "canceled" }));
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    expect(rows.some((r) => r.action === "xic_filled" && r.position_id === pds.position_id)).toBe(true);
    // Long leg bid 0.02, short leg ask 0.05: natural credit below 0, mid 0.00 (at the stop), long still bid.
    data.fetchOptionSnapshots.mockImplementation(async (a: { symbols?: string[] }) => {
      const out: Record<string, unknown> = {};
      const legs = JSON.parse(String(pds.note).slice(String(pds.note).indexOf("{"))).legs as { symbol: string; side: string }[];
      for (const sym of a.symbols ?? []) out[sym] = { latestQuote: legs.find((l) => l.symbol === sym)?.side === "buy" ? { bp: 0.02, ap: 0.04 } : { bp: 0, ap: 0.05 } };
      return out;
    });
    now += 30 * 60000;
    await runIcExperiment(fakeDb(rows), paper, now);
    expect(rows.some((r) => r.action === "xic_closed" && r.position_id === pds.position_id)).toBe(false);
    const close = alpaca.placeSpreadOrder.mock.calls.filter((c) => String(c[1].clientOrderId).endsWith("-x1") && c[1].legs.length === 2).at(-1)!;
    expect(close[1].limitPrice).toBeCloseTo(-0.01, 9);
  });

  it("reads past the first 1,000 log rows", async () => {
    const rows: Row[] = [];
    for (let i = 0; i < 1000; i++) rows.push({ id: i + 1, created_at: new Date(now).toISOString(), position_id: `old${i}`, action: "xic_skip", status: "skipped", broker_order_id: null, note: null } as Row);
    await runIcExperiment(fakeDb(rows), paper, now);
    const placed = alpaca.placeSpreadOrder.mock.calls.length + alpaca.placeOrder.mock.calls.length;
    // The second pass sees the entries logged after row 1,000 and sends nothing new.
    alpaca.getOrder.mockResolvedValue({ id: "x", status: "new" });
    await runIcExperiment(fakeDb(rows), paper, now + 5 * 60000);
    expect(alpaca.placeSpreadOrder.mock.calls.length + alpaca.placeOrder.mock.calls.length).toBe(placed);
    expect(alpaca.getOrder).toHaveBeenCalled();
  });
});

describe("netFillOf and allLegsUnbid", () => {
  const ic = { structure: "IC", legs: [{}, {}, {}, {}] } as unknown as TradeRecord;
  const ds = { structure: "PDS", legs: [{}, {}] } as unknown as TradeRecord;
  const none = async () => ({ legs: [] }) as never;
  it("keeps the sign and refuses a fill on the wrong side", async () => {
    expect(await netFillOf({ id: "a", filled_avg_price: "-0.79" } as never, ic, true, none)).toBe(0.79);
    await expect(netFillOf({ id: "a", filled_avg_price: "0.79" } as never, ic, true, none)).rejects.toThrow(/wrong sign/);
    expect(await netFillOf({ id: "b", filled_avg_price: "0.20" } as never, ds, true, none)).toBe(0.2);
    await expect(netFillOf({ id: "b", legs: [{ side: "buy", filled_avg_price: "0.10" }, { side: "sell", filled_avg_price: "0.30" }] } as never, ds, true, none)).rejects.toThrow(/wrong sign/);
    expect(await netFillOf({ id: "c", legs: [{ side: "sell", filled_avg_price: "0.12" }, { side: "buy", filled_avg_price: "0.02" }] } as never, ds, false, none)).toBe(0.1);
  });
  it("calls a position worthless only when every leg is quoted with no bid", () => {
    const q = new Map<string, Quote>([["A", { symbol: "A", strike: 1, bid: 0, ask: 0.05, delta: null }], ["B", { symbol: "B", strike: 2, bid: 0.01, ask: 0.03, delta: null }]]);
    expect(allLegsUnbid([{ symbol: "A", side: "buy", strike: 1 }], q)).toBe(true);
    expect(allLegsUnbid([{ symbol: "A", side: "buy", strike: 1 }, { symbol: "B", side: "sell", strike: 2 }], q)).toBe(false);
    expect(allLegsUnbid([{ symbol: "Z", side: "buy", strike: 1 }], q)).toBe(false);
  });
});

describe("New York time rules across EST and EDT", () => {
  // Same New York wall-clock times in winter (EST, UTC-5) and summer (EDT, UTC-4).
  const cases = [
    { label: "2026-12-18 (EST)", at: (h: number, m: number) => Date.UTC(2026, 11, 18, h + 5, m) },
    { label: "2027-06-18 (EDT)", at: (h: number, m: number) => Date.UTC(2027, 5, 18, h + 4, m) },
  ];
  it.each(cases)("$label: 3:00 PM exit, 10:00 AM first pass, session bounds and the last-30-minutes cutoff read the same", ({ at }) => {
    expect(etClock(at(15, 0)).minutes).toBe(XIC.timeExitMin);
    expect(etClock(at(10, 0)).minutes).toBe(XIC.entryFromMin);
    expect(inRegularSession(at(9, 29))).toBe(false);
    expect(inRegularSession(at(9, 30))).toBe(true);
    expect(inRegularSession(at(15, 59))).toBe(true);
    expect(inRegularSession(at(16, 0))).toBe(false);
    expect(etClock(at(15, 30)).minutes).toBe(16 * 60 - 30);
  });
  it("the runner's 13:09 UTC pass is outside the session in winter and inside in summer", () => {
    expect(inRegularSession(Date.UTC(2026, 11, 18, 13, 9))).toBe(false); // 8:09 AM EST
    expect(inRegularSession(Date.UTC(2027, 5, 18, 13, 39))).toBe(true); // 9:39 AM EDT
    expect(inRegularSession(Date.UTC(2027, 5, 18, 21, 9))).toBe(false); // 5:09 PM EDT
    expect(etClock(Date.UTC(2026, 11, 18, 20, 0)).day).toBe("2026-12-18");
  });
  it("the same 3:00 PM time exit fires in both seasons", () => {
    for (const ms of [Date.UTC(2026, 11, 18, 20, 0), Date.UTC(2027, 5, 18, 19, 0)]) {
      const { minutes } = etClock(ms);
      expect(exitReason("IC", 0.8, 20, 0.8, XIC.timeExitDay, minutes)).toBe("time");
    }
  });
});
