import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dailyLossHold } from "@/lib/risk/dailyLossLimit";

type Log = { profit_loss_dollars: number; exit_timestamp: string };

function client(opts: { profile?: { is_demo: boolean; tier: string } | null; profileError?: boolean; logs?: Log[]; logsError?: boolean; startingCash?: number | string }): SupabaseClient {
  return {
    from(table: string) {
      const result =
        table === "profiles"
          ? { data: opts.profile ?? null, error: opts.profileError ? { message: "down" } : null }
          : table === "trade_logs"
            ? { data: opts.logs ?? [], error: opts.logsError ? { message: "down" } : null }
            : table === "paper_accounts"
              ? { data: { cash: 100_000, starting_cash: opts.startingCash ?? 100_000 }, error: null }
              : { data: [], error: null };
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gte", "in", "order", "limit", "not"]) q[m] = () => q;
      q.maybeSingle = () => Promise.resolve(result);
      q.then = (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok);
      return q;
    },
  } as unknown as SupabaseClient;
}

// 3:00 PM ET, Dec 28.
const NOW = new Date("2026-12-28T20:00:00Z");
const at = (iso: string, profit_loss_dollars: number): Log => ({ exit_timestamp: iso, profit_loss_dollars });

describe("the daily loss limit", () => {
  it.each([
    ["PRACTICE", 50],
    ["STANDARD", 100],
    ["INVESTOR_MODE", 500],
    ["SYSTEM_MASTERY", 2_000],
  ])("holds %s at exactly $%i lost, and not a cent before", async (tier, limit) => {
    const profile = { is_demo: true, tier };
    expect(await dailyLossHold(client({ profile, logs: [at("2026-12-28T15:00:00Z", -limit + 0.01)] }), "u", NOW)).toBeNull();
    expect((await dailyLossHold(client({ profile, logs: [at("2026-12-28T15:00:00Z", -limit)] }), "u", NOW))?.code).toBe("limit");
  });

  it("adds the day's losses and nets its wins", async () => {
    const profile = { is_demo: true, tier: "PRACTICE" };
    const losses = [at("2026-12-28T15:00:00Z", -30.1), at("2026-12-28T16:00:00Z", -19.9)];
    expect(await dailyLossHold(client({ profile, logs: losses }), "u", NOW)).not.toBeNull();
    expect(await dailyLossHold(client({ profile, logs: [...losses, at("2026-12-28T17:00:00Z", 5)] }), "u", NOW)).toBeNull();
  });

  it("starts afresh at New York midnight, not UTC midnight", async () => {
    const profile = { is_demo: true, tier: "PRACTICE" };
    // 11:59 PM ET the day before is already Dec 28 in UTC.
    expect(await dailyLossHold(client({ profile, logs: [at("2026-12-28T04:59:00Z", -500)] }), "u", NOW)).toBeNull();
    expect(await dailyLossHold(client({ profile, logs: [at("2026-12-28T05:00:00Z", -500)] }), "u", NOW)).not.toBeNull();
  });

  it("holds any other account at 2% of what it started with, whatever its tier", async () => {
    const profile = { is_demo: false, tier: "PRACTICE" };
    const lost = (usd: number) => client({ profile, startingCash: 40_000, logs: [at("2026-12-28T15:00:00Z", -usd)] });
    expect(await dailyLossHold(lost(799.99), "u", NOW)).toBeNull();
    expect((await dailyLossHold(lost(800), "u", NOW))?.reason).toContain("$800.00 lost today against a limit of $800.00");
  });

  it("fails closed when it can't read", async () => {
    expect((await dailyLossHold(client({ profileError: true }), "u", NOW))?.code).toBe("unreadable");
    expect((await dailyLossHold(client({ profile: { is_demo: false, tier: "STANDARD" }, startingCash: "bad" }), "u", NOW))?.code).toBe("unreadable");
    expect((await dailyLossHold(client({ profile: { is_demo: true, tier: "PRACTICE" }, logsError: true }), "u", NOW))?.code).toBe("unreadable");
  });
});
