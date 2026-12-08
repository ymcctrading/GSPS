import { describe, expect, it } from "vitest";
import { planProtocolExit } from "@/lib/trade/protocol-exit";
import { OrderSchema } from "@/lib/trade/place-order";

describe("a coin is held in fractions", () => {
  it("keeps the whole fractional amount as one runner tranche", () => {
    const plan = planProtocolExit(0.123456789, { stopLoss: 90, takeProfit1: 110, masterProfit: 120 });
    expect(plan.runnerQty).toBeCloseTo(0.123456, 6);
  });
  it("still plans whole shares as before", () => expect(planProtocolExit(7, { stopLoss: 90, takeProfit1: 110, masterProfit: 120 }).runnerQty).toBe(7));
  it("accepts a fraction only on a coin", () => {
    const base = { side: "buy", mode: "paper" };
    expect(OrderSchema.safeParse({ ...base, symbol: "BTC/USD", qty: 0.25 }).success).toBe(true);
    expect(OrderSchema.safeParse({ ...base, symbol: "AAPL", qty: 0.25 }).success).toBe(false);
    expect(OrderSchema.safeParse({ ...base, symbol: "AAPL", qty: 3 }).success).toBe(true);
  });
});
