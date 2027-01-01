import { beforeEach, describe, expect, it, vi } from "vitest";

const broker = vi.hoisted(() => ({ envCreds: vi.fn(() => null), listOptionContracts: vi.fn() }));
vi.mock("@/lib/brokers/alpaca", () => broker);
const feed = vi.hoisted(() => ({ fetchDayRanges: vi.fn(), fetchOptionSnapshots: vi.fn() }));
vi.mock("@/lib/data/alpaca", () => feed);

import { mainTrendOn, pickOptionToBuy, readOptionChain, type HeldForEntry, type OptionEntryDeps, type OptionStockRead } from "@/lib/options/optionEntry";
import type { OptionQuote } from "@/lib/options/optionRules";
import type { OptionSetup } from "@/lib/options/optionSetups";
import type { OptionTimingRule, OptionType } from "@/lib/options/optionTiming";
import type { Bar } from "@/lib/types";

const NOW = Date.parse("2027-01-04T16:00:00Z");
const setup = (o: Partial<OptionSetup> = {}): OptionSetup => ({ id: "m1", symbol: "AAA", side: "long", stop: 95, target: 112, score: 8, ...o });
const read = (rules: OptionTimingRule[] = ["old_level_crossed"], o: Partial<OptionStockRead> = {}): OptionStockRead => ({
  signals: rules.map((rule) => ({ rule })) as unknown as OptionStockRead["signals"], mainTrend: "bullish", dailyRange: 1, ...o,
});
const contract = (symbol: string, type: OptionType, o: Partial<OptionQuote> = {}): OptionQuote => ({
  symbol: `${symbol}270205${type === "call" ? "C00105000" : "P00095000"}`, type, expiration: "2027-02-05", strike: type === "call" ? 105 : 95, bid: 0.95, ask: 1, openInterest: 500, ...o,
});
const held = (o: Partial<HeldForEntry> = {}): HeldForEntry => ({ symbol: "AAA270115C00100000", underlying: "AAA", type: "call", entryPremium: 1, bid: 1.5, boughtAt: "2026-12-10T16:00:00Z", ...o });

let prices: Record<string, number>;
const deps = {
  prices: vi.fn(async (s: string[]) => new Map(s.flatMap((x) => (prices[x] ? [[x, { price: prices[x] }] as const] : [])))),
  stock: vi.fn<NonNullable<OptionEntryDeps["stock"]>>(),
  longRange: vi.fn(async () => false),
  chain: vi.fn<NonNullable<OptionEntryDeps["chain"]>>(),
};
const pick = (setups: OptionSetup[], q: Partial<Parameters<typeof pickOptionToBuy>[1]> = {}) =>
  pickOptionToBuy(setups, { budget: 500, now: NOW, deadline: Date.now() + 10_000, taken: new Set(), held: [], ...q }, deps);

beforeEach(() => {
  vi.clearAllMocks();
  prices = { AAA: 100 };
  deps.stock.mockImplementation(async () => read());
  deps.longRange.mockResolvedValue(false);
  deps.chain.mockImplementation(async (symbol, type) => [contract(symbol, type)]);
});

describe("pickOptionToBuy", () => {
  it("buys a call for a rise and a put for a fall, and says which rule fired", async () => {
    const up = await pick([setup()]);
    expect(up.pick).toMatchObject({ type: "call", rules: ["old_level_crossed"], stockPrice: 100, again: false, choice: { strike: 105, limitPrice: 1, lastDay: "2027-02-04" } });
    const down = await pick([setup({ side: "short", stop: 105, target: 88 })]);
    expect(down.pick).toMatchObject({ type: "put", choice: { strike: 95 } });
    expect(deps.stock).toHaveBeenLastCalledWith("AAA", "put", NOW);
  });

  it("waits with no signal: an Execute score alone buys nothing", async () => {
    deps.stock.mockResolvedValue(read([]));
    const r = await pick([setup()]);
    expect(r.pick).toBeNull();
    expect(r.reasons).toEqual(["AAA: no buy signal on the daily chart."]);
    expect(deps.chain).not.toHaveBeenCalled();
  });

  it.each<OptionTimingRule>(["repeated_level", "old_level_crossed", "third_turn", "months_at_level", "pullback_to_level", "reaction_in_trend", "half_giveback"])("any one timing rule is enough (%s)", async (rule) => {
    deps.stock.mockResolvedValue(read([rule]));
    expect((await pick([setup()])).pick?.rules).toEqual([rule]);
  });

  it.each([
    ["the stock has no price", { prices: {} }, /no price/],
    ["the price is past the setup's stop", { prices: { AAA: 95 } }, /past the setup's stop/],
    ["the daily range is unread", { stock: read(undefined, { dailyRange: null }) }, /daily range/],
    ["there is no target", { setup: { target: null } }, /no target/],
    ["the premium is over the budget", { q: { budget: 99 } }, /within the expected move/],
    ["the target gives no gain", { setup: { target: 105.5 } }, /would not gain/],
  ] as [string, { prices?: Record<string, number>; stock?: OptionStockRead; setup?: Partial<OptionSetup>; q?: { budget: number } }, RegExp][])("buys nothing when %s", async (_n, o, why) => {
    if (o.prices) prices = o.prices;
    if (o.stock) deps.stock.mockResolvedValue(o.stock);
    const r = await pick([setup(o.setup)], o.q);
    expect(r.pick).toBeNull();
    expect(r.reasons.join(" ")).toMatch(why);
  });

  it("buys nothing on a marked setup, one already bought, or with no budget", async () => {
    expect((await pick([setup({ noBuy: true })])).pick).toBeNull();
    expect((await pick([setup()], { taken: new Set(["m1"]) })).reasons).toEqual(["AAA: this setup was already bought once."]);
    expect((await pick([setup()], { budget: 0 })).pick).toBeNull();
    expect(deps.prices).not.toHaveBeenCalled();
  });

  it("takes the better price band first, then the best gain at the target", async () => {
    prices = { AAA: 200, BBB: 100, CCC: 100 };
    deps.chain.mockImplementation(async (symbol, type) => [contract(symbol, type, symbol === "AAA" ? { strike: 201 } : {})]);
    const three = [setup({ stop: 190, target: 240 }), setup({ id: "m2", symbol: "BBB", target: 108 }), setup({ id: "m3", symbol: "CCC", target: 112 })];
    expect((await pick(three)).pick?.setup.symbol).toBe("CCC");
    // No chain is read in a worse band once a better one passes.
    expect(deps.chain.mock.calls.map((c) => c[0]).sort()).toEqual(["BBB", "CCC"]);
    // The better band has nothing that passes: the next is read, and nothing is loosened.
    deps.chain.mockImplementation(async (symbol, type) => [contract(symbol, type, symbol === "AAA" ? { strike: 201 } : { openInterest: 99 })]);
    expect((await pick(three)).pick?.setup.symbol).toBe("AAA");
  });

  it("a stock under $20 needs a crossed range of years, and never takes a put", async () => {
    prices = { AAA: 15 };
    const low = setup({ stop: 13, target: 20 });
    expect((await pick([low])).reasons.join(" ")).toMatch(/under \$20/);
    deps.longRange.mockResolvedValue(true);
    deps.chain.mockImplementation(async (symbol, type) => [contract(symbol, type, { strike: 16 })]);
    expect((await pick([low])).pick?.choice.strike).toBe(16);
    expect((await pick([setup({ side: "short", stop: 17, target: 10 })])).pick).toBeNull();
  });

  describe("another option on a stock already held (rule 19)", () => {
    it("buys the next month when the first is in profit, the trend holds and an old level is crossed", async () => {
      expect((await pick([setup()], { held: [held()], taken: new Set(["m1"]) })).pick).toMatchObject({ again: true });
    });
    it.each([
      ["bought this month", { h: { boughtAt: "2027-01-02T16:00:00Z" } }],
      ["bought this month in New York though next month in UTC", { h: { boughtAt: "2027-01-01T03:00:00Z" }, now: Date.parse("2026-12-31T20:00:00Z") }],
      ["no buy date", { h: { boughtAt: null } }],
      ["the first is not in profit", { h: { bid: 1 } }],
      ["the first's bid is unread", { h: { bid: NaN } }],
      ["the other side is held", { h: { type: "put" as const } }],
      ["the trend is not up", { stock: read(undefined, { mainTrend: null }) }],
      ["no old level crossed", { stock: read(["reaction_in_trend"]) }],
      ["the same contract", { h: { symbol: contract("AAA", "call").symbol } }],
    ] as [string, { h?: Partial<HeldForEntry>; stock?: OptionStockRead; now?: number }][])("not when %s", async (_n, o) => {
      if (o.stock) deps.stock.mockResolvedValue(o.stock);
      const r = await pick([setup()], { held: [held(o.h)], ...(o.now ? { now: o.now } : {}) });
      expect(r.pick).toBeNull();
      expect(r.reasons.join(" ")).toMatch(/already held/);
    });
    it("every option held must be ahead", async () => {
      expect((await pick([setup()], { held: [held(), held({ symbol: "AAA270115C00110000", bid: 0.5 })] })).pick).toBeNull();
    });
  });

  it("one stock that can't be read never stops the rest, and is named", async () => {
    prices = { AAA: 100, BBB: 100 };
    deps.stock.mockImplementation(async (s) => { if (s === "AAA") throw new Error("bars down"); return read(); });
    const r = await pick([setup(), setup({ id: "m2", symbol: "BBB" })]);
    expect(r.pick?.setup.symbol).toBe("BBB");
    expect(r.reasons).toEqual(["AAA: bars down"]);
  });

  it("reads nothing past its deadline, and says so", async () => {
    const r = await pick([setup()], { deadline: Date.now() - 1 });
    expect(r).toEqual({ pick: null, reasons: ["AAA: not read in time."] });
    expect(deps.stock).not.toHaveBeenCalled();
  });
});

describe("mainTrendOn", () => {
  const month = (t: string, h: number, l: number, c: number): Bar => ({ t, o: c, h, l, c, v: 1 });
  it("never reads the month still open", () => {
    const closed = Array.from({ length: 24 }, (_, i) => month(new Date(Date.UTC(2025, i, 1, 5)).toISOString(), 100 + i * 3, 95 + i * 3, 99 + i * 3));
    const now = month("2027-01-01T05:00:00Z", 60, 10, 12);
    expect(mainTrendOn([...closed, now], "2027-01-20")).toBe(mainTrendOn(closed, "2027-01-20"));
  });
});

describe("readOptionChain", () => {
  const creds = { key: "k", secret: "s", mode: "paper" as const };
  it("reads the first listed expiry 30 or more days out, and keeps an unquoted contract at a zero bid", async () => {
    broker.listOptionContracts.mockResolvedValue([
      { symbol: "AAA270129C00105000", expiration_date: "2027-01-29", strike_price: "105", open_interest: "900" },
      { symbol: "AAA270205C00105000", expiration_date: "2027-02-05", strike_price: "105", open_interest: "500" },
      { symbol: "AAA270205C00106000", expiration_date: "2027-02-05", strike_price: "106" },
      { symbol: "AAA1270205C00105000", expiration_date: "2027-02-05", strike_price: "105", open_interest: "500" },
      { symbol: "AAA270319C00105000", expiration_date: "2027-03-19", strike_price: "105", open_interest: "900" },
    ]);
    feed.fetchOptionSnapshots.mockResolvedValue({ AAA270205C00105000: { latestQuote: { bp: 0.95, ap: 1 } } });
    expect(await readOptionChain(creds, "AAA", "call", 100, 1, NOW)).toEqual([
      { symbol: "AAA270205C00105000", type: "call", expiration: "2027-02-05", strike: 105, bid: 0.95, ask: 1, openInterest: 500 },
      { symbol: "AAA270205C00106000", type: "call", expiration: "2027-02-05", strike: 106, bid: 0, ask: 0, openInterest: 0 },
    ]);
    expect(broker.listOptionContracts.mock.calls[0][1]).toMatchObject({ underlying: "AAA", type: "call", price: 100, expirationBefore: "2027-04-04" });
    broker.listOptionContracts.mockResolvedValue([]);
    expect(await readOptionChain(creds, "AAA", "call", 100, 1, NOW)).toEqual([]);
  });
  it("without broker keys buys nothing and says why", async () => {
    const r = await pickOptionToBuy([setup()], { budget: 500, now: NOW, deadline: Date.now() + 10_000, taken: new Set(), held: [] }, { ...deps, chain: undefined });
    expect(r.pick).toBeNull();
    expect(r.reasons.join(" ")).toMatch(/broker keys/);
  });
});
