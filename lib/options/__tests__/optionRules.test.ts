import { describe, expect, it } from "vitest";
import {
  buyAgain, chooseOption, crossedLongRange, gainAtTarget, optionBudget, optionExit, optionExpiry, optionPriceRank,
  profitProtection, protectionOffer, raisedOptionStop, rankOptionCandidates, trendTurnedAgainst, type OptionQuote,
} from "@/lib/options/optionRules";
import { threePoints } from "@/lib/gann/pointScale";

const today = "2027-01-04";
const quote = (o: Partial<OptionQuote> = {}): OptionQuote => ({ symbol: "X", type: "call", expiration: "2027-02-05", strike: 105, bid: 0.95, ask: 1, openInterest: 500, ...o });
const ask = { type: "call" as const, price: 100, target: 108, dailyRange: 1, budget: 1000, today };

describe("the contract (rules 1 to 4, 22, C1, C2, C6)", () => {
  it("takes the first expiry 30 to 90 days out", () => {
    expect(optionExpiry(["2027-03-19", "2027-02-02", "2027-02-03", "2027-01-08"], today)).toBe("2027-02-03");
    expect(optionExpiry(["2027-04-04"], today)).toBe("2027-04-04");
    expect(optionExpiry(["2027-04-05", "2027-01-29"], today)).toBeNull();
  });
  it("takes the closest strike the premium buys, never in the money", () => {
    const pick = chooseOption([quote({ symbol: "ITM", strike: 99 }), quote({ symbol: "DEAR", strike: 101, bid: 1.4, ask: 1.43 }), quote({ symbol: "GOOD", strike: 103, bid: 1.35, ask: 1.42 }), quote({ symbol: "FAR" })], ask);
    expect(pick).toMatchObject({ symbol: "GOOD", limitPrice: 1.42, cost: 142, qty: 1, lastDay: "2027-02-04" });
  });
  it("holds a put to its own, lower limit", () => {
    const put = (a: number) => chooseOption([quote({ type: "put", strike: 97, bid: a - 0.05, ask: a })], { ...ask, type: "put", target: 90 });
    expect(put(1.37)).toHaveProperty("symbol");
    expect(put(1.38)).toHaveProperty("reason");
  });
  it("limits the order to the current ask, not the budget", () => {
    expect(chooseOption([quote({ strike: 103, bid: 0.11, ask: 0.12 })], { ...ask, budget: 20 })).toMatchObject({ limitPrice: 0.12, cost: 12 });
  });
  it.each([
    ["a wide quote", { bid: 0.89 }],
    ["few open contracts", { openInterest: 99 }],
    ["an unread open interest", { openInterest: NaN }],
    ["no bid", { bid: 0 }],
    ["a strike past the expected move", { strike: 124 }],
  ])("refuses %s", (_, o) => expect(chooseOption([quote(o)], { ...ask, target: 140 })).toHaveProperty("reason"));
  it("does not loosen a rule by reaching for a later expiry", () => {
    expect(chooseOption([quote({ bid: 2, ask: 2.05 }), quote({ expiration: "2027-03-19" })], ask)).toHaveProperty("reason");
  });
  it("buys nothing that would not gain at the target", () => {
    expect(chooseOption([quote({ strike: 107 })], ask)).toHaveProperty("reason");
    expect(gainAtTarget(quote(), 108)).toBeCloseTo((3 - 0.05 - 1) / 1);
    for (const target of [null, 99]) expect(chooseOption([quote()], { ...ask, target })).toHaveProperty("reason");
  });
  it("adds contracts only when asked, inside the budget", () => {
    expect(chooseOption([quote()], { ...ask, budget: 350, maxQty: 10 })).toMatchObject({ qty: 3, cost: 300 });
  });
});

describe("which stock and how much (rules 12 to 14)", () => {
  it("orders the price bands", () => {
    expect([75, 150, 151, 74, 36, 35, 20].map((p) => optionPriceRank(p, "put", false))).toEqual([0, 0, 1, 2, 2, 3, 3]);
    expect([optionPriceRank(19, "call", false), optionPriceRank(19, "call", true), optionPriceRank(19, "put", true), optionPriceRank(NaN, "call", true)]).toEqual([null, 4, null, null]);
  });
  it("reads a crossed 2-year range on a low-priced stock", () => {
    const bars = (n: number, last: number) => {
      const out = Array.from({ length: n }, (_, i) => ({ t: new Date(Date.parse("2024-01-01T05:00:00Z") + i * 86_400_000).toISOString(), o: 10, h: 10.1, l: 9.9, c: 10, v: 1 }));
      out[n - 1] = { ...out[n - 1], h: last, c: last };
      return out;
    };
    const line = 10.1 + threePoints(10.1);
    expect(crossedLongRange(bars(900, line + 0.01))).toBe(true);
    expect(crossedLongRange(bars(900, line - 0.01))).toBe(false);
    expect(crossedLongRange(bars(600, line + 0.01))).toBe(false);
    const later = (days: number, close: number) => {
      const crossed = bars(900, line + 0.01);
      const next = Date.parse(crossed[899].t);
      return [...crossed, ...Array.from({ length: days }, (_, i) => ({ t: new Date(next + (i + 1) * 86_400_000).toISOString(), o: close, h: close, l: close, c: close, v: 1 }))];
    };
    expect(crossedLongRange(later(4, line + 0.01))).toBe(true);
    expect(crossedLongRange(later(5, line + 0.01))).toBe(false);
    expect(crossedLongRange(later(2, 10))).toBe(false);
    expect(crossedLongRange([])).toBe(false);
  });
  it("ranks the price band first, then the gain", () => {
    const c = (id: string, priceRank: number, g: number) => ({ id, priceRank, choice: { gainAtTarget: g } });
    expect(rankOptionCandidates([c("a", 1, 9), c("b", 0, 1), c("c", 0, 2)]).map((x) => x.id)).toEqual(["c", "b", "a"]);
  });
  it("risks a tenth of what is left, and the owner's live account $20 above the reserve", () => {
    expect(optionBudget({ equity: 1000, cash: 1000 }, "standard")).toBe(100);
    expect(optionBudget({ equity: 900, cash: 50 }, "standard")).toBe(50);
    expect(optionBudget({ equity: 38.93, cash: 38.93 }, "owner_live")).toBe(20);
    expect(optionBudget({ equity: 28.93, cash: 28.93 }, "owner_live")).toBeCloseTo(10.93);
    expect(optionBudget({ equity: 18, cash: 18 }, "owner_live")).toBe(0);
    expect(optionBudget({ equity: NaN, cash: 10 }, "standard")).toBe(0);
  });
});

describe("when to sell (rules 15 to 18, 23, C3, C13)", () => {
  const held = {
    policy: "standard" as const, type: "call" as const, today, expiration: "2027-02-05", entryPremium: 1, quote: { bid: 0.9, ask: 1 },
    stockPrice: 100, currentStop: 95, raisedStop: null, protectedBy: { stock: false, option: false }, trendTurned: false,
  };
  it("holds a losing option under the standard policy, whatever its price or the stock's stop", () => {
    expect(optionExit({ ...held, quote: { bid: 0.01, ask: 0.02 }, stockPrice: 90 })).toBeNull();
  });
  it("has no percentage target", () => expect(optionExit({ ...held, quote: { bid: 9, ask: 9.1 } })).toBeNull());
  it("sells on the last trading day before expiry, across a holiday", () => {
    expect(optionExit({ ...held, today: "2027-02-03" })).toBeNull();
    expect(optionExit({ ...held, today: "2027-02-04" })).toBe("last_day");
    // Good Friday 2027 is March 26: a contract dated that day is sold on Thursday the 25th.
    expect(optionExit({ ...held, today: "2027-03-25", expiration: "2027-03-29" })).toBe("last_day");
  });
  it("sells when the main trend turns, not when it was already against", () => {
    expect(trendTurnedAgainst("call", ["bullish", "bearish"])).toBe(true);
    expect(trendTurnedAgainst("put", ["bullish", "bullish"])).toBe(false);
    expect(trendTurnedAgainst("put", ["bullish", "bearish", "bullish"])).toBe(true);
    expect(trendTurnedAgainst("call", ["bearish"])).toBe(false);
    // An unread month is not a turn.
    expect(trendTurnedAgainst("call", ["bearish", null, "bearish"])).toBe(false);
    expect(trendTurnedAgainst("call", [null, "bearish"])).toBe(false);
    expect(trendTurnedAgainst("call", ["bullish", null, "bearish"])).toBe(true);
    expect(trendTurnedAgainst("call", ["bullish", null])).toBe(false);
    expect(optionExit({ ...held, trendTurned: true })).toBe("trend_turned");
  });
  it("cuts the owner's live trade at the stop or half its cost", () => {
    const live = { ...held, policy: "owner_live" as const };
    expect(optionExit({ ...live, stockPrice: 95 })).toBe("stock_stop");
    expect(optionExit({ ...live, quote: { bid: 0.5, ask: 0.55 } })).toBe("half_cost");
    expect(optionExit({ ...live, quote: { bid: 0.51, ask: 0.55 } })).toBeNull();
  });
  it("starts protecting 10 points past the strike, or once up by half its cost", () => {
    const ten = (10 * threePoints(100)) / 3;
    const p = { type: "call" as const, strike: 100, entryPremium: 1, bid: 1 };
    expect(profitProtection({ ...p, stockPrice: 100 + ten }).stock).toBe(true);
    expect(profitProtection({ ...p, stockPrice: 100 + ten - 0.01 }).stock).toBe(false);
    expect(profitProtection({ ...p, type: "put", stockPrice: 100 - ten }).stock).toBe(true);
    expect(profitProtection({ ...p, stockPrice: 101, bid: 1.5 }).option).toBe(true);
    expect(profitProtection({ ...p, stockPrice: 101, bid: 1.49 }).option).toBe(false);
  });
  it("raises the stop under higher daily bottoms and never lowers it", () => {
    expect(raisedOptionStop("call", 95, [{ h: 104, l: 100 }, { h: 103, l: 98 }, { h: 106, l: 102 }])).toBe(102);
    expect(raisedOptionStop("put", 110, [{ h: 104, l: 100 }, { h: 106, l: 98 }])).toBe(104);
    expect(raisedOptionStop("call", null, [])).toBeNull();
  });
  it("sells a protected profit at the stop, or before it is back at its cost", () => {
    const on = { ...held, protectedBy: { stock: false, option: true }, quote: { bid: 1.3, ask: 1.4 }, stockPrice: 103, raisedStop: 102 };
    expect(optionExit(on)).toBeNull();
    expect(optionExit({ ...on, stockPrice: 102 })).toBeNull();
    expect(optionExit({ ...on, stockPrice: 101.99 })).toBe("protected_stop");
    expect(optionExit({ ...on, quote: { bid: 1.1, ask: 1.2 } })).toBe("profit_fading");
    expect(optionExit({ ...held, protectedBy: { stock: true, option: false }, stockPrice: 95 })).toBe("protected_stop");
  });
  it("never sells on an unread quote or price", () => {
    expect(optionExit({ ...held, policy: "owner_live", quote: null, stockPrice: null })).toBeNull();
  });
});

describe("adding and protecting (rules 19 and 20)", () => {
  it("buys again only with a profit, the trend and a crossed level", () => {
    const y = { entryPremium: 1, bid: 1.2, type: "call" as const, mainTrend: "bullish" as const, oldLevelCrossed: true };
    expect(buyAgain(y)).toBe(true);
    for (const o of [{ bid: 1 }, { mainTrend: null }, { oldLevelCrossed: false }]) expect(buyAgain({ ...y, ...o })).toBe(false);
  });
  it("offers protection from 100 shares", () => {
    expect(protectionOffer("long", 250)).toEqual({ type: "put", contracts: 2 });
    expect(protectionOffer("short", -100)).toEqual({ type: "call", contracts: 1 });
    expect(protectionOffer("long", 99)).toBeNull();
  });
});
