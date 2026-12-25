import { describe, expect, it } from "vitest";
import { sizeForex, type ForexSizingInputs } from "@/lib/instruments/forexSizing";

const base: ForexSizingInputs = {
  symbol: "EUR/USD", side: "buy", equity: 100_000, marginAvailable: 100_000, marginRate: 0.02,
  riskPct: 1, entry: 1.1, stop: 1.095, spread: 0,
};

describe("forex sizing", () => {
  it("sizes a dollar-quoted pair from the stop: $1,000 over 50 pips is 200,000 units", () => {
    const s = sizeForex(base)!;
    expect(s.units).toBe(200_000);
    expect(s.stopPips).toBeCloseTo(50, 6);
    expect(s.pipValueUsd).toBeCloseTo(20, 6);
    expect(s.riskUsd).toBeCloseTo(1000, 6);
    expect(s.marginUsd).toBeCloseTo(4400, 6);
    expect(s.limitedBy).toBe("risk");
  });

  it("turns a yen loss into dollars at the stop, where it is taken", () => {
    const s = sizeForex({ ...base, symbol: "USD_JPY", entry: 150, stop: 149 })!;
    // One dollar loses 1 yen, worth 1/149 of a dollar at the stop.
    expect(s.units).toBe(149_000);
    expect(s.stopPips).toBeCloseTo(100, 6);
    expect(s.riskUsd).toBeCloseTo(1000, 6);
    expect(s.marginUsd).toBeCloseTo(2980, 6);
  });

  it("counts the spread in the loss", () => {
    const s = sizeForex({ ...base, spread: 0.0005 })!;
    expect(s.units).toBe(181_818);
    expect(s.riskUsd).toBeLessThanOrEqual(1000);
  });

  it("stops at the margin the account can post", () => {
    const s = sizeForex({ ...base, marginAvailable: 1100 })!;
    expect(s.units).toBe(50_000);
    expect(s.limitedBy).toBe("margin");
    expect(sizeForex({ ...base, marginAvailable: -5 })!.units).toBe(0);
  });

  it("never risks more than a tenth of the capital", () => {
    expect(sizeForex({ ...base, riskPct: 50, marginAvailable: 1e9 })!.riskUsd).toBeCloseTo(10_000, 2);
  });

  it("sizes a sell as the mirror of a buy", () => {
    expect(sizeForex({ ...base, side: "sell", stop: 1.105 })!.units).toBe(200_000);
  });

  it("refuses what it can't price", () => {
    expect(sizeForex({ ...base, stop: 1.1 })).toBeNull();
    expect(sizeForex({ ...base, side: "sell" })).toBeNull();
    expect(sizeForex({ ...base, symbol: "BTC/USD" })).toBeNull();
    expect(sizeForex({ ...base, entry: Number.NaN })).toBeNull();
    expect(sizeForex({ ...base, spread: -0.0001 })).toBeNull();
    // A pair without the dollar needs its conversion passed in.
    expect(sizeForex({ ...base, symbol: "EUR/GBP", entry: 0.86, stop: 0.85 })).toBeNull();
    expect(sizeForex({ ...base, symbol: "EUR/GBP", entry: 0.86, stop: 0.85, usdPerQuote: 1.25 })!.units).toBe(80_000);
  });
});
