import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const listOpenPositions = vi.fn();
const getOpenPosition = vi.fn();
const closePositionSim = vi.fn();
const hasWorkingPlan = vi.fn();
vi.mock("@/lib/brokers/simulator", () => ({
  listOpenPositions: (...a: unknown[]) => listOpenPositions(...a),
  getOpenPosition: (...a: unknown[]) => getOpenPosition(...a),
  closePositionSim: (...a: unknown[]) => closePositionSim(...a),
  hasWorkingPlan: (...a: unknown[]) => hasWorkingPlan(...a),
}));
const trimSimPlansForSymbol = vi.fn();
vi.mock("@/lib/trade/exit-manager-sim", () => ({
  closeSimPlanForSymbol: vi.fn(async () => ({ id: "plan" })),
  trimSimPlansForSymbol: (...a: unknown[]) => trimSimPlansForSymbol(...a),
}));
vi.mock("@/lib/learning/record", () => ({ recordOrderExecution: vi.fn(), brokerStatusFrom: () => "filled" }));
vi.mock("@/lib/portfolio/trade-log-insert", () => ({ insertTradeLog: vi.fn(async () => ({ error: null })) }));

import { closeAllPaperPositions, closePaperPosition } from "@/lib/trade/close-position";
import { pinRegularSession } from "@/lib/__tests__/helpers/regular-session";

// The paper book keeps live's hours: pin the clock in the regular session.
pinRegularSession();

/** A client whose working-plan read returns `rows` (the lots of each plan). */
function clientWithPlans(rows: { lots: unknown }[] | null): SupabaseClient {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq"]) chain[m] = () => chain;
  chain.is = async () => (rows ? { data: rows, error: null } : { data: null, error: { message: "x" } });
  return { from: () => chain } as unknown as SupabaseClient;
}
const supabase = clientWithPlans([{ lots: null }]);

beforeEach(() => {
  hasWorkingPlan.mockReset().mockResolvedValue(false);
  listOpenPositions.mockReset().mockResolvedValue([{ symbol: "aapl" }, { symbol: "MSFT" }, { symbol: "BTC/USD" }]);
  getOpenPosition.mockReset().mockImplementation(async (_s, _u, sym: string) => ({ id: sym, symbol: sym, side: "long", qty: 10, avg_entry_price: 100, opened_at: "2026-10-01", asset_class: "us_equity" }));
  closePositionSim.mockReset().mockImplementation(async (_s, _u, sym: string) => {
    if (sym === "MSFT") throw new Error("no quote");
    return { price: 101, qty: 10 };
  });
});

// M-K4 (owner's Q16, "Button"): close out every trade and rest, on the trader's own tap.
describe("closing out every paper position", () => {
  it("closes each open position, and one failure doesn't stop the rest", async () => {
    const r = await closeAllPaperPositions(supabase, "u1");
    expect(r.closed).toEqual(["AAPL", "BTC/USD"]);
    expect(r.failed).toEqual([{ symbol: "MSFT", error: "no quote" }]);
    expect(closePositionSim).toHaveBeenCalledTimes(3);
  });
});

// A part of a managed position is sold and taken out of its plan(s).
describe("closing part of a paper position", () => {
  beforeEach(() => trimSimPlansForSymbol.mockReset().mockResolvedValue({ trimmed: 4, logged: true }));

  it("sells part of a managed position and trims its plans to what is left", async () => {
    hasWorkingPlan.mockResolvedValue(true);
    closePositionSim.mockResolvedValue({ price: 101, qty: 4 });
    const r = await closePaperPosition(supabase, "u1", "AAPL", 4);
    expect(r).toMatchObject({ ok: true, fullClose: false, tradeLogged: true, planRetired: false });
    expect(trimSimPlansForSymbol).toHaveBeenCalledWith(supabase, "u1", "AAPL", 4, 101);
  });

  it("refuses part of a pyramided line, or an unreadable plan, and sells nothing", async () => {
    hasWorkingPlan.mockResolvedValue(true);
    for (const client of [clientWithPlans([{ lots: [{ price: 1, qty: 2 }] }]), clientWithPlans(null)]) {
      const r = await closePaperPosition(client, "u1", "AAPL", 4);
      expect(r).toMatchObject({ ok: false, code: "managed_partial_close" });
    }
    expect(closePositionSim).not.toHaveBeenCalled();
  });

  it("sells part of an unmanaged position, and all of a managed one", async () => {
    expect((await closePaperPosition(supabase, "u1", "AAPL", 4)).ok).toBe(true);
    hasWorkingPlan.mockResolvedValue(true);
    expect((await closePaperPosition(supabase, "u1", "AAPL")).ok).toBe(true);
    expect(closePositionSim).toHaveBeenCalledTimes(2);
    expect(trimSimPlansForSymbol).not.toHaveBeenCalled();
  });
});

describe("closing a paper position keeps live's hours (owner, 2026-12-10)", () => {
  it("sells nothing while the market is closed", async () => {
    vi.setSystemTime(new Date("2026-12-09T02:00:00Z")); // 9:00 PM ET
    closePositionSim.mockClear();
    const r = await closePaperPosition(supabase, "u1", "AAPL");
    expect(r).toMatchObject({ ok: false, code: "market_closed" });
    expect(closePositionSim).not.toHaveBeenCalled();
  });
});
