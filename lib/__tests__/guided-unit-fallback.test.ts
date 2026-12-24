import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const winningRun = vi.hoisted(() => ({ value: null as null | { consecutiveWins: number; streakProfitUsd: number; paperStartingCapital: number } }));
vi.mock("@/lib/brokers/simulator", async () => {
  const actual = await vi.importActual<typeof import("@/lib/brokers/simulator")>("@/lib/brokers/simulator");
  return {
    ...actual,
    getOrCreateAccount: async () => ({ cash: 250_000 }),
    listOpenPositions: async () => [],
    quotePrice: async () => null,
  };
});
vi.mock("@/lib/risk/dynamic-risk", async () => {
  const actual = await vi.importActual<typeof import("@/lib/risk/dynamic-risk")>("@/lib/risk/dynamic-risk");
  return { ...actual, readWinningRun: async () => winningRun.value };
});

import { readGuidedAccount } from "@/lib/guided/service";
import { STARTING_CASH } from "@/lib/brokers/simulator";

const client = (tier: string, start = 100_000) =>
  ({
    from: (table: string) => {
      const data = table === "profiles" ? { tier } : { starting_cash: start };
      const q = { select: () => q, eq: () => q, single: async () => ({ data, error: null }), maybeSingle: async () => ({ data, error: null }) };
      return q;
    },
  }) as unknown as SupabaseClient;

describe("Guided Mode and the tier accounts' trader read the tier's risk (lib/risk/tierRisk.ts)", () => {
  it("fixes Novice and Pro in dollars and leaves the others on a percent", async () => {
    winningRun.value = null;
    const read = async (tier: string, start?: number) => (await readGuidedAccount(client(tier, start), "u1")).fixedRiskUsd;
    expect(await read("PRACTICE")).toBe(25);
    expect(await read("PRACTICE", 200)).toBe(2);
    expect(await read("STANDARD", 5_000)).toBe(50);
    expect(await read("INVESTOR_MODE", 25_000)).toBeNull();
    expect(await read("SYSTEM_MASTERY")).toBeNull();
  });
});

describe("Guided sizing capital when the run of wins can't be read", () => {
  it("takes no step-up: sizes off the starting capital, not the grown equity", async () => {
    winningRun.value = null;
    const a = await readGuidedAccount(client("SYSTEM_MASTERY"), "u1");
    expect(a.equity).toBe(250_000);
    expect(a.riskCapital).toBe(STARTING_CASH);
  });
  it("with the run readable, doubles the unit once profits equal the starting capital", async () => {
    winningRun.value = { consecutiveWins: 0, streakProfitUsd: 0, paperStartingCapital: 100_000 };
    const a = await readGuidedAccount(client("SYSTEM_MASTERY"), "u1");
    expect(a.riskCapital).toBe(2 * STARTING_CASH);
  });
});
