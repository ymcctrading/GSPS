import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { OWNER_EMAILS } from "@/lib/auth/owner";

const h = vi.hoisted(() => ({
  user: null as { email?: string | null } | null,
  error: null as unknown,
  events: [] as { kind: string; reason: unknown }[],
  last: null as string | null,
  inserted: 0,
  placed: 0,
}));

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({ auth: { admin: { getUserById: async () => ({ data: { user: h.user }, error: h.error }) } } }),
}));
vi.mock("@/lib/entitlements/policy", async () => {
  const actual = await vi.importActual<typeof import("@/lib/entitlements/policy")>("@/lib/entitlements/policy");
  return { ...actual, getUserEntitlementPolicy: async () => ({ automationEnabled: true }) };
});
vi.mock("@/lib/lifecycle/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/lifecycle/store")>("@/lib/lifecycle/store");
  return { ...actual, getTradePlan: async () => ({ id: "plan1", market: "us_equity", state: "expired", instrument: "AAPL" }) };
});
vi.mock("@/lib/trade/place-order", async () => {
  const actual = await vi.importActual<typeof import("@/lib/trade/place-order")>("@/lib/trade/place-order");
  return { ...actual, placeSimulatedOrder: async () => (h.placed++, { status: 200, body: {}, orderId: "o1" }) };
});

import { automatedStockHold, OWNER_CHECK_FAILED, OWNER_OPTIONS_ONLY } from "@/lib/automation/owner-options-only";
import { activateAutomationProfile, authorizeAutomatedOrder } from "@/lib/automation/service";

function stub(): SupabaseClient {
  const chain = (result: unknown) => {
    const q: Record<string, unknown> = {};
    for (const k of ["select", "eq", "order", "limit"]) q[k] = () => q;
    q.maybeSingle = async () => result;
    return q;
  };
  return {
    from: (t: string) => {
      if (t === "automation_profiles") {
        return { ...chain({ data: { profile_id: "p1", plan_id: "plan1", status: "active" }, error: null }), insert: () => (h.inserted++, chain(null)) };
      }
      return {
        ...chain({ data: h.last ? { detail: { reason: h.last } } : null, error: null }),
        insert: async (row: { kind: string; detail: { reason?: unknown } }) => (h.events.push({ kind: row.kind, reason: row.detail.reason }), { error: null }),
      };
    },
  } as unknown as SupabaseClient;
}

const activate = () =>
  activateAutomationProfile(stub(), "u1", { planId: "plan1", automationMode: "system_plan", executionMode: "paper", configuration: { allocatedDollarRisk: 50 } });

beforeEach(() => {
  h.user = { email: OWNER_EMAILS[0] };
  h.error = null;
  h.events = [];
  h.last = null;
  h.inserted = 0;
  h.placed = 0;
});

describe("the owner's accounts take no automated stock entry", () => {
  it("holds both logins, whatever the case, and no member", async () => {
    for (const e of OWNER_EMAILS) expect(await automatedStockHold("u", async () => e.toUpperCase())).toBe(OWNER_OPTIONS_ONLY);
    expect(await automatedStockHold("u", async () => "member@example.com")).toBeNull();
    expect(await automatedStockHold("u", async () => null)).toBeNull();
  });

  it("holds the entry when the account can't be read", async () => {
    h.error = new Error("down");
    expect(await automatedStockHold("u1")).toBe(OWNER_CHECK_FAILED);
    h.error = null;
    h.user = null;
    expect(await automatedStockHold("u1")).toBe(OWNER_CHECK_FAILED);
  });

  it("refuses an activation and writes no row", async () => {
    expect(await activate()).toEqual({ ok: false, error: OWNER_OPTIONS_ONLY });
    expect(h.inserted).toBe(0);
  });

  it("places nothing for an activation made before the hold, and says so once", async () => {
    expect(await authorizeAutomatedOrder(stub(), "u1", "p1", { retry: true })).toEqual({ authorized: false, reason: OWNER_OPTIONS_ONLY });
    expect(h.events).toEqual([{ kind: "order_blocked", reason: OWNER_OPTIONS_ONLY }]);
    h.last = OWNER_OPTIONS_ONLY;
    await authorizeAutomatedOrder(stub(), "u1", "p1", { retry: true });
    expect(h.events).toHaveLength(1);
    expect(h.placed).toBe(0);
  });

  it("leaves a member's activation to the usual checks", async () => {
    h.user = { email: "member@example.com" };
    const r = await activate();
    expect(r.ok).toBe(false);
    expect(r.error).not.toBe(OWNER_OPTIONS_ONLY);
  });
});
