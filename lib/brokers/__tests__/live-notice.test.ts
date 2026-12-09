import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/notifications/keyNotice", () => ({ deliverKeyNotice: vi.fn(), PORTFOLIO_PATH: "/portfolio" }));
import { liveEventMessage, noticeLiveEvent, noticeOpenCount, openCountWarning } from "@/lib/brokers/live-notice";

const sb = {} as never;

describe("live trade notices (owner, 2026-12-09)", () => {
  it("words each filled live event plainly, an option by its contract", () => {
    expect(liveEventMessage({ symbol: "AAPL", action: "open", qty: 2, status: "filled", fill_price: 190.5 })).toEqual({
      title: "Live: bought AAPL",
      body: "Bought 2 AAPL at $190.50 in your live account.",
    });
    expect(liveEventMessage({ symbol: "AAPL", action: "reduce", qty: 1, status: "filled", fill_price: 195 })?.title).toBe("Live: sold part of AAPL");
    expect(liveEventMessage({ symbol: "AAPL", action: "close", qty: 1, status: "filled" })?.body).toBe("Sold 1 AAPL in your live account.");
    expect(liveEventMessage({ symbol: "AAPL", action: "broker_stopped", status: "filled" })?.title).toBe("Live: AAPL stopped out");
    expect(liveEventMessage({ symbol: "MSTR261218P00035000", action: "plan_tp_filled", qty: 1, status: "filled", fill_price: 0.4 })?.title).toBe("Live: sold MSTR $35 put (expires Dec 18, 2026)");
    const put = liveEventMessage({ symbol: "MSTR261218P00035000", action: "plan_close", qty: 1, status: "filled", fill_price: 0.14, note: "Your $9.00 loss cap was reached." });
    expect(put?.title).toBe("Live: sold MSTR $35 put (expires Dec 18, 2026)");
    expect(put?.body).toBe("Sold 1 MSTR $35 put (expires Dec 18, 2026) at $0.14 in your live account. Your $9.00 loss cap was reached.");
  });

  it("sends nothing for an order that did not fill, or a non-trade event", () => {
    expect(liveEventMessage({ symbol: "AAPL", action: "open", status: "canceled" })).toBeNull();
    expect(liveEventMessage({ symbol: "PLAN", action: "plan_held", status: "skipped" })).toBeNull();
    expect(liveEventMessage({ symbol: "X", action: "plan_take_profit", status: "new" })).toBeNull();
  });

  it("delivers to the live account's owner as a trade notice, and never throws", async () => {
    const deliver = vi.fn(async () => ({ bell: true, pushed: true }));
    await noticeLiveEvent(sb, { symbol: "AAPL", action: "open", qty: 1, status: "filled", fill_price: 10 }, { deliver, owner: async () => "owner-1" });
    expect(deliver).toHaveBeenCalledWith("owner-1", expect.objectContaining({ verdict: "Your trade", symbol: "AAPL", title: "Live: bought AAPL", url: "/portfolio" }), sb);
    deliver.mockClear();
    await noticeLiveEvent(sb, { symbol: "AAPL", action: "open", qty: 1, status: "filled" }, { deliver, owner: async () => null });
    expect(deliver).not.toHaveBeenCalled();
    await expect(noticeLiveEvent(sb, { symbol: "AAPL", action: "open", status: "filled" }, { deliver, owner: async () => { throw new Error("db"); } })).resolves.toBeUndefined();
  });

  it("warns at every fifth open position and refuses nothing", async () => {
    expect(openCountWarning(4)).toBeNull();
    expect(openCountWarning(5)?.title).toBe("Live: 5 positions open");
    expect(openCountWarning(10)?.body).toMatch(/no hard limit/);
    expect(openCountWarning(0)).toBeNull();
    const deliver = vi.fn(async () => ({ bell: true, pushed: false }));
    await noticeOpenCount(sb, 5, { deliver, owner: async () => "owner-1" });
    await noticeOpenCount(sb, 6, { deliver, owner: async () => "owner-1" });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
