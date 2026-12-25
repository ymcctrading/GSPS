/**
 * Novice one position, Pro two, no shorts and no adds for an auto-trader; a
 * warning for a person (owner-approved plan, build 4).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("@/lib/risk/autoEntryHold", () => ({ autoEntryHold: async () => null, isPracticeAccount: async () => db.demo }));
const live = vi.hoisted(() => ({ connected: true, positions: [] as unknown[], orders: [] as unknown[], down: false }));
vi.mock("@/lib/brokers/live-creds", () => ({ readLiveAlpacaConnection: async () => (live.connected ? { creds: {} } : null) }));
vi.mock("@/lib/brokers/alpaca", async (orig) => ({
  ...(await orig<typeof import("@/lib/brokers/alpaca")>()),
  getPositions: async () => {
    if (live.down) throw new Error("down");
    return live.positions;
  },
  getOpenOrdersNested: async () => live.orders,
}));
vi.mock("@/lib/auth/owner-id", () => ({ isOwnerUserId: async () => false }));
vi.mock("@/lib/risk/dynamic-risk", async (orig) => ({ ...(await orig<typeof import("@/lib/risk/dynamic-risk")>()), readWinningRun: async () => null }));
vi.mock("@/lib/risk/profitPeak", () => ({ readProfitCeiling: async () => null }));

import { AUTO_MAX_POSITIONS, autoPositionRefusal, ownEntryPositionWarning } from "@/lib/risk/autoPositionLimit";
import { restingEntryRefusal } from "@/lib/trade/resting-entry-guard";
import type { PlatformTier } from "@/lib/tiers";

const db = {
  tier: "PRACTICE" as PlatformTier | null,
  open: [] as { symbol: string; side: "long" | "short"; qty: number }[],
  resting: [] as { symbol: string; side: "buy" | "sell"; qty: number }[],
  down: "" as string,
  demo: false,
  reads: [] as string[],
};
const client = {
  from(table: string) {
    db.reads.push(table);
    const rows = (): unknown => {
      if (table === "profiles") return db.tier ? { tier: db.tier } : null;
      if (table === "paper_accounts") return { cash: 100_000, starting_cash: 100_000 };
      if (table === "positions") return db.open.map((p) => ({ asset_class: "us_equity", avg_entry_price: 10, ...p }));
      if (table === "orders") return db.resting.map((o, i) => ({ id: `o${i}`, limit_price: 10, stop_price: 9, asset_class: "us_equity", ...o }));
      return [];
    };
    const result = () => (db.down === table ? { data: null, error: { message: "down" } } : { data: rows(), error: null });
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order", "limit", "gte", "not"]) q[m] = () => q;
    q.maybeSingle = q.single = async () => result();
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok);
    return q;
  },
} as unknown as SupabaseClient;

const long = (symbol: string, qty = 10) => ({ symbol, side: "long" as const, qty });
const buy = (symbol: string) => ({ symbol, side: "buy" as const });
const refusal = (entry: Parameters<typeof autoPositionRefusal>[2]) => autoPositionRefusal(client, "u", entry);

beforeEach(() => {
  Object.assign(db, { tier: "PRACTICE", open: [], resting: [], down: "", demo: false, reads: [] });
  Object.assign(live, { connected: true, positions: [], orders: [], down: false });
});

describe("autoPositionRefusal", () => {
  it("lets Novice open one position and refuses the second", async () => {
    expect(await refusal(buy("F"))).toBeNull();
    expect(await refusal(null)).toBeNull();
    db.open = [long("F")];
    expect(await refusal(buy("T"))).toBe("Automated trading on Novice holds up to 1 position at a time, and 1 is open or waiting to fill.");
    expect(await refusal(null)).not.toBeNull();
  });

  it("lets Pro open two, a resting entry counted, and refuses the third", async () => {
    db.tier = "STANDARD";
    db.open = [long("F")];
    expect(await refusal(buy("T"))).toBeNull();
    db.resting = [{ symbol: "GM", side: "buy", qty: 5 }];
    expect(await refusal(buy("T"))).toContain("up to 2 positions at a time, and 2 are open");
  });

  it("doesn't count a resting exit", async () => {
    db.tier = "STANDARD";
    db.open = [long("F")];
    db.resting = [{ symbol: "F", side: "sell", qty: 10 }];
    expect(await refusal(buy("T"))).toBeNull();
  });

  it("refuses an add with room to spare, open or resting, in any case", async () => {
    db.tier = "STANDARD";
    db.open = [long("F")];
    expect(await refusal(buy("f"))).toContain("doesn't add to a position");
    db.open = [];
    db.resting = [{ symbol: "F", side: "buy", qty: 5 }];
    expect(await refusal(buy("F"))).toContain("doesn't add to a position");
  });

  it("refuses a short on Novice and Pro whatever the registry says", async () => {
    for (const tier of ["PRACTICE", "STANDARD"] as const) {
      db.tier = tier;
      expect(await refusal({ symbol: "F", side: "sell" })).toContain("takes no short sales");
    }
  });

  it("leaves Expert and Wall Street alone, without reading their book", async () => {
    db.open = ["A", "B", "C", "D"].map((s) => long(s));
    for (const tier of ["INVESTOR_MODE", "SYSTEM_MASTERY"] as const) {
      expect(AUTO_MAX_POSITIONS[tier]).toBe("unlimited");
      db.tier = tier;
      expect(await refusal(buy("A"))).toBeNull();
    }
    expect(db.reads).not.toContain("positions");
  });

  it.each(["profiles", "positions", "orders"])("fails closed when %s can't be read", async (table) => {
    db.down = table;
    expect(await refusal(buy("F"))).toContain("could not be read");
  });
});

describe("a resting entry at its fill", () => {
  const order = { symbol: "T", side: "buy" as const, qty: 1, stop: 9, price: 10 };

  it("fills the first of two and refuses the second, so neither blocks the other for ever", async () => {
    db.demo = true;
    db.resting = [{ symbol: "T", side: "buy", qty: 1 }, { symbol: "F", side: "buy", qty: 1 }];
    expect(await restingEntryRefusal(client, "u", order)).toBeNull();
    db.open = [long("T", 1)];
    expect((await restingEntryRefusal(client, "u", { ...order, symbol: "F" }))?.code).toBe("auto_position_limit");
  });

  it("is never refused for a person, and an automated exit always goes through", async () => {
    db.open = [long("F")];
    expect(await restingEntryRefusal(client, "u", order)).toBeNull();
    expect(await restingEntryRefusal(client, "u", { ...order, symbol: "F", side: "sell", automated: false })).toBeNull();
    db.demo = true;
    expect(await restingEntryRefusal(client, "u", { ...order, symbol: "F", side: "sell", automated: true })).toBeNull();
  });
});

describe("a person's own order", () => {
  const own = { symbol: "T", side: "buy" as const, qty: 1, mode: "paper" as const };
  const warn = (o: Partial<Omit<typeof own, "side" | "mode">> & { side?: "buy" | "sell"; mode?: "paper" | "live" } = {}) =>
    ownEntryPositionWarning(client, "u", { ...own, ...o });

  it("warns Pro on the third position, not the second", async () => {
    db.tier = "STANDARD";
    db.open = [long("F")];
    expect(await warn()).toBeNull();
    db.open = [long("F"), long("GM")];
    expect(await warn()).toBe(
      "Warning: with this order you have 3 positions open or waiting to fill. The guide for a Pro account is up to 2 at a time. Your own orders still go through.",
    );
  });

  it("warns Novice on the second position", async () => {
    db.open = [long("F")];
    expect(await warn()).toBe(
      "Warning: with this order you have 2 positions open or waiting to fill. The guide for a Novice account is up to 1 at a time. Your own orders still go through.",
    );
  });

  it("warns on an add", async () => {
    db.open = [long("T")];
    expect(await warn()).toContain("this adds to T");
    db.open = [long("BTC/USD")];
    expect(await warn({ symbol: "BTC/USD" })).toContain("this adds to BTC/USD");
    live.positions = [{ symbol: "BTCUSD", qty: "1", side: "long" }];
    expect(await warn({ symbol: "BTC/USD", mode: "live" })).toContain("this adds to BTCUSD");
  });

  it("reads a live order against the live account, not the paper one", async () => {
    db.open = [long("F")];
    expect(await warn({ mode: "live" })).toBeNull();
    live.positions = [{ symbol: "MSFT", qty: "3", side: "long" }];
    expect(await warn({ mode: "live" })).toContain("2 positions open or waiting to fill");
    expect(await warn({ mode: "live", symbol: "MSFT" })).toContain("this adds to MSFT");
    expect(await warn({ mode: "live", symbol: "MSFT", side: "sell" })).toBeNull();
    live.positions = [];
    live.orders = [{ symbol: "GM", side: "buy", qty: "1" }];
    expect(await warn({ mode: "live" })).toContain("2 positions open");
    live.down = true;
    expect(await warn({ mode: "live" })).toBeNull();
    Object.assign(live, { down: false, connected: false });
    expect(await warn({ mode: "live" })).toBeNull();
  });

  it("says nothing on a close, a higher tier, or a book that can't be read", async () => {
    db.open = [long("T")];
    expect(await warn({ side: "sell" })).toBeNull();
    db.down = "positions";
    expect(await warn()).toBeNull();
    db.down = "";
    db.tier = "SYSTEM_MASTERY";
    expect(await warn()).toBeNull();
  });
});
