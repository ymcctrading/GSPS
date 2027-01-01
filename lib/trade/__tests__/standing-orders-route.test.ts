import { beforeEach, describe, expect, it, vi } from "vitest";

const { placeSimulatedOrder, saveStandingOrder } = vi.hoisted(() => ({ placeSimulatedOrder: vi.fn(), saveStandingOrder: vi.fn() }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) } }),
  createServiceClient: () => ({ service: true }),
}));
vi.mock("@/lib/trade/place-order", async () => {
  const { z } = await import("zod");
  return { OrderSchema: z.object({ symbol: z.string(), side: z.string(), qty: z.number() }).passthrough(), placeSimulatedOrder };
});
vi.mock("@/lib/trade/standing-orders", async (orig) => ({
  ...(await orig<typeof import("@/lib/trade/standing-orders")>()),
  saveStandingOrder,
}));
vi.mock("@/lib/brokers/simulator", () => ({}));
vi.mock("@/lib/trade/targets", () => ({}));
vi.mock("@/lib/trade/exit-manager-sim", () => ({}));
vi.mock("@/lib/portfolio/prune", () => ({}));
vi.mock("@/lib/portfolio/occ", () => ({}));
vi.mock("@/lib/trade/live-sync", () => ({}));

import { POST } from "@/app/api/orders/route";

const req = () =>
  ({ json: async () => ({ symbol: "TEM", side: "buy", qty: 6, entryMode: "advised", limitPrice: 70.5 }) }) as unknown as Parameters<typeof POST>[0];

beforeEach(() => {
  placeSimulatedOrder.mockReset();
  saveStandingOrder.mockReset();
});

describe("POST /api/orders: an entry waiting to confirm", () => {
  it("is kept as a standing order and the ticket is told so (202), instead of 'Nothing was placed'", async () => {
    placeSimulatedOrder.mockResolvedValue({
      status: 409,
      body: { error: "Waiting for the entry to confirm. Nothing was placed.", code: "awaiting_confirmation", stage: "broken" },
    });
    saveStandingOrder.mockResolvedValue({
      row: { id: "s1", symbol: "TEM", side: "buy", qty: 6, entry_price: 70.5, expires_at: "2026-12-23T21:00:00.000Z" },
      existing: false,
    });
    const res = await POST(req());
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.standing.id).toBe("s1");
    expect(body.message).toContain("GSPS holds the order");
    expect(body.message).toContain("alert");
    // Written with the service role, never the member's client.
    expect(saveStandingOrder.mock.calls[0][0]).toEqual({ service: true });
  });

  it("never places or keeps an automated plan's id sent by a ticket", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { code: "awaiting_confirmation", stage: "broken", error: "wait" } });
    saveStandingOrder.mockResolvedValue({ error: "db down" });
    const withPlan = { json: async () => ({ symbol: "TEM", side: "buy", qty: 6, sourcePlanId: "p1" }) } as unknown as Parameters<typeof POST>[0];
    await POST(withPlan);
    expect(placeSimulatedOrder.mock.calls[0][2].sourcePlanId).toBeUndefined();
    expect(saveStandingOrder.mock.calls[0][2].sourcePlanId).toBeUndefined();
  });

  it("never holds a live order: the refusal passes through", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { code: "awaiting_confirmation", stage: "broken", error: "wait" } });
    const live = { json: async () => ({ symbol: "TEM", side: "buy", qty: 6, mode: "live" }) } as unknown as Parameters<typeof POST>[0];
    const res = await POST(live);
    expect(res.status).toBe(409);
    expect(saveStandingOrder).not.toHaveBeenCalled();
  });

  it("passes every other refusal through unchanged, including a close through the stop", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { code: "awaiting_confirmation", stage: "dead", error: "off" } });
    const res = await POST(req());
    expect(res.status).toBe(409);
    expect(saveStandingOrder).not.toHaveBeenCalled();
  });

  it("falls back to the refusal when the standing order can't be saved", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { code: "awaiting_confirmation", stage: "broken", error: "wait" } });
    saveStandingOrder.mockResolvedValue({ error: "db down" });
    const res = await POST(req());
    expect(res.status).toBe(409);
  });
});

describe("POST /api/orders: a second order on the same stock and side", () => {
  it("is not kept, and says so (409)", async () => {
    placeSimulatedOrder.mockResolvedValue({ status: 409, body: { code: "awaiting_confirmation", stage: "broken", error: "wait" } });
    saveStandingOrder.mockResolvedValue({
      row: { id: "s1", symbol: "TEM", side: "buy", qty: 6, entry_price: 70.5, expires_at: "2026-12-23T21:00:00.000Z" },
      existing: true,
    });
    const res = await POST(req());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("wasn't saved");
    expect(body.code).toBe("standing_order_exists");
  });
});
