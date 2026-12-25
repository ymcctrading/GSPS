import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { lastTradingDayBefore } from "@/lib/market/calendar";
import { runWeekendCryptoScan } from "@/lib/scan/weekendCrypto";
import type { DailyScanRow } from "@/lib/scan/publish";
import type { scanEveryChart } from "@/lib/marketScan";
import type { ScanResult } from "@/lib/types";
import type { UniverseThresholds } from "@/lib/universe/eligibility";

const FRIDAY = "2026-12-18";
const SATURDAY = "2026-12-19";
const NOW = new Date("2026-12-19T17:05:00Z");

function row(symbol: string, direction: "bullish" | "bearish", rank: number, state: string, resting = false) {
  return {
    id: `id-${symbol}`,
    created_at: "2026-12-18T14:00:00Z",
    updated_at: "2026-12-19T00:00:40Z",
    scan_date: FRIDAY,
    direction,
    rank,
    symbol,
    score: 7,
    output_state: state,
    strategy_version: "v",
    model_version: null,
    session: "closed",
    timeframe: "15Min",
    data_freshness_status: "realtime",
    pivot_plan: null,
    record_schema_version: 1,
    entry: 101,
    stop_loss: 95,
    take_profit_1: 110,
    master_profit: 120,
    detail: { scannedAt: "2026-12-19T00:00:30Z", resting },
  } as DailyScanRow & { id: string; created_at: string };
}

function pair(symbol: string, state: string, direction = "bullish"): ScanResult {
  return {
    symbol,
    direction,
    currentPrice: 100,
    scannedAt: NOW.toISOString(),
    trends: [],
    decision: { outputState: state, score: 7, breakdown: [], summary: { pillars: [] } },
    levels: { entry: 101, stopLoss: 95, takeProfit1: 110, masterProfit: 120 },
  } as unknown as ScanResult;
}

/** The two reads the scan makes: the newest date, then that date's rows. */
function db(rows: DailyScanRow[], fail?: string): SupabaseClient {
  const dates = rows.map((r) => r.scan_date).sort();
  let upTo = "9999";
  const q: Record<string, unknown> = {};
  Object.assign(q, {
    select: () => q,
    lte: (_c: string, v: string) => ((upTo = v), q),
    order: () => q,
    limit: () => q,
    maybeSingle: async () => {
      const d = dates.filter((x) => x <= upTo).at(-1);
      return fail ? { data: null, error: { message: fail } } : { data: d ? { scan_date: d } : null, error: null };
    },
    eq: async (_c: string, v: string) => ({ data: rows.filter((r) => r.scan_date === v), error: null }),
  });
  return { from: () => q } as unknown as SupabaseClient;
}

const run = (rows: DailyScanRow[], scans: ScanResult[], fail?: string) =>
  runWeekendCryptoScan(db(rows, fail), {} as UniverseThresholds, null, NOW, (async () => scans) as unknown as typeof scanEveryChart);

describe("weekend crypto scan", () => {
  it("finds the last trading day over a weekend and a holiday", () => {
    expect(lastTradingDayBefore("2026-12-20")).toBe("2026-12-18");
    expect(lastTradingDayBefore("2026-12-21")).toBe("2026-12-18");
    expect(lastTradingDayBefore("2026-12-22")).toBe("2026-12-21");
    // Christmas 2026 is a Friday, so that weekend looks back to Thursday.
    expect(lastTradingDayBefore("2026-12-27")).toBe("2026-12-24");
    // Across the autumn clock change.
    expect(lastTradingDayBefore("2026-11-02")).toBe("2026-10-30");
  });

  it("carries the stock plans untouched, replaces the old pairs and ranks Execute first", async () => {
    const { rows, refusal } = await run(
      [row("AAPL", "bullish", 1, "Execute"), row("ETH/USD", "bullish", 2, "Execute"), row("KO", "bullish", 3, "Watch", true), row("MSFT", "bullish", 4, "Watch"), row("T", "bearish", 1, "Watch")],
      [pair("BTC/USD", "Execute"), pair("SOL/USD", "Watch"), pair("LTC/USD", "Execute", "bearish")],
    );
    expect(refusal).toBeNull();
    expect(rows.map((r) => [r.direction, r.rank, r.symbol])).toEqual([
      ["bullish", 1, "AAPL"],
      ["bullish", 2, "BTC/USD"],
      ["bullish", 3, "KO"],
      ["bullish", 4, "MSFT"],
      ["bullish", 5, "SOL/USD"],
      ["bearish", 1, "T"],
    ]);
    expect(rows.every((r) => r.scan_date === SATURDAY && !("id" in r) && !("created_at" in r))).toBe(true);
    // A carried plan keeps the time it was really read; a pair carries its own.
    expect(rows[0].updated_at).toBe("2026-12-19T00:00:40Z");
    expect(rows[0].detail.scannedAt).toBe("2026-12-19T00:00:30Z");
    expect(rows[1].detail.scannedAt).toBe(NOW.toISOString());
  });

  it("gives every row of the upsert the same columns", async () => {
    // PostgREST writes null into a column only some rows of a batch carry.
    const { rows } = await run([row("AAPL", "bullish", 1, "Execute")], [pair("BTC/USD", "Execute")]);
    expect(Object.keys(rows[1]).sort()).toEqual(Object.keys(rows[0]).sort());
  });

  it("drops the old pairs when the pairs were read and none has a setup", async () => {
    const { rows, refusal } = await run([row("AAPL", "bullish", 1, "Execute"), row("ETH/USD", "bullish", 2, "Watch")], [pair("BTC/USD", "Reject", "none")]);
    expect(refusal).toBeNull();
    expect(rows.map((r) => r.symbol)).toEqual(["AAPL"]);
  });

  it("keeps an unread pair's earlier plan, with the time it was really read", async () => {
    const { rows } = await run(
      [row("ETH/USD", "bullish", 1, "Execute"), row("SOL/USD", "bullish", 2, "Watch"), row("AAPL", "bullish", 3, "Watch")],
      [{ symbol: "ETH/USD", error: "feed" } as ScanResult, pair("BTC/USD", "Execute"), pair("SOL/USD", "Reject", "none")],
    );
    expect(rows.map((r) => r.symbol)).toEqual(["ETH/USD", "BTC/USD", "AAPL"]);
    expect(rows[0].detail.scannedAt).toBe("2026-12-19T00:00:30Z");
  });

  it("refuses when no pair was read, when the lists predate the last session, and when they can't be read", async () => {
    const dead = [{ symbol: "BTC/USD", error: "feed" } as ScanResult];
    expect((await run([row("AAPL", "bullish", 1, "Execute")], dead)).refusal).toContain("no crypto pair");
    const old = { ...row("AAPL", "bullish", 1, "Execute"), scan_date: "2026-12-17" };
    expect((await run([old], [pair("BTC/USD", "Execute")])).refusal).toContain("older than the last session");
    expect((await run([], [pair("BTC/USD", "Execute")])).refusal).toContain("none");
    expect((await run([row("AAPL", "bullish", 1, "Execute")], [pair("BTC/USD", "Execute")], "down")).refusal).toContain("down");
  });
});
