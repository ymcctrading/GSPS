import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const placeSimulatedOrder = vi.fn();
const quotePrice = vi.fn();
vi.mock("@/lib/trade/place-order", () => ({ placeSimulatedOrder: (...a: unknown[]) => placeSimulatedOrder(...a) }));
vi.mock("@/lib/brokers/simulator", () => ({
  quotePrice: (...a: unknown[]) => quotePrice(...a),
  assetClassOf: (s: string) => (s.includes("/") ? "crypto" : "us_equity"),
}));
vi.mock("@/lib/brokers/alpaca", () => ({ envCreds: () => null, listOptionContracts: vi.fn() }));
vi.mock("@/lib/data/alpaca", () => ({ fetchOptionSnapshots: vi.fn() }));

import { placeOwnerTestTrade } from "@/lib/trade/owner-test-trades";

function scans(rows: Record<string, unknown>[]): SupabaseClient {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order"]) chain[m] = () => chain;
  chain.limit = () => Object.assign(Promise.resolve({ data: rows }), { maybeSingle: async () => ({ data: { scan_date: "2026-12-08" } }) });
  return { from: () => chain } as unknown as SupabaseClient;
}

const row = (o: Record<string, unknown>) => ({ direction: "bullish", score: 3, output_state: "Reject", entry: null, stop_loss: null, take_profit_1: null, master_profit: null, ...o });

beforeEach(() => {
  placeSimulatedOrder.mockReset().mockResolvedValue({ status: 200, body: {} });
  quotePrice.mockReset();
});

describe("placeOwnerTestTrade", () => {
  it("buys a fund with the scan's levels, sized to the test risk", async () => {
    quotePrice.mockResolvedValue(100);
    const r = await placeOwnerTestTrade(scans([row({ symbol: "GLD", stop_loss: 95, take_profit_1: 110, master_profit: 120 }), row({ symbol: "AAPL" })]), "u1", "fund");
    expect(r).toMatchObject({ placed: true, symbol: "GLD" });
    expect(placeSimulatedOrder.mock.calls[0][2]).toMatchObject({ symbol: "GLD", side: "buy", qty: 20, mode: "paper", attachLevels: { stopLoss: 95, takeProfit: 110 } });
  });

  it("falls back to labelled test levels when the scan's do not bracket the price", async () => {
    quotePrice.mockResolvedValue(100);
    const r = await placeOwnerTestTrade(scans([row({ symbol: "USO", stop_loss: 120, take_profit_1: 90 })]), "u1", "fund");
    expect(r.detail).toMatchObject({ levelsFrom: "test" });
  });

  it("buys a fraction of a coin and never more than the notional cap", async () => {
    quotePrice.mockResolvedValue(45000);
    await placeOwnerTestTrade(scans([row({ symbol: "BTC/USD", stop_loss: 44000, take_profit_1: 47000 })]), "u1", "crypto");
    const order = placeSimulatedOrder.mock.calls[0][2];
    expect(order.qty).toBeCloseTo(0.1, 6);
    expect(order.qty * 45000).toBeLessThanOrEqual(5000);
  });

  it("says why nothing was placed", async () => {
    quotePrice.mockResolvedValue(100);
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { error: "Capital rule: five stocks." } });
    const r = await placeOwnerTestTrade(scans([row({ symbol: "GLD" })]), "u1", "fund");
    expect(r).toMatchObject({ placed: false });
    expect(r.message).toContain("Capital rule");
    expect((await placeOwnerTestTrade(scans([]), "u1", "crypto")).placed).toBe(false);
  });

  it("an option needs the paper broker keys", async () => {
    quotePrice.mockResolvedValue(100);
    const r = await placeOwnerTestTrade(scans([row({ symbol: "AAPL" })]), "u1", "option");
    expect(r.placed).toBe(false);
  });
});
