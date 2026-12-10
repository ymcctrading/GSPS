import { describe, expect, it } from "vitest";
import { canFillNow, outsideHoursRefusal, regularSessionOpen } from "@/lib/trade/extended-hours";

const at = (iso: string) => new Date(iso);
const regular = at("2026-12-08T16:00:00Z"); // 11:00 AM ET Tuesday
const pre = at("2026-12-08T13:00:00Z"); // 8:00 AM ET
const night = at("2026-12-09T02:00:00Z"); // 9:00 PM ET
const saturday = at("2026-12-12T17:00:00Z");

describe("trading hours: paper keeps live's (owner, 2026-12-10)", () => {
  it("is open for shares only in the regular session; a coin never closes", () => {
    expect(regularSessionOpen("AAPL", regular)).toBe(true);
    for (const t of [pre, night, saturday]) expect(regularSessionOpen("AAPL", t)).toBe(false);
    expect(regularSessionOpen("BTC/USD", saturday)).toBe(true);
    expect(regularSessionOpen("BTCUSD", saturday)).toBe(true);
  });

  it("lets an extended-hours share limit fill in the premarket, but not overnight or on a weekend", () => {
    const o = { symbol: "AAPL", extendedHours: true, limitPrice: 100 };
    expect(canFillNow(o, pre)).toBe(true);
    expect(canFillNow(o, night)).toBe(false);
    expect(canFillNow(o, saturday)).toBe(false);
    expect(canFillNow({ symbol: "AAPL", limitPrice: 100 }, pre)).toBe(false);
  });

  it("refuses a market order and an option while closed, and lets a limit rest", () => {
    expect(outsideHoursRefusal({ symbol: "AAPL" }, "market", night)?.code).toBe("market_closed");
    expect(outsideHoursRefusal({ symbol: "AAPL261218C00200000", assetClass: "option" }, "limit", night)?.code).toBe("market_closed_options");
    expect(outsideHoursRefusal({ symbol: "AAPL", limitPrice: 100 }, "limit", night)).toBeNull();
    expect(outsideHoursRefusal({ symbol: "AAPL" }, "market", regular)).toBeNull();
    expect(outsideHoursRefusal({ symbol: "ETH/USD" }, "market", saturday)).toBeNull();
  });
});
