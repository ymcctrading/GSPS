import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inventedBars } from "@/lib/__tests__/forex-fixtures";
import type { ForexBar } from "@/lib/data/oandaCandles";
import { fxDayOpen, fxTradeDate } from "@/lib/market/fxSession";

// Every price here is invented, served in the feed's documented shape.
vi.mock("@/lib/scoring/active-weights", () => ({ getActiveCriterionWeights: async () => undefined }));
const provider = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/data/provider", async () => {
  const actual = await vi.importActual<typeof import("@/lib/data/provider")>("@/lib/data/provider");
  const refuse = async () => {
    provider.calls++;
    throw new Error("the shared feed was asked for a currency");
  };
  return { ...actual, getMarketDataProvider: () => ({ ...actual.getMarketDataProvider(), fetchBars: refuse, fetchLatestPrice: refuse }) };
});

import { recordScanVerdict } from "@/lib/learning/record";
import { fetchForexTimeframes, scanForexPair } from "@/lib/scan/forexScan";
import { scanTicker } from "@/lib/scanTicker";

const NOW = new Date("2026-07-15T15:07:00Z"); // Wednesday
const MINUTES: Record<string, number> = { M1: 1, M15: 15, H1: 60 };
const all = inventedBars("2024-01-07T22:00:00Z", "2026-07-15T16:00:00Z", { seed: 7, start: 1.1 });

function grouped(granularity: string, scale: number) {
  const size = MINUTES[granularity] * 60_000;
  const keyOf = (b: ForexBar) => (granularity === "D" ? fxDayOpen(fxTradeDate(new Date(b.t))).getTime() : Math.floor(Date.parse(b.t) / size) * size);
  const groups = new Map<number, ForexBar[]>();
  for (const b of all) groups.set(keyOf(b), [...(groups.get(keyOf(b)) ?? []), b]);
  return [...groups].map(([ms, list]) => {
    const side = (pick: (b: ForexBar) => { o: number; h: number; l: number; c: number }) => {
      const s = list.map(pick);
      return { o: String(s[0].o * scale), h: String(Math.max(...s.map((x) => x.h)) * scale), l: String(Math.min(...s.map((x) => x.l)) * scale), c: String(s[s.length - 1].c * scale) };
    };
    return { time: new Date(ms).toISOString(), complete: ms + (size || 86_400_000) <= NOW.getTime(), volume: 100, mid: side((b) => b), bid: side((b) => b.bid), ask: side((b) => b.ask) };
  });
}
const CANDLES = { EUR_USD: {} as Record<string, unknown[]>, USD_JPY: {} as Record<string, unknown[]> };
for (const g of ["D", "H1", "M15", "M1"]) {
  CANDLES.EUR_USD[g] = grouped(g === "M1" ? "M15" : g, 1);
  CANDLES.USD_JPY[g] = grouped(g === "M1" ? "M15" : g, 100);
}

beforeEach(() => {
  provider.calls = 0;
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubEnv("OANDA_API_KEY", "invented");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      const pair = /instruments\/(\w+)\/candles/.exec(url.pathname)![1] as keyof typeof CANDLES;
      const from = Date.parse(url.searchParams.get("from")!);
      const candles = (CANDLES[pair][url.searchParams.get("granularity")!] as { time: string }[]).filter((c) => Date.parse(c.time) >= from);
      return new Response(JSON.stringify({ candles }), { status: 200 });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the owner's currency scan", () => {
  it("reads closed bars only, today's day left out", async () => {
    const { bars, quote } = await fetchForexTimeframes("EUR/USD", NOW);
    expect(bars.daily[bars.daily.length - 1].t.slice(0, 10)).toBe("2026-07-14");
    expect(bars.execution[bars.execution.length - 1].t).toBe("2026-07-15T14:45:00.000Z");
    expect(bars.monthly.length).toBeGreaterThan(24);
    expect(quote!.spread).toBeCloseTo(0.0002, 6);
  });

  it("gives the same reading for the same moves at any price, in the pair's own prices", async () => {
    const euro = await scanForexPair("EUR/USD", NOW);
    const yen = await scanForexPair("USD/JPY", NOW);
    expect(euro.error).toBeUndefined();
    expect(euro.side).not.toBeNull();
    // 1.1 and 110 are both 11,000 pips, so the two must read alike.
    expect([yen.side, yen.tier, yen.score]).toEqual([euro.side, euro.tier, euro.score]);
    expect(euro.plan).not.toBeNull();
    const { entry, stop, tp1, mtp } = euro.plan!;
    const dir = euro.side === "buy" ? 1 : -1;
    expect(Math.abs(entry / euro.quote!.price - 1)).toBeLessThan(0.15);
    expect(dir * (entry - stop)).toBeGreaterThan(0);
    expect(dir * (tp1 - entry)).toBeGreaterThan(0);
    expect(dir * (mtp - tp1)).toBeGreaterThan(0);
    expect(yen.plan!.entry).toBeCloseTo(entry * 100, 2);
    // One method allowance and a third at this price is about 1.3%, not the 16% a 1.10 price would give.
    expect(Math.abs(entry - stop) / entry).toBeLessThan(0.02);
    expect(provider.calls).toBe(0);
  });

  it("says a pair can't be read without repeating the feed's words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Bearer secret-words", { status: 401 })));
    const setup = await scanForexPair("EUR/USD", NOW);
    expect(setup.error).toBe("The currency feed did not answer.");
    expect(JSON.stringify(setup)).not.toContain("secret-words");
  });

  it("the members' scan refuses a pair and asks no feed for it", async () => {
    const result = await scanTicker("EUR/USD");
    expect(result.error).toBeTruthy();
    expect(result.assetClass).toBe("forex");
    expect(result.levels).toBeNull();
    expect(provider.calls).toBe(0);
  });

  it("a currency scan is never stored", async () => {
    const result = { ...(await scanTicker("EUR/USD")), error: undefined };
    expect(await recordScanVerdict("user", result, {} as Parameters<typeof recordScanVerdict>[2])).toBeNull();
  });
});
