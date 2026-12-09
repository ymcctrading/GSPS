import { describe, expect, it, vi } from "vitest";
// The retired day-trade count is dormant behind one switch; these tests cover the rule while it is on.
vi.mock("@/lib/brokers/day-trade-rule", () => ({ DAY_TRADE_LIMIT_ACTIVE: true }));
import { LIVE_ACCOUNT_RESERVE } from "@/lib/brokers/live-options";
import {
  dayLossHold,
  dayTradeBlocked,
  nyDay,
  LIVE_MIRROR_START,
  liveOpenQty,
  LIVE_OPEN_RISK_FRACTION,
  liveRiskFraction,
  cryptoPair,
  isCryptoPair,
  floorTo,
  roundTo,
  scaleSimForLive,
  MAX_OPEN_LINES,
  MIRROR_START,
  orderSide,
  planMirrorActions,
  type MirrorGate,
  type MirrorLine,
  type SimLine,
} from "@/lib/brokers/paper-mirror";

const T0 = Date.parse(MIRROR_START) + 3 * 24 * 3600 * 1000;
const gate = (over: Partial<MirrorGate> = {}): MirrorGate => ({
  disabled: false,
  tradingHalted: false,
  marketOpen: true,
  dayLossHold: false,
  now: T0,
  ...over,
});
const sim = (over: Partial<SimLine> = {}): SimLine => ({
  positionId: "p1",
  symbol: "AAA",
  side: "long",
  qty: 10,
  stop: 95,
  price: 100,
  openedAt: new Date(T0 - 60_000).toISOString(),
  automated: true,
  ...over,
});
const line = (over: Partial<MirrorLine> = {}): MirrorLine => ({
  positionId: "p1",
  symbol: "AAA",
  side: "long",
  status: "open",
  targetQty: 10,
  simQty: 10,
  openOrderId: "o1",
  addOrderId: null,
  addSeq: 0,
  stopOrderId: "s1",
  stopPrice: 95,
  stopQty: 10,
  ...over,
});
const held = (entries: [string, number][]) => new Map(entries);

describe("planMirrorActions", () => {
  it("opens a fresh automated simulator position with its stop", () => {
    const a = planMirrorActions([sim()], [], held([]), gate());
    expect(a).toEqual([{ kind: "open", positionId: "p1", symbol: "AAA", side: "long", qty: 10, simPrice: 100, stop: 95 }]);
  });

  it("never mirrors manual trades, old positions, or anything when disabled", () => {
    expect(planMirrorActions([sim({ automated: false })], [], held([]), gate())).toEqual([]);
    expect(planMirrorActions([sim({ openedAt: "2026-11-01T15:00:00.000Z" })], [], held([]), gate())).toEqual([]);
    expect(planMirrorActions([sim()], [], held([]), gate({ disabled: true }))).toEqual([]);
  });

  it("holds opens while halted, closed or past the day's loss hold, without marking them missed", () => {
    for (const g of [gate({ tradingHalted: true }), gate({ marketOpen: false }), gate({ dayLossHold: true })]) {
      const a = planMirrorActions([sim()], [], held([]), g);
      expect(a).toHaveLength(1);
      expect(a[0].kind).toBe("hold");
    }
  });

  it("does not chase a fill more than an hour old", () => {
    const a = planMirrorActions([sim({ openedAt: new Date(T0 - 61 * 60_000).toISOString() })], [], held([]), gate());
    expect(a[0].kind).toBe("missed");
  });

  it("has no count limit by default (owner, 2026-12-09), caps lines when a gate names one, and never opens on a symbol the account already holds", () => {
    expect(MAX_OPEN_LINES).toBe(Number.POSITIVE_INFINITY);
    const lines = Array.from({ length: 12 }, (_, i) => line({ positionId: `m${i}`, symbol: `S${i}` }));
    const brokers = held(lines.map((l) => [l.symbol, 10] as [string, number]));
    const sims = lines.map((l) => sim({ positionId: l.positionId, symbol: l.symbol }));
    const a = planMirrorActions([...sims, sim({ positionId: "new", symbol: "NEW" })], lines, brokers, gate());
    expect(a.find((x) => x.positionId === "new")?.kind).toBe("open");
    const capped = planMirrorActions([...sims, sim({ positionId: "new", symbol: "NEW" })], lines, brokers, gate({ maxOpenLines: 12 }));
    expect(capped.find((x) => x.positionId === "new")?.kind).toBe("missed");

    const b = planMirrorActions([sim()], [], held([]), gate(), new Set(["AAA"]));
    expect(b[0].kind).toBe("missed");
  });

  it("does nothing when broker and simulator agree", () => {
    expect(planMirrorActions([sim()], [line()], held([["AAA", 10]]), gate())).toEqual([]);
  });

  it("reduces to the simulator's quantity and re-sizes the stop", () => {
    const a = planMirrorActions([sim({ qty: 5 })], [line()], held([["AAA", 10]]), gate());
    expect(a).toEqual([
      { kind: "reduce", positionId: "p1", symbol: "AAA", side: "long", qty: 5, simPrice: 100, targetAfter: 5 },
      { kind: "set_stop", positionId: "p1", symbol: "AAA", side: "long", qty: 5, stop: 95 },
    ]);
  });

  it("holds a same-day sell the day-trade rule would refuse, keeping the stop on every share held", () => {
    const today = line({ openedAt: new Date(T0 - 30 * 60_000).toISOString() });
    const a = planMirrorActions([sim({ qty: 5, stop: 96 })], [today], held([["AAA", 10]]), gate({ sameDaySellBlocked: true }));
    expect(a.some((x) => x.kind === "reduce")).toBe(false);
    expect(a.find((x) => x.kind === "set_stop")).toMatchObject({ qty: 10, stop: 96 });
    expect(a[0].kind).toBe("hold");
    const c = planMirrorActions([], [today], held([["AAA", 10]]), gate({ sameDaySellBlocked: true }));
    expect(c).toEqual([expect.objectContaining({ kind: "hold" })]);
    // A line from an earlier day sells as usual.
    const old = line({ openedAt: new Date(T0 - 3 * 24 * 3600_000).toISOString() });
    expect(planMirrorActions([sim({ qty: 5 })], [old], held([["AAA", 10]]), gate({ sameDaySellBlocked: true }))[0].kind).toBe("reduce");
  });

  it("follows a moved simulator stop", () => {
    const a = planMirrorActions([sim({ stop: 101 })], [line()], held([["AAA", 10]]), gate());
    expect(a).toEqual([{ kind: "set_stop", positionId: "p1", symbol: "AAA", side: "long", qty: 10, stop: 101 }]);
  });

  it("adds a pyramid add (stop re-sized next run), but not while halted", () => {
    const a = planMirrorActions([sim({ qty: 15 })], [line()], held([["AAA", 10]]), gate());
    expect(a).toEqual([{ kind: "add", positionId: "p1", symbol: "AAA", side: "long", qty: 5, simPrice: 100, targetAfter: 15, simAfter: 15 }]);
    // Next run, once the add is held: the stop follows the new size.
    const b = planMirrorActions([sim({ qty: 15 })], [line({ targetQty: 15, simQty: 15 })], held([["AAA", 15]]), gate());
    expect(b).toEqual([{ kind: "set_stop", positionId: "p1", symbol: "AAA", side: "long", qty: 15, stop: 95 }]);
    // While the add is still filling, nothing moves.
    expect(planMirrorActions([sim({ qty: 15 })], [line({ targetQty: 15, simQty: 15 })], held([["AAA", 10]]), gate())).toEqual([]);
    const h = planMirrorActions([sim({ qty: 15 })], [line()], held([["AAA", 10]]), gate({ tradingHalted: true }));
    expect(h[0].kind).toBe("hold");
  });

  it("never re-buys after the broker's stop filled first", () => {
    const a = planMirrorActions([sim()], [line()], held([]), gate());
    expect(a).toEqual([{ kind: "broker_stopped", positionId: "p1", symbol: "AAA" }]);
  });

  it("checks an open that holds nothing and has no stop yet", () => {
    expect(planMirrorActions([sim()], [line({ stopOrderId: null, stopPrice: null, stopQty: null })], held([]), gate())).toEqual([
      { kind: "check_open", positionId: "p1", symbol: "AAA" },
    ]);
  });

  it("adds after a reduce from the reduced size", () => {
    // Opened 10, reduced to 5 (target follows), then the simulator pyramids to 8.
    const a = planMirrorActions([sim({ qty: 8 })], [line({ targetQty: 5, simQty: 5, stopQty: 5 })], held([["AAA", 5]]), gate());
    expect(a[0]).toMatchObject({ kind: "add", qty: 3, targetAfter: 8 });
  });

  it("waits, not misses, when the simulator reopened a symbol the mirror is still closing", () => {
    const a = planMirrorActions([sim({ positionId: "p2" })], [line()], held([["AAA", 10]]), gate());
    expect(a).toEqual([
      { kind: "close", positionId: "p1", symbol: "AAA", side: "long", qty: 10 },
      { kind: "hold", positionId: "p2", symbol: "AAA", reason: "Waits for the earlier line in this symbol to close." },
    ]);
  });

  it("closes a line the simulator closed, even while trading is halted, but only in market hours", () => {
    const a = planMirrorActions([], [line()], held([["AAA", 10]]), gate({ tradingHalted: true }));
    expect(a).toEqual([{ kind: "close", positionId: "p1", symbol: "AAA", side: "long", qty: 10 }]);
    const b = planMirrorActions([], [line()], held([["AAA", 10]]), gate({ marketOpen: false }));
    expect(b[0].kind).toBe("hold");
  });

  it("never buys back shares the broker's stop sold (target re-set below the simulator)", () => {
    // Broker stop part-filled: the line was re-targeted to the 7 held; the simulator still holds 10.
    const a = planMirrorActions([sim()], [line({ targetQty: 7, simQty: 10, stopQty: 7 })], held([["AAA", 7]]), gate());
    expect(a.some((x) => x.kind === "add")).toBe(false);
    // A later pyramid in the simulator adds only its own rise.
    const b = planMirrorActions([sim({ qty: 14 })], [line({ targetQty: 7, simQty: 10, stopQty: 7 })], held([["AAA", 7]]), gate());
    expect(b[0]).toMatchObject({ kind: "add", qty: 4, targetAfter: 11, simAfter: 14 });
  });

  it("leaves finished lines alone", () => {
    for (const status of ["closed", "broker_stopped", "missed"] as const) {
      expect(planMirrorActions([sim()], [line({ status })], held([]), gate())).toEqual([]);
    }
  });

  it("trades a coin while the stock market is closed, and holds stocks", () => {
    const coinSim = sim({ positionId: "c1", symbol: "BTC/USD", assetClass: "crypto", qty: 0.001, price: 90000, stop: 88000 });
    const a = planMirrorActions([sim(), coinSim], [], held([]), gate({ marketOpen: false }));
    expect(a.find((x) => x.positionId === "c1")?.kind).toBe("open");
    expect(a.find((x) => x.positionId === "p1")).toMatchObject({ kind: "hold", reason: "Market closed." });
    const coinLine = line({ positionId: "c1", symbol: "BTC/USD", targetQty: 0.001, simQty: 0.001, stopQty: 0.001 });
    expect(planMirrorActions([], [coinLine], held([["BTC/USD", 0.001]]), gate({ marketOpen: false }))[0]).toMatchObject({ kind: "close", qty: 0.001 });
  });

  it("records a crypto short as missed rather than retrying it", () => {
    const short = sim({ positionId: "c1", symbol: "BTC/USD", assetClass: "crypto", side: "short", qty: 0.001, price: 90000, stop: 92000 });
    expect(planMirrorActions([short], [], held([]), gate())[0]).toMatchObject({ kind: "missed", reason: "The broker doesn't short crypto." });
  });

  it("holds stock opens for the day-trade rule, never a coin's, and never a coin's same-day sell", () => {
    const coinSim = sim({ positionId: "c1", symbol: "BTC/USD", assetClass: "crypto", qty: 0.001, price: 90000, stop: 88000 });
    const a = planMirrorActions([sim(), coinSim], [], held([]), gate({ pdtOpenHold: true, pdtNote: "Day trades used." }));
    expect(a.find((x) => x.positionId === "c1")?.kind).toBe("open");
    expect(a.find((x) => x.positionId === "p1")).toMatchObject({ kind: "hold", reason: "Day trades used." });
    const coinLine = line({ positionId: "c1", symbol: "BTC/USD", targetQty: 0.001, simQty: 0.001, stopQty: 0.001, openedAt: new Date(T0 - 60_000).toISOString() });
    expect(planMirrorActions([], [coinLine], held([["BTC/USD", 0.001]]), gate({ sameDaySellBlocked: true }))[0].kind).toBe("close");
  });
});

describe("orderSide", () => {
  it("buys to open a long and sells to close it; the reverse for a short", () => {
    expect(orderSide("long", true)).toBe("buy");
    expect(orderSide("long", false)).toBe("sell");
    expect(orderSide("short", true)).toBe("sell");
    expect(orderSide("short", false)).toBe("buy");
  });
});

describe("dayLossHold", () => {
  it("holds at a 3% day loss and fails closed on an unreadable account", () => {
    expect(dayLossHold(97_000, 100_000)).toBe(true);
    expect(dayLossHold(97_100, 100_000)).toBe(false);
    expect(dayLossHold(NaN, 100_000)).toBe(true);
    expect(dayLossHold(100_000, 0)).toBe(true);
  });
});


describe("liveOpenQty (a small live account)", () => {
  it("spends only the cash above the $18 the account keeps (owner, 2026-12-07)", () => {
    // $50 account: $32 above the reserve. $4 stock, stop $3.80, no loss
    // limit (the live mirror passes LIVE_OPEN_RISK_FRACTION): $32 buys 8.
    expect(liveOpenQty("long", 4, 3.8, 50, 50, LIVE_OPEN_RISK_FRACTION)).toEqual({ qty: 8, limitPrice: 4 });
    // Even a total loss on every share leaves the reserve in cash.
    expect(50 - 8 * 4).toBeGreaterThanOrEqual(LIVE_ACCOUNT_RESERVE);
    // Cash at or under the reserve buys nothing.
    expect(liveOpenQty("long", 4, 3.8, 30, 18, LIVE_OPEN_RISK_FRACTION).qty).toBe(0);
    // A coin's fee is paid on top, so the whole order and its fee leave the reserve.
    const feeLot = { increment: 0.000001, min: 0.000001, priceIncrement: 0.01, feeRate: 0.0025 };
    const fee = liveOpenQty("long", 100, 90, 50, 50, LIVE_OPEN_RISK_FRACTION, feeLot);
    expect(50 - fee.qty * 100 * 1.0025).toBeGreaterThanOrEqual(LIVE_ACCOUNT_RESERVE - 1e-6);
    // A loss limit, when one is passed, still binds: $3 at $0.20 a share is 15, the cash 3.
    expect(liveOpenQty("long", 4, 3.8, 30, 30)).toEqual({ qty: 3, limitPrice: 4 });
  });

  it("sizes a coin in its own lot", () => {
    const lot = { increment: 0.000001, min: 0.001, priceIncrement: 0.1 };
    // $12 above the reserve at $3,000 is 0.004; the risk ($3 at $50 a coin) allows 0.06.
    expect(liveOpenQty("long", 3000, 2950, 30, 30, 0.1, lot)).toEqual({ qty: 0.004, limitPrice: 3000 });
    // A wide stop: the loss limit binds, and a higher step allows more.
    expect(liveOpenQty("long", 3000, 1800, 60, 60, 0.1, lot).qty).toBe(0.005);
    expect(liveOpenQty("long", 3000, 1800, 60, 60, 0.2, lot).qty).toBe(0.01);
    // A coin's stop-limit may fill 2% under the stop, and the fee is paid both
    // ways: the loss there, not at the stop, is what stays within the limit.
    // $100 coin, stop $70: (100 x 1.0025 - 70 x 0.98 x 0.9975) x 0.094275 = $3.00.
    const coinLot = { increment: 0.000001, min: 0.000001, priceIncrement: 0.01, stopGap: 0.02, feeRate: 0.0025 };
    expect(liveOpenQty("long", 100, 70, 30, 30, 0.1, coinLot).qty).toBe(0.094275);
    expect(liveOpenQty("long", 3000, 2950, 30, 30, 0.1, { increment: 0.0001, min: 0.01 }).reason).toMatch(/smallest order costs \$30.00, more than the \$12.00 one trade may use/);
  });

  it("refuses with a reason a small account would meet", () => {
    expect(liveOpenQty("long", 13, 11, 30, 30).reason).toMatch(/One share costs \$13.00, more than the \$12.00 one trade may use \(the cash above the \$18.00 the account keeps\)/);
    expect(liveOpenQty("long", 8, 4.5, 30, 30).reason).toMatch(/per-trade loss limit \(\$3.00 on a \$30.00 account\)/);
    expect(liveOpenQty("short", 20, 21, 30, 30).reason).toMatch(/long only/);
    expect(liveOpenQty("long", 20, null, 30, 30).reason).toMatch(/No protective stop/);
    expect(liveOpenQty("long", 20, 21, 30, 30).reason).toMatch(/No protective stop/);
    expect(liveOpenQty("long", 20, Number.NaN, 30, 30).reason).toMatch(/No protective stop/);
    expect(liveOpenQty("long", 4, 3.8, Number.NaN, 30).reason).toMatch(/equity unreadable/);
  });
});

describe("liveRiskFraction (the agreed step-ups, on trading gains)", () => {
  it("steps from a tenth to a fifth at $15 made, and to a third at $45 made", () => {
    expect(liveRiskFraction(0)).toBe(0.1);
    expect(liveRiskFraction(14.99)).toBe(0.1);
    expect(liveRiskFraction(15)).toBe(0.2);
    expect(liveRiskFraction(44.99)).toBe(0.2);
    expect(liveRiskFraction(45)).toBe(1 / 3);
    expect(liveRiskFraction(-5)).toBe(0.1);
  });

  it("takes the first step when the gain can't be read", () => {
    expect(liveRiskFraction(Number.NaN)).toBe(0.1);
  });
});

describe("crypto symbols", () => {
  it("keys a coin by its pair, whichever way the broker writes it", () => {
    expect(cryptoPair("BTCUSD")).toBe("BTC/USD");
    expect(cryptoPair("BTC/USD")).toBe("BTC/USD");
    expect(cryptoPair("eth-usd")).toBe("ETH/USD");
    expect(isCryptoPair("BTC/USD")).toBe(true);
    expect(isCryptoPair("BRK.B")).toBe(false);
  });

  it("rounds to a lot without float dust", () => {
    expect(floorTo(0.0033333333, 0.000001)).toBe(0.003333);
    expect(floorTo(3000.30030, 0.1)).toBe(3000.3);
    expect(roundTo(2949.96, 0.1)).toBe(2950);
  });
});


describe("dayTradeBlocked", () => {
  it("blocks at three day trades under $25,000, and fails closed on an unreadable count", () => {
    expect(dayTradeBlocked(2, 30)).toBe(false);
    expect(dayTradeBlocked(3, 30)).toBe(true);
    expect(dayTradeBlocked(NaN, 30)).toBe(true);
    expect(dayTradeBlocked(5, 30_000)).toBe(false);
  });
});

describe("nyDay", () => {
  it("dates by New York, not UTC", () => {
    expect(nyDay(Date.parse("2026-11-13T03:00:00Z"))).toBe("2026-11-12");
    expect(nyDay(Date.parse("2026-11-13T14:30:00Z"))).toBe("2026-11-13");
  });
});


describe("scaleSimForLive", () => {
  const T = new Date(Date.parse(LIVE_MIRROR_START) + 60_000).toISOString();
  const s = (over: Partial<SimLine> = {}): SimLine => sim({ openedAt: T, price: 12, stop: 11, qty: 40, ...over });
  const coin = (over: Partial<SimLine> = {}): SimLine =>
    s({ positionId: "c1", symbol: "ETH/USD", assetClass: "crypto", price: 3000, stop: 2950, qty: 0.5, ...over });
  const lots = new Map([["ETH/USD", { increment: 0.000001, min: 0.001, priceIncrement: 0.1 }]]);

  it("sizes a new coin line within the cash above the $18 reserve", () => {
    const r = scaleSimForLive([coin()], [], new Map(), 30, 30, { tradingGain: 0, lots });
    expect(r.lines).toEqual([expect.objectContaining({ positionId: "c1", qty: 0.004, limitPrice: 3000 })]);
    expect(r.refused).toHaveLength(0);
  });

  it("sizes a new stock line in whole shares within the cash above $18, and never pays far over the price (owner, 2026-12-07)", () => {
    const r = scaleSimForLive([s({ price: 4, stop: 3.8 })], [], new Map(), 50, 50, { tradingGain: 0 });
    expect(r.lines).toEqual([expect.objectContaining({ positionId: "p1", qty: 8, limitPrice: 4 })]);
    // One share of a $5 stock: the limit may not exceed the price by more than 2%.
    const one = scaleSimForLive([s({ price: 20, stop: 19 })], [], new Map(), 50, 50, { tradingGain: 0 });
    expect(one.lines[0].qty).toBe(1);
    expect(one.lines[0].limitPrice).toBeLessThanOrEqual(20.4);
    // A stock that costs more than the cash above the reserve is refused with its reason.
    const none = scaleSimForLive([s({ price: 40, stop: 38 })], [], new Map(), 50, 50, { tradingGain: 0 });
    expect(none.lines).toHaveLength(0);
    expect(none.refused[0].reason).toMatch(/One share costs \$40.00, more than the \$32.00 one trade may use/);
  });

  it("sizes two new coin lines in one pass from the cash the first left, keeping the $18 reserve", () => {
    const two = [coin(), coin({ positionId: "c2" })];
    const r = scaleSimForLive(two, [], new Map(), 50, 50, { tradingGain: 0, lots });
    // $32 above the reserve buys 0.010666 of the first; nothing is left for the second.
    expect(r.lines).toEqual([expect.objectContaining({ positionId: "c1", qty: 0.010666 })]);
    expect(r.refused).toHaveLength(1);
    const spent = r.lines.reduce((a, l) => a + l.qty * (l.limitPrice ?? l.price), 0);
    expect(50 - spent).toBeGreaterThanOrEqual(LIVE_ACCOUNT_RESERVE);
  });

  it("holds options until trading has made $45", () => {
    const opt = s({ positionId: "o1", symbol: "AAA261218C00010000", assetClass: "option" });
    expect(scaleSimForLive([opt], [], new Map(), 30, 30, { tradingGain: 10 }).refused[0].reason).toMatch(/Options open once trading has made \$45.00 \(so far \$10.00\)/);
    expect(scaleSimForLive([opt], [], new Map(), 75, 75, { tradingGain: 45 }).refused[0].reason).toMatch(/aren't placed on the live account yet/);
  });

  it("refuses a coin whose lot couldn't be read", () => {
    expect(scaleSimForLive([coin()], [], new Map(), 30, 30, { tradingGain: 0 }).refused[0].reason).toMatch(/order size couldn't be read/);
  });

  it("follows the simulator's exits in proportion, keeping a lone share until the last tranche", () => {
    const m = [line({ targetQty: 1, simQty: 1, stopQty: 1 })];
    const scale = new Map([["p1", 1 / 40]]);
    expect(scaleSimForLive([s({ qty: 20 })], m, scale, 30, 30).lines[0].qty).toBe(1); // half out: round(0.5) keeps 1
    expect(scaleSimForLive([s({ qty: 10 })], m, scale, 30, 30).lines[0].qty).toBe(1); // three quarters out: still 1
    expect(scaleSimForLive([s({ qty: 1 })], m, scale, 30, 30).lines[0].qty).toBe(1); // one share left in the simulator: still 1
  });

  it("follows a coin's exits in its lot", () => {
    const m = [line({ positionId: "c1", symbol: "ETH/USD", targetQty: 0.003325, simQty: 0.003333 })];
    const scale = new Map([["c1", 0.003333 / 0.5]]);
    expect(scaleSimForLive([coin({ qty: 0.25 })], m, scale, 30, 30, { lots }).lines[0].qty).toBe(0.001666);
    expect(scaleSimForLive([coin({ qty: 0.01 })], m, scale, 30, 30, { lots }).lines[0].qty).toBe(0.001); // never under the smallest order
  });

  it("ignores positions opened before the live start", () => {
    expect(scaleSimForLive([s({ openedAt: "2026-11-12T16:00:00.000Z" })], [], new Map(), 30, 30).lines).toEqual([]);
  });
});
