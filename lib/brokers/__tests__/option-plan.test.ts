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

import {
  autoLossCap,
  biasAllows,
  lossStreakDate,
  nextWeekday,
  optionPlanPass,
  optionsLevelOf,
  planEntryHold,
  planLossStreakWarning,
  planTradeId,
} from "@/lib/brokers/option-plan";
import { OPTION_RULES } from "@/lib/options/optionRules";
import type { OptionPick, pickOptionToBuy } from "@/lib/options/optionEntry";
import type { HeldOptionRead, readHeldOption } from "@/lib/options/optionHold";
import type { OptionSetup } from "@/lib/options/optionSetups";

const quote = (ap: number, bp: number) => ({ latestQuote: { ap, bp } });
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

it("reads the trade id from its orders", () => {
  expect(planTradeId(`gsps-plan-${ID}-1`)).toBe(ID);
  // A sale left resting by the retired take-profit still names its trade.
  expect(planTradeId(`gsps-plan-tp-${ID}-1`)).toBe(ID);
  expect(planTradeId(`gsps-momo-${ID}-1`)).toBeNull();
});

describe("the plan's brakes", () => {
  const g = {
    toClose: 300, marketOpen: true, halted: false, equity: 30, openContracts: 0, dayTradesFree: 3,
  };

  it("enters on any session, but not halted, closed, or in the last 15 minutes", () => {
    expect(planEntryHold(g)).toBeNull();
    expect(planEntryHold({ ...g, toClose: 15 })).toBeNull();
    expect(planEntryHold({ ...g, toClose: 14 })).toMatch(/close/);
    expect(planEntryHold({ ...g, toClose: NaN })).toMatch(/close/);
    expect(planEntryHold({ ...g, marketOpen: false })).toMatch(/closed/);
    expect(planEntryHold({ ...g, halted: true })).toMatch(/halted/);
  });

  it("two open at most, one under $20, none under $18; down 10% on the day only warns (owner, 2026-12-16)", () => {
    expect(planEntryHold({ ...g, openContracts: 1 })).toBeNull();
    expect(planEntryHold({ ...g, openContracts: 2 })).toMatch(/2 trades already open/);
    expect(planEntryHold({ ...g, equity: 19, openContracts: 1 })).toMatch(/1 trade already open \(under \$20\)/);
    expect(planEntryHold({ ...g, equity: 17.99 })).toMatch(/\$18 floor/);
    expect(planEntryHold({ ...g, equity: 18 })).toBeNull();
    expect(planEntryHold({ ...g, equity: 26 })).toBeNull();
  });

  it("keeps a day trade in reserve", () => {
    expect(planEntryHold({ ...g, dayTradesFree: 1 })).toBeNull();
    expect(planEntryHold({ ...g, dayTradesFree: 0 })).toMatch(/reserve/);
  });

  it("warns on the day of a second loss in a row and the trading day after, and never holds (owner, 2026-12-16)", () => {
    expect(nextWeekday("2026-11-13")).toBe("2026-11-16");
    expect(planLossStreakWarning({ today: "2026-11-16", lossStreakDate: "2026-11-13" })).toMatch(/Warning: 2 losses in a row.*Nothing is held/);
    expect(planLossStreakWarning({ today: "2026-11-16", lossStreakDate: "2026-11-13" })).toMatch(/2 losses in a row/);
    expect(planLossStreakWarning({ today: "2026-11-17", lossStreakDate: "2026-11-13" })).toBeNull();
    expect(planLossStreakWarning({ today: "2026-11-16", lossStreakDate: null })).toBeNull();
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
  let claimsError: { message: string } | null = null;
  let pauseError: { message: string } | null = null;
  let insertError: (row: Record<string, unknown>) => { message: string } | null = () => null;
  const patches: Record<string, unknown>[] = [];
  const supabase = {
    from: () => {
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
          if (f.action === "plan_claim") return { data: f.status === "sending" ? claims : [], error: claimsError };
          if (f.action === "plan_open" || (f.actions as string[] | undefined)?.includes("plan_claim")) return { data: opens, error: null };
          if (f.action === "plan_loss_cap" && caps) return { data: caps, error: null };
          const pauseRead = (f.actions as string[] | undefined)?.includes("plan_entries_paused");
          return pauseRead && pauseError ? { data: null, error: pauseError } : { data: armedRows, error: null };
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
  const OPEN = { isOpen: true, nextClose: Date.parse("2026-11-16T21:00:00Z") };
  const setup = (o: Partial<OptionSetup> = {}): OptionSetup => ({ id: ID, symbol: "RUN", side: "long", stop: 18, target: 24, score: 8, ...o });
  const CALL = "RUN261218C00022000";
  const choice = (o: Partial<OptionPick["choice"]> = {}): OptionPick["choice"] => ({
    symbol: CALL, type: "call", expiration: "2026-12-18", strike: 22, bid: 0.08, ask: 0.09, openInterest: 350, qty: 1, limitPrice: 0.09, cost: 9, gainAtTarget: 3, lastDay: "2026-12-17", ...o,
  });
  /** The shared entry rules, answering with one contract; their own tests are lib/options/__tests__/optionEntry.test.ts. */
  const pick = vi.fn<typeof pickOptionToBuy>();
  const NOTHING: HeldOptionRead = { reason: null, currentStop: 18, raisedStop: null, stockProtectedAt: null, optionProtectedAt: null, unread: [] };
  /** The shared hold rules; their own tests are lib/options/__tests__/optionHold.test.ts. */
  const hold = vi.fn<typeof readHeldOption>();
  const REF = `gsps-plan-${ID}-${MON_11}`;

  beforeEach(() => {
    vi.clearAllMocks();
    events.length = 0;
    armedRows = [];
    claims = [];
    opens = [];
    caps = null;
    claimsError = null;
    pauseError = null;
    insertError = () => null;
    patches.length = 0;
    alpaca.getOrderByClientId.mockResolvedValue(null);
    alpaca.listOrders.mockResolvedValue([]);
    alpaca.getOpenOrdersNested.mockResolvedValue([]);
    data.fetchDayRanges.mockResolvedValue(new Map([["RUN", { price: 20 }]]));
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.13, 0.12) });
    pick.mockImplementation(async (setups, q) => ({ pick: setups.length === 0 || !(q.budget > 0) ? null : { setup: setups[0], type: "call", rules: ["old_level_crossed"], stockPrice: 20, choice: choice(), again: false }, reasons: [] }));
    hold.mockResolvedValue(NOTHING);
  });
  type Opts = NonNullable<Parameters<typeof optionPlanPass>[9]>;
  const pass = (o: { acct?: Parameters<typeof optionPlanPass>[2]; positions?: unknown[]; setups?: OptionSetup[]; mirror?: Set<string>; opts?: Opts; now?: number } = {}) =>
    optionPlanPass(supabase, creds, o.acct ?? account, (o.positions ?? []) as never, OPEN, o.setups ?? [setup()], o.mirror ?? new Set(), Date.now() + 30_000, o.now ?? MON_11, { pick, hold, ...o.opts });


  it("buys the contract the shared rules chose, records it before it is sent, and rests no take-profit", async () => {
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const r = await pass();
    expect(r.errors).toEqual([]);
    expect(alpaca.placeOrder).toHaveBeenCalledTimes(1);
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy", qty: 1, type: "limit", limitPrice: 0.09, clientOrderId: REF }));
    // Every live buy carries its own loss cap at half the premium paid: 0.09 x 100 x 1 x 0.5.
    expect(events.map((e) => e.action)).toEqual(["plan_claim", "plan_open", "plan_loss_cap"]);
    // What the hold rules need later is on the claim: the stock's price and stop then, and the timing rule.
    expect(events[0]).toMatchObject({ position_id: ID, mode: "live", status: "sending", stop_price: 18, stock_price: 20, timing_rule: "old_level_crossed" });
    expect(events[1]).toMatchObject({ position_id: ID, mode: "live", stop_price: 18, client_order_id: REF, stock_price: 20 });
    expect(events[2]).toMatchObject({ symbol: CALL, mode: "live", stop_price: 4.5, status: "active" });
    expect(patches).toEqual([{ status: "accounted", broker_order_id: "b1", ref: REF }]);
  });

  it("live risks about $20 above its $18 reserve; the paper copy follows the 10% rule and carries no loss cap", async () => {
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const at = (equity: string) => ({ ...account, equity, last_equity: equity, cash: equity });
    await pass({ acct: at("30") });
    await pass({ acct: at("3000") });
    expect(pick.mock.calls.map((c) => c[1].budget)).toEqual([12, 20]);
    events.length = 0;
    await pass({ acct: at("1000"), opts: { mode: "paper" } });
    expect(pick.mock.calls[2][1].budget).toBe(100);
    expect(events.map((e) => [e.action, e.mode])).toEqual([["plan_claim", "paper"], ["plan_open", "paper"]]);
  });

  it("waits, and says why, when the shared rules pick nothing or can't be read", async () => {
    pick.mockResolvedValueOnce({ pick: null, reasons: ["RUN: no buy signal on the daily chart."] });
    expect((await pass()).held.join(" ")).toMatch(/nothing bought\. RUN: no buy signal/);
    pick.mockRejectedValueOnce(new Error("feed down"));
    expect((await pass()).errors.join(" ")).toMatch(/feed down/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("sends nothing when the buy can't be recorded first", async () => {
    insertError = () => ({ message: "timeout" });
    expect((await pass()).errors.join(" ")).toMatch(/timeout/);
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("sends nothing once the run's time is up, whatever was chosen", async () => {
    const r = await optionPlanPass(supabase, creds, account, [], OPEN, [setup()], new Set(), Date.now() - 1, MON_11, { pick, hold });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/too late in this run/);
  });

  it("marks the trade as copied before the order goes out, even when the broker's reply is lost", async () => {
    alpaca.placeOrder.mockImplementationOnce(async () => {
      expect(events.map((e) => e.action)).toEqual(["plan_claim"]);
      throw new Error("socket closed");
    });
    await pass();
    expect(events).toEqual([expect.objectContaining({ action: "plan_claim", position_id: ID, client_order_id: REF, status: "sending" })]);
    // Nothing at the broker yet: it stays unaccounted for, for the next run.
    expect(alpaca.getOrderByClientId).toHaveBeenCalledWith(creds, REF);
    expect(patches).toEqual([]);
  });

  it("a lost reply whose order is at the broker is found by its reference and recorded in the same run", async () => {
    alpaca.placeOrder.mockRejectedValueOnce(new Error("socket closed"));
    alpaca.getOrderByClientId.mockResolvedValue({ id: "b1", status: "filled" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    const r = await pass();
    expect(r.errors.filter((e) => /socket/.test(e))).toEqual([]);
    expect(events.map((e) => e.action).slice(0, 3)).toEqual(["plan_claim", "plan_open", "plan_loss_cap"]);
    expect(alpaca.placeOrder.mock.calls.filter((c) => c[1].side === "buy")).toHaveLength(1);
  });

  it("an order the broker won't confirm finished stays unaccounted for", async () => {
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "pending_cancel" });
    const r = await pass();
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
    const run = () => pass();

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

  it("buys nothing while the owner's pause is the newest marker, and again once resumed", async () => {
    armedRows = [{ action: "plan_entries_paused" }];
    const r = await pass();
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/paused by the owner/);
    armedRows = [{ action: "plan_entries_resumed" }];
    alpaca.placeOrder.mockResolvedValueOnce({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "filled", filled_qty: "1", filled_avg_price: "0.09" });
    await pass();
    expect(alpaca.placeOrder).toHaveBeenCalled();
  });

  it("a pause marker that can't be read counts as paused on live", async () => {
    pauseError = { message: "timeout" };
    const r = await pass();
    expect(r.held.join(" ")).toMatch(/paused by the owner/);
    expect(pick).not.toHaveBeenCalled();
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
  });

  it("tells the shared rules which setups were bought and what is held", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    pick.mockResolvedValue({ pick: null, reasons: [] });
    await pass({ positions: [held()] });
    const q = pick.mock.calls[0][1];
    expect([...q.taken]).toEqual([ID]);
    expect(q.held).toEqual([{ symbol: CALL, underlying: "RUN", type: "call", entryPremium: 0.1, bid: 0.12, boughtAt: "2026-11-13T15:00:00Z" }]);
  });

  it("live buys from settled cash only: a sale filled today waits for T+1; paper is unchanged (owner, 2026-12-16)", async () => {
    // $30 cash; $12 of it from a contract sold today leaves $18 settled, nothing above the reserve.
    const sale = (at: string) => [{ id: "s1", side: "sell", symbol: "OLD261120C00010000", status: "filled", type: "limit", filled_qty: "1", filled_avg_price: "0.12", filled_at: at }];
    alpaca.placeOrder.mockResolvedValue({ id: "b1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "b1", status: "canceled", filled_qty: "0" });
    alpaca.listOrders.mockResolvedValue(sale("2026-11-16T15:00:00Z"));
    await pass();
    expect(alpaca.placeOrder).not.toHaveBeenCalledWith(creds, expect.objectContaining({ side: "buy" }));
    // Paper keeps its own cash: the same sale holds nothing back there.
    await pass({ opts: { mode: "paper" } });
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
    alpaca.placeOrder.mockClear();
    // Friday's sale settled Monday: live buys again.
    alpaca.listOrders.mockResolvedValue(sale("2026-11-13T15:00:00Z"));
    await pass();
    expect(alpaca.placeOrder).toHaveBeenCalledWith(creds, expect.objectContaining({ symbol: CALL, side: "buy" }));
  });

  it("live buys nothing below options level 2, or when the broker reports no level", async () => {
    const r = await pass({ acct: { ...account, options_trading_level: 1, options_approved_level: 1 } });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/options level is 1; buying calls and puts needs level 2/);
    const { options_trading_level: _a, options_approved_level: _b, ...noLevel } = account;
    void _a; void _b;
    const r2 = await pass({ acct: noLevel });
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r2.held.join(" ")).toMatch(/options level is unknown/);
    expect(optionsLevelOf({ ...account, options_trading_level: "3", options_approved_level: "2" } as never)).toBe(2);
  });

  const held = (o: Record<string, string> = {}) => ({ symbol: CALL, qty: "1", side: "long", avg_entry_price: "0.10", current_price: "0.12", asset_class: "us_option", ...o });
  const bought = (at: string) => [{ id: "b0", side: "buy", symbol: CALL, client_order_id: `gsps-plan-${ID}-1`, filled_qty: "1", filled_avg_price: "0.10", filled_at: at }];

  const filledSale = (price = "0.06") => {
    alpaca.closePosition.mockResolvedValue({ id: "x1", status: "accepted" });
    alpaca.getOrder.mockResolvedValue({ id: "x1", status: "filled", filled_qty: "1", filled_avg_price: price });
  };
  const sells = (reason: HeldOptionRead["reason"]) => hold.mockResolvedValue({ ...NOTHING, reason });

  it("sells when the shared rules say so, cancelling a resting sale first", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    alpaca.getOpenOrdersNested.mockResolvedValue([{ id: "t1", symbol: CALL, side: "sell" }]);
    filledSale();
    alpaca.getOrder.mockImplementation(async (_c: unknown, id: string) => (id === "t1" ? { id, status: "canceled" } : { id, status: "filled", filled_qty: "1", filled_avg_price: "0.06" }));
    sells("stock_stop");
    await pass({ positions: [held()] });
    expect(alpaca.cancelOrder).toHaveBeenCalledWith(creds, "t1");
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(events.at(-1)).toMatchObject({ action: "plan_close", position_id: ID, status: "filled" });
    expect(String(events.at(-1)!.note)).toMatch(/broke the trade's stop/);
  });

  it("holds through a gain and a setup that left Execute: no sale without a rule", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.31, 0.3) });
    const r = await pass({ positions: [held()], setups: [] });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(alpaca.placeOrder).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/Holding/);
  });

  it("the half-cost cut is the live account's alone", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    data.fetchOptionSnapshots.mockResolvedValue({ [CALL]: quote(0.055, 0.05) });
    filledSale("0.05");
    // The real rules, with nothing on record: the option's own quote decides.
    await pass({ positions: [held()], opts: { mode: "paper", hold: undefined } });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    await pass({ positions: [held()], opts: { hold: undefined } });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(String(events.at(-1)!.note)).toMatch(/half its cost/);
  });

  it("gives the hold rules the buy's own record, never an earlier hold's, and stores what moved once", async () => {
    alpaca.listOrders.mockResolvedValue([
      { ...bought("2026-10-13T15:00:00Z")[0], id: "old", client_order_id: `gsps-plan-${ID2}-1` },
      ...bought("2026-11-13T15:00:00Z"),
    ]);
    const claimed = [
      { symbol: CALL, action: "plan_claim", stop_price: 12, stock_price: 14, client_order_id: `gsps-plan-${ID2}-1`, created_at: "2026-10-13T15:00:00Z" },
      { symbol: CALL, action: "plan_stop", stop_price: 13, created_at: "2026-10-14T15:00:00Z" },
      { symbol: CALL, action: "plan_protect_option", stop_price: 13, created_at: "2026-10-14T15:00:00Z" },
      { symbol: CALL, action: "plan_claim", stop_price: "17", stock_price: "19", client_order_id: `gsps-plan-${ID}-1`, created_at: "2026-11-13T15:00:00Z" },
    ];
    opens = claimed;
    const AT = "2026-11-16T16:00:00.000Z";
    hold.mockResolvedValue({ ...NOTHING, currentStop: 18.5, optionProtectedAt: AT });
    await pass({ positions: [held()], setups: [] });
    expect(hold.mock.calls[0][0]).toEqual({ symbol: CALL, entryPremium: 0.1, boughtAt: "2026-11-13T15:00:00Z", stockEntry: 19, entryStop: 17, movedStop: null, stockProtectedAt: null, optionProtectedAt: null });
    expect(hold.mock.calls[0][1]).toMatchObject({ policy: "owner_live", quote: { bid: 0.12, ask: 0.13 }, stockPrice: 20, fridayCloseOut: false });
    expect(events.map((e) => [e.action, e.stop_price, e.position_id])).toEqual([["plan_stop", 18.5, ID], ["plan_protect_option", 18.5, ID]]);
    // Already on record: read back, and not written again.
    events.length = 0;
    opens = [...claimed, { symbol: CALL, action: "plan_stop", stop_price: 18.5, created_at: AT }, { symbol: CALL, action: "plan_protect_option", stop_price: 18.5, created_at: AT }];
    await pass({ positions: [held()], setups: [] });
    expect(hold.mock.calls[1][0]).toMatchObject({ entryStop: 17, movedStop: 18.5, optionProtectedAt: AT });
    expect(events).toEqual([]);
  });

  it("a member's hold under their own loss cap keeps the plan from selling; a hold without a cap does not", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    filledSale();
    sells("stock_stop");
    armedRows = [
      { symbol: CALL, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-11-16T15:00:00Z" },
      { symbol: CALL, action: "plan_loss_cap", stop_price: 9, status: "active", created_at: "2026-11-16T14:00:00Z" },
    ];
    const r = await pass({ positions: [held()] });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/stock_stop sale not made; the member is holding it/);
    armedRows = [{ symbol: CALL, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-11-16T15:00:00Z" }];
    await pass({ positions: [held()] });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
  });

  it("reads its orders back past the longest contract, so one held for weeks is still managed", async () => {
    await pass({ setups: [] });
    const since = (alpaca.listOrders.mock.calls as unknown[][])[0][1] as { since: Date };
    expect((MON_11 - since.since.getTime()) / 86_400_000).toBeGreaterThan(OPTION_RULES.maxDays);
  });

  it("a same-day sale may take the reserved day trade, except one that can wait", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-16T15:00:00Z"));
    filledSale();
    sells("trend_turned");
    const r = await pass({ acct: { ...account, daytrade_count: 2 }, positions: [held()] });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/held to the next session/);
    sells("half_cost");
    const r2 = await pass({ acct: { ...account, daytrade_count: 3 }, positions: [held()] });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    expect(r2.held.join(" ")).toMatch(/held to the next session/);
    await pass({ acct: { ...account, daytrade_count: 2 }, positions: [held()] });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
  });

  it("a run that sold buys nothing: the next run reads the sale first", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T16:00:00Z"));
    filledSale();
    sells("half_cost");
    const r = await pass({ positions: [held()] });
    expect(alpaca.closePosition).toHaveBeenCalledWith(creds, CALL);
    expect(pick).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/sold this run/);
  });

  it("keeps a day trade for each contract bought today before another entry", async () => {
    alpaca.listOrders.mockResolvedValue(bought("2026-11-16T15:00:00Z"));
    const r = await pass({ acct: { ...account, daytrade_count: 2 }, positions: [held()] });
    expect(pick).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/reserve/);
  });

  it("follows the owner's directional dial on live, and gives paper both sides", async () => {
    const short = setup({ id: ID2, symbol: "DWN", side: "short", stop: 22, target: 16 });
    pick.mockResolvedValue({ pick: null, reasons: [] });
    const prefs = { fridayCloseOut: false, bias: "BULLISH_ONLY" as const };
    const r = await pass({ setups: [short], opts: { prefs } });
    expect(pick).not.toHaveBeenCalled();
    expect(r.held.join(" ")).toMatch(/against the directional bias \(buy side only\)/);
    await pass({ setups: [setup(), short], opts: { prefs } });
    expect(pick.mock.calls[0][0].map((s) => s.symbol)).toEqual(["RUN"]);
    await pass({ setups: [setup(), short], opts: { prefs, mode: "paper" } });
    expect(pick.mock.calls[1][0].map((s) => s.symbol)).toEqual(["RUN", "DWN"]);
  });

  it("buys on a Friday, and asks for the Friday sale only near the close with the owner's switch on", async () => {
    const FRI = (hhmm: string) => Date.parse(`2026-11-20T${hhmm}:00Z`);
    const fri = { isOpen: true, nextClose: FRI("21:00") };
    alpaca.listOrders.mockResolvedValue(bought("2026-11-18T15:00:00Z"));
    pick.mockResolvedValue({ pick: null, reasons: [] });
    const at = (now: number, on: boolean) => optionPlanPass(supabase, creds, account, [held()] as never, fri, [setup()], new Set(), Date.now() + 30_000, now, { pick, hold, prefs: { fridayCloseOut: on, bias: "BOTH" } });
    await at(FRI("16:00"), true);
    await at(FRI("20:39"), false);
    await at(FRI("20:39"), true);
    expect(hold.mock.calls.map((c) => c[1].fridayCloseOut)).toEqual([false, false, true]);
    expect(pick).toHaveBeenCalledTimes(3);
  });

  it("never touches an option it didn't buy, or a mirror symbol; does nothing with the market closed", async () => {
    sells("stock_stop");
    alpaca.listOrders.mockResolvedValue([{ ...bought("2026-11-13T15:00:00Z")[0], client_order_id: `gsps-momo-${ID}` }]);
    await pass({ positions: [held()], setups: [] });
    alpaca.listOrders.mockResolvedValue(bought("2026-11-13T15:00:00Z"));
    await pass({ positions: [held()], setups: [], mirror: new Set([CALL]) });
    expect(alpaca.closePosition).not.toHaveBeenCalled();
    const r = await optionPlanPass(supabase, creds, account, [held()] as never, { isOpen: false, nextClose: Number.NaN }, [setup()], new Set(), Date.now() + 30_000, MON_11, { pick, hold });
    expect(r.placed).toBe(0);
    expect(alpaca.listOrders).toHaveBeenCalledTimes(2);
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
