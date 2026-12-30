/**
 * The automated reversal chain still ends on a series of losses, as the
 * replay ends it (`walkReversals`, `LOSS_SERIES_LENGTH`), now that placement
 * only warns on a series (owner, 2026-12-16: "Paper trading should never be
 * “locked out” or prevented from practice trades. And the live trades should
 * only give a warning. Never restrict."). A fresh automated entry is not held.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const h = vi.hoisted(() => ({
  series: { paused: true, note: "Warning: 3 losing trades in a row.", consecutiveLosses: 3 } as { paused: boolean; note: string | null; consecutiveLosses: number },
  plan: null as Record<string, unknown> | null,
  events: [] as { kind: string; detail: unknown }[],
  placed: 0,
}));

vi.mock("@/lib/automation/owner-options-only", async () => ({
  ...(await vi.importActual<typeof import("@/lib/automation/owner-options-only")>("@/lib/automation/owner-options-only")),
  automatedStockHold: async () => null,
}));
vi.mock("@/lib/risk/lossSeries", async () => {
  const actual = await vi.importActual<typeof import("@/lib/risk/lossSeries")>("@/lib/risk/lossSeries");
  return { ...actual, readUserLossSeries: async () => h.series };
});
vi.mock("@/lib/entitlements/policy", async () => {
  const actual = await vi.importActual<typeof import("@/lib/entitlements/policy")>("@/lib/entitlements/policy");
  return { ...actual, getUserEntitlementPolicy: async () => ({ automationEnabled: true }) };
});
vi.mock("@/lib/lifecycle/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/lifecycle/store")>("@/lib/lifecycle/store");
  return { ...actual, getTradePlan: async () => h.plan };
});
vi.mock("@/lib/trade/place-order", async () => {
  const actual = await vi.importActual<typeof import("@/lib/trade/place-order")>("@/lib/trade/place-order");
  return {
    ...actual,
    placeSimulatedOrder: async () => {
      h.placed++;
      return { status: 200, body: {}, orderId: "o1" };
    },
  };
});

import { authorizeAutomatedOrder } from "@/lib/automation/service";

function stub(): SupabaseClient {
  const chain = (result: unknown) => {
    const q: Record<string, unknown> = {};
    for (const k of ["select", "eq", "order", "limit"]) q[k] = () => q;
    q.maybeSingle = async () => result;
    q.then = (r: (v: unknown) => unknown) => r(result);
    return q;
  };
  return {
    from: (t: string) => {
      if (t === "automation_profiles") return chain({ data: { profile_id: "p1", plan_id: "plan1", status: "active" }, error: null });
      if (t === "user_automation_profiles") return chain({ data: null, error: null });
      if (t === "automation_events") {
        return {
          insert: async (row: { kind: string; detail: unknown }) => {
            h.events.push({ kind: row.kind, detail: row.detail });
            return { error: null };
          },
          ...chain({ data: [], error: null }),
        };
      }
      return chain({ data: null, error: null });
    },
  } as unknown as SupabaseClient;
}

const planWith = (signalId: string) => ({
  id: "plan1",
  signalId,
  state: "armed",
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  instrument: "AAPL",
});

describe("the automated reversal chain and a series of losses", () => {
  beforeEach(() => {
    h.series = { paused: true, note: "Warning: 3 losing trades in a row.", consecutiveLosses: 3 };
    h.events = [];
    h.placed = 0;
  });

  it("ends the reversal chain while a series is open, and places nothing", async () => {
    h.plan = planWith("pivot:AAPL");
    const r = await authorizeAutomatedOrder(stub(), "u1", "p1");
    expect(r.authorized).toBe(false);
    expect(r.reason).toMatch(/Reversal chain ended: 3 losing trades in a row/);
    expect(h.placed).toBe(0);
  });

  it("lets the reversal through when no series is open", async () => {
    h.series = { paused: false, note: null, consecutiveLosses: 1 };
    h.plan = planWith("pivot:AAPL");
    // Past the chain's end the stub plan has no levels to price, so the call
    // may stop later; all that matters here is that the series didn't stop it.
    const r = await authorizeAutomatedOrder(stub(), "u1", "p1").catch((e: unknown) => ({ authorized: false, reason: String(e) }));
    expect(r.reason ?? "").not.toMatch(/Reversal chain ended/);
  });

  it("never holds a fresh automated entry for a series", async () => {
    h.plan = planWith("scan-AAPL-2026-12-16");
    // Past the chain's end the stub plan has no levels to price, so the call
    // may stop later; all that matters here is that the series didn't stop it.
    const r = await authorizeAutomatedOrder(stub(), "u1", "p1").catch((e: unknown) => ({ authorized: false, reason: String(e) }));
    expect(r.reason ?? "").not.toMatch(/Reversal chain ended/);
  });
});
