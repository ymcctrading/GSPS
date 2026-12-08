import { describe, expect, it, vi } from "vitest";
import { closeLivePosition, type LiveCloseBroker } from "../live-close";
import { liveReserveRefusal } from "@/lib/trade/live-reserve";

const stop = { id: "o1", symbol: "AAA", side: "sell" as const, type: "stop", qty: "3", stop_price: "9.5" };
function broker(over: Partial<LiveCloseBroker> = {}): LiveCloseBroker {
  return {
    positions: async () => [{ symbol: "AAA", side: "long", qty: "3" }],
    openOrders: async () => [stop, { ...stop, id: "o2", symbol: "BBB" }],
    cancel: vi.fn(async () => ({})),
    close: vi.fn(async () => ({})),
    restoreStop: vi.fn(async () => ({})),
    ...over,
  };
}

describe("closeLivePosition", () => {
  it("cancels only the symbol's exit orders, then closes", async () => {
    const b = broker();
    const r = await closeLivePosition(b, "aaa");
    expect(r).toEqual({ ok: true, symbol: "AAA", closedQty: 3, cancelledOrders: 1 });
    expect(b.cancel).toHaveBeenCalledTimes(1);
    expect(b.cancel).toHaveBeenCalledWith("o1");
  });
  it("refuses when nothing is held", async () => {
    const b = broker({ positions: async () => [] });
    const r = await closeLivePosition(b, "AAA");
    expect(r.ok).toBe(false);
    expect(b.close).not.toHaveBeenCalled();
  });
  it("puts the stop back when the close fails", async () => {
    const b = broker({ close: vi.fn(async () => { throw new Error("rejected"); }) });
    const r = await closeLivePosition(b, "AAA");
    expect(r.ok).toBe(false);
    expect(b.restoreStop).toHaveBeenCalledWith({ symbol: "AAA", side: "sell", qty: 3, stopLoss: 9.5 });
  });
  it("says so when the stop could not be restored", async () => {
    const b = broker({
      close: vi.fn(async () => { throw new Error("x"); }),
      restoreStop: vi.fn(async () => { throw new Error("y"); }),
    });
    const r = await closeLivePosition(b, "AAA");
    expect(!r.ok && r.error).toContain("could NOT be put back");
  });
  it("does not close when a cancel fails", async () => {
    const b = broker({ cancel: vi.fn(async () => { throw new Error("no"); }) });
    const r = await closeLivePosition(b, "AAA");
    expect(!r.ok && r.code).toBe("cancel_failed");
    expect(b.close).not.toHaveBeenCalled();
  });
  it("closes a short with a buy-side exit", async () => {
    const b = broker({
      positions: async () => [{ symbol: "AAA", side: "short", qty: "-3" }],
      openOrders: async () => [{ ...stop, side: "buy" }],
    });
    const r = await closeLivePosition(b, "AAA");
    expect(r.ok && r.closedQty).toBe(3);
  });
});

describe("liveReserveRefusal", () => {
  it("allows a buy that leaves the floor", () => {
    expect(liveReserveRefusal({ cash: 50, workingBuyUsd: 0, referencePrice: 10, qty: 3, atMarket: false })).toBeNull();
  });
  it("refuses one that dips under $18, counting slippage at market", () => {
    expect(liveReserveRefusal({ cash: 50, workingBuyUsd: 0, referencePrice: 10, qty: 3, atMarket: false })).toBeNull();
    expect(liveReserveRefusal({ cash: 50, workingBuyUsd: 0, referencePrice: 10.7, qty: 3, atMarket: true })).toContain("$18");
  });
  it("counts resting buys and fails closed on unreadable cash", () => {
    expect(liveReserveRefusal({ cash: 50, workingBuyUsd: 20, referencePrice: 10, qty: 3, atMarket: false })).toContain("$18");
    expect(liveReserveRefusal({ cash: null, workingBuyUsd: 0, referencePrice: 1, qty: 1, atMarket: false })).toContain("couldn't be read");
  });
});
