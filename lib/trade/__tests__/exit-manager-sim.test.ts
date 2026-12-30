import { describe, expect, it, vi, beforeEach } from "vitest";

const quotePrice = vi.fn();
const executeFill = vi.fn();

vi.mock("@/lib/brokers/simulator", () => ({
  quotePrice: (...args: unknown[]) => quotePrice(...args),
  executeFill: (...args: unknown[]) => executeFill(...args),
  assetClassOf: vi.fn(() => "us_equity"),
}));
// No Gann reading: the stop under test is the one already applied.
const readLiveRebuy = vi.fn();
const readLiveGannExit = vi.fn(async (...args: unknown[]) => (void args, null));
// No closed bar since the fill unless a test says so: the quote alone, as before.
const readLiveBestSinceFill = vi.fn(async (...args: unknown[]): Promise<number | null> => (void args, null));
vi.mock("@/lib/trade/gann-exit-live", () => ({
  readLiveGannExit: (...args: unknown[]) => readLiveGannExit(...args),
  readLiveRebuy: (...args: unknown[]) => readLiveRebuy(...args),
  readLiveBestSinceFill: (...args: unknown[]) => readLiveBestSinceFill(...args),
  completedDailyBars: vi.fn(async () => ({ bars: [], monthly: [] })),
}));
vi.mock("@/lib/automation/stop-out", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automation/stop-out")>()),
  handleAutomatedStopOut: vi.fn(async () => undefined),
}));

import { closeSimPlanForSymbol, managePaperStockStops, manageSimulatedExits, trimSimPlansForSymbol } from "@/lib/trade/exit-manager-sim";
import { handleAutomatedStopOut } from "@/lib/automation/stop-out";
import { pinRegularSession } from "@/lib/__tests__/helpers/regular-session";

// The paper book keeps live's hours: pin the clock in the regular session.
pinRegularSession();

/** The AMD position from the report: long 3 at 476.08, stop moved up by hand to 618. */
function amdPlan(overrides: Record<string, unknown> = {}) {
  return {
    id: "plan-amd",
    symbol: "AMD",
    side: "long",
    qty: 3,
    entry_price: 476.08,
    stop_loss: 618,
    take_profit_1: 650,
    master_profit: 725,
    scale_out_qty: 2,
    master_qty: 1,
    runner_qty: 0,
    scale_out_order_id: null,
    master_order_id: null,
    runner_order_id: null,
    scale_out_fill_price: null,
    master_fill_price: null,
    runner_fill_price: null,
    entry_order_id: null,
    high_water: 640,
    applied_stop: 618,
    applied_stop_reason: "manual",
    status: "working",
    created_at: "2026-09-05T15:15:00.000Z",
    ...overrides,
  };
}

/** A chainable stand-in for the Supabase query builder. */
function stubSupabase(plan: Record<string, unknown>, sourcePlanId: string | null = null, prefs: Record<string, unknown> | null = null) {
  const updates: Record<string, unknown>[] = [];
  const inserts: { table: string; row: unknown }[] = [];
  const from = (table: string) => {
    let mode: "select" | "update" | "insert" = "select";
    const q: Record<string, unknown> = {};
    const self = () => q;
    Object.assign(q, {
      select: self,
      eq: self,
      is: self,
      limit: self,
      order: self,
      update: (patch: Record<string, unknown>) => {
        mode = "update";
        updates.push(patch);
        return q;
      },
      insert: (row: unknown) => {
        mode = "insert";
        inserts.push({ table, row });
        return Promise.resolve({ error: null });
      },
      maybeSingle: () =>
        Promise.resolve({
          data:
            mode === "update"
              ? { id: plan.id }
              : table === "protocol_exits"
                ? plan
                : table === "orders" && sourcePlanId
                  ? { source_plan_id: sourcePlanId }
                  : table === "settings" && prefs
                    ? { prefs }
                    : null,
        }),
      then: (resolve: (v: unknown) => unknown) =>
        resolve(mode === "select" && table === "protocol_exits" ? { data: [plan], error: null } : { data: null, error: null }),
    });
    return q;
  };
  return { client: { from } as never, updates, inserts };
}

describe("manageSimulatedExits — a stop already applied", () => {
  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockClear();
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
  });

  it("reads the exit rules on the best bar since the fill, not only the quote (2026-10-29)", async () => {
    // The quote is 625, but a 15-minute bar since the fill reached 645: the
    // replay's best price, so break-even and the trails read 645, and the
    // row's high-water mark keeps it.
    quotePrice.mockResolvedValue(625);
    readLiveBestSinceFill.mockResolvedValue(645);
    const { client, updates } = stubSupabase(amdPlan({ high_water: 630 }));

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(0);
    expect(readLiveBestSinceFill).toHaveBeenCalledWith(expect.objectContaining({ symbol: "AMD", side: "long", openedAt: "2026-09-05T15:15:00.000Z" }));
    expect(readLiveGannExit).toHaveBeenCalledWith(expect.objectContaining({ best: 645 }));
    expect(updates.some((u) => u.high_water === 645)).toBe(true);
  });

  it("never lowers the high-water mark on a bar read below it", async () => {
    quotePrice.mockResolvedValue(625);
    readLiveBestSinceFill.mockResolvedValue(620);
    const { client } = stubSupabase(amdPlan({ high_water: 640 }));

    await manageSimulatedExits(client, "user-1");

    expect(readLiveGannExit).toHaveBeenCalledWith(expect.objectContaining({ best: 640 }));
  });

  it("closes a long once price trades below a manual stop that hasn't moved", async () => {
    quotePrice.mockResolvedValue(601.6);
    const { client, inserts } = stubSupabase(amdPlan());

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.error).toBeNull();
    expect(run.closed).toBe(1);
    // Both open tranches sell at the market price seen, as a triggered stop-market would.
    expect(executeFill).toHaveBeenCalledTimes(2);
    for (const [, , fill] of executeFill.mock.calls) {
      expect(fill).toMatchObject({ symbol: "AMD", side: "sell", price: 601.6 });
    }
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ exit_condition: "stop_loss", quantity: 3, exit_price: 601.6 });
    // A person placed this trade, so the reversal is offered, not placed (Q15).
    // It enters at the stop that broke (618), not the quote that gapped through it.
    expect(run.notes.some((n) => n.includes("reverse") && n.includes("sell short at 618.00") && n.includes("Nothing was placed"))).toBe(true);
    expect(run.notes.some((n) => n.includes("sell short at 601.60"))).toBe(false);
  });

  it("reverses at the stop, not the blend with TP1 (2026-10-21)", async () => {
    quotePrice.mockResolvedValue(601.6);
    // 2 shares already out at TP1 (650); the last share is stopped at the market.
    const { client, inserts } = stubSupabase(amdPlan({ scale_out_order_id: "sim-tp1", scale_out_fill_price: 650 }));

    const run = await manageSimulatedExits(client, "user-1");

    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    // The trade log keeps the blended price for P&L: (2 × 650 + 601.6) / 3.
    expect(log.exit_price as number).toBeCloseTo((2 * 650 + 601.6) / 3, 6);
    expect(run.notes.some((n) => n.includes("sell short at 618.00"))).toBe(true);
    expect(run.notes.some((n) => n.includes("sell short at 633.87"))).toBe(false);
  });

  it("reverses an automated trade at the stop when the quote gaps through it", async () => {
    // Stop 618; the quote opens at 590, well through it. The fill is at the
    // market, as a triggered stop-market's would be, but the reversal enters at
    // the stop, as the replay and the broker exit manager do.
    quotePrice.mockResolvedValue(590);
    const { client } = stubSupabase(amdPlan({ entry_order_id: "ord-1" }), "tp-1");
    const stopOut = vi.mocked((await import("@/lib/automation/stop-out")).handleAutomatedStopOut);
    stopOut.mockClear();

    await manageSimulatedExits(client, "user-1");

    for (const [, , fill] of executeFill.mock.calls) expect(fill).toMatchObject({ price: 590 });
    expect(stopOut).toHaveBeenCalledTimes(1);
    expect(stopOut.mock.calls[0][2]).toMatchObject({ planId: "tp-1", cause: "stop", brokenLevel: 618, exitPrice: 590 });
  });

  it("offers to buy again on the reaction when the trend still runs up (A-PYRAMID-07)", async () => {
    quotePrice.mockResolvedValue(601.6);
    readLiveRebuy.mockResolvedValue({ side: "long", entry: 590, stop: 580, extreme: 620 });
    const { client } = stubSupabase(amdPlan());

    const run = await manageSimulatedExits(client, "user-1");

    expect(readLiveRebuy).toHaveBeenCalledWith(expect.objectContaining({ symbol: "AMD", side: "long", cause: "stop" }));
    expect(run.notes.some((n) => n.includes("buy again") && n.includes("590.00") && n.includes("580.00"))).toBe(true);
  });

  it("leaves the position alone while price holds above the stop", async () => {
    quotePrice.mockResolvedValue(625);
    const { client } = stubSupabase(amdPlan());

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(0);
    expect(executeFill).not.toHaveBeenCalled();
  });

  it("closes a short once price trades above its applied stop", async () => {
    quotePrice.mockResolvedValue(112);
    const { client } = stubSupabase(
      amdPlan({
        symbol: "XYZ",
        side: "short",
        entry_price: 120,
        stop_loss: 110,
        take_profit_1: 90,
        master_profit: 80,
        high_water: 95,
        applied_stop: 110,
      }),
    );

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(1);
    for (const [, , fill] of executeFill.mock.calls) {
      expect(fill).toMatchObject({ side: "buy", price: 112 });
    }
  });
});

describe("a close by hand (review finding R-009)", () => {
  beforeEach(() => {
    vi.mocked(handleAutomatedStopOut).mockClear();
    readLiveRebuy.mockReset().mockResolvedValue(null);
  });

  it("logs a manual close as manual, even after the stop has trailed, and reverses nothing", async () => {
    const { client, inserts } = stubSupabase(amdPlan({ applied_stop_reason: "trailing", entry_order_id: "order-1" }));
    await closeSimPlanForSymbol(client, "user-1", "AMD", 630);
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ exit_condition: "manual", exit_price: 630 });
    expect(handleAutomatedStopOut).not.toHaveBeenCalled();
    expect(readLiveRebuy).not.toHaveBeenCalled();
  });
});

describe("a stop the price has already passed (review finding R-010)", () => {
  it("fills at the market seen, not at the stop", async () => {
    // No stop rests yet; the plan's stop is 600 and the first quote is 590.
    // Every share leaves at 590, where the market is (it used to fill at 600).
    quotePrice.mockReset().mockResolvedValue(590);
    executeFill.mockReset();
    const { client } = stubSupabase(amdPlan({ applied_stop: null, applied_stop_reason: null, stop_loss: 600 }));
    const run = await manageSimulatedExits(client, "user-1");
    expect(run.closed).toBe(1);
    for (const [, , fill] of executeFill.mock.calls) expect(fill).toMatchObject({ price: 590 });
  });
});

describe("a line pyramided by automation (lib/automation/pyramid-adds.ts)", () => {
  // 100 at 101.8, then 50 at 115.88: one row, the whole quantity, the blended
  // cost, the stop raised to break-even or better by the add.
  const lots = [
    { qty: 100, price: 101.8, date: "2026-06-03" },
    { qty: 50, price: 115.88, date: "2026-06-15" },
  ];
  const blended = (100 * 101.8 + 50 * 115.88) / 150;
  const line = (overrides: Record<string, unknown> = {}) =>
    amdPlan({
      symbol: "AAPL",
      qty: 150,
      entry_price: blended,
      stop_loss: 98.3,
      take_profit_1: 140,
      master_profit: null,
      scale_out_qty: 0,
      master_qty: 0,
      runner_qty: 150,
      high_water: 118,
      applied_stop: 107,
      applied_stop_reason: "break_even",
      entry_order_id: "ord-1",
      lots,
      ...overrides,
    });

  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    vi.mocked(handleAutomatedStopOut).mockClear();
  });

  it("sells the whole line at the stop, logs it at the blended cost, and hands the stop-out the first lot's entry", async () => {
    quotePrice.mockResolvedValue(106.5);
    const { client, inserts } = stubSupabase(line(), "tp-1");
    const run = await manageSimulatedExits(client, "user-1");
    expect(run.closed).toBe(1);
    expect(executeFill).toHaveBeenCalledTimes(1);
    expect(executeFill.mock.calls[0][2]).toMatchObject({ side: "sell", qty: 150, price: 106.5 });
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ exit_condition: "stop_loss", quantity: 150 });
    expect(log.entry_price as number).toBeCloseTo(blended, 6);
    expect(log.profit_loss_dollars as number).toBeCloseTo(Math.round((106.5 - blended) * 150 * 100) / 100, 2);
    expect(vi.mocked(handleAutomatedStopOut).mock.calls[0][2]).toMatchObject({ entryFillPrice: 101.8, brokenLevel: 107 });
  });

  it("claims only the line it read, so an add that joined since makes this pass lose", async () => {
    quotePrice.mockResolvedValue(106.5);
    const eqs: [string, unknown][] = [];
    const { client } = stubSupabase(line());
    const from = (client as unknown as { from: (t: string) => Record<string, unknown> }).from;
    (client as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      const q = from(t);
      const eq = q.eq as (c: string, v: unknown) => unknown;
      q.eq = (c: string, v: unknown) => (eqs.push([c, v]), eq(c, v));
      return q;
    };
    await manageSimulatedExits(client, "user-1");
    expect(eqs).toContainEqual(["qty", 150]);
  });

  it("reads the exit rules from the first lot, as the replay does", async () => {
    quotePrice.mockResolvedValue(117);
    const gannExit = readLiveGannExit;
    gannExit.mockClear();
    const { client } = stubSupabase(line());
    await manageSimulatedExits(client, "user-1");
    expect(gannExit).toHaveBeenCalledWith(expect.objectContaining({ entryPrice: 101.8, initialStop: 98.3 }));
  });
});

describe("manageSimulatedExits — Protect profits (2026-11-11)", () => {
  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockClear();
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
    vi.mocked(handleAutomatedStopOut).mockClear();
  });

  /** One runner under the live rule, MTP 725, TP1 650, stop 450 (under the 476.08 entry). */
  const runner = (over: Record<string, unknown> = {}) =>
    amdPlan({ stop_loss: 450, applied_stop: 450, applied_stop_reason: "protocol", scale_out_qty: 0, master_qty: 0, runner_qty: 3, high_water: 700, ...over });

  it("sells the whole position at the MTP once a bar since the fill touched it, logged as the master target and never reversed", async () => {
    quotePrice.mockResolvedValue(715);
    readLiveBestSinceFill.mockResolvedValue(726);
    // On since before the fill: every price since the fill counts.
    const { client, inserts } = stubSupabase(runner(), "auto-plan", { gannRules: { protectProfits: true, protectProfitsSince: "2026-09-01T00:00:00.000Z" } });

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(1);
    expect(executeFill).toHaveBeenCalledTimes(1);
    expect(executeFill.mock.calls[0][2]).toMatchObject({ symbol: "AMD", side: "sell", qty: 3, price: 725 });
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ exit_condition: "master_target", exit_price: 725, outcome: "profit" });
    expect(handleAutomatedStopOut).not.toHaveBeenCalled();
    expect(run.notes.some((n) => n.includes("master target reached"))).toBe(true);
  });

  it("holds past the MTP with the switch off", async () => {
    quotePrice.mockResolvedValue(715);
    readLiveBestSinceFill.mockResolvedValue(726);
    const { client } = stubSupabase(runner());

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(0);
    expect(executeFill).not.toHaveBeenCalled();
  });

  it("raises the stop to the entry once TP1 is reached", async () => {
    quotePrice.mockResolvedValue(640);
    readLiveBestSinceFill.mockResolvedValue(655);
    const { client, updates } = stubSupabase(runner({ high_water: 640 }), null, { gannRules: { protectProfits: true, protectProfitsSince: "2026-09-01T00:00:00.000Z" } });

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(0);
    expect(updates).toContainEqual(expect.objectContaining({ applied_stop_reason: "break_even" }));
    expect(updates.find((u) => u.applied_stop_reason === "break_even")?.applied_stop).toBe(476.08);
  });

  it("never acts on a touch from before the switch was turned on (review B2)", async () => {
    // The trade touched 726 (past the MTP) and 655 (past TP1) weeks ago; the
    // switch was turned on today, and since then the best is the 470 quote.
    quotePrice.mockResolvedValue(470);
    readLiveBestSinceFill.mockImplementation(async (arg: unknown) =>
      (arg as { openedAt: string }).openedAt === "2026-09-05T15:15:00.000Z" ? 726 : null,
    );
    const { client, updates } = stubSupabase(runner({ high_water: 726 }), "auto-plan", { gannRules: { protectProfits: true, protectProfitsSince: "2026-11-11T14:00:00.000Z" } });

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(0);
    expect(executeFill).not.toHaveBeenCalled();
    expect(updates.some((u) => u.applied_stop_reason === "break_even")).toBe(false);
    expect(readLiveBestSinceFill).toHaveBeenCalledWith(expect.objectContaining({ openedAt: "2026-11-11T14:00:00.000Z" }));
  });

  it("counts a touch after the switch was turned on, on a trade opened before it", async () => {
    quotePrice.mockResolvedValue(700);
    readLiveBestSinceFill.mockImplementation(async (arg: unknown) =>
      (arg as { openedAt: string }).openedAt === "2026-11-11T14:00:00.000Z" ? 725.5 : 726,
    );
    const { client, inserts } = stubSupabase(runner(), "auto-plan", { gannRules: { protectProfits: true, protectProfitsSince: "2026-11-11T14:00:00.000Z" } });

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(1);
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ exit_condition: "master_target", exit_price: 725 });
  });
});

describe("manageSimulatedExits — the entry order records TP1 and MTP hits (2026-11-12)", () => {
  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockClear();
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
  });

  it("writes tp1_hit_at the pass the best price first reaches TP1", async () => {
    quotePrice.mockResolvedValue(652);
    const { client, updates } = stubSupabase(amdPlan({ entry_order_id: "order-1" }));
    await manageSimulatedExits(client, "user-1");
    expect(updates.some((u) => typeof u.tp1_hit_at === "string")).toBe(true);
    expect(updates.some((u) => "mp_hit_at" in u)).toBe(false);
  });

  it("writes nothing new once TP1 was already through before the pass", async () => {
    quotePrice.mockResolvedValue(660);
    const { client, updates } = stubSupabase(amdPlan({ entry_order_id: "order-1", high_water: 655, scale_out_order_id: "sim_1", scale_out_fill_price: 650 }));
    await manageSimulatedExits(client, "user-1");
    expect(updates.some((u) => "tp1_hit_at" in u)).toBe(false);
  });
});


describe("manageSimulatedExits — an exit profile reduces in steps (owner, 2026-12-08)", () => {
  const cautious = {
    id: "cautious",
    legs: { scaleOuts: [{ price: 106, fraction: 0.5, skipWhenConfirmed: false }], protect: { tp1: 106, mtp: 114 } },
    steps: [] as unknown[],
  };
  const profilePlan = (over: Record<string, unknown> = {}) =>
    amdPlan({
      symbol: "ZZZ",
      qty: 10,
      entry_price: 100,
      stop_loss: 96,
      take_profit_1: 106,
      master_profit: 114,
      scale_out_qty: 0,
      master_qty: 0,
      runner_qty: 10,
      high_water: 100,
      applied_stop: 96,
      applied_stop_reason: "protocol",
      exit_profile: cautious,
      ...over,
    });

  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockClear();
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
  });

  it("reduces half at the first zone, keeps the rest in, and locks the entry", async () => {
    quotePrice.mockResolvedValue(107);
    const { client, updates } = stubSupabase(profilePlan());

    const run = await manageSimulatedExits(client, "user-1");

    expect(executeFill).toHaveBeenCalledTimes(1);
    expect(executeFill.mock.calls[0][2]).toMatchObject({ symbol: "ZZZ", side: "sell", qty: 5, price: 106 });
    const claim = updates.find((u) => u.runner_qty === 5)!;
    expect(claim).toBeTruthy();
    expect((claim.exit_profile as { steps: { i: number; qty: number }[] }).steps).toEqual([expect.objectContaining({ i: 0, qty: 5, price: 106 })]);
    // Entry locked once the first zone is reached: the stop never sits below it.
    expect(claim.applied_stop as number).toBeGreaterThanOrEqual(100);
    expect(run.closed).toBe(0);
    expect(run.notes.some((n) => n.includes("reduced by 5 shares at 106.00"))).toBe(true);
    expect(JSON.stringify(run.notes)).not.toMatch(/target|take profit/i);
  });

  it("closes the rest at the MTP and logs the blend of both steps over the whole position", async () => {
    quotePrice.mockResolvedValue(114.5);
    const { client, inserts } = stubSupabase(
      profilePlan({
        runner_qty: 5,
        high_water: 108,
        applied_stop: 100,
        exit_profile: { ...cautious, steps: [{ i: 0, qty: 5, price: 106, at: "t" }] },
      }),
    );

    const run = await manageSimulatedExits(client, "user-1");

    expect(run.closed).toBe(1);
    expect(executeFill).toHaveBeenCalledTimes(1);
    expect(executeFill.mock.calls[0][2]).toMatchObject({ qty: 5, price: 114 });
    const log = inserts.find((i) => i.table === "trade_logs")?.row as Record<string, unknown>;
    expect(log).toMatchObject({ quantity: 10, exit_condition: "master_target" });
    expect(log.exit_price as number).toBeCloseTo(110, 6);
  });

  it("a stop-out after the reduction sells only the shares still held", async () => {
    quotePrice.mockResolvedValue(99);
    const { client } = stubSupabase(
      profilePlan({
        runner_qty: 5,
        high_water: 108,
        applied_stop: 100,
        exit_profile: { ...cautious, steps: [{ i: 0, qty: 5, price: 106, at: "t" }] },
      }),
    );

    await manageSimulatedExits(client, "user-1");

    expect(executeFill).toHaveBeenCalledTimes(1);
    expect(executeFill.mock.calls[0][2]).toMatchObject({ qty: 5, price: 99 });
  });
});

describe("manageSimulatedExits — a profile's weekly trail (owner, 2026-12-08)", () => {
  const aggressive = { id: "aggressive", legs: { protect: { tp1: 105, mtp: null }, trail: { offset: 5, sessions: 5 } }, steps: [] as unknown[] };
  const plan = (over: Record<string, unknown> = {}) =>
    amdPlan({
      symbol: "ZZZ", qty: 10, entry_price: 100, stop_loss: 96, take_profit_1: 106, master_profit: 114,
      scale_out_qty: 0, master_qty: 0, runner_qty: 10, high_water: 100, applied_stop: 96, applied_stop_reason: "protocol",
      exit_profile: aggressive, ...over,
    });
  const sessions = (lows: number[]) => ({ bars: lows.map((l, i) => ({ t: `2026-12-0${i + 1}T05:00:00Z`, o: l + 2, h: l + 4, l, c: l + 2, v: 1 })), monthly: [] });

  beforeEach(async () => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockClear();
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
  });

  it("raises a stop already at the entry under the last sessions' lowest low", async () => {
    const live = vi.mocked((await import("@/lib/trade/gann-exit-live")).completedDailyBars);
    // Read twice: the raised stop's range, then the trail.
    live.mockResolvedValueOnce(sessions([108, 110, 109, 111, 112]) as never).mockResolvedValueOnce(sessions([108, 110, 109, 111, 112]) as never);
    quotePrice.mockResolvedValue(115);
    const { client, updates } = stubSupabase(plan({ high_water: 114, applied_stop: 100, applied_stop_reason: "trailing" }));
    await manageSimulatedExits(client, "user-1");
    expect(executeFill).not.toHaveBeenCalled();
    expect(updates.some((u) => u.applied_stop === 103 && u.applied_stop_reason === "trailing")).toBe(true);
  });

  it("does nothing while the stop is still behind the entry", async () => {
    const live = vi.mocked((await import("@/lib/trade/gann-exit-live")).completedDailyBars);
    live.mockResolvedValue(sessions([108, 110, 109, 111, 112]) as never);
    quotePrice.mockResolvedValue(101);
    const { client, updates } = stubSupabase(plan({ high_water: 102 }));
    await manageSimulatedExits(client, "user-1");
    expect(updates.some((u) => u.applied_stop === 103)).toBe(false);
    live.mockResolvedValue({ bars: [], monthly: [] } as never);
  });
});

describe("trimSimPlansForSymbol — part of a managed position sold by hand", () => {
  function trimStub(plans: Record<string, unknown>[]) {
    const updates: Record<string, unknown>[] = [];
    const inserts: Record<string, unknown>[] = [];
    const from = (table: string) => {
      let mode: "select" | "update" = "select";
      const q: Record<string, unknown> = {};
      const self = () => q;
      Object.assign(q, {
        select: (cols?: string) => (cols === "id" ? Promise.resolve({ data: [{ id: "x" }], error: null }) : q),
        eq: self,
        is: self,
        order: () => Promise.resolve({ data: plans, error: null }),
        update: (patch: Record<string, unknown>) => {
          mode = "update";
          if (table === "protocol_exits") updates.push(patch);
          return q;
        },
        insert: (row: Record<string, unknown>) => {
          inserts.push(row);
          return Promise.resolve({ error: null });
        },
      });
      void mode;
      return q;
    };
    return { client: { from } as never, updates, inserts };
  }

  it("takes the shares from the runner first, then the master, and logs the part as a manual trade", async () => {
    const { client, updates, inserts } = trimStub([amdPlan({ qty: 10, scale_out_qty: 4, master_qty: 3, runner_qty: 3 })]);
    const r = await trimSimPlansForSymbol(client, "u1", "AMD", 5, 500);
    expect(r).toEqual({ trimmed: 5, logged: true });
    expect(updates[0]).toMatchObject({ runner_qty: 0, master_qty: 1, qty: 5 });
    expect(updates[0]).not.toHaveProperty("scale_out_qty");
    expect(inserts[0]).toMatchObject({ quantity: 5, exit_price: 500, exit_condition: "manual", profit_loss_dollars: 119.6 });
  });

  it("spreads a part across two lots, newest plan first", async () => {
    const { client, updates } = trimStub([
      amdPlan({ id: "new", qty: 2, scale_out_qty: 1, master_qty: 1, runner_qty: 0 }),
      amdPlan({ id: "old", qty: 8, scale_out_qty: 4, master_qty: 2, runner_qty: 2 }),
    ]);
    const r = await trimSimPlansForSymbol(client, "u1", "AMD", 3, 500);
    expect(r.trimmed).toBe(3);
    expect(updates[0]).toMatchObject({ master_qty: 0, scale_out_qty: 0, qty: 0 });
    expect(updates[1]).toMatchObject({ runner_qty: 1, qty: 7 });
  });
});

describe("paper exits keep live's hours (owner, 2026-12-10)", () => {
  it("doesn't act on a stop while the market is closed", async () => {
    vi.setSystemTime(new Date("2026-12-09T01:00:00Z")); // 8:00 PM ET
    quotePrice.mockReset().mockResolvedValue(1);
    executeFill.mockReset();
    const { client } = stubSupabase(amdPlan({}));
    const run = await manageSimulatedExits(client, "user-1");
    expect(run.closed).toBe(0);
    expect(quotePrice).not.toHaveBeenCalled();
    expect(executeFill).not.toHaveBeenCalled();
  });
});

describe("the raised stop (owner, 2026-12-28)", () => {
  /** Bought at 100, stop 96, a $4 range and the 1/4 start: the stop starts moving at 101. */
  const bought = (over: Record<string, unknown> = {}) =>
    amdPlan({
      symbol: "AMD", qty: 10, entry_price: 100, stop_loss: 96, applied_stop: 96, applied_stop_reason: "protocol", take_profit_1: 110, master_profit: 120,
      scale_out_qty: 0, master_qty: 0, runner_qty: 10, high_water: 100, entry_order_id: "order-1", profit_lock: { start: 0.25, atr: 4 }, stop_without_lock: null, ...over,
    });
  type Live = { lines?: unknown[] | "down"; contracts?: unknown[] | "down"; lock?: "free" | "held"; copiedOnRecheck?: boolean; claimError?: string; practice?: boolean };
  /** `stubSupabase` with the paper position, the live account's copies of it and the live copy's lock. */
  const withLive = (plan: Record<string, unknown>, live: Live = {}, sourcePlanId: string | null | "down" = "tp-1") => {
    const stub = stubSupabase(plan, sourcePlanId === "down" ? null : sourcePlanId);
    const from = (stub.client as unknown as { from: (t: string) => Record<string, unknown> }).from;
    const lockWrites: unknown[] = [];
    const filters: unknown[][] = [];
    let lineReads = 0;
    const rows = (t: string) => {
      if (t === "positions") return [{ id: "p1" }];
      if (t === "paper_mirror_lock") return live.lock === "held" ? [] : [{ id: 2 }];
      if (t === "paper_mirror_events") return live.contracts ?? [];
      return lineReads++ > 0 && live.copiedOnRecheck ? [{ position_id: "p1" }] : (live.lines ?? []);
    };
    const client = {
      from: (t: string) => {
        if (t === "protocol_exits") {
          const q = from(t);
          q.in = () => q;
          q.or = (f: string) => (filters.push(["or", f]), q);
          const eq = q.eq as () => unknown;
          q.eq = (...a: unknown[]) => (filters.push(a), eq());
          const single = q.maybeSingle as () => Promise<unknown>;
          if (live.claimError) q.maybeSingle = async () => ({ data: null, error: { message: live.claimError } });
          else q.maybeSingle = single;
          return q;
        }
        if (t === "orders") {
          // The by-id lists read whose trade it is; a single read stays the stub's.
          const q = from(t);
          q.in = () => Promise.resolve(sourcePlanId === "down" ? { data: null, error: { message: "down" } } : { data: [{ id: "order-1", source_plan_id: sourcePlanId }], error: null });
          return q;
        }
        if (t === "profiles") {
          const q: Record<string, unknown> = { maybeSingle: async () => ({ data: { tier: "PRACTICE" }, error: null }) };
          for (const m of ["select", "eq"]) q[m] = () => q;
          q.in = async () => ({ data: [{ id: "u", is_demo: live.practice === true }], error: null });
          return q;
        }
        if (!["positions", "paper_mirror_lines", "paper_mirror_events", "paper_mirror_lock"].includes(t)) return from(t);
        const q: Record<string, unknown> = {};
        let skip: unknown = null;
        for (const m of ["select", "eq", "in", "lt", "limit"]) q[m] = () => q;
        q.neq = (_c: string, v: unknown) => ((skip = v), q);
        q.update = (patch: unknown) => (lockWrites.push(patch), q);
        q.then = (resolve: (v: unknown) => unknown) => {
          const all = rows(t);
          const data = Array.isArray(all) ? all.filter((r) => skip == null || (r as { status?: string }).status !== skip) : all;
          return resolve(data === "down" ? { data: null, error: { message: "down" } } : { data, error: null });
        };
        return q;
      },
      auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: { message: "unread" } }) } },
    };
    return { ...stub, client: client as never, lockWrites, filters };
  };
  const raisedPlan = (over: Record<string, unknown> = {}) => bought({ applied_stop: 101.5, applied_stop_reason: "trailing", stop_without_lock: 96, high_water: 103, ...over });
  beforeEach(() => {
    quotePrice.mockReset();
    executeFill.mockReset();
    readLiveRebuy.mockReset().mockResolvedValue(null);
    readLiveGannExit.mockReset().mockResolvedValue(null);
    readLiveBestSinceFill.mockReset().mockResolvedValue(null);
    vi.mocked(handleAutomatedStopOut).mockClear();
  });

  it("moves the stop to half of the best gain and keeps today's stop beside it", async () => {
    quotePrice.mockResolvedValue(103);
    const { client, updates } = withLive(bought());
    const run = await manageSimulatedExits(client, "u");
    expect(run.closed).toBe(0);
    expect(updates[0]).toMatchObject({ applied_stop: 101.5, applied_stop_reason: "trailing", stop_without_lock: 96, high_water: 103 });
  });
  it("does nothing before the start", async () => {
    quotePrice.mockResolvedValue(100.9);
    const { client, updates } = stubSupabase(bought());
    await manageSimulatedExits(client, "u");
    expect(updates[0]).toEqual(expect.not.objectContaining({ stop_without_lock: expect.anything() }));
    expect(updates[0].applied_stop).toBeUndefined();
  });
  it("never lowers it as the price falls back, and closes in profit at it", async () => {
    const raised = raisedPlan();
    quotePrice.mockResolvedValue(101.8);
    const held = withLive(raised);
    expect((await manageSimulatedExits(held.client, "u")).closed).toBe(0);
    expect(held.updates).toEqual([]);

    quotePrice.mockResolvedValue(101.45);
    const { client, inserts, updates, lockWrites, filters } = withLive(raised, {}, "tp-1");
    expect((await manageSimulatedExits(client, "u")).closed).toBe(1);
    expect(executeFill).toHaveBeenCalledWith(expect.anything(), "u", expect.objectContaining({ side: "sell", qty: 10, price: 101.45 }));
    expect(inserts.find((i) => i.table === "trade_logs")?.row).toMatchObject({ outcome: "profit", exit_condition: "stop_loss" });
    // The live copy was held off for the close and released after it.
    expect(lockWrites).toHaveLength(2);
    expect(lockWrites[1]).toEqual({ held_until: "1970-01-01T00:00:00.000Z" });
    expect(updates[0]).toMatchObject({ profit_lock: { start: 0.25, atr: 4, closed: true }, stop_without_lock: 96 });
    // Claimed against the stop this pass read, so an older pass can't write over a newer stop.
    expect(filters).toContainEqual(["applied_stop", 101.5]);
    // The automated plan ends, with no reversal and no re-buy.
    expect(handleAutomatedStopOut).toHaveBeenCalledWith(expect.anything(), "u", expect.objectContaining({ cause: null }));
  });
  it("a drop through today's stop too is today's stop, reversed as today", async () => {
    quotePrice.mockResolvedValue(95);
    const { client } = withLive(raisedPlan(), {}, "tp-1");
    await manageSimulatedExits(client, "u");
    expect(handleAutomatedStopOut).toHaveBeenCalledWith(expect.anything(), "u", expect.objectContaining({ cause: "initial" }));
  });
  it("uses today's rule when that gives the higher stop", async () => {
    quotePrice.mockResolvedValue(103);
    readLiveGannExit.mockResolvedValue({ stop: 102, stopReason: "day_low", exit: null } as never);
    const { client, updates } = withLive(bought({ applied_stop: 101.4, applied_stop_reason: "trailing", stop_without_lock: 96, high_water: 102.8 }));
    await manageSimulatedExits(client, "u");
    expect(updates[0]).toMatchObject({ applied_stop: 102, stop_without_lock: null });
  });
  it.each([["shares", { lines: [{ position_id: "p1" }] }], ["an option contract", { contracts: [{ position_id: "p1" }] }]])(
    "a trade the live account follows with %s keeps today's stop, and gets it back if it was raised",
    async (_what, live) => {
      quotePrice.mockResolvedValue(101.2);
      const { client, updates } = withLive(raisedPlan(), live);
      expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
      expect(executeFill).not.toHaveBeenCalled();
      expect(updates[0]).toMatchObject({ applied_stop: 96, applied_stop_reason: "protocol", stop_without_lock: null });
    },
  );
  it("a trade the live account passed over isn't a copy: the raised stop stays and sells", async () => {
    quotePrice.mockResolvedValue(101.2);
    const { client } = withLive(raisedPlan(), { lines: [{ position_id: "p1", status: "missed" }] });
    expect((await manageSimulatedExits(client, "u")).closed).toBe(1);
  });
  it.each([["lines", { lines: "down" as const }], ["contracts", { contracts: "down" as const }]])("when the live %s can't be read, the raised stop neither moves nor closes", async (_what, live) => {
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(raisedPlan(), live);
    expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
    expect(updates).toEqual([]);
  });
  it("waits for the next pass while the live copy runs, or when one opened since the first look", async () => {
    quotePrice.mockResolvedValue(101.2);
    const running = withLive(raisedPlan(), { lock: "held" });
    expect((await manageSimulatedExits(running.client, "u")).closed).toBe(0);
    expect(running.updates).toEqual([]);
    const opened = withLive(raisedPlan(), { copiedOnRecheck: true });
    expect((await manageSimulatedExits(opened.client, "u")).closed).toBe(0);
    expect(opened.updates).toEqual([]);
    expect(opened.lockWrites).toHaveLength(2); // held, then released
    expect(executeFill).not.toHaveBeenCalled();
  });
  it("a trade open before the rule, already back through its raised stop, isn't sold: it starts from the price now", async () => {
    // Best 103 would hold the stop at 101.50; price is 101.2 and no lock was ever stored.
    const daily = vi.mocked((await import("@/lib/trade/gann-exit-live")).completedDailyBars);
    daily.mockResolvedValueOnce({ bars: Array.from({ length: 20 }, (_, i) => ({ t: `2026-08-${String(i + 1).padStart(2, "0")}T04:00:00Z`, o: 100, h: 102, l: 98, c: 100, v: 1 })), monthly: [] } as never);
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(bought({ profit_lock: null, high_water: 103 }));
    expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
    expect(executeFill).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({ applied_stop: 100.6, stop_without_lock: 96, profit_lock: { start: 0.25, atr: 4, since: expect.any(String) } });
  });
  it("and from then on only prices since that time raise it", async () => {
    const since = "2026-09-08T15:00:00.000Z";
    readLiveBestSinceFill.mockImplementation(async (...a: unknown[]) => ((a[0] as { openedAt: string }).openedAt === since ? 102 : 103));
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(bought({ profit_lock: { start: 0.25, atr: 4, since }, high_water: 103, applied_stop: 100.6, applied_stop_reason: "trailing", stop_without_lock: 96 }));
    await manageSimulatedExits(client, "u");
    expect(updates[0]).toMatchObject({ applied_stop: 101 });
    expect(updates[0]).not.toHaveProperty("stop_without_lock"); // 96, as it was
  });
  it("reports a write the database refused, and sells nothing", async () => {
    quotePrice.mockResolvedValue(101.2);
    const { client } = withLive(raisedPlan(), { claimError: "column does not exist" });
    expect((await manageSimulatedExits(client, "u")).error).toMatch(/exit not recorded/);
    expect(executeFill).not.toHaveBeenCalled();
  });
  it("leaves a short alone", async () => {
    quotePrice.mockResolvedValue(97);
    const { client, updates } = stubSupabase(bought({ side: "short", stop_loss: 104, applied_stop: 104, take_profit_1: 90, master_profit: 80 }));
    await manageSimulatedExits(client, "u");
    expect(updates.every((u) => !("stop_without_lock" in u) && !("profit_lock" in u))).toBe(true);
  });
  it.each([
    ["placed by hand", bought({ high_water: 103 }), null],
    ["with levels attached by hand", bought({ high_water: 103, entry_order_id: null }), "tp-1"],
  ])("a trade %s keeps today's stop: never raised, never sold on it", async (_w, plan, source) => {
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(plan, {}, source);
    expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
    expect(updates).toEqual([]);
  });
  const own = { start: 0.5, keep: 0.75 } as const;
  it("a trade placed by hand runs on its owner's own numbers when they were on at the fill (owner, 2026-12-29)", async () => {
    // The approved table's example: 1/2 of a $4 range, keeping 3/4.
    for (const [price, stop] of [[102, 101.5], [104, 103]] as const) {
      quotePrice.mockResolvedValue(price);
      const { client, updates } = withLive(bought({ profit_lock: { start: 0.25, atr: 4, own } }), {}, null);
      expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
      expect(updates[0]).toMatchObject({ applied_stop: stop, applied_stop_reason: "trailing", stop_without_lock: 96 });
    }
    // Past the tier's start, short of the member's own: nothing moves.
    quotePrice.mockResolvedValue(101.9);
    const early = withLive(bought({ profit_lock: { start: 0.25, atr: 4, own } }), {}, null);
    await manageSimulatedExits(early.client, "u");
    expect(early.updates[0]).not.toHaveProperty("applied_stop");
  });
  it("and sells at that stop when price falls back to it, keeping the member's numbers on the row", async () => {
    quotePrice.mockResolvedValue(102.9);
    const { client, updates } = withLive(raisedPlan({ applied_stop: 103, high_water: 104, profit_lock: { start: 0.25, atr: 4, own } }), {}, null);
    expect((await manageSimulatedExits(client, "u")).closed).toBe(1);
    expect(updates.find((u) => "profit_lock" in u)).toMatchObject({ profit_lock: { start: 0.25, atr: 4, own, closed: true }, stop_without_lock: 96 });
  });
  it("the auto-trader's trade keeps the tier's start and half the gain whatever its owner set", async () => {
    quotePrice.mockResolvedValue(103);
    const { client, updates } = withLive(bought({ profit_lock: { start: 0.25, atr: 4, own } }));
    await manageSimulatedExits(client, "u");
    expect(updates[0]).toMatchObject({ applied_stop: 101.5 });
  });
  it("a hand trade the live account copies keeps today's stop, own numbers or not", async () => {
    quotePrice.mockResolvedValue(104);
    const { client, updates } = withLive(bought({ profit_lock: { start: 0.25, atr: 4, own } }), { lines: [{ position_id: "p1" }] }, null);
    await manageSimulatedExits(client, "u");
    expect(updates[0]).not.toHaveProperty("applied_stop");
  });
  const twentyDays = { bars: Array.from({ length: 20 }, (_, i) => ({ t: `2026-08-${String(i + 1).padStart(2, "0")}T04:00:00Z`, o: 100, h: 102, l: 98, c: 100, v: 1 })), monthly: [] } as never;
  it("levels attached by hand take the setting that stood when the shares were bought, not when they were attached", async () => {
    const daily = vi.mocked((await import("@/lib/trade/gann-exit-live")).completedDailyBars);
    quotePrice.mockResolvedValue(100.5);
    for (const [opened, chosen] of [["2026-08-25T15:00:00Z", false], ["2026-09-05T15:00:00Z", true]] as const) {
      daily.mockResolvedValueOnce(twentyDays);
      const stub = withLive(bought({ profit_lock: null, entry_order_id: null, created_at: "2026-09-08T14:00:00Z" }), {}, null);
      const from = (stub.client as unknown as { from: (t: string) => Record<string, unknown> }).from;
      const single = (data: unknown) => {
        const q: Record<string, unknown> = { maybeSingle: async () => ({ data, error: null }) };
        for (const m of ["select", "eq", "order", "limit"]) q[m] = () => q;
        return q;
      };
      const client = {
        ...(stub.client as object),
        from: (t: string) =>
          t === "positions" ? single({ opened_at: opened }) : t === "settings" ? single({ prefs: { gannRules: { raisedStopHistory: [{ since: "2026-09-01T00:00:00Z", numbers: own }] } } }) : from(t),
      };
      await manageSimulatedExits(client as never, "u");
      const written = stub.updates.find((u) => "profit_lock" in u)?.profit_lock;
      expect(written).toMatchObject({ start: 0.25, atr: 4 });
      expect(written).toEqual(chosen ? expect.objectContaining({ own }) : expect.not.objectContaining({ own }));
    }
  });
  it("a first reading isn't stored while whose trade it is can't be read", async () => {
    const daily = vi.mocked((await import("@/lib/trade/gann-exit-live")).completedDailyBars);
    daily.mockResolvedValueOnce(twentyDays);
    quotePrice.mockResolvedValue(103);
    const { client, updates } = withLive(bought({ profit_lock: null }), {}, "down");
    await manageSimulatedExits(client, "u");
    expect(updates.every((u) => !("profit_lock" in u))).toBe(true);
  });
  it("the every-minute pass reads a hand trade that carries its owner's numbers, levels attached by hand included", async () => {
    quotePrice.mockResolvedValue(103);
    for (const entry_order_id of ["order-1", null]) {
      const mine = { ...bought({ entry_order_id, profit_lock: { start: 0.25, atr: 4, own } }), user_id: "u" };
      const stub = withLive(mine, {}, null);
      expect(await managePaperStockStops(stub.client)).toMatchObject({ accounts: 1, errors: [] });
      expect(stub.filters).toContainEqual(["or", "entry_order_id.not.is.null,profit_lock->own.not.is.null"]);
    }
  });
  it("a practice account's automatic trade, which carries no plan, has its stop raised", async () => {
    quotePrice.mockResolvedValue(103);
    const { client, updates } = withLive(bought(), { practice: true }, null);
    await manageSimulatedExits(client, "u");
    expect(updates[0]).toMatchObject({ applied_stop: 101.5, stop_without_lock: 96 });
    const minute = withLive({ ...bought(), user_id: "u" }, { practice: true }, null);
    expect(await managePaperStockStops(minute.client)).toMatchObject({ accounts: 1, errors: [] });
  });
  it("a trade placed by hand whose stop had been raised gets today's stop back", async () => {
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(raisedPlan(), {}, null);
    expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
    expect(updates[0]).toMatchObject({ applied_stop: 96, applied_stop_reason: "protocol", stop_without_lock: null });
  });
  it("when whose trade it is can't be read, the raised stop neither moves nor closes", async () => {
    quotePrice.mockResolvedValue(101.2);
    const { client, updates } = withLive(raisedPlan(), {}, "down");
    expect((await manageSimulatedExits(client, "u")).closed).toBe(0);
    expect(updates).toEqual([]);
  });
  it("the every-minute pass reads the auto-trader's stock buys only, and stops at its budget", async () => {
    quotePrice.mockResolvedValue(103);
    const mine = { ...bought(), user_id: "u" };
    expect(await managePaperStockStops(withLive(mine).client)).toMatchObject({ accounts: 1, errors: [] });
    expect(await managePaperStockStops(withLive({ ...mine, side: "short" }).client)).toMatchObject({ accounts: 0, errors: [] });
    expect(await managePaperStockStops(withLive(mine, {}, null).client)).toMatchObject({ accounts: 0, errors: [] });
    expect(await managePaperStockStops(withLive(mine, {}, "down").client)).toMatchObject({ accounts: 0, errors: [expect.stringMatching(/auto-trader/)] });
    let t = 0;
    const late = await managePaperStockStops(withLive(mine).client, () => (t += 20_000));
    expect(late.accounts).toBe(0);
    expect(late.errors[0]).toMatch(/out of time/);
  });
});
