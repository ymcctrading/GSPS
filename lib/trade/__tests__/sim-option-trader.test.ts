import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const isOwnerUserId = vi.fn();
const quotePrice = vi.fn();
const getOpenPosition = vi.fn();
const getOrCreateAccount = vi.fn();
const listOpenPositions = vi.fn();
const placeSimulatedOrder = vi.fn();
const closePaperPosition = vi.fn();
const readHeldOption = vi.fn();
const fetchOptionSnapshots = vi.fn();
const halted = vi.fn(() => false);
const pick = vi.fn<typeof pickOptionToBuy>();

vi.mock("@/lib/auth/owner-id", () => ({ isOwnerUserId: (...a: unknown[]) => isOwnerUserId(...a) }));
vi.mock("@/lib/brokers/simulator", () => ({
  quotePrice: (...a: unknown[]) => quotePrice(...a),
  getOpenPosition: (...a: unknown[]) => getOpenPosition(...a),
  getOrCreateAccount: (...a: unknown[]) => getOrCreateAccount(...a),
  listOpenPositions: (...a: unknown[]) => listOpenPositions(...a),
}));
vi.mock("@/lib/trade/place-order", () => ({ placeSimulatedOrder: (...a: unknown[]) => placeSimulatedOrder(...a) }));
vi.mock("@/lib/trade/close-position", () => ({ closePaperPosition: (...a: unknown[]) => closePaperPosition(...a) }));
vi.mock("@/lib/data/alpaca", () => ({ fetchOptionSnapshots: (...a: unknown[]) => fetchOptionSnapshots(...a), fetchDayRanges: vi.fn(), fetchMovers: vi.fn() }));
vi.mock("@/lib/options/optionHold", async () => ({
  ...(await vi.importActual<typeof import("@/lib/options/optionHold")>("@/lib/options/optionHold")),
  readHeldOption: (...a: unknown[]) => readHeldOption(...a),
}));
vi.mock("@/lib/trade/kill-switch", () => ({ tradingDisabled: () => halted() }));
vi.mock("@/lib/supabase/ledger", () => ({ ledgerWriter: (c: unknown) => c }));

import type { OptionPick, pickOptionToBuy } from "@/lib/options/optionEntry";
import type { HeldOptionRead } from "@/lib/options/optionHold";
import { openSimOptions, watchSimOptions } from "@/lib/trade/sim-option-trader";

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

// Tuesday 2026-12-08, 11:00 AM New York (16:00 UTC): market open.
const TUE_11AM = Date.parse("2026-12-08T16:00:00Z");
// Friday 2026-12-11, 3:30 PM New York (20:30 UTC): inside the last 55 minutes.
const FRI_330PM = Date.parse("2026-12-11T20:30:00Z");
const CALL = "AAPL270108C00200000";

const row = (o: Record<string, unknown> = {}) => ({
  id: "x1", symbol: CALL, underlying: "AAPL", option_type: "call", qty: 1, entry_premium: "2", stock_side: "long",
  stock_stop: "190", stock_tp1: 215, stock_entry: "198", current_stop: "192", stock_protected_at: null, option_protected_at: "2026-12-07T16:00:00Z",
  opened_at: "2026-12-04T16:00:00Z", plan_id: "p1", status: "working", ...o,
});
const NOTHING: HeldOptionRead = { reason: null, currentStop: 193, raisedStop: null, stockProtectedAt: null, optionProtectedAt: "2026-12-07T16:00:00Z", unread: [] };
const sells = (reason: HeldOptionRead["reason"]) => readHeldOption.mockResolvedValue({ ...NOTHING, reason });

beforeEach(() => {
  for (const f of [isOwnerUserId, quotePrice, getOpenPosition, getOrCreateAccount, listOpenPositions, placeSimulatedOrder, closePaperPosition, readHeldOption, fetchOptionSnapshots, pick]) f.mockReset();
  halted.mockReturnValue(false);
  isOwnerUserId.mockResolvedValue(true);
  getOpenPosition.mockResolvedValue({ avg_entry_price: 2 });
  getOrCreateAccount.mockResolvedValue({ cash: 9_000 });
  listOpenPositions.mockResolvedValue([]);
  quotePrice.mockResolvedValue(200);
  fetchOptionSnapshots.mockResolvedValue({ [CALL]: { latestQuote: { bp: 2.4, ap: 2.5 } } });
  readHeldOption.mockResolvedValue(NOTHING);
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

  it("asks the shared rules with the contract's own record and quote, on the standard policy", async () => {
    await watchSimOptions(stub({ sim_option_exits: [row()] }).client, "u1", TUE_11AM);
    expect(readHeldOption).toHaveBeenCalledWith(
      { symbol: CALL, entryPremium: 2, boughtAt: "2026-12-04T16:00:00Z", stockEntry: 198, entryStop: 190, movedStop: 192, stockProtectedAt: null, optionProtectedAt: "2026-12-07T16:00:00Z" },
      { policy: "standard", now: TUE_11AM, quote: { bid: 2.4, ask: 2.5 }, stockPrice: 200, fridayCloseOut: false },
    );
  });

  it("sells when a rule fires, and records why and what it moved", async () => {
    sells("trend_turned");
    const { client, updates } = stub({ sim_option_exits: [row()] });
    const r = await watchSimOptions(client, "u1", TUE_11AM);
    expect(closePaperPosition).toHaveBeenCalledWith(client, "u1", CALL);
    expect(r.closed).toHaveLength(1);
    expect(updates[0].patch).toMatchObject({ status: "closed", close_reason: "The stock's main trend turned against it.", exit_premium: 4, current_stop: 193 });
  });

  it("holds through a double or a half: no price sale of its own", async () => {
    for (const bp of [4, 1]) {
      fetchOptionSnapshots.mockResolvedValue({ [CALL]: { latestQuote: { bp, ap: bp + 0.05 } } });
      const { client, updates } = stub({ sim_option_exits: [row()] });
      const r = await watchSimOptions(client, "u1", TUE_11AM);
      expect(r.held[0]).toContain("Holding");
      expect(updates[0].patch).toMatchObject({ current_stop: 193, option_protected_at: "2026-12-07T16:00:00Z" });
      expect(updates[0].patch.status).toBeUndefined();
    }
    expect(closePaperPosition).not.toHaveBeenCalled();
  });

  it("stores the moved stop and the protection even when the sale fails, so the next pass starts from them", async () => {
    sells("protected_stop");
    closePaperPosition.mockResolvedValue({ ok: false, error: "no quote" });
    const { client, updates } = stub({ sim_option_exits: [row()] });
    const r = await watchSimOptions(client, "u1", TUE_11AM);
    expect(r.errors[0]).toContain("no quote");
    expect(updates[0].patch).toMatchObject({ current_stop: 193 });
    expect(updates[0].patch.status).toBeUndefined();
  });

  it("sells nothing and reads no price while the market is closed", async () => {
    sells("last_day");
    const r = await watchSimOptions(stub({ sim_option_exits: [row()] }).client, "u1", Date.parse("2026-12-08T23:00:00Z"));
    expect(closePaperPosition).not.toHaveBeenCalled();
    expect(readHeldOption.mock.calls[0][1]).toMatchObject({ quote: null, stockPrice: null });
    expect(r.held[0]).toContain("market closed");
  });

  it("asks for the Friday sale only near the close with the owner's switch on", async () => {
    const ask = async (on: boolean, now: number) => {
      readHeldOption.mockClear();
      await watchSimOptions(stub({ sim_option_exits: [row()], user_automation_profiles: [{ option_friday_close_out: on }] }).client, "u1", now);
      return readHeldOption.mock.calls[0][1].fridayCloseOut;
    };
    expect(await ask(false, FRI_330PM)).toBe(false);
    expect(await ask(true, TUE_11AM)).toBe(false);
    expect(await ask(true, FRI_330PM)).toBe(true);
  });

  it("keeps watching with the quotes unread", async () => {
    fetchOptionSnapshots.mockRejectedValue(new Error("feed down"));
    const r = await watchSimOptions(stub({ sim_option_exits: [row()] }).client, "u1", TUE_11AM);
    expect(readHeldOption.mock.calls[0][1].quote).toBeNull();
    expect(r.errors.join(" ")).toContain("feed down");
  });

  it("ends the watch when the contract was closed by hand", async () => {
    getOpenPosition.mockResolvedValue(null);
    const { client, updates } = stub({ sim_option_exits: [row()] });
    await watchSimOptions(client, "u1", TUE_11AM);
    expect(updates[0].patch).toMatchObject({ status: "closed", close_reason: "Closed by hand." });
    expect(closePaperPosition).not.toHaveBeenCalled();
  });
});

describe("openSimOptions", () => {
  const BUY = "NVDA270108C00520000";
  const monitor = (o: Record<string, unknown> = {}) => ({ id: "m9", symbol: "NVDA", direction: "bullish", score: 8, stop_loss: 480, take_profit_1: 540, ...o });
  const picked = (o: Partial<OptionPick> = {}): OptionPick => ({
    setup: { id: "m9", symbol: "NVDA", side: "long", stop: 480, target: 540, score: 8 }, type: "call", rules: ["old_level_crossed"], stockPrice: 500, again: false,
    choice: { symbol: BUY, type: "call", expiration: "2027-01-08", strike: 520, bid: 1.35, ask: 1.4, openInterest: 500, qty: 1, limitPrice: 1.4, cost: 140, gainAtTarget: 5, lastDay: "2027-01-07" }, ...o,
  });
  const open = (tables: Record<string, Record<string, unknown>[]> = {}, now = TUE_11AM) => {
    const s = stub({ sim_option_exits: [], active_monitors: [monitor()], ...tables });
    return openSimOptions(s.client, "u1", now, { pick }).then((r) => ({ r, ...s }));
  };
  beforeEach(() => {
    pick.mockResolvedValue({ pick: picked(), reasons: [] });
    placeSimulatedOrder.mockResolvedValue({ status: 200, body: {} });
    getOpenPosition.mockResolvedValue({ avg_entry_price: 1.4 });
  });

  it("buys the contract the shared rules chose at its ask, and records what the exit watch needs", async () => {
    const { r, inserts } = await open();
    expect(r.errors).toEqual([]);
    expect(r.opened).toEqual([BUY]);
    expect(pick.mock.calls[0][0]).toEqual([{ id: "m9", symbol: "NVDA", side: "long", stop: 480, target: 540, score: 8 }]);
    expect(placeSimulatedOrder.mock.calls[0][2]).toMatchObject({ symbol: BUY, assetClass: "option", side: "buy", qty: 1, mode: "paper", limitPrice: 1.4, optionDetail: { contractCost: 140 } });
    expect(placeSimulatedOrder.mock.calls[0][3]).toEqual({ automated: true });
    expect(inserts.find((i) => i.table === "sim_option_exits")!.row).toMatchObject({ plan_id: "m9", option_type: "call", stock_side: "long", stock_stop: 480, stock_tp1: 540, stock_entry: 500, timing_rule: "old_level_crossed", entry_premium: 1.4 });
  });

  it("risks a tenth of the account as it stands now", async () => {
    listOpenPositions.mockResolvedValue([{ side: "long", qty: 10, avg_entry_price: 50 }]);
    await open();
    expect(pick.mock.calls[0][1].budget).toBeCloseTo(950);
    getOrCreateAccount.mockResolvedValue({ cash: 100 });
    listOpenPositions.mockResolvedValue([{ side: "long", qty: 100, avg_entry_price: 50 }]);
    await open();
    expect(pick.mock.calls[1][1].budget).toBe(100);
  });

  it("tells the shared rules what is held and bought, and marks a further option apart from a first buy", async () => {
    pick.mockResolvedValue({ pick: picked({ again: true }), reasons: [] });
    const { inserts } = await open({ sim_option_exits: [row()] });
    const q = pick.mock.calls[0][1];
    expect([...q.taken]).toEqual(["p1"]);
    expect(q.held).toEqual([{ symbol: CALL, underlying: "AAPL", type: "call", entryPremium: 2, bid: 2.4, boughtAt: "2026-12-04T16:00:00Z" }]);
    expect(inserts.find((i) => i.table === "sim_option_exits")!.row.plan_id).toBeNull();
  });

  it("waits, and says why for each stock, when nothing passes", async () => {
    pick.mockResolvedValue({ pick: null, reasons: ["NVDA: no buy signal on the daily chart."] });
    const { r } = await open();
    expect(r.held).toEqual(["NVDA: no buy signal on the daily chart."]);
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys on a Friday, and nothing halted, in the last 15 minutes, closed, at four open, or for a non-owner", async () => {
    expect((await open({}, FRI_330PM)).r.opened).toEqual([BUY]);
    placeSimulatedOrder.mockClear();
    expect((await open({}, Date.parse("2026-12-11T20:46:00Z"))).r.held[0]).toMatch(/close/);
    expect((await open({}, Date.parse("2026-12-12T16:00:00Z"))).r.held[0]).toMatch(/Market closed/);
    const four = [1, 2, 3, 4].map((i) => row({ id: `x${i}` }));
    expect((await open({ sim_option_exits: four })).r.held[0]).toMatch(/4 trades already open/);
    halted.mockReturnValue(true);
    expect((await open()).r.held[0]).toMatch(/halted/);
    halted.mockReturnValue(false);
    isOwnerUserId.mockResolvedValue(false);
    expect((await open()).r).toEqual({ opened: [], closed: [], held: [], errors: [] });
    expect(placeSimulatedOrder).not.toHaveBeenCalled();
  });

  it("buys nothing until the exit watch's columns exist: a buy that couldn't be watched", async () => {
    const client = { from: () => { const q: Record<string, unknown> = {}; for (const m of ["select", "eq", "in"]) q[m] = () => q; q.then = (res: (v: unknown) => unknown) => res({ data: null, error: { message: "column stock_entry does not exist" } }); return q; } } as unknown as SupabaseClient;
    const r = await openSimOptions(client, "u1", TUE_11AM, { pick });
    expect(r.errors[0]).toMatch(/stock_entry/);
    expect(pick).not.toHaveBeenCalled();
  });

  it("says why when the order is refused, and writes no exit row", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { error: "Over the risk limit." } });
    const { r, inserts } = await open();
    expect(r.held).toEqual(["NVDA: Over the risk limit."]);
    expect(inserts.filter((i) => i.table === "sim_option_exits")).toEqual([]);
  });
});
