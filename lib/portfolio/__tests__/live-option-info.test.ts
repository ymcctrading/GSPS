import { describe, expect, it } from "vitest";
import { liveOptionInfo } from "@/lib/portfolio/live-option-info";
import { longDate } from "@/lib/portfolio/long-date";
import { summarizeLiveAccount } from "@/lib/portfolio/live-account";

const NOW = new Date("2026-12-09T15:00:00Z");

describe("liveOptionInfo", () => {
  it("reads the stock, call or put, strike and expiry from the contract code", () => {
    const i = liveOptionInfo("MSTR261218P00035000", undefined, 64.7, 72.6, NOW)!;
    expect(i.underlying).toBe("MSTR");
    expect(i.kind).toBe("put");
    expect(i.strike).toBe(35);
    expect(i.expiration).toBe("2026-12-18");
    expect(i.label).toBe("MSTR $35 Put, expires Dec 18, 2026");
  });

  it("states where the app watches the stock: above for a put, below for a call", () => {
    expect(liveOptionInfo("MSTR261218P00035000", undefined, 64.7, 72.6, NOW)!.watch).toMatchObject({ side: "above", stockStop: 72.6 });
    expect(liveOptionInfo("HUM270115C00470000", undefined, 416, 400, NOW)!.watch).toMatchObject({ side: "below", stockStop: 400 });
    expect(liveOptionInfo("HUM270115C00470000", undefined, 416, null, NOW)!.watch).toBeNull();
  });

  it("uses the feed's Greeks when sent and says so; unknown is null, never 0", () => {
    const snap = {
      latestQuote: { bp: 0.15, ap: 0.19 },
      greeks: { delta: -0.05, gamma: 0.002, theta: -0.01, vega: 0.02 },
      impliedVolatility: 1.2,
    };
    const i = liveOptionInfo("MSTR261218P00035000", snap, 64.7, null, NOW)!;
    expect(i.greeks).toMatchObject({ delta: -0.05, gamma: 0.002, theta: -0.01, vega: 0.02, iv: 1.2, source: "feed" });
    const none = liveOptionInfo("MSTR261218P00035000", undefined, 64.7, null, NOW)!;
    expect(none.greeks).toMatchObject({ delta: null, iv: null, source: "none" });
    expect(liveOptionInfo("MSTR261218P00035000", snap, null, null, NOW)!.greeks.source).toBe("none");
  });

  it("is null for a share symbol", () => {
    expect(liveOptionInfo("LOW", undefined, 12, null, NOW)).toBeNull();
  });

  it("formats a date", () => {
    expect(longDate("2027-01-05")).toBe("Jan 5, 2027");
    expect(longDate("bad")).toBe("bad");
  });
});

describe("summarizeLiveAccount with option info", () => {
  it("attaches the info to the matching position only", () => {
    const info = liveOptionInfo("MSTR261218P00035000", undefined, 64.7, 72.6, NOW)!;
    const snap = summarizeLiveAccount(
      { equity: "50", cash: "40", buying_power: "40", last_equity: "50" } as never,
      [
        { symbol: "MSTR261218P00035000", qty: "1", side: "long", avg_entry_price: "0.25", current_price: "0.17" },
        { symbol: "LOW", qty: "1", side: "long" },
      ] as never,
      [],
      new Map([["MSTR261218P00035000", info]]),
    );
    expect(snap.positions[0].option?.kind).toBe("put");
    expect(snap.positions[1].option).toBeNull();
  });
});
