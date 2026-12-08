import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { optionRecordText } from "@/lib/trade/sim-option-record";
import { logOption, noticeOption } from "@/lib/trade/sim-option-log";

describe("optionRecordText", () => {
  it("says so when nothing traded, and lists what was held and why", () => {
    const t = optionRecordText("2026-12-08", [{ day: "2026-12-08", kind: "held", symbol: "SPY", note: "Volume does not support it (under its average).", at: "x" }], []);
    expect(t).toContain("No option was bought or sold today.");
    expect(t).toContain("SPY: Volume does not support it");
  });

  it("lists buys, sells and open contracts, and leaves other days out", () => {
    const t = optionRecordText(
      "2026-12-08",
      [
        { day: "2026-12-08", kind: "bought", symbol: "SPY261208C00602000", note: "Bought 1 SPY call.", at: "x" },
        { day: "2026-12-08", kind: "sold", symbol: "SPY261208C00602000", note: "Reached its profit target. Paid $1.20, sold at $2.40 a share (100%).", at: "y" },
        { day: "2026-12-05", kind: "bought", symbol: "OLD", note: "Bought OLD", at: "z" },
      ],
      [{ symbol: "QQQ261208P00500000", underlying: "QQQ", entry_premium: 0.9, held_reason: "Holding: not yet up 50%.", same_day: true }],
    );
    expect(t).toContain("Bought SPY261208C00602000");
    expect(t).toContain("sold at $2.40");
    expect(t).not.toContain("OLD");
    expect(t).toContain("QQQ261208P00500000 (QQQ, same-day), paid $0.90");
  });
});

describe("the log never stops a trade", () => {
  it("swallows a failed write and a thrown one", async () => {
    const bad = { from: () => ({ upsert: async () => ({ error: { message: "boom" } }), insert: async () => ({ error: { message: "boom" } }) }) } as unknown as SupabaseClient;
    const thrower = { from: () => { throw new Error("down"); } } as unknown as SupabaseClient;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(logOption(bad, "u", "held", "SPY", "why")).resolves.toBeUndefined();
    await expect(noticeOption(bad, "u", "SPY", "t", "b")).resolves.toBeUndefined();
    await expect(logOption(thrower, "u", "sold", "SPY", "x")).resolves.toBeUndefined();
    spy.mockRestore();
  });
  it("writes the New York day and the symbol in capitals", async () => {
    const upsert = vi.fn(async (row: Record<string, unknown>) => (void row, { error: null }));
    const client = { from: () => ({ upsert }) } as unknown as SupabaseClient;
    await logOption(client, "u", "held", "spy", "why", Date.parse("2026-12-09T03:00:00Z")); // 10 PM New York on Dec 8
    expect(upsert.mock.calls[0][0]).toMatchObject({ day: "2026-12-08", symbol: "SPY", kind: "held" });
  });
});
