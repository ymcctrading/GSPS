import { describe, expect, it } from "vitest";
import type { ContractMonth } from "../contract";
import { addDays, businessDayFrom } from "../contractMonths";
import { FUTURES_MARKETS } from "../markets";
import { marketReadiness } from "../readiness";

const CL = FUTURES_MARKETS.find((m) => m.symbol === "CL")!;

/** Business days to 2026-12-01, closing at the given prices, each day 1.00 from high to low. */
function made(closes: number[], name = "CLG2027"): ContractMonth {
  const sessions: string[] = [];
  let d = "2026-12-01";
  while (sessions.length < closes.length) {
    if (businessDayFrom(d) === d) sessions.unshift(d);
    d = addDays(d, -1);
  }
  return {
    name,
    sessions,
    open: closes,
    high: closes.map((x) => x + 0.5),
    low: closes.map((x) => x - 0.5),
    close: closes,
    volume: closes.map(() => 1000),
    lastTrade: "2027-01-20",
  };
}
const ready = (contracts: ContractMonth[]) => marketReadiness(CL, contracts, "2026-12-02", "2026-12-01");

describe("a market going into the coming session", () => {
  // Flat, a rise that breaks out, a fall back through the 2N stop, then flat.
  const closes = [...Array(40).fill(70), 71, 72, 73, 70, 67, ...Array(30).fill(67)];

  it("has N, both sides' levels and a skip answer", () => {
    const r = ready([made(closes)]);
    expect([r.system1, r.system2]).toEqual([null, null]);
    expect(r.long!.contract).toBe("CLG2027");
    expect(r.long!.n).toBeGreaterThan(0);
    expect(r.long!.entry20).toBe(67.51);
    expect(r.long!.entry55).toBe(73.51);
    expect(r.long!.exit10).toBe(66.49);
    expect(r.short!.entry20).toBe(66.49);
    expect(r.short!.exit20).toBe(67.51);
    expect(r.lastBreakout).not.toBeNull();
  });

  it("uses the last finished day in the levels", () => {
    const month = made(closes);
    month.high[month.high.length - 1] = 69;
    expect(ready([month]).long!.entry20).toBe(69.01);
  });

  it.each([
    ["no_prices", []],
    ["too_little_history", [made(Array(63).fill(70))]],
    ["no_n", [{ ...made(Array(70).fill(70)), high: Array(70).fill(70), low: Array(70).fill(70) }]],
  ] as const)("says %s", (reason, contracts) => {
    const r = ready([...contracts]);
    expect([r.system1, r.system2]).toEqual([reason, reason]);
  });

  it("says when prices have stopped coming", () => {
    const r = marketReadiness(CL, [made(closes)], "2026-12-03", "2026-12-02");
    expect(r.system2).toBe("prices_stopped");
  });

  it("holds System 1 alone when no breakout has finished", () => {
    const r = ready([made(Array(70).fill(70))]);
    expect([r.system1, r.system2]).toEqual(["no_finished_breakout", null]);
    expect(r.long!.entry20).toBe(70.51);
  });

  it("doesn't use a breakout that is only judged at the coming session's close", () => {
    // The breakout is still open in a month that must be left that day, with no later month to roll into.
    const ending = { ...made([...Array(68).fill(70), 71, 72]), lastTrade: "2026-12-07" };
    const other = { ...made(Array(70).fill(70), "CLH2027"), lastTrade: "2026-12-16", volume: Array(70).fill(1) };
    const r = ready([ending, other]);
    expect(r.long!.contract).toBe("CLH2027");
    expect([r.lastBreakout, r.system1]).toEqual([null, "no_finished_breakout"]);
  });

  it.each([
    ["past its first notice day", "2026-11-30"],
    ["not yet at its first notice day", "2026-12-04"],
  ])("keeps the breakouts of a month that missed the last session, %s", (_, firstNotice) => {
    // A long breakout that lost, then too few days for another.
    const full = made([...Array(60).fill(70), 71, 72, 69, ...Array(7).fill(69)]);
    const cut = <T>(list: T[]) => list.slice(0, -1);
    const missed: ContractMonth = {
      ...full, sessions: cut(full.sessions), open: cut(full.open), high: cut(full.high), low: cut(full.low),
      close: cut(full.close), volume: cut(full.volume), firstNotice, lastTrade: "2026-12-29",
    };
    const other = { ...made(Array(70).fill(70), "CLH2027"), lastTrade: "2027-02-22", volume: Array(70).fill(1) };
    const r = ready([missed, other]);
    expect(r.long!.contract).toBe("CLH2027");
    expect(r.lastBreakout).toEqual({ side: "long", won: false });
    expect(r.system1).toBeNull();
  });

  it("says prices have stopped when only a thin month still has them", () => {
    const thin = { ...made(Array(70).fill(70), "CLH2027"), lastTrade: "2027-02-22", volume: Array(70).fill(1) };
    const main = { ...made(closes) };
    const r = marketReadiness(CL, [{ ...main, sessions: main.sessions.map((d) => addDays(d, -7)) }, thin], "2026-12-02", "2026-12-01");
    expect(r.system2).toBe("prices_stopped");
  });
});
