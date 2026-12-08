import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/scanner/dailyPlans", () => ({
  loadDailyPlans: async (_s: unknown, symbols: string[]) =>
    new Map(
      symbols
        .filter((s) => s === "AAA" || s === "ZZZ")
        .map((s) => [s, { direction: "up", entry: 100, stop: 95, tp1: 110, mtp: null, verdict: "Execute" }]),
    ),
}));
vi.mock("@/lib/scan/universeSweep", () => ({ chooseSweepBasis: async () => null }));
vi.mock("@/lib/entitlements/policy", () => ({
  getUserEntitlementPolicy: async (_s: unknown, id: string) => ({ intradayScansEnabled: id !== "novice", proIntradayModuleEnabled: false }),
}));
vi.mock("@/lib/entitlements/delivery", () => ({ inQuietHours: async () => false }));
vi.mock("@/lib/notifications/web-push", () => ({ vapidConfig: () => null, sendPushToProfile: async () => ({ success: true }) }));

import { readAllRows, runPremarketGapCheck } from "@/lib/notifications/premarketGapRun";
import type { MarketDataProvider } from "@/lib/data/provider";
import type { Bar } from "@/lib/types";

const AT_806 = new Date("2026-12-08T13:06:00Z"); // 8:06 AM ET

/** A chainable stand-in for the Supabase client: every query resolves to the table's rows. */
function fakeService(tables: Record<string, unknown[]>, inserts: { table: string; rows: unknown[] }[]) {
  const query = (table: string) => {
    const result = { data: tables[table] ?? [], error: null };
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "in", "eq", "gte", "order", "limit"]) chain[m] = () => chain;
    chain.range = (from: number, to: number) => {
      const rows = (tables[table] ?? []).slice(from, to + 1);
      return Promise.resolve({ data: rows, error: null });
    };
    chain.maybeSingle = async () => ({ data: (tables[table] ?? [])[0] ?? null, error: null });
    chain.insert = async (rows: unknown[]) => {
      inserts.push({ table, rows });
      return { error: null };
    };
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
    return chain;
  };
  return { from: query } as never;
}

const bar = (iso: string, c: number): Bar => ({ t: iso, o: c, h: c, l: c, c, v: 100 });

function provider(): MarketDataProvider {
  return {
    name: "alpaca",
    isLive: true,
    fetchBarsBatch: async (symbols: string[], timeframe: string) =>
      new Map(
        symbols.map((s) => [
          s,
          timeframe === "1Day"
            ? [bar("2026-12-07T05:00:00Z", 98)]
            : [bar("2026-12-08T12:40:00Z", s === "AAA" ? 102 : 99)], // 7:40 AM ET
        ]),
      ),
  } as unknown as MarketDataProvider;
}

describe("readAllRows", () => {
  it("reads past the API's 1,000-row page", async () => {
    const rows = Array.from({ length: 2_345 }, (_, i) => ({ id: i }));
    const got = await readAllRows<{ id: number }>(async (f, t) => ({ data: rows.slice(f, t + 1), error: null }));
    expect(got).toHaveLength(2_345);
  });

  it("throws on a failed page rather than returning part of the rows", async () => {
    await expect(readAllRows(async () => ({ data: null, error: { message: "boom" } }))).rejects.toThrow("boom");
  });
});

describe("runPremarketGapCheck", () => {
  // Dispatch reads the wall clock; hold it a second after the run.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(AT_806.getTime() + 1000));
  });
  afterEach(() => vi.useRealTimers());

  it("does nothing outside the window", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const r = await runPremarketGapCheck(fakeService({}, inserts), provider(), new Date("2026-12-08T15:00:00Z"));
    expect(r.skipped).toMatch(/outside/);
    expect(inserts).toEqual([]);
  });

  it("rings the bell once for each watching member with line notices, for the plan gapped through", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const service = fakeService(
      {
        watchlist_items: [
          { symbol: "AAA", watchlists: { user_id: "expert" } },
          { symbol: "AAA", watchlists: { user_id: "novice" } },
        ],
        active_monitors: [{ profile_id: "expert", symbol: "ZZZ" }],
        orders: [],
        daily_scans: [],
        in_app_notifications: [],
      },
      inserts,
    );
    const r = await runPremarketGapCheck(service, provider(), AT_806);
    expect(r).toMatchObject({ symbols: 2, gaps: 1, bell: 1, push: 0 });
    expect(inserts).toHaveLength(1);
    const row = inserts[0].rows[0] as { profile_id: string; title: string; verdict: string };
    expect(row).toMatchObject({ profile_id: "expert", title: "AAA buy: Through the entry before the open", verdict: "Intraday" });
  });

  it("does not ring again when today's bell already holds the notice", async () => {
    const inserts: { table: string; rows: unknown[] }[] = [];
    const service = fakeService(
      {
        watchlist_items: [{ symbol: "AAA", watchlists: { user_id: "expert" } }],
        active_monitors: [],
        orders: [],
        daily_scans: [],
        in_app_notifications: [{ title: "AAA buy: Through the entry before the open", created_at: "2026-12-08T12:35:00Z" }],
      },
      inserts,
    );
    const r = await runPremarketGapCheck(service, provider(), AT_806);
    expect(r).toMatchObject({ gaps: 1, bell: 0 });
    expect(inserts).toEqual([]);
  });
});
