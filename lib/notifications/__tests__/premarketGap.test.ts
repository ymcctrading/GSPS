import { describe, expect, it } from "vitest";
import { checkNotificationFreshness } from "@/lib/notifications/freshness";
import {
  inPremarketGapWindow,
  premarketGapBellRow,
  premarketGapEvidence,
  premarketGapHash,
  premarketGapPushMessage,
  premarketPrice,
  premarketStart,
  readPremarketGap,
  readPremarketGaps,
} from "@/lib/notifications/premarketGap";
import { availableBars } from "@/lib/data/timeliness";
import { isNoticeTitle } from "@/lib/notifications/intradayBell";
import type { DailyPlanLevels } from "@/lib/scanner/intraday";
import type { Bar } from "@/lib/types";

// Tuesday 2026-12-08, New York standard time (UTC-5).
const AT_806 = new Date("2026-12-08T13:06:00Z"); // 8:06 AM ET
const long: DailyPlanLevels = { direction: "up", entry: 100, stop: 95, tp1: 110, mtp: null, verdict: "Execute" };
const short: DailyPlanLevels = { direction: "down", entry: 50, stop: 53, tp1: 45, mtp: null, verdict: "Watch" };

const bar = (iso: string, c: number): Bar => ({ t: iso, o: c, h: c, l: c, c, v: 100 });

describe("the premarket gap window", () => {
  it("runs from 7:30 to the 9:30 open on a trading day, either season", () => {
    expect(inPremarketGapWindow(new Date("2026-12-08T12:29:00Z"))).toBe(false); // 7:29 EST
    expect(inPremarketGapWindow(new Date("2026-12-08T12:30:00Z"))).toBe(true); // 7:30 EST
    expect(inPremarketGapWindow(AT_806)).toBe(true);
    expect(inPremarketGapWindow(new Date("2026-12-08T13:50:00Z"))).toBe(true); // 8:50 EST
    expect(inPremarketGapWindow(new Date("2026-12-08T14:30:00Z"))).toBe(false); // 9:30 EST, the open
    expect(inPremarketGapWindow(new Date("2026-07-14T12:50:00Z"))).toBe(true); // 8:50 EDT
    expect(inPremarketGapWindow(new Date("2026-07-14T13:50:00Z"))).toBe(false); // 9:50 EDT
  });

  it("is closed on a weekend and a market holiday", () => {
    expect(inPremarketGapWindow(new Date("2026-12-12T13:06:00Z"))).toBe(false); // Saturday
    expect(inPremarketGapWindow(new Date("2026-12-25T13:06:00Z"))).toBe(false); // Christmas
  });

  it("starts the premarket at 4:00 AM New York time", () => {
    expect(premarketStart(AT_806).toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(premarketStart(new Date("2026-07-14T12:50:00Z")).toISOString()).toBe("2026-07-14T08:00:00.000Z");
  });
});

describe("premarketPrice", () => {
  it("reads the newest premarket bar's close, dated at the bar's close", () => {
    const read = premarketPrice([bar("2026-12-08T12:00:00Z", 101), bar("2026-12-08T12:40:00Z", 102)], AT_806);
    expect(read).toEqual({ price: 102, at: "2026-12-08T12:45:00.000Z" });
  });

  it("never reads the prior day's after-hours print as this morning's price", () => {
    expect(premarketPrice([bar("2026-12-07T23:55:00Z", 104)], AT_806)).toBeNull(); // 6:55 PM Dec 7
    expect(premarketPrice([bar("2026-12-08T08:55:00Z", 104)], AT_806)).toBeNull(); // 3:55 AM, before premarket
  });

  it("reads only bars the feed's 15-minute delay has released at the run's clock", () => {
    const bars = [bar("2026-12-08T12:40:00Z", 101), bar("2026-12-08T12:55:00Z", 109)];
    const usable = availableBars(bars, { timeframe: "5Min", assetClass: "us_equity", delayMs: 15 * 60_000, evaluatedAt: AT_806 });
    // 12:55 bar closes 13:00, usable at 13:15: not yet at 13:06.
    expect(premarketPrice(usable, AT_806)).toEqual({ price: 101, at: "2026-12-08T12:45:00.000Z" });
  });

  it("skips a bad close", () => {
    expect(premarketPrice([bar("2026-12-08T12:00:00Z", 101), bar("2026-12-08T12:40:00Z", Number.NaN)], AT_806)?.price).toBe(101);
  });
});

describe("readPremarketGap", () => {
  const at = "2026-12-08T12:45:00.000Z";

  it("reads a long whose premarket price stands at or above the entry", () => {
    const g = readPremarketGap("AAA", long, { price: 102, at }, 98);
    expect(g).toMatchObject({ kind: "entry", direction: "up", price: 102, past: 2, prevClose: 98 });
    expect(g?.points).toBeGreaterThan(0);
    expect(readPremarketGap("AAA", long, { price: 100, at }, 98)?.kind).toBe("entry");
    expect(readPremarketGap("AAA", long, { price: 99.99, at }, 98)).toBeNull();
  });

  it("mirrors it for a short", () => {
    expect(readPremarketGap("BBB", short, { price: 49, at }, 51)).toMatchObject({ kind: "entry", direction: "down", past: 1 });
    expect(readPremarketGap("BBB", short, { price: 50.5, at }, 51)).toBeNull();
  });

  it("reads a stop gapped through as protective, before the entry", () => {
    expect(readPremarketGap("AAA", long, { price: 94, at }, 97)).toMatchObject({ kind: "stop", past: 1 });
    expect(readPremarketGap("BBB", short, { price: 54, at }, 52)).toMatchObject({ kind: "stop", past: 1 });
  });

  it("says nothing when the prior close had already crossed the level", () => {
    expect(readPremarketGap("AAA", long, { price: 103, at }, 101)).toBeNull();
    expect(readPremarketGap("AAA", long, { price: 94, at }, 94.5)).toBeNull();
  });

  it("says nothing without a price, for crypto, or for a malformed plan", () => {
    expect(readPremarketGap("AAA", long, null, 98)).toBeNull();
    expect(readPremarketGap("BTC/USD", long, { price: 102, at }, 98)).toBeNull();
    expect(readPremarketGap("AAA", { ...long, stop: 101 }, { price: 102, at }, 98)).toBeNull();
    expect(readPremarketGap("AAA", long, { price: 0, at }, 98)).toBeNull();
  });
});

describe("readPremarketGaps", () => {
  it("puts stops first, then the farthest past, and leaves out skipped plans", () => {
    const at = "2026-12-08T12:45:00.000Z";
    const plans = new Map<string, DailyPlanLevels>([
      ["AAA", long],
      ["CCC", { ...long, entry: 20, stop: 18 }],
      ["BBB", short],
      ["DDD", long],
    ]);
    const prices = new Map([
      ["AAA", { price: 101, at }],
      ["CCC", { price: 25, at }],
      ["BBB", { price: 55, at }],
      ["DDD", { price: 120, at }],
    ]);
    const gaps = readPremarketGaps(plans, prices, new Map(), new Set(["DDD"]));
    expect(gaps.map((g) => `${g.symbol}:${g.kind}`)).toEqual(["BBB:stop", "CCC:entry", "AAA:entry"]);
  });
});

describe("delivery", () => {
  const gap = readPremarketGap("AAA", long, { price: 102, at: "2026-12-08T12:45:00.000Z" }, 98)!;

  it("is never actionable before the open on the delayed feed, and never suppressed while fresh", () => {
    const e = premarketGapEvidence(gap, { evaluatedAt: AT_806, feed: "delayed", delayMs: 15 * 60_000 });
    expect(e.purpose).toBe("observation");
    expect(checkNotificationFreshness(e, AT_806).disposition).toBe("informational");
  });

  it("suppresses a price the delay had not released at the run", () => {
    const early = { ...gap, priceAt: "2026-12-08T13:00:00.000Z" };
    const e = premarketGapEvidence(early, { evaluatedAt: AT_806, feed: "delayed", delayMs: 15 * 60_000 });
    expect(checkNotificationFreshness(e, AT_806).disposition).toBe("suppress");
  });

  it("marks a stop gap protective", () => {
    const stop = readPremarketGap("AAA", long, { price: 94, at: "2026-12-08T12:45:00.000Z" }, 97)!;
    expect(premarketGapEvidence(stop, { evaluatedAt: AT_806, feed: "delayed", delayMs: 15 * 60_000 }).purpose).toBe("protective");
  });

  it("words the bell as of its time, never as a buy or as now", () => {
    const row = premarketGapBellRow(gap);
    expect(row.title).toBe("AAA buy: Through the entry before the open");
    expect(row.body).toContain("As of 7:45 AM ET");
    expect(row.body).toContain("Not a buy yet.");
    expect(row.body).not.toMatch(/\bnow\b/i);
    // A notice, like the pre-open line: it takes none of a Pro member's daily bound.
    expect(isNoticeTitle(row.title)).toBe(true);
    expect(isNoticeTitle(premarketGapBellRow({ ...gap, kind: "stop" }).title)).toBe(true);
  });

  it("names every gap in one push, deduplicated a day per symbol, side and kind", () => {
    const msg = premarketGapPushMessage([gap], "2026-12-08");
    expect(msg.title).toBe("AAA: Through the entry before the open");
    expect(msg.tag).toBe("premarket-gap-2026-12-08");
    expect(msg.body).not.toMatch(/\bnow\b/i);
    expect(premarketGapHash(gap, "2026-12-08")).toBe("AAA-premarket_gap_entry-bullish-2026-12-08");
  });
});
