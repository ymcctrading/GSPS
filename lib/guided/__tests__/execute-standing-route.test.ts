/** Guided's confirm, when the entry hasn't confirmed: held, or released if another order already waits. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const updates: Record<string, unknown>[] = [];
const rec = {
  id: "3f1c2b7e-8d4a-4c6e-9f2a-5b7d1e0c9a84", symbol: "META", side: "buy", qty: 5, status: "shown", expires_at: "2099-01-01T00:00:00Z",
  agreed_entry: 100, agreed_stop_loss: 97, agreed_take_profit_1: 106, agreed_master_profit: 110,
};
const saveStandingOrder = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => {
  const table = (name: string) => {
    const chain: Record<string, unknown> = {};
    let claimed: unknown = null;
    for (const k of ["eq", "select"]) chain[k] = () => chain;
    chain.update = (row: Record<string, unknown>) => {
      updates.push(row);
      claimed = [{ id: rec.id }];
      return chain;
    };
    chain.maybeSingle = async () => ({ data: name === "guided_recommendations" ? rec : null });
    chain.then = (done: (v: unknown) => unknown) => done({ data: claimed, error: null });
    return chain;
  };
  return {
    createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) }, from: table }),
    createServiceClient: () => ({ service: true }),
  };
});
vi.mock("@/lib/scanTicker", () => ({ scanTicker: async () => ({ currentPrice: 101, levels: { entryKind: "crossing" } }) }));
vi.mock("@/lib/universe/policy", () => ({ getUniversePolicy: async () => ({ universe: [] }) }));
vi.mock("@/lib/trade/kill-switch", () => ({ killSwitchRefusal: () => null }));
vi.mock("@/lib/trade/place-order", () => ({
  placeSimulatedOrder: async () => ({ status: 409, body: { code: "awaiting_confirmation", stage: "broken", error: "wait" } }),
}));
vi.mock("@/lib/guided/caps", () => ({ readCapUsage: () => ({ blockedReason: null, openMarkets: [], capitalHeldUsd: 0 }) }));
vi.mock("@/lib/guided/eligibility", () => ({ sizeIsTradeable: () => true, stillMatches: () => ({ ok: true }) }));
vi.mock("@/lib/guided/sizing", () => ({ sizeGuidedTrade: () => ({ qty: 5, blockedReason: null }) }));
vi.mock("@/lib/guided/config", () => ({ LIVE_BROKERAGE_BLOCK: "x", resolveGuidedCaps: () => ({ riskPct: 1 }) }));
vi.mock("@/lib/guided/policy", () => ({ getGuidedPolicy: async () => ({ minGuidedQty: 1 }) }));
vi.mock("@/lib/guided/service", () => ({ hasLiveBrokerage: async () => false, readGuidedAccount: async () => ({ openSymbols: [] }), resolveShortable: async () => new Map() }));
vi.mock("@/lib/trade/standing-orders", async (orig) => ({ ...(await orig<typeof import("@/lib/trade/standing-orders")>()), saveStandingOrder }));

import { POST } from "@/app/api/guided/execute/route";

const confirm = () => POST({ json: async () => ({ id: rec.id }) } as unknown as Parameters<typeof POST>[0]);
const row = { id: "s1", symbol: "META", side: "buy", qty: 5, entry_price: 100, expires_at: "2026-12-28T21:00:00Z" };
const statuses = () => updates.map((u) => u.status).filter(Boolean);

beforeEach(() => {
  updates.length = 0;
  saveStandingOrder.mockReset();
});

describe("POST /api/guided/execute: an entry waiting to confirm", () => {
  it("is held, and the recommendation stays claimed", async () => {
    saveStandingOrder.mockResolvedValue({ row, existing: false });
    const res = await confirm();
    expect(res.status).toBe(202);
    expect((await res.json()).standing.id).toBe("s1");
    expect(statuses()).toEqual(["executed"]);
  });

  it("goes back to open when another standing order already waits on the stock", async () => {
    saveStandingOrder.mockResolvedValue({ row, existing: true });
    const res = await confirm();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("standing_order_exists");
    expect(statuses()).toEqual(["executed", "shown"]);
  });

  it("goes back to open, with the refusal, when the standing order can't be saved", async () => {
    saveStandingOrder.mockResolvedValue({ error: "db down" });
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    const res = await confirm();
    expect((await res.json()).code).toBe("awaiting_confirmation");
    expect(statuses()).toEqual(["executed", "shown"]);
  });
});
