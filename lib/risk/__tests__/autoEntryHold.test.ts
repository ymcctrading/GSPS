/**
 * The loss lock and the three-loss pause as every auto-trader asks for them,
 * and the warning a person gets instead (owner, 2026-12-23: "Block
 * auto-traders, warn people").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const book = vi.hoisted(() => ({ held: null as { side: "long" | "short"; qty: number } | null }));
vi.mock("@/lib/brokers/simulator", async (orig) => ({
  ...(await orig<typeof import("@/lib/brokers/simulator")>()),
  getOpenPosition: async () => book.held,
  listOpenPositions: async () => (book.held ? [{ symbol: "F", asset_class: "us_equity", avg_entry_price: 10, ...book.held }] : []),
  getOrCreateAccount: async () => ({ cash: 100_000 }),
}));
vi.mock("@/lib/auth/owner-id", () => ({ isOwnerUserId: async () => false }));
vi.mock("@/lib/risk/dynamic-risk", async (orig) => ({ ...(await orig<typeof import("@/lib/risk/dynamic-risk")>()), readWinningRun: async () => null }));
vi.mock("@/lib/risk/profitPeak", () => ({ readProfitCeiling: async () => null }));

import { autoEntryHold, ownEntryDayLossWarning, withDayLossWarning } from "@/lib/risk/autoEntryHold";
import { restingEntryRefusal } from "@/lib/trade/resting-entry-guard";

type Log = { profit_loss_dollars: number; exit_timestamp: string; outcome: "profit" | "loss"; symbol: string };
const log = (iso: string, usd: number): Log => ({ profit_loss_dollars: usd, exit_timestamp: iso, outcome: usd < 0 ? "loss" : "profit", symbol: "F" });

/** `logs` newest first. `seriesDown` fails only the series' own read of the closes. */
function client(o: { logs?: Log[]; demo?: boolean; start?: number; seriesDown?: boolean; profileDown?: boolean }): SupabaseClient {
  return {
    from(table: string) {
      let series = false;
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gte", "gt", "in", "order", "limit"]) q[m] = () => q;
      q.not = () => {
        series = true;
        return q;
      };
      const result = () => {
        if (table === "profiles") return o.profileDown ? { data: null, error: { message: "down" } } : { data: { is_demo: o.demo ?? false, tier: "SYSTEM_MASTERY" }, error: null };
        if (table === "paper_accounts") return { data: { starting_cash: o.start ?? 100_000 }, error: null };
        if (table === "trade_logs") return series && o.seriesDown ? { data: null, error: { message: "down" } } : { data: o.logs ?? [], error: null };
        return { data: null, error: null };
      };
      q.maybeSingle = async () => result();
      q.then = (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok);
      return q;
    },
  } as unknown as SupabaseClient;
}

// Monday Dec 28, 3:00 PM ET.
const NOW = new Date("2026-12-28T20:00:00Z");
const small = [log("2026-12-28T17:00:00Z", -5), log("2026-12-28T16:00:00Z", -5), log("2026-12-28T15:00:00Z", -5)];

beforeEach(() => {
  book.held = null;
});

describe("autoEntryHold", () => {
  it("holds nothing on a quiet day, or after two losses", async () => {
    expect(await autoEntryHold(client({}), "u", NOW)).toBeNull();
    expect(await autoEntryHold(client({ logs: small.slice(1) }), "u", NOW)).toBeNull();
  });

  it("locks at a 2% day and says so", async () => {
    const hold = await autoEntryHold(client({ logs: [log("2026-12-28T17:00:00Z", -2_000)] }), "u", NOW);
    expect(hold).toMatchObject({ code: "limit", reason: expect.stringContaining("Daily loss limit reached: $2,000.00") });
  });

  it("pauses after three straight losses, however small, through the next trading day", async () => {
    expect(await autoEntryHold(client({ logs: small }), "u", NOW)).toEqual({
      code: "series",
      reason: "Paused after 3 losing trades in a row. New entries resume Wed, Dec 30; exits are unaffected.",
    });
    expect((await autoEntryHold(client({ logs: small }), "u", new Date("2026-12-29T20:00:00Z")))?.code).toBe("series");
    expect(await autoEntryHold(client({ logs: small }), "u", new Date("2026-12-30T15:00:00Z"))).toBeNull();
  });

  it("lifts the pause when a win closes", async () => {
    expect(await autoEntryHold(client({ logs: [log("2026-12-28T18:00:00Z", 1), ...small] }), "u", NOW)).toBeNull();
  });

  it("fails closed when the series can't be read", async () => {
    expect((await autoEntryHold(client({ seriesDown: true }), "u", NOW))?.code).toBe("unreadable");
  });
});

describe("a person's own order", () => {
  const today = new Date(Date.now() - 1).toISOString();
  const lost = () => client({ logs: [log(today, -2_500)] });
  const buy = { symbol: "F", side: "buy" as const, qty: 10, mode: "paper" as const };

  it("carries a warning past the day's limit", async () => {
    const note = await ownEntryDayLossWarning(lost(), "u", buy);
    expect(note).toMatch(/^Warning: your paper account has lost \$2,500\.00 today/);
    expect(note).toContain("Your own orders still go through");
  });

  it("has no warning under the limit, on a live order, on a close, or when a figure can't be read", async () => {
    expect(await ownEntryDayLossWarning(client({ logs: [log(today, -10)] }), "u", buy)).toBeNull();
    expect(await ownEntryDayLossWarning(lost(), "u", { ...buy, mode: "live" })).toBeNull();
    book.held = { side: "long", qty: 10 };
    expect(await ownEntryDayLossWarning(lost(), "u", { ...buy, side: "sell" })).toBeNull();
    expect(await ownEntryDayLossWarning(client({ profileDown: true, logs: [log(today, -2_500)] }), "u", buy)).toBeNull();
  });

  it("adds the warning to an accepted order only, after any it already carries", () => {
    expect(withDayLossWarning(200, { warning: "First." }, "Second.")).toEqual({ warning: "First. Second." });
    expect(withDayLossWarning(200, { ok: 1 }, null)).toEqual({ ok: 1 });
    expect(withDayLossWarning(409, { error: "no" }, "Second.")).toEqual({ error: "no" });
  });
});

describe("a resting entry at its fill", () => {
  const t = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const three = [log(t(1), -5), log(t(2), -5), log(t(3), -5)];
  const order = { symbol: "F", side: "buy" as const, qty: 1, stop: 9, price: 10 };

  it("is refused for an automated plan and on a practice account", async () => {
    expect((await restingEntryRefusal(client({ logs: three }), "u", { ...order, automated: true }))?.code).toBe("loss_series_pause");
    expect((await restingEntryRefusal(client({ logs: three, demo: true }), "u", order))?.code).toBe("loss_series_pause");
    expect((await restingEntryRefusal(client({ logs: [log(t(1), -2_000)], demo: true }), "u", order))?.code).toBe("daily_loss_limit");
  });

  it("fills for a person, locked and paused alike", async () => {
    expect(await restingEntryRefusal(client({ logs: [log(t(1), -9_000), ...three] }), "u", order)).toBeNull();
  });

  it("fails closed for an auto-trader when a figure can't be read, and never for a person", async () => {
    expect(await restingEntryRefusal(client({ seriesDown: true }), "u", { ...order, automated: true })).not.toBeNull();
    expect(await restingEntryRefusal(client({ seriesDown: true, profileDown: true }), "u", order)).toBeNull();
  });

  it("always lets an exit through", async () => {
    book.held = { side: "long", qty: 1 };
    const exit = { ...order, side: "sell" as const, automated: true };
    expect(await restingEntryRefusal(client({ logs: [log(t(1), -9_000), ...three] }), "u", exit)).toBeNull();
  });
});
