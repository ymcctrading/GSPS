import { describe, expect, it } from "vitest";
import { resolvePartial } from "@/lib/portfolio/partial-amount";

const base = { held: 57, price: 184.88 };

describe("resolvePartial", () => {
  it("shares", () => expect(resolvePartial({ ...base, mode: "shares", amount: 19 })).toMatchObject({ qty: 19, all: false }));
  it("a third by percentage of shares, rounded down", () =>
    expect(resolvePartial({ ...base, mode: "pct_shares", amount: 33.4 })).toMatchObject({ qty: 19 }));
  it("a percentage of the position's value", () =>
    expect(resolvePartial({ ...base, mode: "pct_value", amount: 50 })).toMatchObject({ qty: 28 }));
  it("a dollar amount converts to whole shares at the price", () => {
    const r = resolvePartial({ ...base, mode: "dollars", amount: 3500 });
    expect(r.qty).toBe(18);
    expect(r.value).toBeCloseTo(18 * 184.88);
  });
  it("asking for everything (or more) closes the whole position", () => {
    expect(resolvePartial({ ...base, mode: "pct_shares", amount: 100 })).toMatchObject({ qty: 57, all: true });
    expect(resolvePartial({ ...base, mode: "dollars", amount: 99999 })).toMatchObject({ qty: 57, all: true });
    expect(resolvePartial({ ...base, mode: "shares", amount: 60 })).toMatchObject({ all: true });
  });
  it("refuses nothing sensible: zero, NaN, over 100%, under one share", () => {
    expect(resolvePartial({ ...base, mode: "shares", amount: 0 }).error).toBeTruthy();
    expect(resolvePartial({ ...base, mode: "shares", amount: NaN }).error).toBeTruthy();
    expect(resolvePartial({ ...base, mode: "pct_shares", amount: 101 }).error).toBeTruthy();
    expect(resolvePartial({ ...base, mode: "dollars", amount: 50 }).error).toMatch(/less than one share/);
    expect(resolvePartial({ ...base, mode: "dollars", amount: 50, price: 0 }).error).toBeTruthy();
  });
  it("keeps six decimals for crypto", () =>
    expect(resolvePartial({ held: 0.5, price: 90000, mode: "dollars", amount: 100, fractional: true }).qty).toBeCloseTo(0.001111, 6));
});
