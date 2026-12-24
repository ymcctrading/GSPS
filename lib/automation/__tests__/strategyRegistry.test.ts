/** The strategy registry (lib/automation/strategyRegistry.ts): its rows are true, and only the structural plan passes, on paper. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STRATEGY_REGISTRY, autoTradeRefusal, planStrategy, registeredStrategy, type RegisteredStrategy } from "@/lib/automation/strategyRegistry";
import { STRATEGY_VERSION } from "@/lib/backtest/strategyVersion";
import { NON_GANN_STRATEGY_EVALUATORS } from "@/lib/strategies/registry";
import { getLesson, schoolProgram } from "@/lib/school/curriculum";
import { TIER_ORDER, tierRank } from "@/lib/tiers";

const rows = Object.entries(STRATEGY_REGISTRY) as [string, RegisteredStrategy][];

describe("the registry's rows", () => {
  it.each(rows.filter(([, r]) => r.code))("%s: the pinned hash is its file's", (_id, row) => {
    const { file, sha } = row.code!;
    expect(existsSync(file), file).toBe(true);
    const now = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
    // A mismatch means the strategy's code changed. Read its row again (lesson,
    // test record, status), then update the hash.
    expect(sha, `${file} changed: re-read its registry row`).toBe(now);
  });

  it.each(rows)("%s: its lessons exist, and their program sets the tier it is taught from", (_id, row) => {
    for (const id of row.lessons) expect(getLesson(id), id).toBeTruthy();
    // Taught from the lowest tier whose program counts one of its lessons.
    const tiers = row.lessons.flatMap((id) => getLesson(id)!.academy.programIds.map((p) => tierRank(schoolProgram(p).tier)));
    expect(row.taughtFrom).toBe(tiers.length > 0 ? TIER_ORDER[Math.min(...tiers)] : null);
  });

  it("offers nothing that is untaught or has no code", () => {
    for (const [id, row] of rows) {
      expect(row.status === "paper_only", id).toBe(row.lowestAutoTier != null);
      if (row.status === "paper_only") {
        expect(row.lessons.length, id).toBeGreaterThan(0);
        expect(row.code, id).not.toBeNull();
      }
    }
  });

  it("carries the live rules version on the structural plan", () => {
    expect(registeredStrategy("structuralPlan")?.version).toBe(STRATEGY_VERSION);
  });

  it("lists every technique a member can view, so a new one can't arrive unlisted", () => {
    const files = new Set(rows.map(([, r]) => r.code?.file));
    for (const mode of Object.keys(NON_GANN_STRATEGY_EVALUATORS)) expect(files.has(`lib/strategies/${mode}.ts`), mode).toBe(true);
  });
});

describe("autoTradeRefusal", () => {
  it("allows the structural plan on paper at every tier, and never live", () => {
    for (const tier of TIER_ORDER) {
      expect(autoTradeRefusal({ strategy: "structuralPlan", tier, mode: "paper" })).toBeNull();
      expect(autoTradeRefusal({ strategy: "structuralPlan", tier, mode: "live" })).toMatch(/paper only/);
    }
  });

  it("refuses everything else at every tier, paper included", () => {
    for (const [strategy] of rows.filter(([id]) => id !== "structuralPlan")) {
      for (const tier of TIER_ORDER) expect(autoTradeRefusal({ strategy, tier, mode: "paper" }), strategy).toMatch(/not available/);
    }
  });

  it("refuses a strategy that isn't on the list", () => {
    for (const strategy of ["", "somethingNew", "toString", "__proto__"]) {
      expect(autoTradeRefusal({ strategy, tier: "SYSTEM_MASTERY", mode: "paper" })).toMatch(/not on the approved list/);
    }
  });

  it("reads a buy as the structural plan and a sell as a short sale", () => {
    expect(planStrategy("bullish")).toBe("structuralPlan");
    expect(planStrategy("bearish")).toBe("shortSale");
  });
});
