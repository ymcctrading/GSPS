import { describe, expect, it } from "vitest";
import { barsInPips, formatPairPrice, fromPips, toPips } from "@/lib/instruments/pips";

describe("prices in pips", () => {
  it.each([
    ["EUR/USD", 1.08345, 10834.5, "1.08345"],
    ["USD/JPY", 154.327, 15432.7, "154.327"],
  ])("%s goes to pips and back unchanged", (symbol, price, pips, text) => {
    expect(toPips(symbol, price)).toBe(pips);
    expect(fromPips(symbol, pips)).toBe(price);
    expect(formatPairPrice(symbol, price)).toBe(text);
  });

  it("lands a level on a tenth of a pip", () => {
    expect(fromPips("EUR/USD", 10834.56)).toBe(1.08346);
  });

  it("leaves a bar's time and volume alone", () => {
    expect(barsInPips("EUR/USD", [{ t: "x", o: 1.1, h: 1.2, l: 1, c: 1.15, v: 7 }])).toEqual([{ t: "x", o: 11000, h: 12000, l: 10000, c: 11500, v: 7 }]);
  });
});
