import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sizeGuidedTrade } from "@/lib/guided/sizing";
import { allocatedDollarRiskFor } from "@/lib/automation/portfolio-manager";
import { deriveOrderInputFromPlan } from "@/lib/automation/service";
import { fixedTierRiskUsd, readFixedTierRisk, tierRiskBudget } from "@/lib/risk/tierRisk";
import { TIER_PAPER_FIGURES } from "@/lib/demo/tierFigures";
import { TIER_ORDER, type PlatformTier } from "@/lib/tiers";

const budget = (tier: PlatformTier, start: number, capital = start, pct = 1) =>
  tierRiskBudget({ fixedRiskUsd: fixedTierRiskUsd(tier, start), capital, pct });

describe("the approved amounts", () => {
  it("each tier's account risks what the owner approved", () => {
    const at = (tier: PlatformTier) => budget(tier, TIER_PAPER_FIGURES[tier].startingCash);
    expect(TIER_ORDER.map(at)).toEqual([25, 50, 250, 1_000]);
  });

  it("a larger Novice or Pro account stays at $25 and $50", () => {
    expect(budget("PRACTICE", 100_000)).toBe(25);
    expect(budget("STANDARD", 100_000)).toBe(50);
  });

  it("a smaller one uses 1% of the start in whole dollars, at least $1", () => {
    expect([50, 100, 199, 200, 2_499].map((s) => fixedTierRiskUsd("PRACTICE", s))).toEqual([1, 1, 1, 2, 24]);
    expect(fixedTierRiskUsd("STANDARD", 2_500)).toBe(25);
  });

  it("the fixed amount holds as the balance moves, up or down", () => {
    expect(budget("PRACTICE", 2_500, 2_000)).toBe(25);
    expect(budget("PRACTICE", 2_500, 5_000)).toBe(25);
    expect(budget("INVESTOR_MODE", 25_000, 20_000)).toBe(200);
  });

  it("a member can set it lower, and a fixed tier never higher", () => {
    expect(budget("PRACTICE", 2_500, 2_500, 0.5)).toBe(12.5);
    expect(budget("PRACTICE", 2_500, 2_500, 2)).toBe(25);
    expect(budget("SYSTEM_MASTERY", 100_000, 100_000, 0.5)).toBe(500);
  });

  it("never passes a tenth of the capital, or of the profits, in any tier", () => {
    for (const tier of TIER_ORDER) {
      for (const capital of [0, 5, 40, 200, 2_500, 100_000]) {
        for (const pct of [0.25, 1, 2, 50]) {
          expect(budget(tier, 100_000, capital, pct)).toBeLessThanOrEqual(capital / 10);
        }
      }
    }
    expect(tierRiskBudget({ fixedRiskUsd: 25, capital: 2_500, pct: 1, profitCeiling: 10 })).toBe(10);
  });

  it("no capital, or a debt, risks nothing", () => {
    expect(budget("PRACTICE", 2_500, 0)).toBe(0);
    expect(budget("SYSTEM_MASTERY", 100_000, -500)).toBe(0);
  });
});

describe("Guided Mode and the tier accounts' trader (both size with sizeGuidedTrade)", () => {
  const trade = { side: "buy" as const, entry: 40, stopLoss: 38, takeProfit1: 44, masterProfit: 50, capitalHeldUsd: 0, riskPct: 1 };
  it("sizes Novice to $25 and Expert to 1%", () => {
    const novice = sizeGuidedTrade({ ...trade, equity: 2_500, buyingPower: 2_500, fixedRiskUsd: 25 });
    expect([novice.qty, novice.riskUsd, novice.boundBy]).toEqual([12, 24, "risk"]);
    const expert = sizeGuidedTrade({ ...trade, equity: 25_000, buyingPower: 25_000, fixedRiskUsd: null });
    expect(expert.riskUsd).toBe(250);
  });
  it("sizes a Novice short by the same rule", () => {
    const short = sizeGuidedTrade({
      ...trade, side: "sell", stopLoss: 42, takeProfit1: 36, masterProfit: 30, equity: 2_500, buyingPower: 2_500, fixedRiskUsd: 25,
    });
    expect(short.riskUsd).toBe(24);
  });
});

describe("the Portfolio Manager", () => {
  it("keeps its $25 minimum away from accounts under $2,500", () => {
    expect(allocatedDollarRiskFor(200, "MODERATE")).toBe(2);
    expect(allocatedDollarRiskFor(2_499, "MODERATE")).toBeCloseTo(24.99, 9);
    expect(allocatedDollarRiskFor(2_500, "MODERATE")).toBe(25);
  });
  it("holds a fixed tier to its amount, and lets the dial lower it", () => {
    expect(allocatedDollarRiskFor(100_000, "AGGRESSIVE", null, 25)).toBe(25);
    expect(allocatedDollarRiskFor(2_500, "MODERATE", null, 25)).toBe(25);
    expect(allocatedDollarRiskFor(2_500, "PASSIVE", null, 25)).toBe(12.5);
  });
  it("stays under the profit ceiling after rounding and the minimum", () => {
    expect(allocatedDollarRiskFor(5_000, "MODERATE", 10.4)).toBe(10.4);
    expect(allocatedDollarRiskFor(5_000, "MODERATE", 40.6)).toBe(40.6);
  });
});

describe("member automations", () => {
  const plan = {
    instrument: "AAPL", direction: "bullish", planId: "p1", signalId: "s1",
    coordinates: { entryTrigger: 100, invalidation: 95, takeProfit1: 110, masterProfit: 120 },
  } as never;
  const profile = { configuration: { allocatedDollarRisk: 500 }, execution_mode: "paper" } as never;
  const qty = (fixed: number | null) => {
    const r = deriveOrderInputFromPlan(plan, profile, null, fixed);
    return r.ok ? r.input.qty : r.error;
  };
  it("holds the member's amount to the tier's fixed one", () => {
    expect(qty(25)).toBe(5);
    expect(qty(null)).toBe(100);
  });
  it("leaves a lower amount alone, and refuses one too small for a share", () => {
    const low = deriveOrderInputFromPlan(plan, { configuration: { allocatedDollarRisk: 10 }, execution_mode: "paper" } as never, null, 25);
    expect(low.ok && low.input.qty).toBe(2);
    expect(qty(2)).toMatch(/too small/);
  });
});

describe("readFixedTierRisk", () => {
  const client = (tier: string, account: { data: unknown; error: unknown }) =>
    ({
      from: (table: string) => {
        const q: Record<string, unknown> = {};
        for (const k of ["select", "eq", "order", "limit"]) q[k] = () => q;
        q.single = async () => ({ data: table === "profiles" ? { tier } : null, error: null });
        q.maybeSingle = async () => account;
        return q;
      },
    }) as unknown as SupabaseClient;

  it("reads the account's own start", async () => {
    expect(await readFixedTierRisk(client("PRACTICE", { data: { starting_cash: "200" }, error: null }), "u", "paper")).toBe(2);
    expect(await readFixedTierRisk(client("STANDARD", { data: null, error: null }), "u", "paper")).toBe(50);
  });
  it("is null on a percent tier", async () => {
    expect(await readFixedTierRisk(client("INVESTOR_MODE", { data: null, error: null }), "u", "paper")).toBeNull();
  });
  it("never sizes up an account it could not read", async () => {
    const broken = client("PRACTICE", { data: null, error: { message: "down" } });
    expect(await readFixedTierRisk(broken, "u", "paper")).toBe(1);
    expect(await readFixedTierRisk(broken, "u", "paper", 300)).toBe(3);
  });
});
