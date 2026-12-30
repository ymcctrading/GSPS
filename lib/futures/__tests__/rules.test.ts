/**
 * The approved rule table's worked examples, on made-up prices. Row numbers
 * (R, D, A, AT) are the table's. ref: SRC-047.
 */

import { describe, expect, it } from "vitest";
import { FUTURES_CONTRACTS } from "@/lib/instruments/spec";
import { FuturesPrices, PracticeAccount } from "../account";
import { dayNumber, weekdaysLeft } from "../calendar";
import { nSeries, PreparedContract, trueRanges, unitContracts, type System } from "../contract";
import { FUTURES_MARKETS, type FuturesMarketSpec } from "../markets";
import { PreparedMarket } from "../preparedMarket";
import { Trade } from "../trade";
import { madeUpMarket, weekday } from "./madeUp";

type Row = [open: number, high: number, low: number, close: number];
type Hour = [open: number, high: number, low: number];

/** Equal days whose true range, and so N, is exactly `width`. */
const flat = (count: number, high: number, width: number): Row[] =>
  Array.from({ length: count }, () => [high - width / 2, high, high - width, high - width / 2]);

const CRUDE = flat(70, 28.29, 1.2); // 20-day and 55-day breakout at 28.30, N 1.20
// One losing breakout long ago, then flat, so System 1 has an answer on record.
const AFTER_LOSS: Row[] = [...flat(30, 28.29, 1.2), [28.2, 28.4, 25, 27.7], ...flat(400, 28.29, 1.2)];

const testMarket = (symbol = "CL", closeGroup = symbol, looseGroup = symbol): FuturesMarketSpec => ({
  symbol, dollarsPerPoint: 1000, tick: 0.01, closeGroup, looseGroup,
});

function month(rows: Row[], hours: Record<number, Hour[]> = {}, more: { name?: string; lastTrade?: string; volume?: number } = {}) {
  const sessions = rows.map((_, i) => weekday(i));
  return {
    name: more.name ?? "A",
    sessions,
    open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]),
    low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]),
    volume: rows.map(() => more.volume ?? 1000),
    hours: rows.map((_, i) =>
      hours[i] ? hours[i].map(([open, high, low], k) => ({ hour: dayNumber(sessions[i]) * 24 + k, open, high, low })) : null,
    ),
    lastTrade: more.lastTrade ?? weekday(rows.length + 300),
  };
}

type TestMarket = { spec: FuturesMarketSpec; contracts: ReturnType<typeof month>[] };

/** Runs every session and leaves open trades open. */
function play(markets: TestMarket[], system: System, startEquity?: number) {
  const account = new PracticeAccount(new FuturesPrices(markets), { system, startEquity });
  for (const date of account.calendar) account.runSession(date);
  return account;
}

function crude(system: System, days: Row[], hours: Hour[][] = [], base = system === "S1" ? AFTER_LOSS : CRUDE) {
  const byDay = Object.fromEntries(hours.map((h, k) => [base.length + k, h]));
  return play([{ spec: testMarket(), contracts: [month([...base, ...days], byDay)] }], system);
}

const round = (x: number) => Number(x.toFixed(6));
const fills = (a: PracticeAccount, symbol = "CL") => a.held.get(symbol)?.trade.units.map((u) => round(u.fill)) ?? [];
const stops = (a: PracticeAccount, symbol = "CL") => a.held.get(symbol)?.trade.units.map((u) => round(u.stop)) ?? [];

describe("N and unit size", () => {
  it("reproduces the heating oil unit: 16.88 cut to 16 contracts, and 1 for a small account (AT-03 to AT-05)", () => {
    expect(unitContracts(1_000_000, 0.0141, 42_000)).toBe(16);
    expect(unitContracts(100_000, 0.0141, 42_000)).toBe(1);
    expect(unitContracts(1_000_000, NaN, 42_000)).toBe(0);
  });

  it("uses the largest of the three ranges, then smooths over 20 days (R-04, R-05)", () => {
    expect(trueRanges([10, 12, 9], [8, 11, 8], [9, 11.5, 8.5])).toEqual([2, 3, 3.5]);
    const n = nSeries([...Array(20).fill(2), 4]);
    expect(n[18]).toBeNaN();
    expect(n[19]).toBe(2);
    expect(n[20]).toBeCloseTo((19 * 2 + 4) / 20, 12);
  });

  it("changes N on Mondays only (R-09)", () => {
    const c = new PreparedContract(month([...flat(25, 28, 1), ...flat(10, 29, 3)]), testMarket());
    for (let i = 25; i < 35; i++) expect(c.mondayN[i]).toBe(c.n[i - (i % 5) - 1]);
  });
});

describe("entries, adds and stops", () => {
  const ladder = (side: "long" | "short", quoted: number[]) => {
    const trade = new Trade(side, 1.2, "2010-01-04", 0.01);
    const s = side === "long" ? 1 : -1;
    for (const x of quoted) trade.addUnit(s * x, 1, "2010-01-04");
    return trade.units.map((u) => round(s * u.stop));
  };

  it("moves every stop to 27.70 with four crude units on, and mirrors for a short (AT-09, AT-17)", () => {
    expect(ladder("long", [28.3, 28.9])).toEqual([26.5, 26.5]);
    expect(ladder("long", [28.3, 28.9, 29.5, 30.1])).toEqual([27.7, 27.7, 27.7, 27.7]);
    expect(ladder("short", [28.3, 27.7, 27.1, 26.5])).toEqual([28.9, 28.9, 28.9, 28.9]);
  });

  it("gives a unit filled on a gap its own stop (AT-10)", () => {
    expect(ladder("long", [28.3, 28.9, 29.5, 30.8])).toEqual([27.7, 27.7, 27.7, 28.4]);
  });

  it("fills one tick past the trigger, and measures the next add from that fill (R-22, D-13, AT-08)", () => {
    const a = crude("S2", [[28, 28.92, 27.95, 28.9]]);
    expect(fills(a)).toEqual([28.31, 28.92]);
    expect(stops(a)).toEqual([26.51, 26.52]);
  });

  it("puts adds and stops at the first real price at or past the level: buys up, sells down (section 8)", () => {
    const long = new Trade("long", 2.5, "2010-01-04", 0.1);
    long.addUnit(310, 1, "2010-01-04");
    expect([long.nextAdd, long.stopPrice(long.units[0])]).toEqual([311.3, 305]);
    long.addUnit(311.3, 1, "2010-01-04");
    expect(long.units.map((u) => long.stopPrice(u))).toEqual([306.2, 306.3]); // 306.25 rounds down
    const short = new Trade("short", 2.5, "2010-01-04", 0.1);
    short.addUnit(-310, 1, "2010-01-04");
    short.shift(-0.05, 0.1);
    expect([-short.nextAdd, -short.stopPrice(short.units[0])]).toEqual([308.8, 315.1]); // sells 308.80, buys 315.05
  });

  it("leaves a level that is already a real price where it is, in every market", () => {
    for (const { tick } of FUTURES_MARKETS) {
      for (let k = 3000; k < 3200; k++) {
        const price = Number((k * tick).toFixed(10));
        const trade = new Trade("long", 2 * tick, "2010-01-04", tick);
        trade.addUnit(price, 1, "2010-01-04"); // N is two ticks: the add is one tick up, the stop four down
        expect(trade.nextAdd).toBe(Number(((k + 1) * tick).toFixed(10)));
        expect(trade.stopPrice(trade.units[0])).toBe(Number(((k - 4) * tick).toFixed(10)));
      }
    }
  });

  it("needs one tick beyond the high, no more (R-17)", () => {
    expect(fills(crude("S2", [[28, 28.29, 27.95, 28.2]]))).toEqual([]);
    expect(fills(crude("S2", [[28, 28.3, 27.95, 28.2]]))).toEqual([28.31]);
  });

  it("enters at the open when price gaps past the level (R-16, AT-18)", () => {
    expect(fills(crude("S2", [[28.5, 28.55, 28.4, 28.5]]))).toEqual([28.5]);
  });

  it("uses Monday's N for later adds and never resizes a held unit (D-06)", () => {
    const calm: Row[] = Array.from({ length: 8 }, () => [28.3, 28.6, 28.25, 28.5]);
    const a = crude("S2", [[28, 28.35, 27.95, 28.3], ...calm, [28.5, 28.95, 28.4, 28.9]]);
    const { trade, month: held } = a.held.get("CL")!;
    const n = held.mondayN.at(-1)!;
    expect(n).toBeLessThan(1.1);
    expect(trade.units[1].fill).toBeCloseTo(Math.ceil((28.31 + 0.5 * n) * 100) / 100 + 0.01, 9);
    expect(trade.units[0].stop).toBeCloseTo(28.31 - 2.4 + 0.5 * n, 9);
    expect(trade.units.map((u) => u.contracts)).toEqual([8, unitContracts(1_000_000, n, 1000)]);
    expect(trade.units[1].contracts).toBeGreaterThan(8);
  });
});

describe("the skip rule", () => {
  it("makes System 1 wait until a breakout has finished; System 2 doesn't wait (A7, D-16)", () => {
    const day: Row = [28, 28.35, 27.95, 28.3];
    const waiting = crude("S1", [day], [], CRUDE);
    expect(waiting.held.size).toBe(0);
    expect(waiting.refusals.map((r) => r.reason)).toEqual(["no_finished_breakout"]);
    expect(fills(crude("S1", [day]))).toEqual([28.31]);
    expect(fills(crude("S2", [day]))).toEqual([28.31]);
  });

  it("skips the 20-day breakout after a winner, then enters at the 55-day one (R-18, R-20, AT-21)", () => {
    const up: Row[] = [[28.2, 28.6, 28.1, 28.5], ...Array.from({ length: 12 }, (_, k): Row => [28.5 + k, 29.3 + k, 28.4 + k, 29.2 + k])];
    const top = up.at(-1)![1];
    const base: Row[] = [...up, [up.at(-1)![3], up.at(-1)![3], 30, 33.2], ...Array.from({ length: 25 }, (): Row => [33.2, 33.6, 32.9, 33.3])];
    const skipped = crude("S1", [...base, [33.3, 33.7, 33.2, 33.65]]);
    expect(skipped.held.size).toBe(0);
    expect(skipped.refusals.at(-1)!.reason).toBe("last_breakout_won");
    const failsafe = crude("S1", [...base, [33.3, 33.7, 33.2, 33.65], [top - 0.5, top + 0.02, top - 0.6, top]]);
    expect(fills(failsafe)).toEqual([round(top + 0.02)]);
  });
});

describe("the record of finished breakouts", () => {
  it("judges an open breakout at its month's deadline, never at the last price in the data", () => {
    const rows: Row[] = [...CRUDE, [28, 28.4, 27.95, 28.3], [28.3, 28.6, 28.2, 28.5]];
    const end = rows.length + 20; // too far ahead for a roll while it still has prices
    const market = new PreparedMarket(testMarket(), [
      month(rows, {}, { name: "STOPS", lastTrade: weekday(end) }),
      month(flat(end + 5, 28.2, 1), {}, { name: "GOES ON", volume: 1 }),
    ]);
    // The first month has no more prices, but nobody could know that before its deadline.
    expect(market.lastBreakout(weekday(end - 1), Infinity)).toBeNull();
    expect(market.lastBreakout(weekday(end), Infinity)).toEqual({ side: "long", won: true });
  });
});

describe("exits", () => {
  it("counts a system exit touched in the hour of entry (A5)", () => {
    const base = [...AFTER_LOSS, ...Array.from({ length: 21 }, (): Row => [28, 28.1, 27.9, 28])];
    for (const system of ["S1", "S2"] as const) {
      const a = crude(system, [[28, 28.4, 27.5, 28.3]], [], base);
      expect(a.closedUnits.map((t) => [t.reason, round(t.exit)])).toEqual([["channel_same_bar", 27.88]]);
    }
  });

  it("counts a stop raised above the hour's low (D-11)", () => {
    const a = crude("S2", [[28, 30.2, 27.65, 30.1]]);
    expect(a.closedUnits.map((t) => t.reason)).toEqual(Array(4).fill("stop_same_bar"));
  });

  it("takes both breakouts of an outside day, in the order they came (AT-28)", () => {
    const a = crude("S1", [[28, 28.4, 26.9, 27]], [[[28, 28.4, 28], [28.2, 28.25, 27], [27, 27.1, 26.95]]]);
    expect(a.closedUnits.map((t) => [t.side, round(t.exit)])).toEqual([["long", 27.07]]);
    expect(a.held.get("CL")!.trade.side).toBe("short");
  });

  it("fills nothing in a locked hour, and uses the next hour that trades (A6, D-17)", () => {
    expect(fills(crude("S2", [[29, 29, 29, 29]]))).toEqual([]);
    expect(fills(crude("S2", [[28, 29.3, 28, 29.2]], [[[29, 29, 29], [29.1, 29.3, 29.05]]]))).toEqual([29.1]);
    const fall: Row[] = [[28, 28.35, 27.95, 28.3], [25, 25, 25, 25]];
    expect(crude("S2", fall).closedUnits).toEqual([]);
    expect(crude("S2", [...fall, [24, 24.5, 23.8, 24.1]]).closedUnits[0].exit).toBe(24);
  });
});

describe("limits and the account", () => {
  const jump: Row = [28, 30.2, 27.95, 30.2];
  const related = (symbols: string, last: Row[] = [jump]) =>
    [...symbols].map((s) => ({ spec: testMarket(s, "x", "x"), contracts: [month([...CRUDE, ...last])] }));

  it("holds 6 units in closely related markets, strongest first, then the next (R-10, A11)", () => {
    const markets = related("ABC");
    // C has risen most over three months, then B.
    markets[1].contracts = [month([...CRUDE.slice(0, 8).map((r) => r.map((x) => x - 0.5) as Row), ...CRUDE.slice(8), jump])];
    markets[2].contracts = [month([...CRUDE.slice(0, 8).map((r) => r.map((x) => x - 1) as Row), ...CRUDE.slice(8), jump])];
    const a = play(markets, "S2");
    expect([...a.held].map(([s, h]) => [s, h.trade.units.length])).toEqual([["C", 4], ["B", 2]]);
    expect(a.refusals.some((r) => r.symbol === "A" && r.reason === "cap_close")).toBe(true);
  });

  it("drops a refused add for good, moves no stop, and measures the next from the missed level (A4)", () => {
    const a = play(related("AB"), "S2");
    const { trade } = a.held.get("B")!;
    expect([trade.units.length, trade.skippedAdds, trade.canAdd]).toEqual([2, 2, false]);
    expect(stops(a, "B")).toEqual([26.51, 26.52]);
    expect(trade.nextAdd).toBeCloseTo(28.92 + 3 * 0.6, 9);
  });

  it("logs a unit too small to trade (R-08)", () => {
    const a = play([{ spec: testMarket(), contracts: [month([...CRUDE, jump])] }], "S2", 100_000);
    expect(a.held.size).toBe(0);
    expect(a.refusals.map((r) => r.reason)).toEqual(["zero_contracts"]);
  });

  it("cuts the account by 20% on closed losses of 100,000, 180,000 and 244,000 (AT-12, AT-16, D-10)", () => {
    const a = new PracticeAccount(new FuturesPrices([{ spec: testMarket(), contracts: [month(CRUDE)] }]), { system: "S2" });
    a.runSession(a.calendar[0]);
    const sizes = [99_999, 100_000, 180_000, 244_000, 0].map((loss, i) => {
      a.closed = 1_000_000 - loss;
      a.runSession(a.calendar[i + 1]);
      return Math.round(a.accountSize);
    });
    expect(sizes).toEqual([1_000_000, 800_000, 640_000, 512_000, 1_000_000]);
  });

  it("ignores open losses for size, and resets to closed equity in January (A2)", () => {
    const rows = [...CRUDE, [28, 28.35, 27.95, 28.3], ...flat(200, 28.5, 1)] as Row[];
    const a = play([{ spec: testMarket(), contracts: [month(rows)] }], "S2");
    const newYear = a.days.findIndex((d) => d.date >= "2011");
    expect(a.days[newYear].accountSize).toBe(a.days[newYear - 1].closed);
    expect(a.days[newYear - 1].equity).not.toBe(a.days[newYear - 1].closed);
  });
});

describe("rolls", () => {
  const held: Row[] = [[28, 28.4, 27.95, 28.3], ...Array.from({ length: 5 }, (): Row => [28.3, 28.5, 28, 28.4])];
  const rows = [...CRUDE, ...held];
  const lifted = rows.map((r) => r.map((x) => x + 2) as Row);
  const run = (newer: Row[], left: number) =>
    play([{
      spec: testMarket(),
      contracts: [
        month(rows, {}, { name: "OLD", lastTrade: weekday(rows.length - 1 + left) }),
        month(newer, {}, { name: "NEW", volume: 900 }),
      ],
    }], "S2");

  it("rolls when the new month would hold the same side, moving the stop by the gap (R-34, D-15)", () => {
    const a = run(lifted, 10);
    expect(a.held.get("CL")!.month.name).toBe("NEW");
    expect(stops(a)).toEqual([round(28.31 - 2.4 + 2)]);
    expect(run(lifted, 16).rolls).toEqual([]);
  });

  it("doesn't roll otherwise, and closes with 3 weekdays left (R-34, A12)", () => {
    const never = flat(rows.length, 30.29, 1.2);
    expect(run(never, 4).held.get("CL")!.month.name).toBe("OLD");
    expect(run(never, 3).closedUnits.map((t) => [t.reason, round(t.exit)])).toEqual([["expiry_not_rolled", 28.39]]);
  });

  it("neither rolls nor closes a locked month until its deadline day (A6)", () => {
    const locked: Row[] = [...CRUDE, ...held.slice(0, 2), ...Array.from({ length: 4 }, (): Row => [28.4, 28.4, 28.4, 28.4])];
    const run = (left: number) =>
      play([{ spec: testMarket(), contracts: [month(locked, {}, { lastTrade: weekday(locked.length - 1 + left) })] }], "S2");
    expect([3, 1, 0].map((left) => run(left).held.size)).toEqual([1, 1, 0]);
  });

  it("counts weekdays to the deadline", () => {
    expect(weekdaysLeft("2010-12-24", "2010-12-31")).toBe(5);
    expect(weekdaysLeft("2010-12-31", "2010-12-31")).toBe(0);
    expect(weekdaysLeft("2011-01-03", "2010-12-31")).toBeLessThan(0);
  });
});

describe("whole runs", () => {
  it.each(["S1", "S2"] as const)("%s never looks ahead: cutting the prices changes nothing before the cut", (system) => {
    const markets = ["CL", "HO", "GC", "ZB"].map((s) => madeUpMarket(s, 7));
    const full = new PracticeAccount(new FuturesPrices(markets), { system }).run();
    for (const at of [200, 330]) {
      const cut = full.calendar[at];
      const until = markets.map(({ spec, contracts }) => ({
        spec,
        contracts: contracts.filter((c) => c.sessions[0] <= cut).map((c) => {
          const k = c.sessions.filter((d) => d <= cut).length;
          return {
            ...c,
            sessions: c.sessions.slice(0, k), open: c.open.slice(0, k), high: c.high.slice(0, k), low: c.low.slice(0, k),
            close: c.close.slice(0, k), volume: c.volume.slice(0, k), hours: c.hours?.slice(0, k),
          };
        }),
      }));
      const part = new PracticeAccount(new FuturesPrices(until), { system });
      for (const date of part.calendar) part.runSession(date);
      expect(part.days).toEqual(full.days.slice(0, at + 1));
      expect(part.closedUnits).toEqual(full.closedUnits.filter((t) => t.exitDate <= cut));
    }
  });
});

describe("the markets", () => {
  it("are the 19 approved, with the related groups (R-02, D-07, D-08)", () => {
    expect(FUTURES_MARKETS.map((m) => m.symbol).sort()).toEqual(
      ["6B", "6C", "6E", "6J", "6S", "CC", "CL", "CT", "ES", "GC", "HG", "HO", "KC", "RB", "SB", "SI", "SR3", "ZB", "ZN"],
    );
    const groups = (key: "closeGroup" | "looseGroup") => {
      const names = [...new Set(FUTURES_MARKETS.map((m) => m[key]))];
      return names.map((g) => FUTURES_MARKETS.filter((m) => m[key] === g).map((m) => m.symbol)).filter((g) => g.length > 1);
    };
    expect(groups("closeGroup")).toEqual([["ZB", "ZN"], ["6E", "6S"], ["GC", "SI"], ["CL", "HO", "RB"]]);
    expect(groups("looseGroup")).toEqual([["GC", "SI", "HG"]]);
  });

  it("agree with the app's contract list wherever both name a market", () => {
    let shared = 0;
    for (const m of FUTURES_MARKETS) {
      const other = FUTURES_CONTRACTS.find((c) => c.root === m.symbol);
      if (!other) continue;
      shared += 1;
      expect([m.symbol, m.dollarsPerPoint, m.tick]).toEqual([m.symbol, other.multiplier, other.tickSize]);
    }
    expect(shared).toBeGreaterThan(5);
  });
});
