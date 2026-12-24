import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  notify: vi.fn(),
  /** Overrides what the re-read before a retirement finds, by monitor id. */
  reread: {} as Record<string, Record<string, unknown> | null>,
  orders: [] as string[],
}));

/** Answers at most 1,000 rows a request, as the data API does. */
function table(name: string) {
  const filters: ((r: Row) => boolean)[] = [];
  const chain = {
    select: () => chain,
    order: (col: string) => {
      h.orders.push(`${name}:${col}`);
      return chain;
    },
    eq: (_col: string, id: string) => ({
      maybeSingle: async () => ({ data: id in h.reread ? h.reread[id] : (h.monitors.find((m) => m.id === id) ?? null), error: null }),
    }),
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
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: table }) }));
vi.mock("@/lib/data/feed-mode", () => ({ MARKET_DATA_UNAVAILABLE: "x", syntheticDataRefusal: () => null }));
vi.mock("@/lib/data/provider", () => ({
  getMarketDataProvider: () => ({ fetchLatestPrices: h.batch, fetchLatestPrice: h.single }),
}));
vi.mock("@/lib/entitlements/monitor-store", () => ({ evaluateMonitor: h.evaluate }));

vi.mock("@/lib/entitlements/delivery", () => ({ getEnabledChannels: async () => ["push"] }));
vi.mock("@/lib/entitlements/scan-fanout", () => ({ notifyBrokenSetup: h.notify }));

import { GET } from "@/app/api/monitors/invalidation-sweep/route";

const run = async () => {
  const res = await GET(new NextRequest("https://example.com/api/monitors/invalidation-sweep"));
  return { status: res.status, body: await res.json() };
};

function monitor(i: number, over: Row = {}): Row {
  return { id: `m${i}`, profile_id: `p${i}`, symbol: "AAA", state: "WATCH", direction: "bullish", stop_loss: 100, last_evaluated_at: "2026-12-01T15:00:00+00:00", ...over };
}

const retired = () => h.evaluate.mock.calls.map(([, args]) => `${args.profileId}:${args.symbol}`);

/** Tuesday 11:42 AM in New York. */
const NOW = new Date("2026-12-22T16:42:00Z");

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.reread = {};
  h.orders = [];
  h.notify.mockReset().mockResolvedValue(1);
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
    expect(h.orders).toContain("active_monitors:id");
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

  it("tells the member when a scan read the setup in the last three days, and retires an older one quietly", async () => {
    h.prices.AAA = 90;
    h.monitors = [monitor(1, { last_evaluated_at: "2026-12-21T20:30:00+00:00" }), monitor(2), monitor(3, { last_evaluated_at: null })];
    const { body } = await run();
    expect(body).toMatchObject({ invalidated: 3, notified: 1 });
    expect(h.notify.mock.calls.map(([, args]) => args)).toEqual([{ profileId: "p1", transitionId: "t", symbol: "AAA", channels: ["push"] }]);
  });

  it("sends nothing when the evaluation reports no transition to tell", async () => {
    h.prices.AAA = 90;
    h.monitors = [monitor(1, { last_evaluated_at: "2026-12-22T15:00:00+00:00" })];
    h.evaluate.mockResolvedValue({ outcome: "applied", monitorId: "m", transitionId: null, notify: false });
    await run();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("leaves a monitor a scan has re-priced since the list was read", async () => {
    h.prices.AAA = 90;
    h.monitors = [monitor(1), monitor(2), monitor(3), monitor(4)];
    h.reread = {
      m1: monitor(1, { stop_loss: 80 }),
      m2: monitor(2, { last_evaluated_at: "2026-12-22T16:41:00+00:00" }),
      m3: null,
    };
    const { body } = await run();
    expect(retired()).toEqual(["p4:AAA"]);
    expect(body).toMatchObject({ broken: 4, invalidated: 1, remaining: 0 });
  });

  it.each([
    ["before the open", "2026-12-22T13:12:00Z"],
    ["after the close", "2026-12-22T21:12:00Z"],
    ["after an early close", "2026-12-24T18:12:00Z"],
    ["on a holiday", "2026-12-25T16:42:00Z"],
  ])("does nothing %s", async (_when, at) => {
    vi.setSystemTime(new Date(at));
    h.prices.AAA = 90;
    h.monitors = [monitor(1)];
    expect((await run()).body.skipped).toBeTruthy();
    expect(h.batch).not.toHaveBeenCalled();
    expect(h.evaluate).not.toHaveBeenCalled();
  });

  it("stops retiring at the time limit and leaves the rest", async () => {
    h.prices.AAA = 90;
    h.monitors = [monitor(1), monitor(2), monitor(3)];
    h.evaluate.mockImplementation(async () => {
      vi.setSystemTime(new Date(Date.now() + 20_000));
      return { outcome: "applied", monitorId: "m", transitionId: "t", notify: true };
    });
    expect((await run()).body).toMatchObject({ invalidated: 2, remaining: 1 });
  });

  it("goes on past a failed or skipped retirement, and counts neither", async () => {
    h.prices.AAA = 90;
    h.monitors = [monitor(1), monitor(2), monitor(3)];
    h.evaluate.mockRejectedValueOnce(new Error("db")).mockResolvedValueOnce({ outcome: "skipped", reason: "stale_evaluation" });
    expect((await run()).body).toMatchObject({ broken: 3, invalidated: 1 });
  });

  it("ignores a monitor with no side, and a stop or price that isn't positive", async () => {
    h.prices = { AAA: 90, ZERO: 0 };
    h.monitors = [monitor(1, { direction: "none" }), monitor(2, { direction: "bearish", stop_loss: 0 }), monitor(3, { symbol: "ZERO" })];
    await run();
    expect(h.evaluate).not.toHaveBeenCalled();
  });

  it("prices crypto apart from stocks", async () => {
    h.prices = { AAA: 105, "BTC/USD": 90 };
    h.monitors = [monitor(1), monitor(2, { symbol: "BTC/USD" })];
    await run();
    expect(h.batch.mock.calls).toEqual([[["AAA"], "us_equity"], [["BTC/USD"], "crypto"]]);
    expect(retired()).toEqual(["p2:BTC/USD"]);
  });
});
