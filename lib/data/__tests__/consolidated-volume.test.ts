import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bar } from "@/lib/types";
import { CONSOLIDATED_DELAY_MS, consolidatedEnd, packSeries, WholeSeriesCache, withConsolidatedVolume as convert } from "@/lib/data/consolidatedVolume";
import { __resetWholeSeriesCache, alpacaProvider, fetchBars } from "@/lib/data/alpaca";
import { __resetMarketDataCache } from "@/lib/data/http";
import { meetsLiquidityFloor, readLiquidity } from "@/lib/scan/liquidity";
import { relativeVolume } from "@/lib/signals/indicators";

// The rate limiter measures real time, which these tests move about.
vi.mock("@/lib/data/http", async (original) => {
  const http = await original<typeof import("@/lib/data/http")>();
  return {
    ...http,
    fetchWithRetry: async (url: URL) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    },
  };
});

const bar = (day: string, v: number, c = 200): Bar => ({ t: `${day}T05:00:00Z`, o: c, h: c + 1, l: c - 1, c, v });
/** 25 sessions' worth of December and November dates, oldest first, ending 2026-12-22. */
const DAYS = Array.from({ length: 25 }, (_, i) => new Date(Date.UTC(2026, 10, 28 + i)).toISOString().slice(0, 10));
const withConsolidatedVolume = (bars: Bar[], whole: Bar[] | undefined, now: number) => convert(bars, whole && packSeries(whole, now));
const TODAY = "2026-12-23";
const NOON = Date.parse("2026-12-23T17:00:00Z");

describe("withConsolidatedVolume", () => {
  it("takes the consolidated volume and leaves every price alone", () => {
    const one = DAYS.map((d) => bar(d, 100_000));
    const all = DAYS.map((d) => bar(d, 2_000_000, 999));
    const out = withConsolidatedVolume(one, all, NOON);
    expect(out.map((b) => b.v)).toEqual(DAYS.map(() => 2_000_000));
    expect(out.map((b) => ({ ...b, v: 0 }))).toEqual(one.map((b) => ({ ...b, v: 0 })));
    expect(one[0].v).toBe(100_000);
  });

  it("lets a stock the one-exchange figure held back clear the liquidity floor", () => {
    const one = DAYS.map((d) => bar(d, 100_000));
    expect(meetsLiquidityFloor(readLiquidity(one), "us_equity").ok).toBe(false);
    const out = withConsolidatedVolume(one, DAYS.map((d) => bar(d, 2_000_000)), NOON);
    expect(meetsLiquidityFloor(readLiquidity(out), "us_equity").ok).toBe(true);
  });

  it("scales today's bar by the stock's own share while the session runs, never using today's partial read", () => {
    const one = [...DAYS.map((d) => bar(d, 100_000)), bar(TODAY, 50_000)];
    const all = [...DAYS.map((d) => bar(d, 2_000_000)), bar(TODAY, 3)];
    const out = withConsolidatedVolume(one, all, NOON);
    expect(out.at(-1)!.v).toBe(1_000_000);
    expect(relativeVolume(out)).toBeCloseTo(relativeVolume(one)!, 9);
  });

  it("measures the share over the last 20 sessions only", () => {
    const one = [...DAYS.map((d) => bar(d, 100_000)), bar(TODAY, 50_000)];
    const all = DAYS.map((d, i) => bar(d, i < 5 ? 90_000_000 : 2_000_000));
    expect(withConsolidatedVolume(one, all, NOON).at(-1)!.v).toBe(1_000_000);
  });

  it("uses today's own consolidated figure from 16 minutes after the close, early closes included", () => {
    const one = [...DAYS.map((d) => bar(d, 100_000)), bar(TODAY, 50_000)];
    const all = [...DAYS.map((d) => bar(d, 2_000_000)), bar(TODAY, 1_234_567)];
    const close = Date.parse("2026-12-23T21:00:00Z");
    expect(withConsolidatedVolume(one, all, close + CONSOLIDATED_DELAY_MS - 1).at(-1)!.v).toBe(1_000_000);
    expect(withConsolidatedVolume(one, all, close + CONSOLIDATED_DELAY_MS).at(-1)!.v).toBe(1_234_567);
    // Christmas Eve closes at 1:00 PM ET.
    const eve = "2026-12-24";
    const eveClose = Date.parse("2026-12-24T18:00:00Z");
    const out = withConsolidatedVolume([...one, bar(eve, 50_000)], [...all, bar(eve, 777_000)], eveClose + CONSOLIDATED_DELAY_MS);
    expect(out.at(-1)!.v).toBe(777_000);
  });

  it("scales a session the consolidated read lacks, so one series never mixes feeds", () => {
    const one = DAYS.map((d) => bar(d, 100_000));
    const all = DAYS.map((d) => bar(d, 2_000_000)).filter((_, i) => i !== 10);
    expect(withConsolidatedVolume(one, all, NOON).map((b) => b.v)).toEqual(DAYS.map(() => 2_000_000));
  });

  it("returns the series unchanged when there is nothing to convert it with", () => {
    const one = DAYS.map((d) => bar(d, 100_000));
    expect(withConsolidatedVolume(one, undefined, NOON)).toBe(one);
    expect(withConsolidatedVolume(one, [], NOON)).toBe(one);
    expect(withConsolidatedVolume([bar(TODAY, 5)], [bar(TODAY, 100)], NOON)).toEqual([bar(TODAY, 5)]);
    expect(withConsolidatedVolume(DAYS.map((d) => bar(d, 0)), DAYS.map((d) => bar(d, 9)), NOON)[0].v).toBe(0);
  });
});

describe("consolidatedEnd", () => {
  const start = new Date(NOON - 86_400_000);
  it("never asks for the last 16 minutes", () => {
    expect(consolidatedEnd(start, null, NOON)!.getTime()).toBe(NOON - CONSOLIDATED_DELAY_MS);
    expect(consolidatedEnd(start, new Date(NOON), NOON)!.getTime()).toBe(NOON - CONSOLIDATED_DELAY_MS);
  });
  it("keeps an older end, so a replay reads nothing past its window", () => {
    const end = new Date(NOON - 3_600_000);
    expect(consolidatedEnd(start, end, NOON)).toEqual(end);
  });
  it("is null for a window that opens inside the delay", () => {
    expect(consolidatedEnd(new Date(NOON - 60_000), null, NOON)).toBeNull();
  });
});

describe("the provider's daily bars", () => {
  const calls: URL[] = [];
  let sipStatus = 200;
  let split = 1;
  let refuse = "";
  let sipHangs = false;
  let partDay = false;
  beforeEach(() => {
    __resetMarketDataCache();
    __resetWholeSeriesCache();
    split = 1;
    refuse = "";
    sipHangs = false;
    partDay = false;
    process.env.ALPACA_API_KEY = "k";
    process.env.ALPACA_API_SECRET = "s";
    calls.length = 0;
    sipStatus = 200;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", (input: URL | string) => {
      const url = new URL(String(input));
      calls.push(url);
      const sip = url.searchParams.get("feed") === "sip";
      if (sip && sipHangs) return new Promise<Response>(() => {});
      if (sip && refuse && url.searchParams.get("symbols")!.split(",").includes(refuse)) return Promise.resolve(new Response("{}", { status: 429 }));
      if (sip && sipStatus !== 200) return Promise.resolve(new Response("{}", { status: sipStatus }));
      const bars = Object.fromEntries(
        url.searchParams.get("symbols")!.split(",").map((s) => [s, DAYS.map((d) => bar(d, (sip ? 2_000_000 : 100_000) * split, 200 / split)).concat(partDay ? [bar(TODAY, sip ? 40_000 : 50_000)] : []).reverse()]),
      );
      return Promise.resolve(new Response(JSON.stringify({ bars }), { status: 200 }));
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const start = new Date("2026-11-01T00:00:00Z");
  const end = new Date("2026-12-22T23:00:00Z");

  it("carry the consolidated volume, singly and in a batch", async () => {
    const one = await alpacaProvider.fetchBars("NTAP", "1Day", start, end, "us_equity", 5000, false, "2026-12-01");
    expect(one.every((b) => b.v === 2_000_000)).toBe(true);
    const sip = calls.find((u) => u.searchParams.get("feed") === "sip")!;
    expect(sip.searchParams.get("adjustment")).toBe("split");
    expect(sip.searchParams.get("asof")).toBe("2026-12-01");
    expect(sip.searchParams.get("end")).toBe(end.toISOString());
    const many = await alpacaProvider.fetchBarsBatch!(["NTAP", "TEM"], "1Day", start, end, "us_equity");
    expect([...many.values()].every((bars) => bars.length === DAYS.length && bars.every((b) => b.v === 2_000_000))).toBe(true);
  });

  it("keep the one-exchange volume when the consolidated read is refused", async () => {
    sipStatus = 403;
    const one = await alpacaProvider.fetchBars("NTAP", "1Day", start, end, "us_equity");
    expect(one.every((b) => b.v === 100_000)).toBe(true);
    const many = await alpacaProvider.fetchBarsBatch!(["NTAP"], "1Day", start, end, "us_equity");
    expect(many.get("NTAP")!.every((b) => b.v === 100_000)).toBe(true);
    expect(console.warn).toHaveBeenCalled();
  });

  it("lose only a failed request's own symbols, not the whole universe's", async () => {
    const universe = Array.from({ length: 150 }, (_, i) => `S${i}`);
    const year = new Date("2025-12-22T00:00:00Z");
    refuse = "S0";
    const out = await alpacaProvider.fetchBarsBatch!(universe, "1Day", year, end, "us_equity");
    const whole = universe.filter((s) => out.get(s)![0].v === 2_000_000);
    expect(out.get("S0")![0].v).toBe(100_000);
    expect(whole.length).toBeGreaterThan(100);
    expect(whole).toContain("S149");
  });

  it("on the server, wait only so long for a slow volume read; a script waits for it", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    sipHangs = true;
    const got = alpacaProvider.fetchBars("NTAP", "1Day", start, end, "us_equity");
    await vi.advanceTimersByTimeAsync(6_000);
    expect((await got)[0].v).toBe(100_000);
    vi.stubEnv("NEXT_RUNTIME", "");
    let settled = false;
    void alpacaProvider.fetchBars("TEM", "1Day", start, end, "us_equity").then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    vi.unstubAllEnvs();
  });

  it("are the only read changed: intraday bars, crypto and direct fetchBars stay on one feed", async () => {
    await alpacaProvider.fetchBars("NTAP", "15Min", start, end, "us_equity");
    await alpacaProvider.fetchBars("BTC/USD", "1Day", start, end, "crypto");
    await fetchBars("NTAP", "1Day", start, end, "us_equity");
    expect(calls.map((u) => u.searchParams.get("feed"))).toEqual(["iex", null, "iex"]);
  });

  describe("read the second feed sparingly", () => {
    const sipCalls = () => calls.filter((u) => u.searchParams.get("feed") === "sip").length;
    const live = () => alpacaProvider.fetchBars("NTAP", "1Day", start, null, "us_equity");
    const at = (iso: string) => {
      vi.setSystemTime(new Date(iso));
      __resetMarketDataCache();
    };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      at("2026-12-23T17:00:00Z");
    });

    it("once while the session runs, again once today's volume is final, and again the next day", async () => {
      await live();
      at("2026-12-23T18:00:00Z");
      expect((await live())[0].v).toBe(2_000_000);
      await alpacaProvider.fetchBarsBatch!(["NTAP"], "1Day", start, null, "us_equity");
      expect(sipCalls()).toBe(1);
      at("2026-12-23T21:16:00Z");
      await live();
      expect(sipCalls()).toBe(2);
      at("2026-12-24T15:00:00Z");
      await live();
      expect(sipCalls()).toBe(3);
    });

    it("again for a longer window, and for a window that ends in the past", async () => {
      await live();
      await alpacaProvider.fetchBars("NTAP", "1Day", new Date("2026-09-01T00:00:00Z"), null, "us_equity");
      expect(sipCalls()).toBe(2);
      await alpacaProvider.fetchBars("NTAP", "1Day", start, new Date("2026-12-10T00:00:00Z"), "us_equity");
      await alpacaProvider.fetchBars("NTAP", "1Day", start, new Date("2026-12-10T00:00:00Z"), "us_equity", undefined, false, "2026-12-01");
      expect(sipCalls()).toBe(4);
    });

    it("again when the stock has split since, so volume is never in the old units", async () => {
      await live();
      split = 4;
      at("2026-12-23T18:00:00Z");
      expect((await live()).every((b) => b.v === 8_000_000)).toBe(true);
      expect(sipCalls()).toBe(2);
    });

    it("once for windows a few hours apart, as the scan's two passes ask", async () => {
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
      await alpacaProvider.fetchBars("NTAP", "1Day", ago(365), null, "us_equity");
      await alpacaProvider.fetchBars("NTAP", "1Day", ago(365.25), null, "us_equity");
      expect(sipCalls()).toBe(1);
    });

    it("never reuses a part-day volume as a finished one after the close or the next day", async () => {
      partDay = true;
      await live();
      sipStatus = 429;
      for (const later of ["2026-12-23T21:20:00Z", "2026-12-24T15:00:00Z"]) {
        at(later);
        expect((await live()).at(-1)).toMatchObject({ t: "2026-12-23T05:00:00Z", v: 1_000_000 });
      }
    });

    it("falls back to the last series kept when a later read fails, unless the stock has split", async () => {
      await live();
      sipStatus = 429;
      at("2026-12-24T15:00:00Z");
      expect((await live())[0].v).toBe(2_000_000);
      split = 4;
      at("2026-12-24T15:05:00Z");
      expect((await live())[0].v).toBe(400_000);
    });

    it("again after a failed read, which is never kept", async () => {
      sipStatus = 403;
      expect((await live())[0].v).toBe(100_000);
      sipStatus = 200;
      at("2026-12-23T17:01:00Z");
      expect((await live())[0].v).toBe(2_000_000);
    });
  });
});

describe("WholeSeriesCache", () => {
  const from = new Date(NOON - 40 * 86_400_000);
  it("never keeps an empty answer", () => {
    const cache = new WholeSeriesCache();
    cache.set("NTAP", from, NOON, packSeries([], NOON));
    expect(cache.get("NTAP", from, NOON)).toBeUndefined();
  });
  it("starts again rather than growing past its size", () => {
    const cache = new WholeSeriesCache(10);
    const two = packSeries([bar("2026-12-21", 1), bar("2026-12-22", 1)], NOON);
    cache.set("A", from, NOON, two);
    cache.set("A", from, NOON, two);
    expect(cache.get("A", from, NOON)).toBe(two);
    cache.set("B", from, NOON, two);
    expect(cache.get("A", from, NOON)).toBeUndefined();
    expect(cache.get("B", from, NOON)).toBe(two);
  });
});
