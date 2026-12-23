/**
 * The scan's execution bars arrive closed and end at the newest closed bar
 * (owner, 2026-12-23: lift the 16-minute hold everywhere): the bar still
 * forming is dropped once, in the fetch, and `scanTicker` then reads the newest
 * one instead of dropping a second.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bar } from "@/lib/types";

const spies = vi.hoisted(() => ({ rank: vi.fn() }));
vi.mock("@/lib/scan/entrySelection", async () => {
  const actual = await vi.importActual<typeof import("@/lib/scan/entrySelection")>("@/lib/scan/entrySelection");
  spies.rank.mockImplementation(actual.rankArmedPatterns);
  return { ...actual, rankArmedPatterns: spies.rank };
});

import { syntheticProvider } from "@/lib/data/synthetic";
import { fetchAllTimeframes, fetchAllTimeframesBatch } from "@/lib/data/provider";
import { scanTicker } from "@/lib/scanTicker";

const NOW = new Date("2026-12-23T17:24:58Z"); // 12:24:58 PM ET
const LAST_CLOSED = "2026-12-23T17:00:00.000Z";
const FORMING = "2026-12-23T17:15:00.000Z";
const original = process.env.MARKET_DATA_PROVIDER;
const realFetch = syntheticProvider.fetchBars.bind(syntheticProvider);

function quarterBars(): Bar[] {
  const end = Date.parse(FORMING);
  return Array.from({ length: 60 }, (_, i) => {
    const c = 100 + (i % 7) * 0.3;
    return { t: new Date(end - (59 - i) * 15 * 60_000).toISOString(), o: c, h: c + 0.4, l: c - 0.4, c, v: 1000 };
  });
}

beforeEach(() => {
  process.env.MARKET_DATA_PROVIDER = "synthetic";
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  spies.rank.mockClear();
  vi.spyOn(syntheticProvider, "fetchBars").mockImplementation(async (...args) =>
    args[1] === "15Min" ? quarterBars() : realFetch(...args),
  );
});
afterEach(() => {
  process.env.MARKET_DATA_PROVIDER = original;
  delete (syntheticProvider as { fetchBarsBatch?: unknown }).fetchBarsBatch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("execution bars end at the newest closed bar", () => {
  it("one symbol", async () => {
    const { execution } = await fetchAllTimeframes("AAPL", "us_equity", "15Min");
    expect(execution.at(-1)?.t).toBe(LAST_CLOSED);
  });

  it("the batch", async () => {
    (syntheticProvider as { fetchBarsBatch?: unknown }).fetchBarsBatch = async (symbols: string[], timeframe: string) =>
      new Map(symbols.map((s) => [s, timeframe === "15Min" ? quarterBars() : []]));
    const out = await fetchAllTimeframesBatch(["AAPL"], "15Min");
    expect(out.get("AAPL")?.execution.at(-1)?.t).toBe(LAST_CLOSED);
  });

  it("the scan's entry read includes that bar", async () => {
    await scanTicker("AAPL");
    const read = spies.rank.mock.calls[0][0] as { closedExecutionBars: Bar[] };
    expect(read.closedExecutionBars.at(-1)?.t).toBe(LAST_CLOSED);
  });

  it("crypto, not filtered in the fetch, still leaves its final bar out in the scan", async () => {
    const { execution } = await fetchAllTimeframes("BTC/USD", "crypto", "15Min");
    expect(execution.at(-1)?.t).toBe(FORMING);
    await scanTicker("BTC/USD");
    const read = spies.rank.mock.calls[0][0] as { closedExecutionBars: Bar[] };
    expect(read.closedExecutionBars.at(-1)?.t).toBe(LAST_CLOSED);
  });
});
