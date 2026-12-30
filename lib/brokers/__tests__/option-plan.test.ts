import { beforeEach, describe, expect, it, vi } from "vitest";
// The retired day-trade count is dormant behind one switch; these tests cover the rule while it is on.
vi.mock("@/lib/brokers/day-trade-rule", () => ({ DAY_TRADE_LIMIT_ACTIVE: true }));
import type { SupabaseClient } from "@supabase/supabase-js";

const alpaca = vi.hoisted(() => ({
  cancelOrder: vi.fn(async () => null),
  closePosition: vi.fn(),
  getOpenOrdersNested: vi.fn(async () => [] as unknown[]),
  getOrder: vi.fn(),
  getOrderByClientId: vi.fn<(c: unknown, ref: string) => Promise<unknown>>(async () => null),
  listOptionContracts: vi.fn(async () => [] as unknown[]),
  listOrders: vi.fn(async () => [] as unknown[]),
  placeOrder: vi.fn(),
}));
vi.mock("@/lib/brokers/alpaca", () => alpaca);
const data = vi.hoisted(() => ({
  fetchMovers: vi.fn(),
  fetchDayRanges: vi.fn(async () => new Map()),
  fetchOptionSnapshots: vi.fn<(q: unknown) => Promise<Record<string, unknown>>>(async () => ({})),
}));
vi.mock("@/lib/data/alpaca", () => data);
const provider = vi.hoisted(() => ({ fetchBars: vi.fn(async () => [] as unknown[]) }));
vi.mock("@/lib/data/provider", () => ({ getMarketDataProvider: () => provider }));

import { averageDailyRange, chooseLiveContract, tradingDaysIn } from "@/lib/brokers/live-options";
import {
  OPTION_PLAN,
  biasAllows,
  lossStreakDate,
  nextWeekday,
  optionPlanPass,
  planEntryHold,
  planLossStreakWarning,
  planExit,
  optionsLevelOf,
  planSpreadLimit,
  sameDayMomentum,
  planTakeProfit,
  planTradeId,
  readDailyRange,
  type PlanStockLine,
  autoLossCap,
  weekdaysToExpiry,
} from "@/lib/brokers/option-plan";

const quote = (ap: number, bp: number, delta?: number) => ({ latestQuote: { ap, bp }, ...(delta != null ? { greeks: { delta } } : {}) });
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

describe("the plan's contract filter", () => {
  const q = { underlying: "AAA", type: "call" as const, underlyingPrice: 50, budget: 10, today: "2026-11-16", minDays: 7, maxDays: 45, maxSpreadFrac: 0.2, minOpenInterest: 100 };
  const oi = new Map([["AAA261127C00055000", 500], ["AAA261127C00056000", 500], ["AAA261120C00054000", 900]]);

  it("takes only a spread within 20% of the ask, open interest of 100, at least 7 days out", () => {
    const chain = {
      AAA261127C00055000: quote(0.09, 0.05, 0.2), // spread 44%: refused
      AAA261127C00056000: quote(0.08, 0.07, 0.15), // spread 12.5%: taken
      AAA261127C00057000: quote(0.07, 0.065, 0.14), // no open interest read: refused
      AAA261120C00054000: quote(0.09, 0.08, 0.3), // 4 days out: refused
    };
    expect(chooseLiveContract(chain, { ...q, openInterest: oi })).toMatchObject({ symbol: "AAA261127C00056000" });
  });

  it("refuses a contract under the delta floor, or one with no delta, when a floor is set", () => {
    const chain = {
      AAA261127C00055000: quote(0.09, 0.08, 0.2), // delta .20: under the floor
      AAA261127C00056000: quote(0.08, 0.07, 0.26), // delta .26: taken
      AAA261127C00057000: quote(0.07, 0.065), // no delta: refused
    };
    const all = new Map(Object.keys(chain).map((k) => [k, 500]));
    expect(chooseLiveContract(chain, { ...q, openInterest: all, minDelta: 0.24 })).toMatchObject({ symbol: "AAA261127C00056000" });
    const none = { AAA261127C00055000: quote(0.09, 0.08, 0.2) };
    expect(chooseLiveContract(none, { ...q, openInterest: all, minDelta: 0.24 })).toMatchObject({ reason: expect.stringContaining("delta of 0.24") });
    expect(OPTION_PLAN.minDelta).toBe(0.24);
    expect(OPTION_PLAN.deltaFloorEquity).toBe(200);
  });

  it("aims the strike at the setup's TP1 when it lies on the trade's side", () => {
    const chain = {
      AAA261127C00051000: quote(0.09, 0.08, 0.45),
      AAA261127C00055000: quote(0.06, 0.05, 0.2),
      AAA261127C00060000: quote(0.03, 0.025, 0.08),
    };
    const all = new Map(Object.keys(chain).map((k) => [k, 500]));
    expect(chooseLiveContract(chain, { ...q, openInterest: all, strikeTarget: 54 })).toMatchObject({ symbol: "AAA261127C00051000" });
    expect(chooseLiveContract(chain, { ...q, openInterest: all, strikeTarget: 56 })).toMatchObject({ symbol: "AAA261127C00055000" });
    expect(chooseLiveContract(chain, { ...q, openInterest: all, strikeTarget: 61 })).toMatchObject({ symbol: "AAA261127C00060000" });
    // A target on the wrong side of the price is ignored: closest to the money.
    expect(chooseLiveContract(chain, { ...q, openInterest: all, strikeTarget: 45 })).toMatchObject({ symbol: "AAA261127C00051000" });
    expect(chooseLiveContract(chain, { ...q, openInterest: all, strikeTarget: null })).toMatchObject({ symbol: "AAA261127C00051000" });
  });

  it("never buys a strike past the target: no contract within reach is no trade", () => {
    // A $35 put on a $64 stock whose target is $58 (owner, 2026-12-09).
    const chain = { MSTR261218P00035000: quote(0.18, 0.16, -0.05), MSTR261218P00050000: quote(0.6, 0.55, -0.1) };
    const all = new Map(Object.keys(chain).map((k) => [k, 500]));
    const put = { ...q, underlying: "MSTR", type: "put" as const, underlyingPrice: 64.39, budget: 32, today: "2026-12-09", openInterest: all, maxDays: 45 };
    const r = chooseLiveContract(chain, { ...put, strikeTarget: 58.1 });
    expect(r).toEqual({ reason: expect.stringMatching(/No contract in budget within reach of the plan.*at or above \$58\.10/) });
    // With no target, a strike more than 10% out of the money is refused too.
    expect(chooseLiveContract(chain, { ...put, strikeTarget: null })).toEqual({ reason: expect.stringMatching(/within reach of the plan.*10% from the price/) });
    // A put whose strike is at or above the target is taken.
    expect(chooseLiveContract({ MSTR261218P00060000: quote(0.3, 0.28, -0.3) }, { ...put, openInterest: new Map([["MSTR261218P00060000", 500]]), strikeTarget: 58.1 })).toMatchObject({ symbol: "MSTR261218P00060000" });
  });

  it("says no trade when nothing qualifies", () => {
    const r = chooseLiveContract({ AAA261127C00055000: quote(0.09, 0.05, 0.2) }, { ...q, openInterest: oi });
    expect(r).toEqual({ reason: expect.stringMatching(/spread within 20% of the ask and open interest of 100 or more/) });
  });
});

describe("the plan's exits", () => {
  const stock = { side: "long" as const, price: 52, stop: 48, tp1: 56 };
  const base = { avgEntry: 0.1, current: 0.12, armed: false, stock, toClose: 300, weekday: 2 };

  it("the tested rule (owner, 2026-12-10): stock stop and cut any time; at the close, up 20% or within 2 trading days of expiry; no break-even or TP1 sale", () => {
    const t = { ...base, rule: "tested" as const, daysToExpiry: 15 };
    expect(planExit({ ...t, stock: { ...stock, price: 48 } })).toBe("stock_stop");
    expect(planExit({ ...t, current: 0.05 })).toBe("cut");
    expect(planExit(t)).toBeNull(); // up 20% mid-session: held to the close
    expect(planExit({ ...t, toClose: 51 })).toBe("close_gain");
    expect(planExit({ ...t, toClose: 51, current: 0.119 })).toBeNull();
    expect(planExit({ ...t, current: 0.1, armed: true, toClose: 51 })).toBeNull(); // no break-even
    expect(planExit({ ...t, current: 0.11, stock: { ...stock, price: 56.1 }, toClose: 51 })).toBeNull(); // no TP1 sale
    expect(planExit({ ...t, current: 0.09, daysToExpiry: 2 })).toBeNull();
    expect(planExit({ ...t, current: 0.09, daysToExpiry: 2, toClose: 51 })).toBe("expiry_window");
    expect(planExit({ ...t, current: 0.09, daysToExpiry: 3, toClose: 51 })).toBeNull();
    expect(planExit({ ...t, current: 0.09, expiresToday: true, daysToExpiry: 0, toClose: 51 })).toBe("expiry_window");
    expect(planExit({ ...t, current: 0.09, weekday: 5, toClose: 51 })).toBeNull(); // Friday switch off
    expect(planExit({ ...t, current: 0.09, weekday: 5, toClose: 51, fridayCloseOut: true })).toBe("close_out");
    expect(planExit({ ...t, stock: null })).toBe("trade_closed");
  });

  it("counts trading days to expiry, weekends out", () => {
    expect(weekdaysToExpiry("2026-11-20", "2026-11-27")).toBe(5);
    expect(weekdaysToExpiry("2026-11-25", "2026-11-27")).toBe(2);
    expect(weekdaysToExpiry("2026-11-27", "2026-11-27")).toBe(0);
    expect(weekdaysToExpiry("2026-11-28", "2026-11-27")).toBe(0);
  });

  it("sells on the stock's stop, the app's close, half the cost, break-even once armed, the stock's TP1, and Friday's close", () => {
    expect(planExit(base)).toBeNull();
    expect(planExit({ ...base, stock: null })).toBe("trade_closed");
    expect(planExit({ ...base, stock: { ...stock, price: 48 } })).toBe("stock_stop");
    expect(planExit({ ...base, stock: { ...stock, side: "short", stop: 53, tp1: 47 } })).toBeNull();
    expect(planExit({ ...base, stock: { ...stock, side: "short", price: 53.5, stop: 53, tp1: 47 } })).toBe("stock_stop");
    expect(planExit({ ...base, current: 0.05 })).toBe("cut");
    expect(planExit({ ...base, current: 0.1 })).toBeNull();
    expect(planExit({ ...base, current: 0.1, armed: true })).toBe("break_even");
    expect(planExit({ ...base, stock: { ...stock, price: 56.1 } })).toBe("tp1");
    expect(planExit({ ...base, weekday: 5, toClose: 51 })).toBeNull(); // Friday switch off (the owner's default): held
    expect(planExit({ ...base, weekday: 5, toClose: 51, fridayCloseOut: true })).toBe("close_out");
    expect(planExit({ ...base, weekday: 2, toClose: 51, expiresToday: true })).toBe("close_out"); // never left to expire
    expect(planExit({ ...base, weekday: 2, toClose: 60, expiresToday: true })).toBeNull();
    expect(planExit({ ...base, weekday: 4, toClose: 21 })).toBeNull(); // Mon to Thu: held overnight
    expect(planExit({ ...base, stock: { ...stock, price: Number.NaN } })).toBeNull(); // no stock price: nothing read from it
  });

  it("rests the take-profit at double the cost", () => {
    expect(planTakeProfit(0.08)).toEqual({ fine: 0.16, coarse: 0.2 });
    expect(planTakeProfit(1.5)).toEqual({ fine: 3, coarse: 3 });
  });

  it("reads the trade id from its orders", () => {
    expect(planTradeId(`gsps-plan-${ID}-1763300000000`)).toBe(ID);
    expect(planTradeId(`gsps-plan-tp-${ID}-1763300000000-c`)).toBe(ID);
    expect(planTradeId(`gsps-momo-${ID}`)).toBeNull();
  });
});

describe("the plan's brakes", () => {
  const g = {
    minutes: 11 * 60, toClose: 300, weekday: 1, today: "2026-11-16", marketOpen: true, halted: false, equity: 30, lastEquity: 30,
    openContracts: 0, dayTradesFree: 3, lossStreakDate: null as string | null,
  };

  it("enters Monday to Thursday only, never on the holiday window", () => {
    expect(planEntryHold(g)).toBeNull();
    expect(planEntryHold({ ...g, weekday: 5 })).toMatch(/Monday to Thursday/);
    expect(planEntryHold({ ...g, weekday: 3, today: "2026-11-25" })).toMatch(/2026-11-25/);
    expect(planEntryHold({ ...g, toClose: 10 })).toMatch(/close/);
  });

  it("two open at most, one under $20, none under $18; down 10% on the day only warns (owner, 2026-12-16)", () => {
    expect(planEntryHold({ ...g, openContracts: 1 })).toBeNull();
    expect(planEntryHold({ ...g, openContracts: 2 })).toMatch(/2 trades already open/);
    expect(planEntryHold({ ...g, equity: 19, lastEquity: 19, openContracts: 1 })).toMatch(/1 trade already open \(under \$20\)/);
    expect(planEntryHold({ ...g, equity: 17.99, lastEquity: 17.99 })).toMatch(/\$18 floor/);
    expect(planEntryHold({ ...g, equity: 18, lastEquity: 18 })).toBeNull();
    expect(planEntryHold({ ...g, equity: 26 })).toBeNull();
  });

  it("keeps a day trade in reserve", () => {
    expect(planEntryHold({ ...g, dayTradesFree: 1 })).toBeNull();
    expect(planEntryHold({ ...g, dayTradesFree: 0 })).toMatch(/reserve/);
  });

  it("warns on the day of a second loss in a row and the trading day after, and never holds (owner, 2026-12-16)", () => {
    expect(nextWeekday("2026-11-13")).toBe("2026-11-16");
    expect(planEntryHold({ ...g, lossStreakDate: "2026-11-13" })).toBeNull();
    expect(planLossStreakWarning({ ...g, lossStreakDate: "2026-11-13" })).toMatch(/Warning: 2 losses in a row.*Nothing is held/);
    expect(planLossStreakWarning({ ...g, today: "2026-11-16", lossStreakDate: "2026-11-13" })).toMatch(/2 losses in a row/);
    expect(planLossStreakWarning({ ...g, today: "2026-11-17", lossStreakDate: "2026-11-13" })).toBeNull();
    expect(planLossStreakWarning({ ...g, lossStreakDate: null })).toBeNull();
  });

  it("counts losses from the plan's own filled orders, newest first", () => {
    const buy = (sym: string, p: string, at: string) => ({ id: `b${sym}`, side: "buy", symbol: sym, client_order_id: `gsps-plan-${ID}-1`, filled_qty: "1", filled_avg_price: p, filled_at: at });
    const sell = (sym: string, p: string, at: string) => ({ id: `s${sym}`, side: "sell", symbol: sym, filled_qty: "1", filled_avg_price: p, filled_at: at });
    const a = [buy("A", "0.10", "2026-11-16T15:00:00Z"), sell("A", "0.05", "2026-11-17T15:00:00Z")];
    const b = [buy("B", "0.10", "2026-11-17T16:00:00Z"), sell("B", "0.08", "2026-11-18T15:00:00Z")];
    const c = [buy("C", "0.10", "2026-11-12T16:00:00Z"), sell("C", "0.20", "2026-11-13T15:00:00Z")];
    expect(lossStreakDate([...a, ...b, ...c] as never, new Set())).toBe("2026-11-18");
    const win = [buy("D", "0.10", "2026-11-18T16:00:00Z"), sell("D", "0.20", "2026-11-18T19:00:00Z")];
    expect(lossStreakDate([...a, ...b, ...win] as never, new Set())).toBeNull();
    // A contract still held is no closed trade.
    expect(lossStreakDate([...a, ...b] as never, new Set(["B"]))).toBeNull();
  });
});

describe("autoLossCap", () => {
  it("is half the premium paid, in dollars, to the cent; nothing for a bad fill", () => {
    expect(autoLossCap(0.25, 1)).toBe(12.5);
    expect(autoLossCap(0.09, 2)).toBe(9);
    expect(autoLossCap(0.333, 1)).toBe(16.65);
    expect(autoLossCap(0, 1)).toBe(0);
    expect(autoLossCap(Number.NaN, 1)).toBe(0);
    expect(autoLossCap(0.2, 0)).toBe(0);
  });
});

describe("optionPlanPass", () => {
  const events: Record<string, unknown>[] = [];
  let armedRows: Record<string, unknown>[] = [];
  /** Buys recorded as sent and not yet accounted for; what was written about them; what each read or write fails with. */
  let claims: Record<string, unknown>[] = [];
  let opens: Record<string, unknown>[] = [];
  let caps: Record<string, unknown>[] | null = null;
  let closedTrades: { id: string }[] = [];
  let claimsError: { message: string } | null = null;
  let insertError: (row: Record<string, unknown>) => { message: string } | null = () => null;
  const patches: Record<string, unknown>[] = [];
  const supabase = {
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      const f: Record<string, unknown> = {};
      let patch: Record<string, unknown> | null = null;
      for (const m of ["select", "order", "limit", "not", "gte"]) b[m] = () => b;
      b.eq = (k: string, v: unknown) => ((f[k] = v), b);
      b.in = (k: string, v: unknown) => ((f[`${k}s`] = v), b);
      b.update = (row: Record<string, unknown>) => ((patch = row), b);
      b.then = (res: (v: unknown) => unknown) => {
        if (patch) patches.push({ ...patch, ref: f.client_order_id });
        const read = () => {
          if (table === "positions") return { data: f.closed === true ? closedTrades : [], error: null };
          if (f.action === "plan_claim") return { data: f.status === "sending" ? claims : [], error: claimsError };
          if (f.action === "plan_open" || (f.actions as string[] | undefined)?.includes("plan_claim")) return { data: opens, error: null };
          if (f.action === "plan_loss_cap" && caps) return { data: caps, error: null };
          return { data: armedRows, error: null };
        };
        return Promise.resolve(patch ? { data: null, error: null } : read()).then(res);
      };
      b.insert = async (row: Record<string, unknown>) => {
        const error = insertError(row);
        if (!error) events.push(row);
        return { error };
      };
      return b;
    },
  } as unknown as SupabaseClient;
  const creds = { key: "k", secret: "s", mode: "live" as const };
  const account = { equity: "30", last_equity: "30", cash: "30", buying_power: "30", currency: "USD", daytrade_count: 0, options_trading_level: 2, options_approved_level: 2 };
  const MON_11 = Date.parse("2026-11-16T16:00:00Z");
  const FRI_1540 = Date.parse("2026-11-20T20:39:00Z");
  const OPEN = { isOpen: true, nextClose: Date.parse("2026-11-16T21:00:00Z") };
  const line = (o: Partial<PlanStockLine> = {}): PlanStockLine => ({
    positionId: ID, symbol: "RUN", side: "long", stop: 18, tp1: 24, openedAt: new Date(MON_11 - 20 * 60_000).toISOString(), automated: true, score: 8, ...o,
  });
  const CALL = "RUN261127C00022000";
  const REF = `gsps-plan-${ID}-${MON_11}`;

  beforeEach(() => {
    vi.clearAllMocks();
    events.length = 0;
    armedRows = [];
    claims = [];
    opens = [];
    caps = null;
    closedTrades = [];
    claimsError = null;
    insertError = () => null;
    patches.length = 0;
    alpaca.getOrderByClientId.mockResolvedValue(null);
    alpaca.listOrders.mockResolvedValue([]);
    alpaca.getOpenOrdersNested.mockResolvedValue([]);
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: CALL, open_interest: "350" }]);
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 20, high: 21, low: 19 }]]));
    // The chain answers a query by underlying; held contracts are valued from their own quotes.
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [CALL]: quote(0.09, 0.08, 0.3) }));
  });

  it("carries the app's Execute-grade trade as a call and rests a +50% take-profit while the account is small", async () => {
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" }).mockResolvedValueOnce({ id: "t1", status: "new" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(r.errors).toEqual([]);
    expect(alpaca.placeOrder).toHaveBeenNthCalledWith(1, creds, expect.objectContaining({ symbol: CALL, side: "buy", qty: 1, type: "limit", limitPrice: 0.09, clientOrderId: `gsps-plan-${ID}-${MON_11}` }));
    expect(alpaca.placeOrder).toHaveBeenNthCalledWith(2, creds, expect.objectContaining({ symbol: CALL, side: "sell", qty: 1, limitPrice: 0.14 }));
    expect(String(events[3].note)).toMatch(/\+50%/);
    // Every live buy carries its own loss cap at half the premium paid: 0.09 x 100 x 1 x 0.5.
    expect(events.map((e) => e.action)).toEqual(["plan_claim", "plan_open", "plan_loss_cap", "plan_take_profit"]);
    expect(events[0]).toMatchObject({ position_id: ID, mode: "live", status: "sending" });
    expect(events[2]).toMatchObject({ symbol: CALL, mode: "live", stop_price: 4.5, status: "active" });
    expect(events[1]).toMatchObject({ position_id: ID, mode: "live", stop_price: 18, client_order_id: REF });
    expect(patches).toEqual([{ status: "accounted", broker_order_id: "b1", ref: REF }]);
  });

  it("marks the trade as copied before the order goes out, even when the broker's reply is lost", async () => {
    alpaca.placeOrder.mockImplementationOnce(async () => {
      expect(events.map((e) => e.action)).toEqual(["plan_claim"]);
      throw new Error("socket closed");
    });
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(events).toEqual([expect.objectContaining({ action: "plan_claim", position_id: ID, client_order_id: REF, status: "sending" })]);
    // Nothing at the broker yet: it stays unaccounted for, for the next run.
    expect(alpaca.getOrderByClientId).toHaveBeenCalledWith(creds, REF);
    expect(patches).toEqual([]);
  });

  it("offers the ask, never what the budget allows (a $0.12 ask was once bid at $0.20)", async () => {
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [CALL]: quote(0.12, 0.11, 0.3) }));
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    await optionPlanPass(supabase, creds, { ...account, cash: "38.93", equity: "38.93" }, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11, { mode: "paper", fixedBudget: 20 });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy", qty: 1, limitPrice: 0.12 }));
    // Paper records its buys before they are sent too.
    expect(events[0]).toMatchObject({ action: "plan_claim", mode: "paper", client_order_id: REF });
  });

  it("never pays more than the approved premium, whatever the budget", async () => {
    const rich = { ...account, equity: "3000", last_equity: "3000", cash: "3000" };
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(1.43, 1.4, 0.3) });
    const r = await optionPlanPass(supabase, creds, rich, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/an ask of \$1.42 or less/);
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(1.42, 1.4, 0.3) });
    await optionPlanPass(supabase, creds, rich, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ side: "buy", limitPrice: 1.42 }));
  });

  it("a lost reply whose order is at the broker is found by its reference and recorded in the same run", async () => {
    alpaca.placeOrder.mockRejectedValueOnce(new Error("socket closed"));
    alpaca.getOrderByClientId.mockResolvedValue({ id: "b1", status: "filled" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11, { contractRule: "tp1" });
    expect(r.errors.filter((e) => /socket/.test(e))).toEqual([]);
    expect(events.map((e) => e.action).slice(0, 3)).toEqual(["plan_claim", "plan_open", "plan_loss_cap"]);
    expect(alpaca.placeOrder.mock.calls.filter((c) => c[1].side === "buy")).toHaveLength(1);
  });

  it("an order the broker won't confirm finished stays unaccounted for", async () => {
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "pending_cancel" });
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.cancelOrder).toHaveBeenCalledWith(creds, "b1");
    expect(events.map((e) => e.action)).toEqual(["plan_claim"]);
    expect(patches).toEqual([]);
    expect(r.held.join(" ")).toMatch(/still pending_cancel at the broker/);
  }, 15_000);

  describe("a buy whose outcome was never recorded", () => {
    const OLD = `gsps-plan-${ID2}-1`;
    const claim = (minutesAgo: number) => ({
      position_id: ID2, symbol: CALL, qty: 1, sim_price: 0.09, stop_price: 18, client_order_id: OLD, note: "RUN long.", created_at: new Date(MON_11 - minutesAgo * 60_000).toISOString(),
    });
    const run = () => optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);

    it("filled: records it with its loss cap, and buys nothing until the next run", async () => {
      claims = [claim(30)];
      alpaca.getOrderByClientId.mockResolvedValue({ id: "b0", status: "filled" });
      alpaca.getOrder.mockResolvedValue({ id: "b0", status: "filled", filled_qty: "1", filled_avg_price: "0.09", filled_at: "2026-11-16T15:30:02Z" });
      const r = await run();
      expect(alpaca.getOrderByClientId).toHaveBeenCalledWith(creds, OLD);
      expect(events).toEqual([
        expect.objectContaining({ action: "plan_open", position_id: ID2, broker_order_id: "b0", client_order_id: OLD, fill_price: 0.09, stop_price: 18 }),
        expect.objectContaining({ action: "plan_loss_cap", symbol: CALL, stop_price: 4.5 }),
      ]);
      expect(patches).toEqual([{ status: "accounted", broker_order_id: "b0", ref: OLD }]);
      expect(alpaca.placeOrder).not.toHaveBeenCalled();
      expect(r.held.join(" ")).toMatch(/accounted for this run/);
    });

    it("still working: cancels it, and records what had filled", async () => {
      claims = [claim(30)];
      alpaca.getOrderByClientId.mockResolvedValue({ id: "b0", status: "accepted" });
      let cancelled = false;
      alpaca.cancelOrder.mockImplementationOnce(async () => ((cancelled = true), null));
      alpaca.getOrder.mockImplementation(async () => (cancelled ? { id: "b0", status: "canceled", filled_qty: "1", filled_avg_price: "0.09" } : { id: "b0", status: "partially_filled" }));
      await run();
      expect(events[0]).toMatchObject({ action: "plan_open", status: "canceled", filled_qty: 1, fill_price: 0.09 });
      expect(events[1]).toMatchObject({ action: "plan_loss_cap" });
      expect(alpaca.placeOrder).not.toHaveBeenCalled();
    }, 15_000);

    it("never received: closes it after two minutes, not before", async () => {
      claims = [claim(1)];
      const early = await run();
      expect(alpaca.getOrderByClientId).not.toHaveBeenCalled();
      expect(patches).toEqual([]);
      expect(early.held.join(" ")).toMatch(/not yet accounted for/);
      claims = [claim(2)];
      await run();
      expect(patches).toEqual([{ status: "not_received", ref: OLD }]);
      expect(events).toEqual([]);
      expect(alpaca.placeOrder).not.toHaveBeenCalled();
      claims = [];
      alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
      alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
      await run();
      expect(alpaca.placeOrder).toHaveBeenCalled();
    });

    it("broker or record unreadable: buys nothing and closes nothing", async () => {
      claims = [claim(30)];
      alpaca.getOrderByClientId.mockRejectedValue(new Error("503"));
      const r = await run();
      expect(r.errors.join(" ")).toMatch(/503/);
      expect(patches).toEqual([]);
      claimsError = { message: "column does not exist" };
      const r2 = await run();
      expect(r2.held.join(" ")).toMatch(/could not be read/);
      expect(alpaca.placeOrder).not.toHaveBeenCalled();
    });

    it("a record half written is finished, not written twice, and a cap set since stands", async () => {
      claims = [claim(30)];
      opens = [{ id: 1 }];
      caps = [];
      alpaca.getOrderByClientId.mockResolvedValue({ id: "b0", status: "filled" });
      alpaca.getOrder.mockResolvedValue({ id: "b0", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
      await run();
      expect(events.map((e) => e.action)).toEqual(["plan_loss_cap"]);
      events.length = 0;
      caps = [{ id: 2 }];
      await run();
      expect(events).toEqual([]);
    });

    it("a loss cap that fails to write leaves the buy unaccounted for", async () => {
      insertError = (row) => (row.action === "plan_loss_cap" ? { message: "timeout" } : null);
      alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" });
      alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
      const r = await run();
      expect(events.map((e) => e.action)).toEqual(["plan_claim", "plan_open"]);
      expect(patches).toEqual([]);
      expect(r.errors.join(" ")).toMatch(/timeout/);
    });
  });

  it("buys nothing on a line marked not to be bought", async () => {
    await optionPlanPass(supabase, creds, account, [], OPEN, [line({ noBuy: true })], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("buys nothing while the owner's pause is the newest marker, and again once resumed", async () => {
    armedRows = [{ action: "plan_entries_paused" }];
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/paused by the owner/);
    armedRows = [{ action: "plan_entries_resumed" }];
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" }).mockResolvedValueOnce({ id: "t1", status: "new" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalled();
  });

  it("follows nothing under Execute grade, nothing by hand, nothing over an hour old, and nothing already carried", async () => {
    const lines = [
      line({ score: 6 }),
      line({ positionId: ID2, automated: false }),
      line({ positionId: "33333333-3333-4333-8333-333333333333", openedAt: new Date(MON_11 - 2 * 3600_000).toISOString() }),
    ];
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, lines, new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/no Execute-grade trade/);
    alpaca.listOrders.mockResolvedValue([{ id: "b0", side: "buy", symbol: CALL, client_order_id: `gsps-plan-${ID}-1`, filled_qty: "1", filled_avg_price: "0.09", filled_at: "2026-11-16T15:30:00Z" }]);
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("takes a spread up to half the ask while the budget is under $200 (owner's choice), 20% above it", async () => {
    expect(planSpreadLimit(10)).toBe(0.5);
    expect(planSpreadLimit(199.99)).toBe(0.5);
    expect(planSpreadLimit(200)).toBe(0.2);
    expect(planSpreadLimit(10, "tested")).toBe(0.1);
    expect(planSpreadLimit(500, "tested")).toBe(0.1);
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.1, 0.06, 0.3) }); // 40% wide
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
    alpaca.placeOrder.mockClear();
    const big = { ...account, equity: "3000", last_equity: "3000", cash: "3000" };
    await optionPlanPass(supabase, creds, big, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("live buys from settled cash only: a sale filled today waits for T+1; paper is unchanged (owner, 2026-12-16)", async () => {
    // $30 cash; $12 of it from a contract sold today leaves $18 settled, nothing above the reserve.
    const sale = (at: string) => [{ id: "s1", side: "sell", symbol: "OLD261120C00010000", status: "filled", type: "limit", filled_qty: "1", filled_avg_price: "0.12", filled_at: at }];
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.1, 0.09, 0.3) });
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    alpaca.listOrders.mockResolvedValue(sale("2026-11-16T15:00:00Z"));
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalledWith(creds, expect.objectContaining({ side: "buy" }));
    // Paper keeps its own cash: the same sale holds nothing back there.
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11, { mode: "paper", fixedBudget: 10 });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
    alpaca.placeOrder.mockClear();
    // Friday's sale settled Monday: live buys again.
    alpaca.listOrders.mockResolvedValue(sale("2026-11-13T15:00:00Z"));
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
  });

  it("live buys nothing below options level 2, or when the broker reports no level", async () => {
    const r = await optionPlanPass(supabase, creds, { ...account, options_trading_level: 1, options_approved_level: 1 }, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/options level is 1; buying calls and puts needs level 2/);
    const { options_trading_level: _a, options_approved_level: _b, ...noLevel } = account;
    void _a; void _b;
    const r2 = await optionPlanPass(supabase, creds, noLevel, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r2.held.join(" ")).toMatch(/options level is unknown/);
    expect(optionsLevelOf({ ...account, options_trading_level: "3", options_approved_level: "2" } as never)).toBe(2);
  });

  it("buys no contract that fails the filter", async () => {
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: CALL, open_interest: "40" }]);
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/open interest of 100/);
  });

  it("buys a put for a short", async () => {
    const PUT = "RUN261127P00018000";
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: PUT, open_interest: "350" }]);
    data.fetchOptionSnapshots.mockResolvedValue({ [PUT]: quote(0.09, 0.08, -0.3) });
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    await optionPlanPass(supabase, creds, account, [], OPEN, [line({ side: "short", stop: 22, tp1: 16 })], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: PUT, side: "buy" }));
  });

  const held = (o: Record<string, string> = {}) => ({ symbol: CALL, qty: "1", side: "long", avg_entry_price: "0.10", current_price: "0.12", asset_class: "us_option", ...o });
  const bought = (at: string) => [{ id: "b0", side: "buy", symbol: CALL, client_order_id: `gsps-plan-${ID}-1`, filled_qty: "1", filled_avg_price: "0.10", filled_at: at }];

  it("sells when the stock breaks the stop, cancelling the take-profit first", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.getOpenOrdersNested.mockResolvedValue([{ id: "t1", symbol: CALL, side: "sell" }]);
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 17.9, high: 21, low: 17.8 }]]));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === "t1" ? { id, status: "canceled" } : { id, status: "filled", filled_qty: "1", filled_avg_price: "0.06" }));
    await optionPlanPass(supabase, creds, account, [held() as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.cancelOrder).toHaveBeenCalledWith(creds, "t1");
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(events[0]).toMatchObject({ action: "plan_close", position_id: ID, status: "filled" });
    expect(String(events[0].note)).toMatch(/broke the trade's stop/);
  });

  it("a member's hold under their own loss cap keeps the plan from selling; a hold without a cap does not", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 17.9, high: 21, low: 17.8 }]]));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.06" });
    armedRows = [
      { symbol: CALL, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-11-16T15:00:00Z" },
      { symbol: CALL, action: "plan_loss_cap", stop_price: 9, status: "active", created_at: "2026-11-16T14:00:00Z" },
    ];
    const r = await optionPlanPass(supabase, creds, account, [held() as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(alpaca.placeOrder).not.toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "sell" }));
    expect(r.held.join(" ")).toMatch(/stock_stop sale not made; the member is holding it/);

    armedRows = [{ symbol: CALL, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-11-16T15:00:00Z" }];
    await optionPlanPass(supabase, creds, account, [held() as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
  });

  it("values a held contract at the middle of its quote, so a wide spread doesn't read as a cut", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.getOpenOrdersNested.mockResolvedValue([{ id: "t1", symbol: CALL, side: "sell" }]);
    // Bought at 0.10 on a 0.05 x 0.10 quote: the bid is half the cost, the middle is 0.075.
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? { [CALL]: quote(0.1, 0.05) } : {}));
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.05" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    // With no quote, the position's own price is read.
    data.fetchOptionSnapshots.mockResolvedValue({});
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === "t1" ? { id, status: "canceled" } : { id, status: "filled", filled_qty: "1", filled_avg_price: "0.05" }));
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.05" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
  });

  it("sells when the app closes the stock trade", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.11" });
    closedTrades = [{ id: ID }];
    await optionPlanPass(supabase, creds, account, [held() as never], OPEN, [], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
  });

  it("holds a contract whose setup left Execute, on the stop it was bought on (owner, 2026-12-30)", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    opens = [{ position_id: ID, stop_price: 17 }, { position_id: ID, stop_price: "18" }];
    const pass = (lines: PlanStockLine[] = []) => optionPlanPass(supabase, creds, account, [held() as never], OPEN, lines, new Set(), Date.now() + 30_000, MON_11, { contractRule: "expected_move" });
    await pass();
    // The same setup id now reads the other way: not this contract's trade, so its stop above the price sells nothing.
    await pass([line({ side: "short", stop: 19, tp1: 16 })]);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    // The stock breaks the newest purchase's stop: sold for that.
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 17.9, high: 21, low: 17.8 }]]));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.06" });
    await pass();
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(String(events[0].note)).toMatch(/broke the trade's stop/);
  });

  it("reads its orders back past the longest contract, so one held for weeks is still managed", async () => {
    await optionPlanPass(supabase, creds, account, [], OPEN, [], new Set(), Date.now() + 30_000, MON_11);
    const since = (alpaca.listOrders.mock.calls as unknown[][])[0][1] as { since: Date };
    expect((MON_11 - since.since.getTime()) / 86_400_000).toBeGreaterThan(OPTION_PLAN.maxDays);
  });

  it("still cuts at half cost with no line and no stop on record", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.05" });
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.05" }) as never], OPEN, [], new Set(), Date.now() + 30_000, MON_11, { contractRule: "expected_move" });
    expect(String(events[0].note)).toMatch(/half its cost/);
  });

  it("arms break-even at +50%, then sells back at the cost", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.getOpenOrdersNested.mockResolvedValue([{ id: "t1", symbol: CALL, side: "sell" }]);
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.15" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(events[0]).toMatchObject({ action: "plan_breakeven_armed", position_id: ID, stop_price: 0.1 });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    events.length = 0;
    armedRows = [{ position_id: ID }];
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === "t1" ? { id, status: "canceled" } : { id, status: "filled", filled_qty: "1", filled_avg_price: "0.10" }));
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.10" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(String(events[0].note)).toMatch(/break-even/);
  });

  it("an emergency same-day exit may take the reserved day trade; a same-day take-profit may not", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-16T15:00:00Z"));
    const twoUsed = { ...account, daytrade_count: 2 };
    // Up 20% on the day it was bought, one day trade left: no take-profit rests.
    await optionPlanPass(supabase, creds, twoUsed, [held() as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    // Worth half its cost: the reserve is spent on the cut.
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.05" });
    await optionPlanPass(supabase, creds, twoUsed, [held({ current_price: "0.05" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    // With none left, it is held to the next session.
    alpaca.closePosition.mockClear();
    const r = await optionPlanPass(supabase, creds, { ...account, daytrade_count: 3 }, [held({ current_price: "0.05" }) as never], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/held to the next session/);
  });

  it("a cut that is the second loss in a row buys nothing the same run", async () => {
    const PRIOR = "RUN261127C00030000";
    alpaca.listOrders.mockResolvedValue([
      { id: "p0", side: "buy", symbol: PRIOR, client_order_id: `gsps-plan-${ID2}-1`, filled_qty: "1", filled_avg_price: "0.10", filled_at: "2026-11-12T15:00:00Z" },
      { id: "p1", side: "sell", symbol: PRIOR, filled_qty: "1", filled_avg_price: "0.04", filled_at: "2026-11-13T15:00:00Z" },
      ...bought("2026-11-13T16:00:00Z"),
    ]);
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.05" });
    const fresh = line({ positionId: "44444444-4444-4444-8444-444444444444", symbol: "NEW" });
    const r = await optionPlanPass(supabase, creds, account, [held({ current_price: "0.05" }) as never], OPEN, [line(), fresh], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/sold this run/);
  });

  it("keeps a day trade for each contract bought today before another entry", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-16T15:00:00Z"));
    const fresh = line({ positionId: "44444444-4444-4444-8444-444444444444", symbol: "NEW" });
    const r = await optionPlanPass(supabase, creds, { ...account, daytrade_count: 2 }, [held() as never], OPEN, [line(), fresh], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/reserve/);
  });

  it("a paper same-day test day enters on a Friday and sells before the close; live keeps its rules", async () => {
    const FRI_11 = Date.parse("2026-11-13T16:00:00Z");
    const fri = { isOpen: true, nextClose: Date.parse("2026-11-13T21:00:00Z") };
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    // A Friday that is no same-day day: live keeps its rules.
    const FRI20 = FRI_11 + 7 * 86_400_000;
    const live = await optionPlanPass(supabase, creds, account, [], { isOpen: true, nextClose: fri.nextClose + 7 * 86_400_000 }, [line({ openedAt: new Date(FRI20).toISOString() })], new Set(), Date.now() + 30_000, FRI20);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(live.held.join(" ")).toMatch(/Monday to Thursday/);
    // A same-day day needs clear momentum: price past the entry level and within 1% of the day's high.
    const fresh = line({ openedAt: new Date(FRI_11).toISOString(), entry: 19 });
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 20, high: 21, low: 19 }]]));
    const flat = await optionPlanPass(supabase, creds, account, [], fri, [fresh], new Set(), Date.now() + 30_000, FRI_11, { mode: "paper", fixedBudget: 500 });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(flat.held.join(" ")).toMatch(/momentum/);
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 20, high: 20.1, low: 19 }]]));
    await optionPlanPass(supabase, creds, account, [], fri, [fresh], new Set(), Date.now() + 30_000, FRI_11, { mode: "paper", fixedBudget: 500 });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
    // No entry in the last hour of a test day.
    alpaca.placeOrder.mockClear();
    const late = await optionPlanPass(supabase, creds, account, [], fri, [line({ openedAt: new Date(FRI_11 + 4 * 3600_000).toISOString(), entry: 19 })], new Set(), Date.now() + 30_000, FRI_11 + 4.5 * 3600_000, { mode: "paper", fixedBudget: 500 });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(late.held.join(" ")).toMatch(/last hour/);
    // A test day may buy a contract expiring that day; live never takes one inside 7 days.
    const ODTE = "RUN261113C00022000";
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [ODTE]: quote(0.05, 0.04, 0.3) }));
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: ODTE, open_interest: "900" }]);
    await optionPlanPass(supabase, creds, account, [], fri, [line({ positionId: ID2, openedAt: new Date(FRI_11).toISOString(), entry: 19 })], new Set(), Date.now() + 30_000, FRI_11, { mode: "paper", fixedBudget: 10 });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: ODTE, side: "buy" }));
    expect(planExit({ avgEntry: 0.1, current: 0.12, armed: false, stock: { side: "long", price: 20, stop: 18, tp1: 24 }, toClose: 50, weekday: 3, sameDay: true })).toBe("close_out");
    expect(planExit({ avgEntry: 0.1, current: 0.12, armed: false, stock: { side: "long", price: 20, stop: 18, tp1: 24 }, toClose: 50, weekday: 3 })).toBeNull();
  });

  it("live on a same-day day: buys on clear momentum, and keeps a day trade for next week", async () => {
    const FRI_11 = Date.parse("2026-11-13T16:00:00Z");
    const fri = { isOpen: true, nextClose: Date.parse("2026-11-13T21:00:00Z") };
    const ODTE = "RUN261113C00022000";
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [ODTE]: quote(0.05, 0.04, 0.3) }));
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: ODTE, open_interest: "900" }]);
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 20, high: 20.1, low: 19 }]]));
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    const fresh = line({ openedAt: new Date(FRI_11).toISOString(), entry: 19 });
    await optionPlanPass(supabase, creds, account, [], fri, [fresh], new Set(), Date.now() + 30_000, FRI_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: ODTE, side: "buy" }));
    // Two day trades used: one left, kept for next week.
    alpaca.placeOrder.mockClear();
    const r = await optionPlanPass(supabase, creds, { ...account, daytrade_count: 2 }, [], fri, [fresh], new Set(), Date.now() + 30_000, FRI_11);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/reserve/);
    expect(sameDayMomentum("short", 21, { price: 20, high: 21, low: 19.9 })).toBe(true);
    expect(sameDayMomentum("short", 19, { price: 20, high: 21, low: 19.9 })).toBe(false);
    expect(sameDayMomentum("long", null, { price: 20, high: 20, low: 19 })).toBe(false);
  });

  it("buys a monitor's setup only once its entry has confirmed on closed bars", async () => {
    // MSTR, Dec 8: a sell waiting for a rally back up to the entry; price sat under it, and the put was bought anyway.
    const monitor = line({ requireCleared: true, entry: 21, side: "long" });
    const notYet = vi.fn(async () => ({ ready: false, stage: "not_touched" as const, note: "" }));
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [monitor], new Set(), Date.now() + 30_000, MON_11, { confirm: notYet as never });
    expect(notYet).toHaveBeenCalledWith(expect.objectContaining({ symbol: "RUN", direction: "bullish", entryTrigger: 21, stopPrice: 18, takeProfit1: 24 }));
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/entry not confirmed on closed bars yet: RUN/);
    // Price past the level is not enough on its own: the reading decides.
    const past = line({ requireCleared: true, entry: 19, side: "long" });
    await optionPlanPass(supabase, creds, account, [], OPEN, [past], new Set(), Date.now() + 30_000, MON_11, { confirm: notYet as never });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    const ready = vi.fn(async () => ({ ready: true, stage: "confirmed" as const, note: "" }));
    await optionPlanPass(supabase, creds, account, [], OPEN, [monitor], new Set(), Date.now() + 30_000, MON_11, { confirm: ready as never });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
  });

  it("follows the owner's directional bias: no put while the dial is on Buy only", async () => {
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [line({ side: "short", stop: 22, tp1: 16 })], new Set(), Date.now() + 30_000, MON_11, { prefs: { fridayCloseOut: false, bias: "BULLISH_ONLY" } });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/against the directional bias \(buy side only\)/);
  });

  it("the expected-move rule reads the daily range and buys about 30 days out", async () => {
    const C30 = "RUN261218C00021000"; // 32 days from Nov 16
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: C30, open_interest: "350" }, { symbol: CALL, open_interest: "350" }]);
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [CALL]: quote(0.09, 0.08, 0.3), [C30]: quote(0.1, 0.09, 0.4) }));
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    const range = vi.fn(async () => 0.5);
    await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11, { contractRule: "expected_move", dailyRange: range });
    expect(range).toHaveBeenCalledWith("RUN", MON_11);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: C30, side: "buy" }));
  });

  it("the expected-move contract carries the tested exit: sold at the close up 20%, no resting take-profit", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-18T15:00:00Z"));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.12" });
    const fri = { isOpen: true, nextClose: Date.parse("2026-11-20T21:00:00Z") };
    const lines = [line({ positionId: ID2, openedAt: new Date(FRI_1540 - 600_000).toISOString() }), line()];
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.11" }) as never], fri, lines, new Set(), Date.now() + 30_000, FRI_1540, { contractRule: "expected_move" });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    await optionPlanPass(supabase, creds, account, [held() as never], fri, lines, new Set(), Date.now() + 30_000, FRI_1540, { contractRule: "expected_move" });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(events.some((e) => (e as { note?: string }).note?.includes("up 20%"))).toBe(true);
  });

  it("is flat by Friday's close and buys nothing on a Friday", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-18T15:00:00Z"));
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: "0.12" });
    const fri = { isOpen: true, nextClose: Date.parse("2026-11-20T21:00:00Z") };
    const lines = [line({ positionId: ID2, openedAt: new Date(FRI_1540 - 600_000).toISOString() }), line()];
    // The Friday switch off (the default): held over the weekend.
    await optionPlanPass(supabase, creds, account, [held() as never], fri, lines, new Set(), Date.now() + 30_000, FRI_1540);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    // Held, it keeps its resting take-profit; only a sell goes out.
    expect(alpaca.placeOrder).not.toHaveBeenCalledWith(creds, expect.objectContaining({ side: "buy" }));
    alpaca.placeOrder.mockClear();
    const r = await optionPlanPass(supabase, creds, account, [held() as never], fri, lines, new Set(), Date.now() + 30_000, FRI_1540, { prefs: { fridayCloseOut: true, bias: "BOTH" } });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/sold this run/);
  });

  it("never touches an option it didn't buy, or a mirror symbol; does nothing with the market closed", async () => {
    alpaca.listOrders.mockResolvedValue([{ ...bought("2026-11-13T15:00:00Z")[0], client_order_id: `gsps-momo-${ID}` }]);
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.01" }) as never], OPEN, [], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    await optionPlanPass(supabase, creds, account, [held({ current_price: "0.01" }) as never], OPEN, [], new Set([CALL]), Date.now() + 30_000, MON_11);
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    const r = await optionPlanPass(supabase, creds, account, [held({ current_price: "0.01" }) as never], { isOpen: false, nextClose: Number.NaN }, [], new Set(), Date.now() + 30_000, MON_11);
    expect(r.placed).toBe(0);
    expect(alpaca.listOrders).toHaveBeenCalledTimes(2);
  });

  it("paper practices at the live size", async () => {
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.09, 0.08, 0.3), RUN261127C00020000: quote(0.9, 0.8, 0.5) });
    alpaca.listOptionContracts.mockResolvedValue([{ symbol: CALL, open_interest: "350" }, { symbol: "RUN261127C00020000", open_interest: "900" }]);
    const big = { ...account, equity: "100000", last_equity: "100000", cash: "100000" };
    await optionPlanPass(supabase, creds, big, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11, { mode: "paper", fixedBudget: 10 });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL }));
    expect(events[0]).toMatchObject({ mode: "paper" });
  });

  it("rests +100% once the trade budget is $200 or more", async () => {
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" }).mockResolvedValueOnce({ id: "t1", status: "new" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const big = { ...account, equity: "600", last_equity: "600", cash: "600" };
    await optionPlanPass(supabase, creds, big, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(alpaca.placeOrder).toHaveBeenNthCalledWith(2, creds, expect.objectContaining({ side: "sell", limitPrice: 0.18 }));
  });

  it("takes a contract under a .24 delta while equity is under $200, and refuses it from $200 up", async () => {
    data.fetchOptionSnapshots.mockImplementation(async (q: unknown) => ("symbols" in (q as object) ? {} : { [CALL]: quote(0.09, 0.08, 0.1) }));
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" }).mockResolvedValueOnce({ id: "t1", status: "new" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const small = await optionPlanPass(supabase, creds, account, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(small.placed).toBeGreaterThan(0);
    alpaca.placeOrder.mockClear();
    const big = { ...account, equity: "250", last_equity: "250", cash: "250" };
    const refused = await optionPlanPass(supabase, creds, big, [], OPEN, [line()], new Set(), Date.now() + 30_000, MON_11);
    expect(refused.placed).toBe(0);
    expect(refused.held.join(" ")).toMatch(/delta of 0\.24/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("uses the plan's figures", () => {
    expect(OPTION_PLAN).toMatchObject({ takeProfit: 1, cut: 0.5, breakEvenAfter: 0.5, maxOpen: 2, minDays: 7, maxSpreadFrac: 0.2, minOpenInterest: 100, minScore: 7 });
  });
});

describe("enteredLevel (a monitor's setup must be through its entry)", () => {
  it("long needs price above, short below, and both need a known entry and price", async () => {
    const { enteredLevel } = await import("@/lib/brokers/option-plan");
    expect(enteredLevel("long", 10, 10.5)).toBe(true);
    expect(enteredLevel("long", 10, 10)).toBe(false);
    expect(enteredLevel("long", 10, 9.5)).toBe(false);
    expect(enteredLevel("short", 10, 9.5)).toBe(true);
    expect(enteredLevel("short", 10, 10.5)).toBe(false);
    expect(enteredLevel("long", null, 10)).toBe(false);
    expect(enteredLevel("long", 10, undefined)).toBe(false);
    expect(enteredLevel("long", 10, NaN)).toBe(false);
  });
});

describe("the owner's expected-move rule (owner, 2026-12-09)", () => {
  const all = (chain: Record<string, unknown>) => new Map(Object.keys(chain).map((k) => [k, 500]));
  it("reads the average daily range over closed sessions", () => {
    const bars = Array.from({ length: 15 }, (_, i) => ({ h: 102 + i, l: 98 + i, c: 100 + i }));
    expect(averageDailyRange(bars)).toBeCloseTo(4);
    expect(averageDailyRange(bars.slice(0, 14))).toBeNull();
    expect(tradingDaysIn(30)).toBe(21);
    expect(tradingDaysIn(0)).toBe(1);
  });

  it("takes the strike closest to the money inside the expected move, about 30 days out", () => {
    // COIN at $100 with a $2 daily range: 30 days out (21 trading days) reaches $42 either way.
    const chain = {
      COIN270108C00105000: quote(0.3, 0.28, 0.2),
      COIN270108C00150000: quote(0.05, 0.04, 0.02),
      COIN261218C00101000: quote(0.25, 0.24, 0.3), // 9 days: outside the 30-day window
    };
    const q = { underlying: "COIN", type: "call" as const, underlyingPrice: 100, budget: 32, today: "2026-12-09", minDays: 30, maxDays: 45, openInterest: all(chain) };
    expect(chooseLiveContract(chain, { ...q, expectedMove: { perDay: 2 } })).toMatchObject({ symbol: "COIN270108C00105000" });
    // Only the far strike in budget: outside the move, no trade.
    const far = { COIN270108C00150000: quote(0.05, 0.04, 0.02) };
    expect(chooseLiveContract(far, { ...q, openInterest: all(far), expectedMove: { perDay: 2 } })).toEqual({ reason: expect.stringMatching(/inside the expected move.*\$150/) });
    // An unread range is no trade.
    expect(chooseLiveContract(chain, { ...q, expectedMove: { perDay: Number.NaN } })).toEqual({ reason: expect.stringMatching(/No daily range read/) });
  });

  it("an in-the-money strike past the move is refused too", () => {
    const chain = { COIN270108C00050000: quote(0.3, 0.28, 0.95) };
    const r = chooseLiveContract(chain, { underlying: "COIN", type: "call", underlyingPrice: 100, budget: 32, today: "2026-12-09", minDays: 30, maxDays: 45, openInterest: all(chain), expectedMove: { perDay: 2 } });
    expect(r).toEqual({ reason: expect.stringMatching(/inside the expected move/) });
  });

  it("the MSTR put would not have been bought: $35 is far outside a 30-day move from $64", () => {
    const chain = { MSTR270108P00035000: quote(0.3, 0.28, -0.05) };
    const r = chooseLiveContract(chain, { underlying: "MSTR", type: "put", underlyingPrice: 64.39, budget: 32, today: "2026-12-09", minDays: 30, maxDays: 45, openInterest: all(chain), expectedMove: { perDay: 1.2 } });
    expect(r).toEqual({ reason: expect.stringMatching(/inside the expected move/) });
  });
});

describe("biasAllows (the Automation page's directional bias)", () => {
  it("Buy only takes calls, Sell only takes puts", () => {
    expect(biasAllows("BOTH", "short")).toBe(true);
    expect(biasAllows("BULLISH_ONLY", "long")).toBe(true);
    expect(biasAllows("BULLISH_ONLY", "short")).toBe(false);
    expect(biasAllows("BEARISH_ONLY", "long")).toBe(false);
    expect(biasAllows("BEARISH_ONLY", "short")).toBe(true);
  });
});

describe("readDailyRange", () => {
  it("averages the last 14 closed sessions and leaves today's bar out", async () => {
    // Alpaca's daily bar is stamped at midnight New York (05:00 UTC in winter).
    const day = (i: number) => new Date(Date.UTC(2026, 10, 10 + i, 5)).toISOString();
    const bars = Array.from({ length: 15 }, (_, i) => ({ t: day(i), o: 100, h: 102, l: 98, c: 100, v: 1 }));
    const today = { t: day(15), o: 100, h: 200, l: 50, c: 100, v: 1 }; // today's session: a huge range so far
    provider.fetchBars.mockResolvedValueOnce([...bars, today]);
    const now = Date.parse(day(15)) + 15 * 3_600_000; // 3 PM New York, same day
    expect(await readDailyRange("RUN", now)).toBeCloseTo(4);
  });
});

describe("live take-profit fills", () => {
  it("records a filled take-profit once and tells the owner", async () => {
    const rows: Record<string, unknown>[] = [];
    let seen: Record<string, unknown>[] = [];
    const sb = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        let action: unknown;
        for (const m of ["select", "in", "order", "limit", "not", "gte"]) b[m] = () => b;
        b.eq = (k: string, v: unknown) => ((action = k === "action" ? v : action), b);
        b.maybeSingle = async () => ({ data: null, error: null });
        b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: table === "paper_mirror_events" && action !== "plan_claim" ? seen : [], error: null }).then(res);
        b.insert = async (row: Record<string, unknown>) => (rows.push(row), { error: null });
        return b;
      },
    } as unknown as SupabaseClient;
    const now = Date.parse("2026-11-17T16:00:00Z");
    const tp = { id: "tp1", side: "sell", symbol: "RUN261127C00022000", client_order_id: `gsps-plan-tp-${ID}-1-c`, status: "filled", filled_qty: "1", filled_avg_price: "0.15", filled_at: "2026-11-17T15:00:00Z" };
    alpaca.listOrders.mockResolvedValue([tp]);
    alpaca.getOpenOrdersNested.mockResolvedValue([]);
    const creds = { key: "k", secret: "s", mode: "live" as const };
    const account = { equity: "30", last_equity: "30", cash: "30", buying_power: "30", currency: "USD", daytrade_count: 0, options_trading_level: 2, options_approved_level: 2 };
    await optionPlanPass(sb, creds, account, [], { isOpen: true, nextClose: Date.parse("2026-11-17T21:00:00Z") }, [], new Set(), Date.now() + 30_000, now);
    expect(rows.filter((r) => r.action === "plan_tp_filled")).toEqual([expect.objectContaining({ broker_order_id: "tp1", position_id: ID, mode: "live", fill_price: 0.15 })]);
    rows.length = 0;
    seen = [{ broker_order_id: "tp1" }];
    await optionPlanPass(sb, creds, account, [], { isOpen: true, nextClose: Date.parse("2026-11-17T21:00:00Z") }, [], new Set(), Date.now() + 30_000, now);
    expect(rows.filter((r) => r.action === "plan_tp_filled")).toEqual([]);
  });
});
