import { describe, expect, it } from "vitest";
import {
  SA1, VARIANT_SA1, VARIANT_SA2, cheapestEligible, modelCloseLimit, modelMark, solveIv, uuidOf, yearsToExpiry, chooseContract, computeInputs, exitTrigger, freshGradeB, gradeOf, hardExitMin, invalidated, ledger, netAt, targetPrice, type Position,
} from "@/lib/brokers/small-account-paper";
import { bsValue, type Quote } from "@/lib/brokers/option-paper-test";
import type { Bar } from "@/lib/types";

// 2026-12-17 is EST: 9:30 AM ET = 14:30Z.
const at = (etMin: number, day = "2026-12-17") => new Date(Date.parse(`${day}T05:00:00Z`) + etMin * 60_000).toISOString();
const bar = (t: string, o: number, h: number, l: number, c: number, v = 1000): Bar => ({ t, o, h, l, c, v }) as Bar;
const dailyUp = (n = 20, prior: Partial<Bar> = {}): Bar[] => {
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) out.push(bar(`2026-11-${String(i + 1).padStart(2, "0")}T05:00:00Z`, 100, 101, 99, 100));
  out[n - 1] = { ...out[n - 1], o: 100, h: 106, l: 100, c: 105, ...prior } as Bar;
  return out;
};
/** Opening range 9:30-9:59 between orLow and 106 (open 105.5, gap up over 105), then bars from 10:00 at `after`. */
const session = (after: number[], open = 105.5, orLow = 105.2): Bar[] => {
  const out: Bar[] = [bar(at(570), open, 106, Math.max(orLow, 105.2), 105.6)];
  for (let m = 571; m < 600; m++) out.push(bar(at(m), 105.5, 105.8, orLow < 105.1 && m === 580 ? orLow : 105.2, 105.5));
  after.forEach((c, i) => out.push(bar(at(600 + i), c, c + 0.1, c - 0.1, c)));
  return out;
};

describe("computeInputs (pre-registration section 2)", () => {
  it("needs 20 prior sessions", () => {
    expect("reason" in computeInputs(dailyUp(19), session([107]))).toBe(true);
  });
  it("waits for a usable bar after the opening range", () => {
    expect(computeInputs(dailyUp(), session([]))).toEqual({ reason: "opening range not complete in usable bars yet" });
  });
  it("scores a bullish day: prior close over the average, strong prior close, break of the range, over VWAP, gap up held", () => {
    const x = computeInputs(dailyUp(), session([107, 107.5]));
    if ("reason" in x) throw new Error(x.reason);
    expect([x.d1, x.d2, x.i1, x.i2, x.i3]).toEqual([1, 1, 1, 1, 1]);
    expect(x.gap).toBe(1);
    expect(x.gapFilled).toBe(false);
    expect(gradeOf(x)).toEqual({ grade: "A", dir: 1 });
  });
  it("reads a gap up that touched the prior close as filled (I3 -1)", () => {
    const x = computeInputs(dailyUp(), session([105.5], 105.5, 104.9));
    if ("reason" in x) throw new Error(x.reason);
    expect(x.gapFilled).toBe(true);
    expect(x.i3).toBe(-1);
    expect(x.i1).toBe(0);
  });
  it("D2 is 0 when the prior close is up but in the bottom half of its range", () => {
    const x = computeInputs(dailyUp(20, { o: 100, h: 110, l: 99, c: 101 }), session([107]));
    if ("reason" in x) throw new Error(x.reason);
    expect(x.d2).toBe(0);
  });
});

describe("gradeOf (section 3)", () => {
  it("A: D1 and D2 agree and two of three intraday inputs agree", () => {
    expect(gradeOf({ d1: -1, d2: -1, i1: -1, i2: 0, i3: -1 })).toEqual({ grade: "A", dir: -1 });
  });
  it("B: all three intraday agree, the daily inputs not opposed", () => {
    expect(gradeOf({ d1: 0, d2: 1, i1: 1, i2: 1, i3: 1 })).toEqual({ grade: "B", dir: 1 });
    expect(gradeOf({ d1: -1, d2: 0, i1: 1, i2: 1, i3: 1 })).toBeNull();
  });
  it("no trade otherwise", () => {
    expect(gradeOf({ d1: 1, d2: -1, i1: 1, i2: 1, i3: 0 })).toBeNull();
    expect(gradeOf({ d1: 0, d2: 0, i1: 0, i2: 0, i3: 0 })).toBeNull();
  });
});

describe("freshGradeB", () => {
  const B = { grade: "B" as const, dir: 1 as const };
  it("the same direction needs a pass that was not Grade B that way", () => {
    expect(freshGradeB(1, 1, [B, B])).toBe(false);
    expect(freshGradeB(1, 1, [B, null, B])).toBe(true);
    expect(freshGradeB(1, 1, [{ grade: "A", dir: 1 }])).toBe(true);
  });
  it("the opposite direction is its own signal", () => {
    expect(freshGradeB(-1, 1, [])).toBe(true);
  });
});

const pos = (over: Partial<Position>, fills: { buy?: [string, number]; sell?: [string, number] }[]): Position => ({
  id: "p", day: "2026-12-17", grade: "B", dir: 1, symbol: "S", expiry: "2026-12-17", strike: 1, entryOrderId: null, entryCid: "c", entryLimit: 0.15, entrySentAt: 0, entryDone: true,
  firstFillAt: null, inputs: {} as never, isAdd: false, addTo: null, closed: false,
  contracts: fills.map((f, i) => ({ n: i + 1, symbol: "S", target: 6, stopNet: -6, buy: f.buy ? { day: f.buy[0], price: f.buy[1], qty: 1 } : null, sell: f.sell ? { day: f.sell[0], price: f.sell[1], qty: 1 } : null, targetOrderId: null, exitOrderId: null, exitSentAt: null, exitSends: 0, exitReason: null, triggerBid: null })),
  ...over,
});

describe("ledger (sections 1.2-1.6, T+1, no GFV)", () => {
  it("starts at $38.87 with a 50% slot", () => {
    const l = ledger([], "2026-12-17");
    expect(l.settledAtOpen).toBe(38.87);
    expect(l.available).toBe(38.87);
  });
  it("same-day proceeds are unsettled; the second trade gets only the unused half", () => {
    const l = ledger([pos({}, [{ buy: ["2026-12-17", 0.19], sell: ["2026-12-17", 0.25] }])], "2026-12-17");
    expect(l.settledAtOpen).toBe(38.87);
    expect(l.spentToday).toBe(19.06);
    expect(l.available).toBe(19.81);
    expect(l.unsettled).toBe(24.94);
  });
  it("a Friday sale settles Monday; a Dec 24 sale settles Dec 28", () => {
    const fri = [pos({ day: "2026-12-18" }, [{ buy: ["2026-12-18", 0.19], sell: ["2026-12-18", 0.25] }])];
    expect(ledger(fri, "2026-12-21").settledAtOpen).toBe(r(38.87 - 19.06 + 24.94));
    const xmas = [pos({ day: "2026-12-24" }, [{ buy: ["2026-12-24", 0.19], sell: ["2026-12-24", 0.25] }])];
    expect(ledger(xmas, "2026-12-28").unsettled).toBe(0);
    expect(ledger(xmas, "2026-12-24").unsettled).toBe(24.94);
  });
  it("reserves a pending entry", () => {
    expect(ledger([], "2026-12-17", 15.12).available).toBe(23.75);
  });
});
const r = (x: number) => Math.round(x * 100) / 100;

describe("net, target and stop arithmetic (section 6)", () => {
  it("net includes the $0.12 round trip", () => {
    expect(netAt(0.15, 0.21)).toBe(5.88);
    expect(netAt(0.15, 0.09)).toBe(-6.12);
  });
  it("target is the lowest cent whose net reaches the target", () => {
    expect(targetPrice(0.15, 6)).toBe(0.22);
    expect(netAt(0.15, targetPrice(0.15, 6))).toBeGreaterThanOrEqual(6);
    expect(targetPrice(0.15, 12)).toBe(0.28);
  });
  it("exit order: invalidation, backstop, premium stop, hard, stall", () => {
    const base = { entry: 0.19, bid: 0.18, stopNet: -6, spyInvalid: false, nowMin: 700, hardMin: 930, stallDue: false };
    expect(exitTrigger(base)).toBeNull();
    expect(exitTrigger({ ...base, bid: 0.13 })).toBe("stop-premium");
    expect(exitTrigger({ ...base, bid: 0.08 })).toBe("backstop");
    expect(exitTrigger({ ...base, spyInvalid: true, bid: 0.13 })).toBe("stop-invalidation");
    expect(exitTrigger({ ...base, nowMin: 930, stallDue: true })).toBe("hard");
    expect(exitTrigger({ ...base, stallDue: true })).toBe("stall");
    expect(exitTrigger({ ...base, stopNet: 0, bid: 0.19 })).toBe("stop-breakeven");
    expect(exitTrigger({ ...base, bid: null, stallDue: true })).toBe("stall");
  });
  it("SPY invalidation mirrors for puts", () => {
    const e = { orHigh: 106, orLow: 104.5, priorClose: 105, i3: 1 as const, gap: 1 as const };
    expect(invalidated(1, e, 104.9)).toBe(true);
    expect(invalidated(1, { ...e, i3: -1 }, 104.9)).toBe(false);
    expect(invalidated(1, e, 104.4)).toBe(true);
    expect(invalidated(-1, { ...e, i3: -1, gap: -1 }, 105.1)).toBe(true);
    expect(invalidated(-1, e, 106.1)).toBe(true);
  });
  it("hard exit 3:30 PM, 12:30 PM on the Dec 24 early close", () => {
    expect(hardExitMin("2026-12-17")).toBe(SA1.hardExitMin);
    expect(hardExitMin("2026-12-24")).toBe(12 * 60 + 30);
  });
});

describe("chooseContract (section 5)", () => {
  const q = (strike: number, bid: number, ask: number, expiry = "2026-12-17", volume = 1000): Quote => ({
    symbol: `SPY${expiry.slice(2).replace(/-/g, "")}C${String(strike * 1000).padStart(8, "0")}`, strike, expiry, type: "call", bid, ask, delta: null, iv: null, volume,
  });
  const oi = (qs: Quote[]) => new Map(qs.map((x) => [x.symbol, 500]));
  it("takes the strike nearest the money within the all-in budget that passes v2's checks", () => {
    const qs = [q(716, 0.9, 0.92), q(720, 0.2, 0.21), q(721, 0.14, 0.15), q(722, 0.1, 0.11)];
    const { pick, candidates } = chooseContract(qs, oi(qs), 1, 715.8, 19.43, ["2026-12-17"], new Set());
    expect(pick?.strike).toBe(721);
    expect(pick?.cost).toBe(15.12);
    expect(candidates[0].reason).toMatch(/over budget/);
  });
  it("logs each block: bid 0, wide spread, thin volume, unknown open interest, held elsewhere; then the next expiry", () => {
    const qs = [q(721, 0, 0.15), q(722, 0.1, 0.15), q(723, 0.1, 0.11, "2026-12-17", 10), q(724, 0.1, 0.11), q(725, 0.08, 0.09), q(728, 0.1, 0.11, "2026-12-18")];
    const o = oi(qs); o.delete(qs[3].symbol);
    const { pick, candidates } = chooseContract(qs, o, 1, 715.8, 19.43, ["2026-12-17", "2026-12-18"], new Set([qs[4].symbol]));
    expect(candidates.map((c) => c.reason ?? "ok")).toEqual([
      "bid 0", "spread 33.3% not under 20%", "volume 10 under 50", "open interest unknown under 100", "held outside this test (shared paper account)", "ok",
    ]);
    expect(pick?.expiry).toBe("2026-12-18");
  });
});

describe("uuidOf and cheapestEligible", () => {
  it("gives a stable uuid per logical id", () => {
    expect(uuidOf("sa1-2026-12-17-p1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidOf("sa1-2026-12-17-p1")).toBe(uuidOf("sa1-2026-12-17-p1"));
    expect(uuidOf("sa1-2026-12-17-p1")).not.toBe(uuidOf("sa1-2026-12-17-p2"));
  });
  it("is the cheapest contract that passes every check but the budget", () => {
    const mk = (symbol: string, bid: number, ask: number, volume = 1000): Quote => ({ symbol, strike: 1, expiry: "2026-12-17", type: "call", bid, ask, delta: null, iv: null, volume });
    const qs = [mk("A", 0, 0.01), mk("B", 0.3, 0.31), mk("C", 0.2, 0.21, 5)];
    expect(cheapestEligible(qs, new Map(qs.map((q) => [q.symbol, 500])), new Set())).toBe(31.12);
  });
});

describe("SA2 section 6A: the modeled mark", () => {
  it("SA2 is frozen at 0a89ddd9 and writes xsb_ rows; SA1 is manage-only with its own ids", () => {
    expect(VARIANT_SA2.preregSha256).toBe("0a89ddd935f3eb5b32c83c62c6ec392da2f899f67da55fd8bdfdbfe4bfdce012");
    expect([VARIANT_SA2.prefix, VARIANT_SA2.stopMark, VARIANT_SA2.newEntries]).toEqual(["xsb", "model", true]);
    expect([VARIANT_SA1.prefix, VARIANT_SA1.stopMark, VARIANT_SA1.newEntries, VARIANT_SA1.preregSha256]).toEqual(["xsa", "quote", false, SA1.preregSha256]);
    // SA1's position ids are unchanged; SA2's live in their own namespace.
    expect(uuidOf("sa1-2026-12-18-p1")).toBe(uuidOf("sa1-2026-12-18-p1", "EXP-OPT SA1"));
    expect(uuidOf("x", VARIANT_SA2.tag)).not.toBe(uuidOf("x"));
  });

  it("time to expiry runs to 4:00 PM ET in 365-day years, across standard and daylight time", () => {
    // 2026-12-17 (EST): 4:00 PM ET = 21:00Z; 6.5 hours before.
    expect(yearsToExpiry("2026-12-17", Date.parse("2026-12-17T14:30:00Z"))).toBeCloseTo(6.5 / (365 * 24), 12);
    // 2026-07-17 (EDT): 4:00 PM ET = 20:00Z.
    expect(yearsToExpiry("2026-07-17", Date.parse("2026-07-17T20:00:00Z"))).toBe(0);
    expect(yearsToExpiry("2026-12-17", Date.parse("2026-12-17T21:00:01Z"))).toBeLessThan(0);
  });

  it("solves the volatility back from a Black-Scholes price (calls and puts)", () => {
    const y = 4 / (365 * 24);
    for (const [type, k] of [["call", 721], ["put", 710], ["call", 714]] as const) {
      const price = bsValue(type, 715.8, k, y, 0.18)!;
      expect(solveIv(type, 715.8, k, y, price)).toBeCloseTo(0.18, 6);
    }
  });

  it("cannot solve at or under intrinsic, with no time left, or on bad input", () => {
    const y = 4 / (365 * 24);
    expect(solveIv("call", 721.9, 721, y, 0.15)).toBeNull();
    expect(solveIv("call", 715.8, 721, 0, 0.15)).toBeNull();
    expect(solveIv("call", 715.8, 721, -y, 0.15)).toBeNull();
    expect(solveIv("call", Number.NaN, 721, y, 0.15)).toBeNull();
    expect(solveIv("call", 715.8, 721, y, 0)).toBeNull();
    expect(solveIv("put", 715.8, 721, y, 800)).toBeNull();
  });

  it("the mark needs a SPY price and time left", () => {
    expect(modelMark("call", null, 721, 0.001, 0.2)).toBeNull();
    expect(modelMark("call", 715, 721, 0, 0.2)).toBeNull();
    expect(modelMark("call", 715, 721, 0.0006, 0.21)).toBeGreaterThan(0);
  });

  it("the close limit is max($0.01, min(bid, model) - $0.02), from whichever exists", () => {
    expect(modelCloseLimit(0.14, 0.09)).toBe(0.07);
    expect(modelCloseLimit(0.06, 0.12)).toBe(0.04);
    expect(modelCloseLimit(null, 0.09)).toBe(0.07);
    expect(modelCloseLimit(0.05, null)).toBe(0.03);
    expect(modelCloseLimit(0.02, 0.5)).toBe(0.01);
    expect(modelCloseLimit(null, null)).toBe(0.01);
    expect(modelCloseLimit(Number.NaN, 0.1)).toBe(0.08);
  });
});

