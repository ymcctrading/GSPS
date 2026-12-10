/**
 * Regression test for the 2026-09-01 through 2026-09-08 production incident:
 * four bracket orders (AMD, TSLA, DRAM, BAC) filled far enough from their
 * planned entry that the take-profit target ended up on the wrong side of the
 * real fill, and all four filled with `exit_plan_id` left null — unprotected,
 * indistinguishable in the UI from a normal open position.
 *
 * `checkBracket` already validated stop/target against a base price — but
 * only the price known *before* the fill (the submitted limit, or an
 * automation plan's stale `referencePrice`). Nothing re-checked it against
 * the price the order actually filled at, which for an advised entry (fills
 * at wherever the market crossed the trigger) or a "now" market order (fills
 * at whatever the live quote is) can be a long way from that first check.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const quotePrice = vi.fn();
const isTriggered = vi.fn();
const executeFill = vi.fn();
const getOpenPosition = vi.fn();
const killSwitchRefusal = vi.fn(() => null);
const recordOrderExecution = vi.fn();

vi.mock("@/lib/brokers/simulator", async () => {
  const actual = await vi.importActual<typeof import("@/lib/brokers/simulator")>("@/lib/brokers/simulator");
  return {
    ...actual,
    assetClassOf: () => "us_equity",
    quotePrice: (...args: unknown[]) => quotePrice(...args),
    quoteOptionPrice: vi.fn(),
    isTriggered: (...args: unknown[]) => isTriggered(...args),
    executeFill: (...args: unknown[]) => executeFill(...args),
    getOpenPosition: (...args: unknown[]) => getOpenPosition(...args),
    hasWorkingPlan: async () => false,
    listWorkingPaperEntries: async () => [],
    logPlainClose: vi.fn(),
  };
});
// Entry confirmation (owner decision 4) reads live bars; these tests cover
// what happens after it, so it reports a confirmed entry.
const confirmNow = vi.hoisted(() => ({ ready: true }));
vi.mock("@/lib/lifecycle/confirmNow", () => ({
  readEntryConfirmationNow: vi.fn(async () =>
    confirmNow.ready
      ? { ready: true, stage: "confirmed", note: "confirmed" }
      : { ready: false, stage: "broken", note: "Price closed through the entry level and is waiting for a retest." },
  ),
}));
vi.mock("@/lib/trade/kill-switch", async () => {
  const actual = await vi.importActual<typeof import("@/lib/trade/kill-switch")>("@/lib/trade/kill-switch");
  return { ...actual, killSwitchRefusal: () => killSwitchRefusal() };
});
vi.mock("@/lib/learning/record", async () => {
  const actual = await vi.importActual<typeof import("@/lib/learning/record")>("@/lib/learning/record");
  return { ...actual, recordOrderExecution: (...args: unknown[]) => recordOrderExecution(...args) };
});

// Account tier: Novice unless a test says otherwise (lib/entitlements/policy.ts
// reads profiles.tier, which these stubs don't model).
const tier = vi.hoisted(() => ({ value: "PRACTICE" as "PRACTICE" | "SYSTEM_MASTERY" }));
vi.mock("@/lib/entitlements/policy", async () => {
  const actual = await vi.importActual<typeof import("@/lib/entitlements/policy")>("@/lib/entitlements/policy");
  return { ...actual, getUserEntitlementPolicy: vi.fn(async () => actual.getEntitlementPolicy(tier.value)) };
});

import { placeSimulatedOrder, type OrderInput } from "@/lib/trade/place-order";
import { pinRegularSession } from "@/lib/__tests__/helpers/regular-session";

// The paper book keeps live's hours: pin the clock in the regular session.
pinRegularSession();

function stubSupabase() {
  const ordersInsert = vi.fn();
  const protocolExitsInsert = vi.fn();
  const tables: Record<string, unknown> = {
    orders: {
      insert: (row: unknown) => {
        ordersInsert(row);
        return { select: () => ({ single: () => Promise.resolve({ data: { id: "order-1" }, error: null }) }) };
      },
      update: () => ({ eq: function eq(): unknown { return { eq, then: (r: (v: { error: null }) => void) => r({ error: null }) }; } }),
    },
    protocol_exits: {
      insert: (row: unknown) => {
        protocolExitsInsert(row);
        return { select: () => ({ maybeSingle: () => Promise.resolve({ data: { id: "plan-1" }, error: null }) }) };
      },
    },
    // getOrCreateAccount/listOpenPositions (lib/brokers/simulator.ts, used by
    // placeSimulatedOrder's position-limits check) aren't overridden by the
    // module mock above — only getOpenPosition is — so they run for real
    // against this stub. An empty account/no open positions is enough for
    // checkPositionLimits to pass on every fixture's small test quantities.
    paper_accounts: {
      select: () => ({
        eq: () => ({ maybeSingle: () => Promise.resolve({ data: { cash: 100_000 }, error: null }) }),
      }),
    },
    positions: {
      select: () => ({
        eq: () => ({
          eq: () => ({ eq: () => ({ order: () => Promise.resolve({ data: [], error: null }) }) }),
        }),
      }),
    },
  };
  return { supabase: { from: (t: string) => tables[t] } as unknown as SupabaseClient, ordersInsert, protocolExitsInsert };
}

// AMD, 2026-09-01: plan priced entry 459.48 / stop 456.37 / target 464.15 as a
// "now" automation-style entry with no submitted limit price, so it fills as
// a plain market order — real market had already run to 476.08 by the time it
// executed, past both the entry and its own take-profit target.
const amdIncident: OrderInput = {
  symbol: "AMD",
  assetClass: "equity",
  side: "buy",
  qty: 3,
  mode: "paper",
  entryMode: "now",
  referencePrice: 459.48,
  attachLevels: { stopLoss: 456.37, takeProfit: 464.15, masterProfit: 471.6 },
  intradaySourced: false,
};

describe("placeSimulatedOrder — bracket re-validated against the real fill", () => {
  beforeEach(() => {
    quotePrice.mockReset();
    isTriggered.mockReset();
    executeFill.mockReset().mockResolvedValue({ price: 0, qty: 0, positionId: "pos-1", closed: null });
    getOpenPosition.mockReset().mockResolvedValue(null);
    killSwitchRefusal.mockReset().mockReturnValue(null);
    recordOrderExecution.mockReset();
  });

  it("blocks the exact AMD incident: a market fill past its own bracket target", async () => {
    quotePrice.mockResolvedValue(476.08); // the real 2026-09-01 fill
    const { supabase, ordersInsert, protocolExitsInsert } = stubSupabase();

    const result = await placeSimulatedOrder(supabase, "u1", amdIncident);

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "fill_outran_bracket" });
    // The whole point: no row anywhere, so a stale fill can never leave a
    // position half-recorded and unprotected the way the incident did.
    expect(ordersInsert).not.toHaveBeenCalled();
    expect(protocolExitsInsert).not.toHaveBeenCalled();
  });

  it("still fills normally when the market has not run past the bracket", async () => {
    quotePrice.mockResolvedValue(460.10); // between entry and target, as intended
    const { supabase, ordersInsert, protocolExitsInsert } = stubSupabase();

    const result = await placeSimulatedOrder(supabase, "u1", amdIncident);

    expect(result.status).toBe(200);
    expect(ordersInsert).toHaveBeenCalledTimes(1);
    expect(protocolExitsInsert).toHaveBeenCalledTimes(1);
  });

  it("blocks an advised (trigger) entry that fills past its own target", async () => {
    // Same shape as the manual-ticket path: a submitted limit acting as a
    // breakout trigger, filled at the market price once crossed — see
    // isTriggered's own doc comment in lib/brokers/simulator.ts.
    quotePrice.mockResolvedValue(476.08);
    isTriggered.mockReturnValue(true);
    const { supabase, ordersInsert } = stubSupabase();

    const result = await placeSimulatedOrder(supabase, "u1", {
      ...amdIncident,
      entryMode: "advised",
      referencePrice: undefined,
      limitPrice: 459.48,
    });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: "fill_outran_bracket" });
    expect(ordersInsert).not.toHaveBeenCalled();
  });

  it("refuses an advised entry that hasn't confirmed yet, and places nothing", async () => {
    quotePrice.mockResolvedValue(460);
    isTriggered.mockReturnValue(true);
    const { supabase, ordersInsert } = stubSupabase();
    confirmNow.ready = false;
    try {
      const result = await placeSimulatedOrder(supabase, "u1", {
        ...amdIncident,
        entryMode: "advised",
        referencePrice: undefined,
        limitPrice: 459.48,
      });
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: "awaiting_confirmation", stage: "broken" });
      expect(ordersInsert).not.toHaveBeenCalled();
    } finally {
      confirmNow.ready = true;
    }
  });

  // Since Q1 (2026-10-16) only an order that reduces a position may go
  // without a stop, so that is the unbracketed case left to check.
  it("does not affect a closing order with no protocol levels attached", async () => {
    quotePrice.mockResolvedValue(476.08);
    getOpenPosition.mockResolvedValue({ side: "long", qty: 10, symbol: "NVDA" });
    const { supabase, ordersInsert } = stubSupabase();

    const result = await placeSimulatedOrder(supabase, "u1", {
      symbol: "NVDA",
      assetClass: "equity",
      side: "sell",
      qty: 10,
      mode: "paper",
      entryMode: "now",
      intradaySourced: false,
    });

    expect(result.status).toBe(200);
    expect(ordersInsert).toHaveBeenCalledTimes(1);
  });
});
