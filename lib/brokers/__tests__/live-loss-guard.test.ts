import { describe, expect, it } from "vitest";
import { lossCapTrigger } from "@/lib/brokers/live-loss-guard";

describe("lossCapTrigger (the $9 cap on a $0.25 contract, one lot)", () => {
  const base = { avgEntry: 0.25, qty: 1, capDollars: 9 };

  it("puts the cap price at $0.16", () => {
    expect(lossCapTrigger({ ...base, bid: 0.2, last: 0.2 })?.capPrice).toBe(0.16);
  });

  it("holds while the bid is more than a cent above the cap price, sells at or within a cent of it", () => {
    expect(lossCapTrigger({ ...base, bid: 0.18, last: 0.18 })?.sell).toBe(false);
    expect(lossCapTrigger({ ...base, bid: 0.17, last: 0.2 })?.sell).toBe(true);
    expect(lossCapTrigger({ ...base, bid: 0.16, last: 0.2 })?.sell).toBe(true);
    expect(lossCapTrigger({ ...base, bid: 0.1, last: 0.2 })?.sell).toBe(true);
  });

  it("reads the last price when there is no bid, and refuses when nothing is readable", () => {
    expect(lossCapTrigger({ ...base, bid: null, last: 0.15 })?.sell).toBe(true);
    expect(lossCapTrigger({ ...base, bid: 0, last: 0.3 })?.sell).toBe(false);
    expect(lossCapTrigger({ ...base, bid: null, last: null })).toBeNull();
    expect(lossCapTrigger({ ...base, avgEntry: NaN, bid: 0.1, last: 0.1 })).toBeNull();
    expect(lossCapTrigger({ ...base, capDollars: 0, bid: 0.1, last: 0.1 })).toBeNull();
  });

  it("the lower of the feed's bid and the broker's price decides (a delayed bid can't hold a contract past its cap)", () => {
    expect(lossCapTrigger({ ...base, bid: 0.2, last: 0.15 })?.sell).toBe(true);
    expect(lossCapTrigger({ ...base, bid: 0.15, last: 0.2 })?.sell).toBe(true);
    expect(lossCapTrigger({ ...base, bid: 0.2, last: 0.19 })?.sell).toBe(false);
  });

  it("scales the cap price with the number of contracts", () => {
    expect(lossCapTrigger({ avgEntry: 0.5, qty: 2, capDollars: 20, bid: 0.45, last: 0.45 })?.capPrice).toBe(0.4);
  });
});
