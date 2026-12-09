import { describe, expect, it } from "vitest";
import { holdHonoured, latestOverrides, overrideRequestError, qualifiesForOverrides } from "@/lib/brokers/live-overrides";

const C = "MSTR261218P00035000";

describe("who may override", () => {
  it("lets the owner, and members promoted by the school or a proven record", () => {
    expect(qualifiesForOverrides({ isOwner: true, promotions: [] })).toBe(true);
    expect(qualifiesForOverrides({ isOwner: false, promotions: [{ path_used: "curriculum", promoted_at: "2026-12-01T00:00:00Z" }] })).toBe(true);
    expect(qualifiesForOverrides({ isOwner: false, promotions: [{ path_used: "track_record", promoted_at: "2026-12-01T00:00:00Z" }] })).toBe(true);
  });
  it("does not let a bought tier, a pending request, or nobody", () => {
    expect(qualifiesForOverrides({ isOwner: false, promotions: [{ path_used: "pay_your_way", promoted_at: "2026-12-01T00:00:00Z" }] })).toBe(false);
    expect(qualifiesForOverrides({ isOwner: false, promotions: [{ path_used: "curriculum", promoted_at: null }] })).toBe(false);
    expect(qualifiesForOverrides({ isOwner: false, promotions: [] })).toBe(false);
  });
});

describe("reading the overrides", () => {
  it("takes the newest cap and the newest hold per contract", () => {
    const m = latestOverrides([
      { symbol: C, action: "plan_loss_cap", stop_price: 9, status: "active", created_at: "2026-12-09T01:00:00Z" },
      { symbol: C, action: "plan_loss_cap", stop_price: 12, status: "active", created_at: "2026-12-09T03:00:00Z" },
      { symbol: C, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-12-09T02:00:00Z" },
      { symbol: C.toLowerCase(), action: "plan_hold", stop_price: null, status: "lifted", created_at: "2026-12-09T00:00:00Z" },
      { symbol: "MSTR", action: "plan_loss_cap", stop_price: 5, status: "active", created_at: "2026-12-09T05:00:00Z" },
    ]);
    expect(m.get(C)).toEqual({ capDollars: 12, hold: true });
    expect(m.has("MSTR")).toBe(false);
  });
  it("a cap of 0 lifts it, and a hold with no cap is not honoured", () => {
    const m = latestOverrides([
      { symbol: C, action: "plan_loss_cap", stop_price: "0", status: "active", created_at: "2026-12-09T04:00:00Z" },
      { symbol: C, action: "plan_loss_cap", stop_price: 9, status: "active", created_at: "2026-12-09T01:00:00Z" },
      { symbol: C, action: "plan_hold", stop_price: null, status: "active", created_at: "2026-12-09T02:00:00Z" },
    ]);
    expect(m.get(C)).toEqual({ capDollars: null, hold: true });
    expect(holdHonoured(m.get(C))).toBe(false);
    expect(holdHonoured({ capDollars: 9, hold: true })).toBe(true);
    expect(holdHonoured(undefined)).toBe(false);
  });
});

describe("checking a request", () => {
  it("refuses a hold with no stop under it", () => {
    expect(overrideRequestError({ hold: true }, undefined)).toMatch(/loss cap/);
    expect(overrideRequestError({ hold: true }, { capDollars: 9, hold: false })).toBeNull();
    expect(overrideRequestError({ hold: true, capDollars: 9 }, undefined)).toBeNull();
    expect(overrideRequestError({ capDollars: 0 }, { capDollars: 9, hold: true })).toMatch(/loss cap/);
    expect(overrideRequestError({ capDollars: 0, hold: false }, { capDollars: 9, hold: true })).toBeNull();
  });
  it("refuses nonsense", () => {
    expect(overrideRequestError({}, undefined)).toBe("Nothing to change.");
    expect(overrideRequestError({ capDollars: -1 }, undefined)).toMatch(/zero or more/);
    expect(overrideRequestError({ capDollars: Number.NaN }, undefined)).toMatch(/zero or more/);
  });
});
