/** The recorder over a small in-memory ledger: one trade from fill to close. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";

const data = vi.hoisted(() => ({ fetchBars: vi.fn(), fetchSnapshot: vi.fn() }));
vi.mock("@/lib/data/provider", () => ({ getMarketDataProvider: () => ({ fetchBars: data.fetchBars }) }));
vi.mock("@/lib/data/alpaca", async (load) => ({ ...(await load<object>()), fetchSnapshot: data.fetchSnapshot }));

import { recordTierTrades } from "@/lib/demo/tierRecords";

type Row = Record<string, unknown>;
type Ledger = Record<string, Row[]>;

function client(ledger: Ledger): SupabaseClient {
  return {
    from(table: string) {
      let rows = [...(ledger[table] ??= [])];
      const cmp = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => ((rows = rows.filter((r) => r[c] === v)), q),
        in: (c: string, v: unknown[]) => ((rows = rows.filter((r) => v.includes(r[c]))), q),
        gte: (c: string, v: unknown) => ((rows = rows.filter((r) => cmp(r[c], v) >= 0)), q),
        lte: (c: string, v: unknown) => ((rows = rows.filter((r) => cmp(r[c], v) <= 0)), q),
        not: (c: string) => ((rows = rows.filter((r) => r[c] != null)), q),
        order: (c: string, o: { ascending: boolean }) => ((rows = rows.sort((a, b) => (o.ascending ? 1 : -1) * cmp(a[c], b[c]))), q),
        limit: (n: number) => ((rows = rows.slice(0, n)), q),
        upsert: (row: Row, o: { onConflict: string }) => {
          if (!ledger[table].some((r) => r[o.onConflict] === row[o.onConflict])) ledger[table].push({ id: ledger[table].length + 1, ...row });
          return Promise.resolve({ error: null });
        },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

const U = "u1";
const NOW = new Date("2026-12-28T20:00:00.000Z");
const iso = (t: string) => `2026-12-28T${t}:00.000Z`;
const bar = (t: string, h: number, l: number): Bar => ({ t: iso(t), o: l, h, l, c: h, v: 1 });

function ledger(): Ledger {
  return {
    tier_paper_samples: [{ id: 1, user_id: U, rules_hash: "rules", started_at: iso("14:00") }],
    orders: [
      { id: "old", user_id: U, mode: "paper", status: "filled", symbol: "OLD", asset_class: "us_equity", side: "buy", qty: 1, created_at: iso("13:00"), updated_at: iso("13:00") },
      { id: "o1", user_id: U, mode: "paper", status: "filled", symbol: "F", asset_class: "us_equity", side: "buy", qty: 10, filled_qty: 10, filled_avg_price: 20.1, stop_price: 19, take_profit: 23, master_profit: 26, created_at: iso("15:00"), updated_at: iso("15:00"), exit_plan_id: null, source_plan_id: "p1", strategy_version: "v1" },
    ],
    trade_plans: [{ plan_id: "p1", user_id: U, entry_trigger: 20, generated_at: iso("14:30"), signal_id: "s", timeframe: "1Day", regime: {}, alignment: {}, entry_confirmation: {} }],
    protocol_exits: [{ id: "e1", user_id: U, entry_order_id: "o1", stop_loss: 19.1, take_profit_1: 23, master_profit: 26, applied_stop: null, applied_stop_reason: "protocol", created_at: iso("15:00") }],
    trade_logs: [
      { id: "l0", user_id: U, mode: "paper", symbol: "OLD", asset_class: "us_equity", direction: "buy", quantity: 1, entry_timestamp: iso("13:00"), entry_price: 5, exit_timestamp: iso("15:00"), exit_price: 4, profit_loss_dollars: -1, exit_condition: "stop_loss" },
      { id: "l1", user_id: U, mode: "paper", symbol: "F", asset_class: "us_equity", direction: "buy", quantity: 10, entry_timestamp: iso("15:00"), entry_price: 20.1, exit_timestamp: iso("16:00"), exit_price: 19, profit_loss_dollars: -11, exit_condition: "stop_loss", exit_plan_id: "e1", strategy_version: "v2" },
    ],
    tier_paper_fills: [],
    tier_paper_trades: [],
  };
}

describe("recording a trade", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    data.fetchBars.mockReset().mockImplementation((symbol: string) => Promise.resolve(symbol === "SPY" ? [] : [bar("15:10", 21.1, 20), bar("15:30", 20.4, 19.2)]));
    data.fetchSnapshot.mockReset();
  });

  it("joins the plan, the fill, the exit and the excursions, once", async () => {
    const db = ledger();
    const account = { userId: U, tier: "PRACTICE" as const };
    expect(await recordTierTrades(client(db), account)).toEqual({ fills: 1, trades: 1, error: null });
    expect(db.tier_paper_fills).toHaveLength(1);
    expect(db.tier_paper_fills[0]).toMatchObject({ order_id: "o1", exit_plan_id: "e1", rules_hash: "rules", planned_entry: 20, actual_entry: 20.1, stop_loss: 19.1, signal_at: iso("14:30") });
    expect(db.tier_paper_trades).toHaveLength(1);
    expect(db.tier_paper_trades[0]).toMatchObject({
      trade_log_id: "l1", fill_id: 1, strategy_version: "v1", planned_entry: 20, exit_reason: "initial_stop",
      gross_pl: -11, modeled_cost: 0.2, net_pl: -11.2, r_multiple: -1.12, max_favorable: 1, max_adverse: 1.1, minutes_in_trade: 60,
      exit_detail: { pastStop: 0.1 },
    });
    // An hours-old fill gets no quote of its own.
    expect(data.fetchSnapshot).not.toHaveBeenCalled();
    const reads = data.fetchBars.mock.calls.length;
    expect(await recordTierTrades(client(db), account)).toEqual({ fills: 0, trades: 0, error: null });
    expect(data.fetchBars.mock.calls.length).toBe(reads);
  });

  it("waits for a close to settle", async () => {
    vi.setSystemTime(new Date(iso("16:10")));
    const db = ledger();
    expect((await recordTierTrades(client(db), { userId: U, tier: "PRACTICE" })).trades).toBe(0);
  });

  it("holds a trade back while its bars can't be read, rather than blank it for good", async () => {
    data.fetchBars.mockRejectedValue(new Error("429"));
    const db = ledger();
    expect(await recordTierTrades(client(db), { userId: U, tier: "PRACTICE" })).toEqual({ fills: 1, trades: 0, error: null });
    expect(db.tier_paper_trades).toEqual([]);
  });
});
