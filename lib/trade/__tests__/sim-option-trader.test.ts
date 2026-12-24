import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const isOwnerUserId = vi.fn();
const quotePrice = vi.fn();
const quoteOptionPrice = vi.fn();
const getOpenPosition = vi.fn();
const confirmEntry = vi.fn();
const placeSimulatedOrder = vi.fn();
const closePaperPosition = vi.fn();
const pickOptionContract = vi.fn();
const getTradePlan = vi.fn();
const autoEntryHold = vi.fn();

vi.mock("@/lib/auth/owner-id", () => ({ isOwnerUserId: (...a: unknown[]) => isOwnerUserId(...a) }));
vi.mock("@/lib/brokers/simulator", () => ({
  quotePrice: (...a: unknown[]) => quotePrice(...a),
  quoteOptionPrice: (...a: unknown[]) => quoteOptionPrice(...a),
  getOpenPosition: (...a: unknown[]) => getOpenPosition(...a),
}));
vi.mock("@/lib/trade/place-order", () => ({
  confirmEntry: (...a: unknown[]) => confirmEntry(...a),
  placeSimulatedOrder: (...a: unknown[]) => placeSimulatedOrder(...a),
}));
vi.mock("@/lib/trade/close-position", () => ({ closePaperPosition: (...a: unknown[]) => closePaperPosition(...a) }));
vi.mock("@/lib/trade/option-pick", () => ({ pickOptionContract: (...a: unknown[]) => pickOptionContract(...a) }));
vi.mock("@/lib/lifecycle/store", () => ({ getTradePlan: (...a: unknown[]) => getTradePlan(...a) }));
vi.mock("@/lib/scanTicker", () => ({ scanTicker: vi.fn() }));
vi.mock("@/lib/risk/autoEntryHold", () => ({ autoEntryHold: (...a: unknown[]) => autoEntryHold(...a) }));
vi.mock("@/lib/trade/kill-switch", () => ({ tradingDisabled: () => false }));
vi.mock("@/lib/supabase/ledger", () => ({ ledgerWriter: (c: unknown) => c }));

import { openSimOptions, openSurgeOptions, watchSimOptions } from "@/lib/trade/sim-option-trader";
import type { Bar } from "@/lib/types";

/** A recording stand-in for the query builder: `rows` answer selects by table; updates and inserts are kept. */
function stub(tables: Record<string, Record<string, unknown>[]>) {
  const updates: { table: string; patch: Record<string, unknown> }[] = [];
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  const from = (table: string) => {
    let mode: "select" | "update" = "select";
    const q: Record<string, unknown> = {};
    const self = () => q;
    Object.assign(q, {
      select: self,
      eq: self,
      in: self,
      gte: self,
      limit: self,
      maybeSingle: () => Promise.resolve({ data: (tables[table] ?? [])[0] ?? null, error: null }),
      update: (patch: Record<string, unknown>) => {
        mode = "update";
        updates.push({ table, patch });
        return q;
      },
      insert: (row: Record<string, unknown>) => {
        inserts.push({ table, row });
        return Promise.resolve({ error: null });
      },
      then: (resolve: (v: unknown) => unknown) => resolve({ data: mode === "select" ? (tables[table] ?? []) : null, error: null }),
    });
    return q;
  };
  return { client: { from } as unknown as SupabaseClient, updates, inserts };
}

// Tuesday 2026-12-08, 11:00 AM New York (16:00 UTC): market open, a Monday-to-Thursday entry day.
const TUE_11AM = Date.parse("2026-12-08T16:00:00Z");
// Friday 2026-12-11, 3:30 PM New York (20:30 UTC): inside the last 55 minutes.
const FRI_330PM = Date.parse("2026-12-11T20:30:00Z");

const row = (o: Record<string, unknown> = {}) => ({
  id: "x1",
  symbol: "AAPL261218C00200000",
  underlying: "AAPL",
  qty: 1,
  entry_premium: 2,
  stock_side: "long",
  stock_stop: 190,
  stock_tp1: 215,
  take_profit_gain: 1,
  armed: false,
  plan_id: "p1",
  same_day: false,
  ...o,
});

beforeEach(() => {
  for (const f of [isOwnerUserId, quotePrice, quoteOptionPrice, getOpenPosition, confirmEntry, placeSimulatedOrder, closePaperPosition, pickOptionContract, getTradePlan, autoEntryHold]) f.mockReset();
  autoEntryHold.mockResolvedValue(null);
  isOwnerUserId.mockResolvedValue(true);
  getOpenPosition.mockResolvedValue({ avg_entry_price: 2 });
  quotePrice.mockResolvedValue(200);
  closePaperPosition.mockResolvedValue({ ok: true, order: { filled_avg_price: 4 } });
});

describe("watchSimOptions", () => {
  it("does nothing for anyone but the owner", async () => {
    isOwnerUserId.mockResolvedValue(false);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    await watchSimOptions(client, "u1", TUE_11AM);
    expect(closePaperPosition).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it("sells at double and records why", async () => {
    quoteOptionPrice.mockResolvedValue(4);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    const r = await watchSimOptions(client, "u1", TUE_11AM);
    expect(r.closed).toHaveLength(1);
    expect(updates[0].patch).toMatchObject({ status: "closed", close_reason: "Reached its profit target.", exit_premium: 4 });
  });

  it("cuts at half its cost", async () => {
    quoteOptionPrice.mockResolvedValue(1);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    await watchSimOptions(client, "u1", TUE_11AM);
    expect(updates[0].patch).toMatchObject({ status: "closed", close_reason: "Worth half its cost." });
  });

  it("arms at +50% and then sells back at its cost", async () => {
    quoteOptionPrice.mockResolvedValue(3);
    let s = stub({ sim_option_exits: [row()] });
    await watchSimOptions(s.client, "u1", TUE_11AM);
    expect(s.updates[0].patch).toMatchObject({ armed: true });
    expect(closePaperPosition).not.toHaveBeenCalled();
    quoteOptionPrice.mockResolvedValue(2);
    s = stub({ sim_option_exits: [row({ armed: true })] });
    await watchSimOptions(s.client, "u1", TUE_11AM);
    expect(s.updates[0].patch).toMatchObject({ close_reason: "Back to its cost after a 50% gain." });
  });

  it("sells when the stock breaks the plan's stop, and when it reaches TP1", async () => {
    quoteOptionPrice.mockResolvedValue(2.2);
    quotePrice.mockResolvedValue(189);
    let s = stub({ sim_option_exits: [row()] });
    await watchSimOptions(s.client, "u1", TUE_11AM);
    expect(s.updates[0].patch).toMatchObject({ close_reason: "The stock broke the plan's stop." });
    quotePrice.mockResolvedValue(216);
    s = stub({ sim_option_exits: [row()] });
    await watchSimOptions(s.client, "u1", TUE_11AM);
    expect(s.updates[0].patch).toMatchObject({ close_reason: "The stock reached the plan's first level." });
  });

  it("holds, and says why, when nothing fires", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    const r = await watchSimOptions(client, "u1", TUE_11AM);
    expect(closePaperPosition).not.toHaveBeenCalled();
    expect(r.held[0]).toContain("Holding");
    expect(updates[0].patch.held_reason).toBeTruthy();
  });

  it("closes out in the last 55 minutes of a Friday only with the owner's Friday switch on", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    const on = stub({ sim_option_exits: [row()], user_automation_profiles: [{ option_friday_close_out: true, directional_bias: "BOTH" }] });
    await watchSimOptions(on.client, "u1", FRI_330PM);
    expect(on.updates[0].patch).toMatchObject({ close_reason: "Closing out before the bell (its expiration day, or a Friday with the Friday switch on)." });
    closePaperPosition.mockClear();
    // Off (the default, and no row): the contract is held over the weekend.
    const off = stub({ sim_option_exits: [row()] });
    await watchSimOptions(off.client, "u1", FRI_330PM);
    expect(closePaperPosition).not.toHaveBeenCalled();
    expect(off.updates[0].patch).toMatchObject({ held_reason: expect.stringMatching(/^Holding/) });
  });

  it("always sells in the last 55 minutes of the expiration day", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    const { client, updates } = stub({ sim_option_exits: [row({ symbol: "AAPL261211C00200000" })] });
    await watchSimOptions(client, "u1", FRI_330PM);
    expect(updates[0].patch).toMatchObject({ close_reason: expect.stringMatching(/expiration day/) });
  });

  it("ends the watch when the contract was closed by hand", async () => {
    getOpenPosition.mockResolvedValue(null);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    await watchSimOptions(client, "u1", TUE_11AM);
    expect(updates[0].patch).toMatchObject({ status: "closed", close_reason: "Closed by hand." });
    expect(closePaperPosition).not.toHaveBeenCalled();
  });
});

const plan = { plan_id: "p9", instrument: "NVDA", direction: "bullish" as const, entry_trigger: 500, invalidation: 480 };
const scores = (n: number) => new Map([["NVDA:bullish", n]]);

describe("openSimOptions", () => {
  beforeEach(() => {
    confirmEntry.mockResolvedValue({ refusal: null, atMarket: true });
    getTradePlan.mockResolvedValue({ coordinates: { takeProfit1: 540 } });
    pickOptionContract.mockResolvedValue({ pick: { symbol: "NVDA261218C00520000", expiration: "2026-12-18", strike: 520, ask: 3, qty: 1, limitPrice: 3 }, delta: 0.3 });
    placeSimulatedOrder.mockResolvedValue({ status: 200, body: {} });
  });

  it("buys a call on a confirmed Execute setup and writes its exit row", async () => {
    const { client, inserts } = stub({ sim_option_exits: [] });
    const r = await openSimOptions(client, "u1", [plan], scores(8), TUE_11AM);
    expect(r.opened).toEqual(["NVDA261218C00520000"]);
    expect(pickOptionContract.mock.calls[0][0]).toMatchObject({ type: "call", tp1: 540 });
    expect(placeSimulatedOrder.mock.calls[0][2]).toMatchObject({ assetClass: "option", side: "buy", qty: 1, mode: "paper" });
    expect(inserts[0].row).toMatchObject({ plan_id: "p9", option_type: "call", stock_side: "long", stock_stop: 480, stock_tp1: 540 });
  });

  it("buys a put for a bearish plan", async () => {
    const bear = { ...plan, direction: "bearish" as const, invalidation: 520 };
    const { client, inserts } = stub({ sim_option_exits: [] });
    await openSimOptions(client, "u1", [bear], new Map([["NVDA:bearish", 8]]), TUE_11AM);
    expect(pickOptionContract.mock.calls[0][0]).toMatchObject({ type: "put" });
    expect(inserts[0].row).toMatchObject({ option_type: "put", stock_side: "short" });
  });

  it("passes on a setup under Execute grade, and for a non-owner", async () => {
    let s = stub({ sim_option_exits: [] });
    await openSimOptions(s.client, "u1", [plan], scores(6), TUE_11AM);
    expect(pickOptionContract).not.toHaveBeenCalled();
    isOwnerUserId.mockResolvedValue(false);
    s = stub({ sim_option_exits: [] });
    await openSimOptions(s.client, "u1", [plan], scores(9), TUE_11AM);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("holds one contract per stock: a second plan on the same stock, or a stock already carried, buys nothing", async () => {
    const second = { ...plan, plan_id: "p10" };
    let s = stub({ sim_option_exits: [] });
    await openSimOptions(s.client, "u1", [plan, second], scores(8), TUE_11AM);
    expect(placeSimulatedOrder).toHaveBeenCalledTimes(1);
    placeSimulatedOrder.mockClear();
    s = stub({ sim_option_exits: [{ plan_id: "p1", underlying: "NVDA", status: "working" }] });
    await openSimOptions(s.client, "u1", [second], scores(8), TUE_11AM);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("waits for the entry to confirm", async () => {
    confirmEntry.mockResolvedValue({ refusal: { status: 409, body: { error: "Waiting for the reaction." } }, atMarket: false });
    const { client } = stub({ sim_option_exits: [] });
    const r = await openSimOptions(client, "u1", [plan], scores(8), TUE_11AM);
    expect(r.held[0]).toContain("Waiting for the reaction");
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("never buys the same plan twice", async () => {
    const { client } = stub({ sim_option_exits: [{ plan_id: "p9" }] });
    await openSimOptions(client, "u1", [plan], scores(8), TUE_11AM);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("allows a Friday entry for the owner (sold before the bell), and holds at four open", async () => {
    let s = stub({ sim_option_exits: [] });
    expect((await openSimOptions(s.client, "u1", [plan], scores(8), FRI_330PM)).held[0]).toContain("last hour");
    const FRI_11AM = Date.parse("2026-12-11T16:00:00Z");
    s = stub({ sim_option_exits: [] });
    expect((await openSimOptions(s.client, "u1", [plan], scores(8), FRI_11AM)).opened).toHaveLength(1);
    s = stub({ sim_option_exits: [{ plan_id: "a" }, { plan_id: "b" }, { plan_id: "c" }] });
    expect((await openSimOptions(s.client, "u1", [plan], scores(8), TUE_11AM)).opened).toHaveLength(1);
    placeSimulatedOrder.mockClear();
    s = stub({ sim_option_exits: [{ plan_id: "a" }, { plan_id: "b" }, { plan_id: "c" }, { plan_id: "d" }] });
    const r = await openSimOptions(s.client, "u1", [plan], scores(8), TUE_11AM);
    expect(r.held[0]).toContain("already open");
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys nothing in either lane while the account is locked or paused", async () => {
    autoEntryHold.mockResolvedValue({ code: "limit", reason: "Daily loss limit reached." });
    for (const plans of [[plan], []]) {
      const { client } = stub({ sim_option_exits: [] });
      const r = await openSimOptions(client, "u1", plans, scores(8), TUE_11AM);
      expect(r.held).toEqual([expect.stringContaining("Daily loss limit reached.")]);
    }
    expect(autoEntryHold.mock.calls[0]).toEqual([expect.anything(), "u1", new Date(TUE_11AM)]);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("still sells while the account is locked or paused", async () => {
    autoEntryHold.mockResolvedValue({ code: "series", reason: "Paused." });
    quoteOptionPrice.mockResolvedValue(1);
    const { client } = stub({ sim_option_exits: [row()] });
    expect((await watchSimOptions(client, "u1", TUE_11AM)).closed).toHaveLength(1);
    expect(autoEntryHold).not.toHaveBeenCalled();
  });

  it("asks for a small spread and no delta floor, with the lenient budget", async () => {
    const { client } = stub({ sim_option_exits: [] });
    await openSimOptions(client, "u1", [plan], scores(8), TUE_11AM);
    const q = pickOptionContract.mock.calls[0][0];
    expect(q).toMatchObject({ budget: 1000, maxSpreadFrac: 0.1, sameDay: false });
    expect(q).not.toHaveProperty("minDelta");
  });
});

describe("the same-day lane on liquid funds", () => {
  const scan = (o: Record<string, unknown> = {}) =>
    vi.fn(async () => ({
      decision: { outputState: "Execute", score: 8, resting: false },
      direction: "bullish",
      currentPrice: 600,
      levels: { stopLoss: 595, takeProfit1: 606 },
      volumeRead: { relativeVolumeIndex: 1.4 },
      volatilityRead: { atr: 2, regime: "normal" },
      ...o,
    })) as unknown as (s: string) => Promise<never>;

  beforeEach(() => {
    pickOptionContract.mockResolvedValue({ pick: { symbol: "SPY261208C00602000", expiration: "2026-12-08", strike: 602, ask: 1.2, qty: 8, limitPrice: 1.2 }, delta: 0.3 });
    placeSimulatedOrder.mockResolvedValue({ status: 200, body: {} });
  });

  it("buys today's expiration with a very small spread, and marks the row same-day", async () => {
    const { client, inserts } = stub({ sim_option_exits: [] });
    const r = await openSimOptions(client, "u1", [], new Map(), TUE_11AM, { scan: scan() });
    expect(r.opened).toHaveLength(2); // SPY and QQQ both read the same stub
    expect(pickOptionContract.mock.calls[0][0]).toMatchObject({ underlying: "SPY", sameDay: true, maxSpreadFrac: 0.05, type: "call" });
    expect(inserts[0].row).toMatchObject({ same_day: true, plan_id: null, stock_stop: 595 });
  });

  it("needs Execute grade, volume at its average, and volatility that is not low", async () => {
    for (const o of [{ decision: { outputState: "Watch", score: 5, resting: false } }, { volumeRead: { relativeVolumeIndex: 0.6 } }, { volatilityRead: { atr: 1, regime: "low" } }]) {
      const { client } = stub({ sim_option_exits: [] });
      const r = await openSimOptions(client, "u1", [], new Map(), TUE_11AM, { scan: scan(o) });
      expect(r.opened).toHaveLength(0);
    }
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys a put when the fund reads bearish", async () => {
    const { client } = stub({ sim_option_exits: [] });
    await openSimOptions(client, "u1", [], new Map(), TUE_11AM, { scan: scan({ direction: "bearish" }) });
    expect(pickOptionContract.mock.calls[0][0]).toMatchObject({ type: "put" });
  });
});

describe("the surge lane", () => {
  const bar = (i: number, o: number, c: number, v: number, spread = 0.05): Bar => ({
    t: new Date(Date.UTC(2026, 11, 8, 15, i)).toISOString(),
    o,
    c,
    h: Math.max(o, c) + spread,
    l: Math.min(o, c) - spread,
    v,
  });
  /** 31 quiet bars, 5 surging bars, then `after` quiet bars. */
  const minutes = (after = 0, start = 500): Bar[] => {
    const out: Bar[] = [];
    let p = start;
    for (let i = 0; i < 36 + after; i++) {
      const surging = i >= 31 && i < 36;
      const c = surging ? p + 0.2 : p + (i % 2 === 0 ? 0.02 : -0.02);
      out.push(bar(i, p, c, surging ? 3500 : 1000, surging ? 0.15 : 0.05));
      p = c;
    }
    return out;
  };
  const barsOf = (b: Bar[]) => ({ minuteBars: async (symbols: readonly string[]) => new Map(symbols.map((s) => [s.toUpperCase(), b])) });
  const surgePlan = { plan_id: "p9", instrument: "NVDA", direction: "bullish" as const, entry_trigger: 505, invalidation: 495 };

  beforeEach(() => {
    getTradePlan.mockResolvedValue({ coordinates: { takeProfit1: 540 } });
    pickOptionContract.mockResolvedValue({ pick: { symbol: "NVDA261218C00520000", expiration: "2026-12-18", strike: 520, ask: 3, qty: 1, limitPrice: 3 }, delta: 0.3 });
    placeSimulatedOrder.mockResolvedValue({ status: 200, body: {} });
  });

  it("buys on a surge in a Watch-grade plan's direction and marks the row", async () => {
    const { client, inserts } = stub({ sim_option_exits: [] });
    const r = await openSurgeOptions(client, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), TUE_11AM, barsOf(minutes()));
    expect(r.opened).toEqual(["NVDA261218C00520000"]);
    expect(pickOptionContract.mock.calls[0][0]).toMatchObject({ type: "call", sameDay: false, tp1: 540 });
    expect(confirmEntry).not.toHaveBeenCalled();
    expect(inserts[0].row).toMatchObject({ entry_signal: "surge", same_day: false, stock_stop: 495, plan_id: "p9" });
  });

  it("passes with no surge, under Watch grade, after the bell, or for a non-owner", async () => {
    const quiet = minutes().map((b) => ({ ...b, v: 1000 }));
    let s = stub({ sim_option_exits: [] });
    expect((await openSurgeOptions(s.client, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), TUE_11AM, barsOf(quiet))).opened).toHaveLength(0);
    s = stub({ sim_option_exits: [] });
    expect((await openSurgeOptions(s.client, "u1", [surgePlan], new Map([["NVDA:bullish", 3]]), TUE_11AM, barsOf(minutes()))).opened).toHaveLength(0);
    s = stub({ sim_option_exits: [] });
    expect((await openSurgeOptions(s.client, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), Date.parse("2026-12-08T21:30:00Z"), barsOf(minutes()))).opened).toHaveLength(0);
    isOwnerUserId.mockResolvedValue(false);
    s = stub({ sim_option_exits: [] });
    expect((await openSurgeOptions(s.client, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), TUE_11AM, barsOf(minutes()))).opened).toHaveLength(0);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys nothing on a surge while the account is locked or paused", async () => {
    autoEntryHold.mockResolvedValue({ code: "series", reason: "Paused after 3 losing trades in a row." });
    const { client } = stub({ sim_option_exits: [] });
    const r = await openSurgeOptions(client, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), TUE_11AM, barsOf(minutes()));
    expect(r.held).toEqual(["NVDA: Paused after 3 losing trades in a row."]);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys nothing, and says why, until the table has its column", async () => {
    const from = () => {
      const q: Record<string, unknown> = {};
      for (const k of ["select", "eq", "in", "gte"]) q[k] = () => q;
      q.limit = () => Promise.resolve({ data: null, error: { message: "column sim_option_exits.entry_signal does not exist" } });
      return q;
    };
    const r = await openSurgeOptions({ from } as unknown as SupabaseClient, "u1", [surgePlan], new Map([["NVDA:bullish", 5]]), TUE_11AM, barsOf(minutes()));
    expect(r.held[0]).toMatch(/migration 0168/);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("sells a surge contract when the volume fades, and holds it while the surge lasts", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    quotePrice.mockResolvedValue(501);
    const surgeRow = row({ entry_signal: "surge", opened_at: "2026-12-08T15:36:30Z", stock_stop: 495, stock_tp1: 540 });
    let s = stub({ sim_option_exits: [surgeRow] });
    await watchSimOptions(s.client, "u1", TUE_11AM, barsOf(minutes(5)));
    expect(s.updates[0].patch).toMatchObject({ status: "closed", close_reason: "Volume faded after the surge." });
    closePaperPosition.mockClear();
    s = stub({ sim_option_exits: [surgeRow] });
    await watchSimOptions(s.client, "u1", TUE_11AM, barsOf(minutes()));
    expect(closePaperPosition).not.toHaveBeenCalled();
  });

  it("closes a surge contract out before the bell on any weekday", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    quotePrice.mockResolvedValue(501);
    const s = stub({ sim_option_exits: [row({ entry_signal: "surge", opened_at: "2026-12-08T15:36:30Z", stock_stop: 495, stock_tp1: 540 })] });
    // Tuesday 3:30 PM ET.
    await watchSimOptions(s.client, "u1", Date.parse("2026-12-08T20:30:00Z"), barsOf(minutes()));
    expect(s.updates[0].patch).toMatchObject({ status: "closed", close_reason: "Closing out before the bell." });
  });

  it("leaves the other lanes' contracts without a fade exit", async () => {
    quoteOptionPrice.mockResolvedValue(2.4);
    const s = stub({ sim_option_exits: [row()] });
    await watchSimOptions(s.client, "u1", TUE_11AM, barsOf(minutes(5)));
    expect(closePaperPosition).not.toHaveBeenCalled();
  });
});
