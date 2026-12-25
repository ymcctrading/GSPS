/**
 * The strategy registry at the two paths that place for a member or a tier
 * account: plan automation (the Portfolio Manager goes through it) and the tier
 * practice accounts. Placement is stubbed: what matters is whether it is reached.
 */
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TIER_ORDER } from "@/lib/tiers";

const h = vi.hoisted(() => ({
  plan: null as Record<string, unknown> | null,
  recommendations: [] as Record<string, unknown>[],
  limit: null as ((entry: { symbol: string } | null) => string | null) | null,
  hold: null as { code: string; reason: string } | null,
  placed: vi.fn(async () => ({ status: 200, body: {}, orderId: "o1" })),
}));

vi.mock("@/lib/entitlements/policy", async () => ({
  ...(await vi.importActual<object>("@/lib/entitlements/policy")),
  getUserEntitlementPolicy: async () => ({ automationEnabled: true }),
}));
vi.mock("@/lib/lifecycle/store", async () => ({
  ...(await vi.importActual<object>("@/lib/lifecycle/store")),
  getTradePlan: async () => h.plan,
}));
vi.mock("@/lib/risk/autoEntryHold", async () => ({
  ...(await vi.importActual<object>("@/lib/risk/autoEntryHold")),
  autoEntryHold: async () => h.hold,
}));
vi.mock("@/lib/risk/autoPositionLimit", async () => ({
  ...(await vi.importActual<object>("@/lib/risk/autoPositionLimit")),
  autoPositionRefusal: async (_s: unknown, _u: string, entry: { symbol: string } | null) => h.limit?.(entry) ?? null,
}));
vi.mock("@/lib/trade/place-order", async () => ({
  ...(await vi.importActual<object>("@/lib/trade/place-order")),
  placeSimulatedOrder: h.placed,
}));
vi.mock("@/lib/trade/kill-switch", async () => ({
  ...(await vi.importActual<object>("@/lib/trade/kill-switch")),
  killSwitchRefusal: () => null,
}));
vi.mock("@/lib/demo/practice", async () => ({
  ...(await vi.importActual<object>("@/lib/demo/practice")),
  findPracticeUserId: async () => "practice-1",
}));
vi.mock("@/lib/guided/service", async () => ({
  ...(await vi.importActual<object>("@/lib/guided/service")),
  hasLiveBrokerage: async () => false,
  readGuidedAccount: async () => ({ openSymbols: [] }),
  candidateSymbols: async () => ["AAPL"],
  buildRecommendations: async () => ({ recommendations: h.recommendations, skipped: [] }),
}));
vi.mock("@/lib/guided/caps", async () => ({
  ...(await vi.importActual<object>("@/lib/guided/caps")),
  readCapUsage: () => ({ blockedReason: null, capitalHeldUsd: 0, openMarkets: [] }),
}));

import { activateAutomationProfile, authorizeAutomatedOrder } from "@/lib/automation/service";
import { runDemoAutoTrade } from "@/lib/demo/auto-trade";

function fake(executionMode: "paper" | "live") {
  const events: { kind: string; detail: { reason?: string } }[] = [];
  const profiles: unknown[] = [];
  const profile = { profile_id: "p1", plan_id: "plan1", status: "active", execution_mode: executionMode, configuration: { allocatedDollarRisk: 100 } };
  const client = {
    from(table: string) {
      const data =
        table === "automation_profiles" ? profile : table === "profiles" ? { tier: "SYSTEM_MASTERY" } : null;
      const q: Record<string, unknown> = {};
      const latest = () => (table === "automation_events" ? (events.at(-1) ?? null) : data);
      for (const k of ["select", "eq", "order", "limit", "gte"]) q[k] = () => q;
      q.single = q.maybeSingle = async () => ({ data: latest(), error: null });
      q.then = (r: (v: unknown) => unknown) => r({ data: [], error: null });
      q.insert = (row: { kind: string; detail: { reason?: string } }) => {
        if (table === "automation_events") events.push(row);
        if (table === "automation_profiles") profiles.push(row);
        return q;
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { client, events, profiles };
}

const plan = (direction: "bullish" | "bearish") => ({
  planId: "plan1", signalId: "scan-1", state: "armed", market: "us_equity", instrument: "AAPL", direction,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  coordinates: { entryTrigger: 100, invalidation: direction === "bullish" ? 95 : 105, takeProfit1: direction === "bullish" ? 110 : 90, masterProfit: null },
});
const activation = (executionMode: "paper" | "live") =>
  ({ planId: "plan1", automationMode: "system_plan", executionMode, configuration: { allocatedDollarRisk: 100 } }) as const;

beforeEach(() => {
  h.placed.mockClear();
  h.hold = null;
  h.limit = null;
  h.plan = plan("bullish");
});

describe("plan automation", () => {
  it("activates and places the structural plan on paper", async () => {
    const { client, profiles } = fake("paper");
    expect((await activateAutomationProfile(client, "u1", activation("paper"))).ok).toBe(true);
    expect(profiles).toHaveLength(1);
    expect(h.placed).toHaveBeenCalledTimes(1);
  });

  it("places nothing while the account is locked or paused, and logs why once", async () => {
    const { client, events } = fake("paper");
    h.hold = { code: "series", reason: "Paused after 3 losing trades in a row." };
    for (let i = 0; i < 2; i++) {
      expect(await authorizeAutomatedOrder(client, "u1", "p1", { retry: true })).toEqual({ authorized: false, reason: h.hold.reason });
    }
    expect(events).toEqual([expect.objectContaining({ kind: "order_blocked", detail: { reason: h.hold.reason } })]);
    expect(h.placed).not.toHaveBeenCalled();
    h.hold = null;
    expect((await authorizeAutomatedOrder(client, "u1", "p1", { retry: true })).authorized).toBe(true);
  });

  it("places nothing past the tier's position limit, and logs why once", async () => {
    const { client, events } = fake("paper");
    h.limit = (entry) => (entry?.symbol === "AAPL" ? "Full." : null);
    for (let i = 0; i < 2; i++) expect(await authorizeAutomatedOrder(client, "u1", "p1", { retry: true })).toEqual({ authorized: false, reason: "Full." });
    expect(events).toEqual([expect.objectContaining({ kind: "order_blocked", detail: { reason: "Full." } })]);
    expect(h.placed).not.toHaveBeenCalled();
  });

  it("refuses a live activation before anything is written", async () => {
    const { client, profiles } = fake("live");
    const r = await activateAutomationProfile(client, "u1", activation("live"));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/paper only/) });
    expect(profiles).toHaveLength(0);
    expect(h.placed).not.toHaveBeenCalled();
  });

  it("places nothing from a live activation made earlier, and logs why once", async () => {
    const { client, events } = fake("live");
    // The manager only ever retries an activation made before this rule, so the first refusal is a retry.
    const first = await authorizeAutomatedOrder(client, "u1", "p1", { retry: true });
    expect(first).toMatchObject({ authorized: false, reason: expect.stringMatching(/paper only/) });
    await authorizeAutomatedOrder(client, "u1", "p1", { retry: true });
    expect(events.map((e) => e.kind)).toEqual(["order_blocked"]);
    expect(h.placed).not.toHaveBeenCalled();
  });

  it("refuses a live short too, with nothing written", async () => {
    h.plan = plan("bearish");
    const { client, profiles } = fake("live");
    expect((await activateAutomationProfile(client, "u1", activation("live"))).ok).toBe(false);
    expect(profiles).toHaveLength(0);
  });

  it("still holds a short for study", async () => {
    h.plan = plan("bearish");
    const { client } = fake("paper");
    expect((await authorizeAutomatedOrder(client, "u1", "p1")).authorized).toBe(false);
    expect(h.placed).not.toHaveBeenCalled();
  });
});

describe("the tier practice accounts", () => {
  const rec = (symbol: string, action: "buy" | "sell") => ({
    symbol, action, qty: 10, currentPrice: 41, notionalUsd: 410,
    why: { entry: 39.7, stopLoss: 37.74, takeProfit1: 44, masterProfit: 48 },
  });

  it.each(TIER_ORDER)("%s places the structural plan's buy and refuses a short", async (tier) => {
    h.recommendations = [rec("AAPL", "buy"), rec("MSFT", "sell")];
    const run = await runDemoAutoTrade(fake("paper").client, new Date(), tier);
    expect(run.placed.map((p) => p.symbol)).toEqual(["AAPL"]);
    expect(run.skipped).toEqual([{ symbol: "MSFT", reasons: ["Short sale is not available to automated trading."] }]);
    expect(h.placed).toHaveBeenCalledTimes(1);
  });

  it.each(TIER_ORDER)("%s opens nothing while locked or paused", async (tier) => {
    h.recommendations = [rec("AAPL", "buy")];
    h.hold = { code: "limit", reason: "Daily loss limit reached." };
    expect(await runDemoAutoTrade(fake("paper").client, new Date(), tier)).toMatchObject({ ran: true, blockedReason: h.hold.reason, placed: [] });
    expect(h.placed).not.toHaveBeenCalled();
  });
});

describe("the position limit on a tier account's pass", () => {
  const buy = (symbol: string) => ({
    symbol, action: "buy", qty: 1, currentPrice: 41, notionalUsd: 41,
    why: { entry: 39.7, stopLoss: 37.74, takeProfit1: 44, masterProfit: 48 },
  });

  it("is read again before each order, so a pass counts what it just placed", async () => {
    h.recommendations = [buy("AAPL"), buy("MSFT"), buy("F")];
    h.limit = (entry) => (entry && h.placed.mock.calls.length >= 2 ? "Full." : null);
    const run = await runDemoAutoTrade(fake("paper").client, new Date(), "STANDARD");
    expect(run.placed.map((p) => p.symbol)).toEqual(["AAPL", "MSFT"]);
    expect(run.skipped).toEqual([{ symbol: "F", reasons: ["Full."] }]);
  });

  it("stops a full account before it scans, and says why", async () => {
    h.recommendations = [buy("AAPL")];
    h.limit = (entry) => (entry ? null : "Full.");
    expect(await runDemoAutoTrade(fake("paper").client, new Date(), "PRACTICE")).toMatchObject({ ran: true, blockedReason: "Full.", placed: [] });
    expect(h.placed).not.toHaveBeenCalled();
  });
});

describe("a new automated path", () => {
  it("can't place without asking for the loss lock and pause; only a person's own button is excepted", () => {
    const ungated = ["lib", "app"]
      .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__") && f !== "lib/trade/place-order.ts")
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return src.includes("placeSimulatedOrder(") && /automated: true/.test(src) && !src.includes("autoEntryHold(");
      });
    expect(ungated).toEqual(["app/api/guided/execute/route.ts"]);
  });

  it("can't place without asking for the tier's position limit, or being a listed exception", () => {
    const ungated = ["lib", "app"]
      .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__") && f !== "lib/trade/place-order.ts")
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return src.includes("placeSimulatedOrder(") && /automated: true/.test(src) && !src.includes("autoPositionRefusal(");
      });
    expect(ungated.sort()).toEqual(["app/api/guided/execute/route.ts", "lib/trade/sim-option-trader.ts"]);
  });

  it("can't place without the registry: every automated caller asks it, or is a listed exception", () => {
    // A person's own button, and the owner's private option trader (see the registry's header).
    const exceptions = ["app/api/guided/execute/route.ts", "lib/trade/sim-option-trader.ts"];
    const callers = ["lib", "app"]
      .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f}`))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("__tests__") && f !== "lib/trade/place-order.ts")
      .map((f) => ({ f, src: readFileSync(f, "utf8") }))
      .filter(({ src }) => src.includes("placeSimulatedOrder(") && /automated: true/.test(src));
    expect(callers.length).toBeGreaterThanOrEqual(5);
    const ungated = callers.filter(({ src }) => !src.includes("autoTradeRefusal(")).map(({ f }) => f);
    expect(ungated.sort()).toEqual(exceptions);
  });
});
