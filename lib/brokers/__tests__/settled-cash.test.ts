import { describe, expect, it } from "vitest";
import type { AlpacaOrder } from "@/lib/brokers/alpaca";
import { isBankOnlyHoliday, isSettlementDay, settledCash, settlementDate, unsettledSaleProceeds } from "@/lib/brokers/settled-cash";

const sale = (o: Partial<AlpacaOrder>): AlpacaOrder => ({
  id: o.id ?? "s1", symbol: "XYZ", status: "filled", side: "sell", qty: "1", filled_qty: "1", filled_avg_price: "10", type: "market", filled_at: "2026-11-16T15:00:00Z", ...o,
});
// Monday 2026-11-16, 11:00 AM ET.
const MON = Date.parse("2026-11-16T16:00:00Z");

describe("settlementDate (T+1 business days)", () => {
  it("settles the next weekday, skipping weekends", () => {
    expect(settlementDate("2026-11-16")).toBe("2026-11-17");
    expect(settlementDate("2026-11-13")).toBe("2026-11-16"); // Friday -> Monday
  });
  it("skips market holidays and bank-only holidays", () => {
    expect(settlementDate("2026-11-25")).toBe("2026-11-27"); // Thanksgiving
    expect(settlementDate("2026-11-10")).toBe("2026-11-12"); // Veterans Day, Wednesday
    expect(settlementDate("2026-10-09")).toBe("2026-10-13"); // Friday before Columbus Day
    expect(settlementDate("2026-12-31")).toBe("2027-01-04"); // New Year's Day, then the weekend
  });
  it("knows the bank-only days, Sunday Veterans Day observed Monday", () => {
    expect(isBankOnlyHoliday("2026-10-12")).toBe(true);
    expect(isBankOnlyHoliday("2026-10-19")).toBe(false);
    expect(isBankOnlyHoliday("2029-11-12")).toBe(true); // Nov 11, 2029 is a Sunday
    expect(isBankOnlyHoliday("2028-11-11")).toBe(false); // a Saturday: no weekday holiday
    expect(isSettlementDay("2026-11-11")).toBe(false);
    expect(isSettlementDay("2026-11-14")).toBe(false);
  });
});

describe("unsettledSaleProceeds", () => {
  it("counts today's sales, at 100 shares a contract", () => {
    expect(unsettledSaleProceeds([sale({}), sale({ id: "s2", symbol: "ABC261120C00010000", filled_avg_price: "0.25", filled_qty: "2" })], MON)).toBeCloseTo(60);
  });
  it("leaves out settled sales, buys, crypto and unfilled orders", () => {
    expect(unsettledSaleProceeds([
      sale({ filled_at: "2026-11-13T15:00:00Z" }), // Friday, settled Monday
      sale({ id: "b", side: "buy" }),
      sale({ id: "c", symbol: "BTC/USD", asset_class: "crypto" }),
      sale({ id: "u", filled_qty: "0", status: "canceled" }),
      sale({ id: "n", filled_avg_price: null }),
    ], MON)).toBe(0);
  });
  it("counts a partly filled sale by its filled part, and a nested leg once", () => {
    const parent = sale({ id: "p", side: "buy", legs: [sale({ id: "leg", filled_qty: "3" })] });
    expect(unsettledSaleProceeds([parent, sale({ id: "leg", filled_qty: "3" })], MON)).toBe(30);
  });
  it("reads the New York date: a 9 PM ET sale on Friday is Friday's", () => {
    // 2026-11-14T02:00Z is 9 PM ET Friday the 13th: settled by Monday.
    expect(unsettledSaleProceeds([sale({ filled_at: "2026-11-14T02:00:00Z" })], MON)).toBe(0);
  });
  it("takes a fill with no time as today's", () => {
    expect(unsettledSaleProceeds([sale({ filled_at: null, updated_at: null })], MON)).toBe(10);
  });
  it("holds Friday's sale on Columbus Day, when the banks don't settle", () => {
    const columbus = Date.parse("2026-10-12T16:00:00Z");
    expect(unsettledSaleProceeds([sale({ filled_at: "2026-10-09T15:00:00Z" })], columbus)).toBe(10);
  });
});

describe("settledCash", () => {
  it("subtracts unsettled proceeds, never below zero", () => {
    expect(settledCash(30, [sale({})], MON)).toBe(20);
    expect(settledCash(5, [sale({})], MON)).toBe(0);
  });
  it("leaves a margin account's cash, and an unreadable cash, as they are", () => {
    expect(settledCash(30, [sale({})], MON, false)).toBe(30);
    expect(settledCash(NaN, [sale({})], MON)).toBeNaN();
  });
});
