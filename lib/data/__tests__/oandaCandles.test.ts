import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchForexBars, FOREX_MAJORS } from "@/lib/data/oandaCandles";
import { isForexPair } from "@/lib/instruments/spec";

// Every price here is invented. The candles have the feed's documented shape.
const side = (o: number, h: number, l: number, c: number) => ({ o: String(o), h: String(h), l: String(l), c: String(c) });
function candle(time: string, o: number, h: number, l: number, c: number, complete = true) {
  const s = 0.0001;
  return {
    time: time.replace("Z", ".000000000Z"), complete, volume: 10,
    mid: side(o, h, l, c), bid: side(o - s, h - s, l - s, c - s), ask: side(o + s, h + s, l + s, c + s),
  };
}
const reply = (candles: unknown) => new Response(JSON.stringify({ candles }), { status: 200 });
const NOW = new Date("2026-12-16T15:00:00Z"); // Wednesday, 10 AM ET

let fetched: ReturnType<typeof vi.fn>;
const asked = (call = 0) => new URL(String(fetched.mock.calls[call][0]));

beforeEach(() => {
  fetched = vi.fn();
  vi.stubGlobal("fetch", fetched);
  vi.stubEnv("OANDA_API_KEY", "invented");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Friday 11 Dec to Wednesday 16 Dec 2026; each opens 17:00 ET the evening before.
const week = [
  candle("2026-12-10T22:00:00Z", 1.10, 1.12, 1.09, 1.11),
  candle("2026-12-13T22:00:00Z", 1.11, 1.13, 1.10, 1.12),
  candle("2026-12-14T22:00:00Z", 1.12, 1.15, 1.11, 1.14),
  candle("2026-12-15T22:00:00Z", 1.14, 1.16, 1.13, 1.15, false),
];

describe("currency pair history", () => {
  it("dates a day by its close, and leaves out the day still trading", async () => {
    fetched.mockResolvedValue(reply(week));
    const bars = await fetchForexBars("EUR/USD", "1Day", new Date("2026-12-11T00:00:00Z"), null, NOW);
    expect(bars.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-11", "2026-12-14", "2026-12-15"]);
    expect(bars[2]).toMatchObject({ o: 1.12, h: 1.15, l: 1.11, c: 1.14, v: 10 });
    expect(bars[2].ask.c - bars[2].bid.c).toBeCloseTo(0.0002, 9);
    expect(asked().pathname).toContain("/instruments/EUR_USD/candles");
    expect(Object.fromEntries(asked().searchParams)).toMatchObject({
      price: "MBA", granularity: "D", dailyAlignment: "17", alignmentTimezone: "America/New_York",
    });
  });

  it("reads no day that closed after the end asked for", async () => {
    fetched.mockResolvedValue(reply(week));
    const end = new Date("2026-12-15T21:59:00Z"); // a minute before Tuesday closed
    const bars = await fetchForexBars("EUR/USD", "1Day", new Date("2026-12-11T00:00:00Z"), end, NOW);
    expect(bars.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-11", "2026-12-14"]);
  });

  it("joins a stray weekend candle to Monday, and drops Monday while it trades", async () => {
    const stray = candle("2026-12-11T22:00:00Z", 1.05, 1.06, 1.04, 1.05);
    fetched.mockImplementation(async () => reply([week[0], stray, week[1]]));
    const from = new Date("2026-12-11T00:00:00Z");
    const bars = await fetchForexBars("EUR/USD", "1Day", from, null, NOW);
    expect(bars.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-11", "2026-12-14"]);
    expect(bars[1]).toMatchObject({ o: 1.05, h: 1.13, l: 1.04, c: 1.12, v: 20 });
    const early = await fetchForexBars("EUR/USD", "1Day", from, null, new Date("2026-12-14T15:00:00Z"));
    expect(early.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-11"]);
  });

  it("builds weeks from Monday and months from the first out of the days", async () => {
    fetched.mockImplementation(async () => reply(week));
    const weeks = await fetchForexBars("EUR/USD", "1Week", new Date("2026-12-07T00:00:00Z"), null, NOW);
    expect(weeks.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-07", "2026-12-14"]);
    expect(weeks[1]).toMatchObject({ o: 1.11, h: 1.15, l: 1.10, c: 1.14, v: 20 });
    const months = await fetchForexBars("EUR/USD", "1Month", new Date("2026-12-01T00:00:00Z"), null, NOW);
    expect(months.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-01"]);
    expect(months[0]).toMatchObject({ o: 1.10, h: 1.15, l: 1.09, c: 1.14 });
  });

  it("puts the evening that opens a month in the new month", async () => {
    fetched.mockResolvedValue(reply([candle("2026-11-30T22:00:00Z", 1, 1.1, 0.9, 1)]));
    const months = await fetchForexBars("EUR/USD", "1Month", new Date("2026-11-01T00:00:00Z"), null, NOW);
    expect(months.map((b) => b.t.slice(0, 10))).toEqual(["2026-12-01"]);
  });

  it("keeps the opening time on a short bar and drops the one forming", async () => {
    fetched.mockResolvedValue(reply([
      candle("2026-12-16T14:30:00Z", 1, 1.1, 0.9, 1),
      candle("2026-12-16T14:45:00Z", 1, 1.1, 0.9, 1),
      candle("2026-12-16T15:00:00Z", 1, 1.1, 0.9, 1, false),
    ]));
    const bars = await fetchForexBars("USD/JPY", "15Min", new Date("2026-12-16T14:00:00Z"), null, NOW);
    expect(bars.map((b) => b.t)).toEqual(["2026-12-16T14:30:00.000Z", "2026-12-16T14:45:00.000Z"]);
  });

  it("reads on past a full page without repeating a candle", async () => {
    const start = Date.parse("2026-12-01T00:00:00Z");
    const minute = (i: number) => candle(new Date(start + i * 60_000).toISOString().replace(".000Z", "Z"), 1, 1, 1, 1);
    fetched.mockImplementation(async (url: URL) => {
      const from = (Date.parse(new URL(String(url)).searchParams.get("from")!) - start) / 60_000;
      // Sends the first candle again, whatever was asked, so a repeat would show.
      return reply(Array.from({ length: Math.min(5000, 6000 - from) }, (_, i) => minute(from + i)));
    });
    const bars = await fetchForexBars("EUR/USD", "1Min", new Date(start), null, NOW);
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(bars).toHaveLength(6000);
    expect(new Set(bars.map((b) => b.t)).size).toBe(6000);
    expect(asked(1).searchParams.get("includeFirst")).toBe("false");
  });

  it("stops on a broken candle rather than reading round it", async () => {
    fetched.mockResolvedValue(reply([{ ...week[0], ask: undefined }]));
    await expect(fetchForexBars("EUR/USD", "1Day", new Date("2026-12-01T00:00:00Z"), null, NOW)).rejects.toThrow(/full price/);
  });

  it("asks only for currency pairs", async () => {
    expect(FOREX_MAJORS.every(isForexPair)).toBe(true);
    await expect(fetchForexBars("BTC/USD", "1Day", NOW, null, NOW)).rejects.toThrow(/not a currency pair/);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("keeps the key out of an error", async () => {
    // Invented, and assembled so no literal looks like a token.
    const key = "0123456789abcdef".repeat(2);
    vi.stubEnv("OANDA_API_KEY", key);
    fetched.mockRejectedValue(new Error(`"Bearer ${key}" is an invalid header value`));
    const err = await fetchForexBars("EUR/USD", "1Day", new Date("2026-12-01T00:00:00Z"), null, NOW).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(key);
  });
});
