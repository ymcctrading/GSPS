import { describe, expect, it } from "vitest";
import { isBusinessDay, listedMonth, monthsFrom, monthsToRead, sofrFineTickFrom } from "../contractMonths";
import { FUTURES_MARKETS } from "../markets";

describe("the days that end a contract month", () => {
  it.each([
    // symbol, year, month, last trade, first notice
    ["ZB", 2026, "Z", "2026-12-21", "2026-11-30"],
    ["ZN", 2027, "H", "2027-03-19", "2027-02-26"],
    ["6E", 2026, "Z", "2026-12-14", null],
    ["6C", 2026, "Z", "2026-12-15", null],
    ["ES", 2026, "Z", "2026-12-18", null],
    ["ES", 2026, "M", "2026-06-18", null], // the third Friday is a holiday
    ["GC", 2026, "Z", "2026-12-29", "2026-11-30"],
    ["CL", 2026, "F", "2025-12-19", null], // the 25th is Christmas
    ["CL", 2026, "V", "2026-09-22", null],
    ["CL", 2027, "F", "2026-12-21", null],
    ["HO", 2027, "F", "2026-12-31", null],
    ["KC", 2026, "Z", "2026-12-18", "2026-11-19"],
    ["CC", 2026, "H", "2026-03-16", "2026-02-23"],
    ["SB", 2026, "H", "2026-02-27", null],
    ["CT", 2026, "H", "2026-03-09", "2026-02-23"],
    ["SR3", 2026, "Z", "2027-03-16", null], // named for the quarter it covers
  ] as const)("%s %i%s", (symbol, year, code, lastTrade, firstNotice) => {
    const month = listedMonth(symbol, year, code);
    expect([month.lastTrade, month.firstNotice]).toEqual([lastTrade, firstNotice]);
    expect(month.deadline).toBe(firstNotice ?? lastTrade);
  });

  it("knows the exchange holidays", () => {
    for (const d of ["2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-11-26", "2027-01-01", "2027-07-05", "2027-12-24"]) {
      expect(isBusinessDay(d), d).toBe(false);
    }
    for (const d of ["2021-06-18", "2021-12-31", "2026-11-27", "2026-10-12", "2026-11-11"]) expect(isBusinessDay(d), d).toBe(true);
  });

  it("refuses a month the market doesn't have", () => {
    expect(() => listedMonth("ES", 2027, "G")).toThrow();
  });
});

it("lists the months still trading, nearest first", () => {
  expect(monthsFrom("CL", "2026-12-30", 3).map((m) => m.name)).toEqual(["CLG2027", "CLH2027", "CLJ2027"]);
  expect(monthsFrom("CL", "2026-12-21", 1)[0].name).toBe("CLF2027");
  expect(monthsFrom("SR3", "2026-12-30", 2).map((m) => m.name)).toEqual(["SR3Z2026", "SR3H2027"]);
});

it("reads months for all 19 markets, each ending after the one before", () => {
  for (const { symbol } of FUTURES_MARKETS) {
    const months = monthsToRead(symbol, "2026-12-30");
    expect(months.length).toBeGreaterThanOrEqual(4);
    months.slice(1).forEach((m, i) => expect(m.deadline > months[i].deadline, m.name).toBe(true));
  }
});

it("dates SOFR's finer step from the exchange's rule", () => {
  // Ends 2027-03-16. Four months before is November; the third Wednesday is the 18th, the Friday before it the 13th.
  expect(sofrFineTickFrom(listedMonth("SR3", 2026, "Z"))).toBe("2026-11-16");
});
