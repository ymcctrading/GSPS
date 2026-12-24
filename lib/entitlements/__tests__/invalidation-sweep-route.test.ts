import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  monitors: [] as Record<string, unknown>[],
  scanResults: [] as Record<string, unknown>[],
  scanResultReads: 0,
  failPageFrom: null as number | null,
  prices: {} as Record<string, number>,
  batch: vi.fn(),
  single: vi.fn(),
  evaluate: vi.fn(),
}));

/** Answers at most 1,000 rows a request, as the data API does. */
function table(name: string) {
  const filters: ((r: Row) => boolean)[] = [];
  const chain = {
    select: () => chain,
    order: () => chain,
    in(col: string, vals: unknown[]) {
      filters.push((r) => vals.includes(r[col]));
      return chain;
    },
    range(from: number, to: number) {
      if (name === "scan_results") h.scanResultReads += 1;
      if (h.failPageFrom === from) return Promise.resolve({ data: null, error: { message: "timeout" } });
      const rows = (name === "active_monitors" ? h.monitors : h.scanResults).filter((r) => filters.every((f) => f(r)));
      return Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null });
    },
  };
  return chain;
}

vi.mock("@/lib/cron-auth", () => ({ isCronAuthorized: () => true }));
vi.mock("@/lib/market/calendar", () => ({ isTradingDay: () => true }));
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: table }) }));
vi.mock("@/lib/data/feed-mode", () => ({ MARKET_DATA_UNAVAILABLE: "x", syntheticDataRefusal: () => null }));
vi.mock("@/lib/data/provider", () => ({
  getMarketDataProvider: () => ({ fetchLatestPrices: h.batch, fetchLatestPrice: h.single }),
}));
vi.mock("@/lib/entitlements/monitor-store", () => ({ evaluateMonitor: h.evaluate }));

import { GET } from "@/app/api/monitors/invalidation-sweep/route";

const run = async () => {
  const res = await GET(new NextRequest("https://example.com/api/monitors/invalidation-sweep"));
  return { status: res.status, body: await res.json() };
};

function monitor(i: number, over: Row = {}): Row {
  return { id: `m${i}`, profile_id: `p${i}`, symbol: "AAA", state: "WATCH", direction: "bullish", stop_loss: 100, ...over };
}

const retired = () => h.evaluate.mock.calls.map(([, args]) => `${args.profileId}:${args.symbol}`);

beforeEach(() => {
  process.env.CRON_SECRET = "test";
  h.monitors = [];
  h.scanResults = [];
  h.scanResultReads = 0;
  h.failPageFrom = null;
  h.prices = { AAA: 105 };
  h.batch.mockReset().mockImplementation(async (symbols: string[]) => new Map(symbols.filter((s) => s in h.prices).map((s) => [s, h.prices[s]])));
  h.single.mockReset().mockRejectedValue(new Error("no trade"));
  h.evaluate.mockReset().mockResolvedValue({ outcome: "applied", monitorId: "m", transitionId: "t", notify: true });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("/api/monitors/invalidation-sweep", () => {
  it("checks every open monitor, past the 1,000 rows one request answers", async () => {
    h.monitors = Array.from({ length: 2500 }, (_, i) => monitor(i));
    h.monitors[2400] = monitor(2400, { symbol: "BBB" });
    h.prices.BBB = 99;
    const { body } = await run();
    expect(body).toMatchObject({ open: 2500, checked: 2500, broken: 1, invalidated: 1, remaining: 0 });
    expect(retired()).toEqual(["p2400:BBB"]);
    expect(h.batch).toHaveBeenCalledTimes(1);
    expect(h.single).not.toHaveBeenCalled();
  });

  it("reads the monitor's own stop, on its own side, with no scan_results row", async () => {
    h.prices = { LONG: 100, SHORT: 100, HELD: 100.01, HELDS: 99.99 };
    h.monitors = [
      monitor(1, { symbol: "LONG" }),
      monitor(2, { symbol: "SHORT", direction: "bearish" }),
      monitor(3, { symbol: "HELD" }),
      monitor(4, { symbol: "HELDS", direction: "bearish" }),
    ];
    await run();
    expect(retired()).toEqual(["p1:LONG", "p2:SHORT"]);
    expect(h.evaluate.mock.calls[0][1].candidateState).toBe("INVALIDATED");
    expect(h.scanResultReads).toBe(0);
  });

  it("falls back to the newest scan_results stop only for a monitor with no direction of its own", async () => {
    h.prices = { AAA: 95 };
    h.monitors = [monitor(1, { direction: null, stop_loss: null }), monitor(2, { stop_loss: 90 }), monitor(3, { direction: null, stop_loss: null })];
    h.scanResults = [
      { user_id: "p1", symbol: "AAA", direction: "bullish", stop_loss: 96 },
      { user_id: "p1", symbol: "AAA", direction: "bullish", stop_loss: 50 },
      { user_id: "p2", symbol: "AAA", direction: "bullish", stop_loss: 99 },
    ];
    const { body } = await run();
    expect(retired()).toEqual(["p1:AAA"]);
    expect(body).toMatchObject({ open: 3, checked: 2 });
  });

  it("retires at most 200 a run, Execute first, and reports the rest", async () => {
    h.prices.AAA = 90;
    h.monitors = Array.from({ length: 250 }, (_, i) => monitor(i, { state: i >= 240 ? "EXECUTE" : "WATCH" }));
    const { body } = await run();
    expect(body).toMatchObject({ broken: 250, invalidated: 200, remaining: 50 });
    expect(retired().slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `p${240 + i}:AAA`));
  });

  it("reads one at a time only the symbols a good batch left out", async () => {
    h.monitors = [monitor(1), monitor(2, { symbol: "MISS" })];
    h.single.mockResolvedValue(80);
    await run();
    expect(h.single.mock.calls.map((c) => c[0])).toEqual(["MISS"]);
    expect(retired()).toEqual(["p2:MISS"]);
  });

  it("retires nothing, and sends no burst of single reads, when the batch read fails", async () => {
    h.monitors = [monitor(1)];
    h.batch.mockRejectedValue(new Error("429"));
    const { body } = await run();
    expect(body).toMatchObject({ checked: 0, invalidated: 0 });
    expect(h.single).not.toHaveBeenCalled();
  });

  it("answers 503 and retires nothing when a page of monitors can't be read", async () => {
    h.monitors = Array.from({ length: 1500 }, (_, i) => monitor(i, { stop_loss: 200 }));
    h.failPageFrom = 1000;
    expect((await run()).status).toBe(503);
    expect(h.evaluate).not.toHaveBeenCalled();
  });
});
