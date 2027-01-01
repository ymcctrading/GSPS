import { beforeEach, describe, expect, it, vi } from "vitest";
import { heldWords, readHeldOption, trendsSince, type HeldOption, type HoldDeps } from "@/lib/options/optionHold";
import { mainTrendOn } from "@/lib/options/optionEntry";
import type { Bar } from "@/lib/types";

const NOW = Date.parse("2027-01-12T16:00:00Z");
const CALL = "AAA270205C00105000";
const PUT = "AAA270205P00095000";
const day = (t: string, l: number, h = l + 3): Bar => ({ t: `${t}T05:00:00Z`, o: l + 1, h, l, c: l + 2, v: 1 });
const h = (o: Partial<HeldOption> = {}): HeldOption => ({
  symbol: CALL, entryPremium: 1, boughtAt: "2027-01-05T16:00:00Z", stockEntry: 100, entryStop: 95, movedStop: null, stockProtectedAt: null, optionProtectedAt: null, ...o,
});
/** Monthly bars that rise for two years, then (when `turn`) fall hard from November 2026. */
const months = (turn: boolean): Bar[] =>
  Array.from({ length: 24 }, (_, i) => {
    const base = turn && i > 21 ? 150 - (i - 21) * 40 : 100 + i * 3;
    return { t: new Date(Date.UTC(2025, i, 1, 5)).toISOString(), o: base, h: base + 4, l: base - 2, c: base + 1, v: 1 };
  });

let bars: Bar[];
let monthly: Bar[];
let stop: number | null;
const deps = {
  bars: vi.fn(async () => ({ bars, monthly })),
  best: vi.fn(async (): Promise<number | null> => 101),
  stockExit: vi.fn(async (): Promise<unknown> => (stop === null ? null : { stop })),
};
type Q = Parameters<typeof readHeldOption>[1];
const go = (o: Partial<HeldOption> = {}, q: Partial<Q> = {}) =>
  readHeldOption(h(o), { policy: "standard", now: NOW, quote: { bid: 1, ask: 1.05 }, stockPrice: 101, ...q }, deps as unknown as HoldDeps);

beforeEach(() => {
  vi.clearAllMocks();
  bars = [];
  monthly = months(false);
  stop = 95;
});

describe("readHeldOption", () => {
  it("holds with no rule met, and says so", async () => {
    const r = await go();
    expect(r).toEqual({ reason: null, currentStop: 95, raisedStop: null, stockProtectedAt: null, optionProtectedAt: null, unread: [] });
    expect(heldWords(r)).toMatch(/no sell rule has been met/);
  });

  it("the premium is the whole risk: only the live account sells at the stop or at half the cost", async () => {
    for (const q of [{ stockPrice: 94 }, { quote: { bid: 0.5, ask: 0.55 } }]) expect((await go({}, q)).reason).toBeNull();
    expect((await go({}, { policy: "owner_live", stockPrice: 94 })).reason).toBe("stock_stop");
    expect((await go({}, { policy: "owner_live", quote: { bid: 0.5, ask: 0.55 } })).reason).toBe("half_cost");
    expect((await go({}, { policy: "owner_live", quote: { bid: 0.51, ask: 0.55 } })).reason).toBeNull();
  });

  it("a large gain sells nothing by itself; it starts the protection", async () => {
    const r = await go({}, { quote: { bid: 3, ask: 3.1 } });
    expect(r).toMatchObject({ reason: null, optionProtectedAt: "2027-01-12T16:00:00.000Z" });
    expect(heldWords(r)).toMatch(/protected/);
    expect((await go({}, { quote: { bid: 1.49, ask: 1.5 } })).optionProtectedAt).toBeNull();
  });

  it("raises the stop under each higher bottom since the protection began, and sells under it", async () => {
    bars = [day("2027-01-06", 120), day("2027-01-08", 98), day("2027-01-11", 101)];
    const since = { optionProtectedAt: "2027-01-08T16:00:00Z" };
    const q = { quote: { bid: 1.6, ask: 1.65 } };
    // January 6 is before the protection, so its bottom is never the stop.
    expect(await go(since, { ...q, stockPrice: 101 })).toMatchObject({ raisedStop: 101, reason: null });
    expect((await go(since, { ...q, stockPrice: 100.9 })).reason).toBe("protected_stop");
    // The mirror for a put: lowered over each lower top.
    bars = [day("2027-01-08", 97, 102), day("2027-01-11", 94, 99)];
    const put = { ...since, symbol: PUT, entryStop: 105 };
    stop = 105;
    expect(await go(put, { ...q, stockPrice: 99 })).toMatchObject({ raisedStop: 99, reason: null });
    expect((await go(put, { ...q, stockPrice: 99.1 })).reason).toBe("protected_stop");
  });

  it("once protected, sells before the option falls back to its cost", async () => {
    const since = { optionProtectedAt: "2027-01-12T15:00:00Z" };
    expect((await go(since, { quote: { bid: 1.05, ask: 1.1 } })).reason).toBe("profit_fading");
    expect((await go(since, { quote: { bid: 1.1, ask: 1.15 } })).reason).toBeNull();
    expect((await go({}, { quote: { bid: 1.05, ask: 1.1 } })).reason).toBeNull();
  });

  it("well past the strike, follows the stock with its stop as moved", async () => {
    const r = await go({}, { stockPrice: 125 });
    expect(r).toMatchObject({ reason: null, stockProtectedAt: "2027-01-12T16:00:00.000Z" });
    stop = 118;
    expect((await go({ stockProtectedAt: "2027-01-11T16:00:00Z" }, { stockPrice: 118 })).reason).toBe("protected_stop");
  });

  it("the stop never loosens, whatever today's reading says", async () => {
    stop = 92;
    expect((await go({ movedStop: 99 })).currentStop).toBe(99);
    stop = 100;
    expect((await go({ movedStop: 99 })).currentStop).toBe(100);
    stop = 108;
    expect((await go({ symbol: PUT, entryStop: 105, movedStop: 103 })).currentStop).toBe(103);
  });

  it("sells when the main trend turns against it, and not when it was against it from the start", async () => {
    monthly = months(true);
    const boughtUp = { boughtAt: "2026-10-20T16:00:00Z" };
    expect(mainTrendOn(monthly, "2026-10-01")).toBe("bullish");
    expect(mainTrendOn(monthly, "2027-01-01")).toBe("bearish");
    expect((await go(boughtUp)).reason).toBe("trend_turned");
    expect((await go({ boughtAt: "2027-01-05T16:00:00Z" })).reason).toBeNull();
  });

  it("sells on the last trading day before expiry, whatever else is read", async () => {
    const thu = Date.parse("2027-02-04T15:00:00Z");
    expect((await go({}, { now: thu - 86_400_000 })).reason).toBeNull();
    expect((await go({}, { now: thu, quote: null, stockPrice: null })).reason).toBe("last_day");
  });

  it("sells on the owner's Friday switch only when nothing else did", async () => {
    expect((await go({}, { fridayCloseOut: true })).reason).toBe("friday_switch");
    expect((await go({}, { fridayCloseOut: true, policy: "owner_live", stockPrice: 94 })).reason).toBe("stock_stop");
  });

  it("names what it couldn't read, sells nothing on it, and keeps the stop it had", async () => {
    deps.bars.mockRejectedValueOnce(new Error("down"));
    deps.stockExit.mockRejectedValueOnce(new Error("down"));
    const r = await go({ movedStop: 97 }, { policy: "owner_live", quote: null, stockPrice: null });
    expect(r).toMatchObject({ reason: null, currentStop: 97 });
    expect(r.unread).toEqual(["option quote", "stock price", "stock stop", "daily bars"]);
    expect(heldWords(r)).toMatch(/Not read this time: option quote/);
  });
});

describe("trendsSince", () => {
  it("reads one trend a month from the buy's month, over a year end", () => {
    expect(trendsSince(months(false), "2026-11-20", "2027-01-12")).toHaveLength(3);
    expect(trendsSince(months(false), "2027-01-12", "2027-01-12")).toHaveLength(1);
  });
});
