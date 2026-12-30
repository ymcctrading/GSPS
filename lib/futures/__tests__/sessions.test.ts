import { describe, expect, it } from "vitest";
import { listedMonth } from "../contractMonths";
import { FUTURES_MARKETS } from "../markets";
import {
  cleanMonth,
  comingSession,
  onTick,
  sessionEnd,
  sessionOf,
  withComingSession,
  type FeedDay,
  type FeedHour,
} from "../sessions";

const utc = (text: string) => Date.parse(`${text}Z`) / 1000;
const spec = (symbol: string) => FUTURES_MARKETS.find((m) => m.symbol === symbol)!;
const CL = listedMonth("CL", 2027, "G");
const LATER = utc("2027-01-05T00:00:00");

const hour = (time: string, open: number, high: number, low: number, close: number, volume = 10): FeedHour => ({
  time: utc(time), open, high, low, close, volume,
});
const day = (date: string, open: number, high: number, low: number, close: number, volume = 100): FeedDay => ({
  date, open, high, low, close, volume,
});
const clean = (days: FeedDay[], hours: FeedHour[], asOf = LATER, delay = 0) =>
  cleanMonth(CL, spec("CL"), { days, hours }, { asOf, delay })!;

describe("which session an hour belongs to", () => {
  it("turns at 6 PM New York time, summer and winter", () => {
    expect(sessionOf(utc("2026-12-01T22:59:59"))).toBe("2026-12-01"); // 5:59 PM EST
    expect(sessionOf(utc("2026-12-01T23:00:00"))).toBe("2026-12-02");
    expect(sessionOf(utc("2026-07-14T21:59:59"))).toBe("2026-07-14"); // 5:59 PM EDT
    expect(sessionOf(utc("2026-07-14T22:00:00"))).toBe("2026-07-15");
  });

  it("puts Sunday evening in Monday, on the days the clocks change too", () => {
    expect(sessionOf(utc("2026-12-06T23:00:00"))).toBe("2026-12-07");
    expect(sessionOf(utc("2026-03-08T22:00:00"))).toBe("2026-03-09");
    expect(sessionOf(utc("2026-11-01T23:00:00"))).toBe("2026-11-02");
    expect(sessionEnd("2026-03-09")).toBe(utc("2026-03-09T21:00:00"));
    expect(sessionEnd("2026-11-02")).toBe(utc("2026-11-02T22:00:00"));
  });

  it("joins a holiday's hours to the next business day", () => {
    expect(sessionOf(utc("2026-11-26T15:00:00"))).toBe("2026-11-27");
    expect(sessionOf(utc("2026-12-31T23:00:00"))).toBe("2027-01-04"); // New Year's Day is a Friday
  });

  it("names the coming session", () => {
    expect(comingSession(utc("2026-12-30T21:59:59"))).toBe("2026-12-30");
    expect(comingSession(utc("2026-12-30T22:00:00"))).toBe("2026-12-31");
  });
});

describe("a finished day", () => {
  const hours = [
    hour("2026-12-01T00:00:00", 70, 70.5, 69.9, 70.2),
    hour("2026-12-01T15:00:00", 70.2, 71, 70.1, 70.8),
  ];

  it("keeps its hours when they fit the daily row, and takes the settlement from the daily row", () => {
    const { contract, notes } = clean([day("2026-12-01", 70, 71, 69.9, 70.75)], hours);
    expect(contract.sessions).toEqual(["2026-12-01"]);
    expect(contract.hours![0]).toHaveLength(2);
    expect(contract.hours![0]![0].hour).toBe(utc("2026-12-01T00:00:00") / 3600);
    expect(contract.close).toEqual([70.75]);
    expect(contract.volume).toEqual([100]);
    expect(notes).toMatchObject({ strayHours: [], missingHours: [], noHours: [], noDailyRow: [] });
  });

  it.each([
    ["above the day's high", 72, 69.9, "strayHours"],
    ["below the day's low", 71, 69, "strayHours"],
    ["short of the day's high", 70.6, 69.9, "missingHours"],
    ["short of the day's low", 71, 70, "missingHours"],
  ] as const)("drops hours that stop %s", (_, high, low, note) => {
    const { contract, notes } = clean(
      [day("2026-12-01", 70, 71, 69.9, 70.75)],
      [hour("2026-12-01T00:00:00", 70, 70.5, low, 70.2), hour("2026-12-01T15:00:00", 70.2, high, 70.1, 70.3)],
    );
    expect(contract.hours).toEqual([null]);
    expect([contract.high[0], contract.low[0]]).toEqual([71, 69.9]);
    expect(notes[note]).toEqual(["2026-12-01"]);
  });

  it("allows one tick, and then uses the hours' own high and low", () => {
    const { contract } = clean([day("2026-12-01", 70, 71.01, 69.89, 70.75)], hours);
    expect(contract.hours![0]).not.toBeNull();
    expect([contract.high[0], contract.low[0]]).toEqual([71, 69.9]);
  });

  it("drops the day's hours when one of them is impossible", () => {
    const bad = hour("2026-12-01T16:00:00", 70.5, 70.4, 70.6, 70.5);
    const { contract, notes } = clean([day("2026-12-01", 70, 71, 69.9, 70.75)], [...hours, bad]);
    expect(contract.hours).toEqual([null]);
    expect(notes.badRows).toBe(1);
  });

  it("is built from its hours when the feed has no daily row", () => {
    const { contract, notes } = clean([], hours);
    expect([contract.open[0], contract.high[0], contract.low[0], contract.close[0]]).toEqual([70, 71, 69.9, 70.8]);
    expect(contract.volume).toEqual([20]);
    expect(notes.noDailyRow).toEqual(["2026-12-01"]);
  });

  it("counts the hours' volume while the newest daily row repeats the day before's", () => {
    const { contract } = clean(
      [day("2026-11-30", 70, 71, 69.9, 70.75, 500), day("2026-12-01", 70, 71, 69.9, 70.75, 500)],
      hours,
    );
    expect(contract.volume).toEqual([500, 20]);
  });

  it.each([NaN, Infinity, -5, 0])("counts the hours' volume when the daily row says %s", (volume) => {
    const { contract } = clean([day("2026-12-01", 70, 71, 69.9, 70.75, volume)], hours);
    expect(contract.volume).toEqual([20]);
  });

  it("counts a missing volume as none when no hour has one", () => {
    const { contract } = clean([day("2026-12-01", 70, 71, 69.9, 70.75, NaN)], hours.map((h) => ({ ...h, volume: NaN })));
    expect(contract.volume).toEqual([0]);
  });

  it("puts days and hours in order, whatever order they arrive in", () => {
    const days = [day("2026-12-01", 70, 71, 69.9, 70.75), day("2026-12-02", 70, 71, 69.9, 70.75, 90)];
    const later = hours.map((h) => ({ ...h, time: h.time + 86_400 }));
    const sorted = clean(days, [...hours, ...later]);
    const shuffled = clean([...days].reverse(), [...later, ...hours].reverse());
    expect(shuffled.contract).toEqual(sorted.contract);
    expect(shuffled.contract.hours![0]!.map((h) => h.open)).toEqual([70, 70.2]);
  });

  it("ignores blank rows, and the latest quote the feed adds at the end", () => {
    const { contract } = clean(
      [day("2026-12-01", 70, 71, 69.9, 70.75), day("2026-12-02", 0, 0, 0, 70.9, 0)],
      [...hours, hour("2026-12-01T20:04:00", 75, 75, 75, 75)],
    );
    expect(contract.sessions).toEqual(["2026-12-01"]);
    expect(contract.hours![0]).toHaveLength(2);
  });

  it("joins two rows that start in the same clock hour, in either order", () => {
    const rows = [hour("2026-12-01T17:00:00", 70, 75, 69.9, 71), hour("2026-12-01T17:30:00", 71, 71.5, 69.5, 70.4)];
    for (const order of [rows, [...rows].reverse()]) {
      const { contract } = clean([], order);
      expect(contract.hours![0]).toEqual([{ hour: utc("2026-12-01T17:00:00") / 3600, open: 70, high: 75, low: 69.5 }]);
      expect([contract.close[0], contract.volume[0]]).toEqual([70.4, 20]);
    }
    expect(clean([], [rows[0], rows[0]]).contract.volume).toEqual([10]);
  });

  it("reads the half-hour rows of a short day as separate hours", () => {
    const { contract } = clean(
      [day("2026-12-24", 70, 71, 69.9, 70.75)],
      [hour("2026-12-24T14:30:00", 70, 71, 69.9, 70.2), hour("2026-12-24T17:30:00", 70, 70.5, 70, 70.2), hour("2026-12-24T18:00:00", 70, 70.5, 70, 70.2)],
    );
    expect(contract.hours![0]).toHaveLength(3);
  });
});

describe("no look-ahead", () => {
  const rows: [FeedDay[], FeedHour[]] = [
    [day("2026-12-01", 70, 75, 69.9, 74)],
    [hour("2026-12-01T14:00:00", 70, 70.5, 69.9, 70.2), hour("2026-12-01T15:00:00", 70.2, 75, 70.1, 74)],
  ];

  it("leaves out an hour that hasn't ended, allowing for the feed's delay", () => {
    expect(clean(...rows, utc("2026-12-01T15:59:59")).contract.high).toEqual([70.5]);
    expect(clean(...rows, utc("2026-12-01T16:10:00"), 1200).contract.high).toEqual([70.5]);
    expect(clean(...rows, utc("2026-12-01T16:20:00"), 1200).contract.high).toEqual([75]);
  });

  it("doesn't read a daily row before its session has closed", () => {
    const close = sessionEnd("2026-12-01");
    expect(clean(...rows, close - 1).notes.noDailyRow).toEqual(["2026-12-01"]);
    expect(clean(...rows, close).notes.noDailyRow).toEqual([]);
  });
});

describe("prices on the tick", () => {
  it("takes the feed's rounding noise off", () => {
    expect(onTick(81.26000213623047, 0.01)).toBe(81.26);
    expect(onTick(0.006194499786943197, 0.0000005)).toBe(0.0061945);
    expect(onTick(105.90625, 1 / 32)).toBe(105.90625);
  });

  it("halves SOFR's step in its last four months only", () => {
    const month = listedMonth("SR3", 2026, "Z"); // ends 2027-03-16
    const rows = { days: [], hours: [hour("2026-11-13T15:00:00", 95.3725, 95.38, 95.37, 95.3725)] };
    const at = (asOf: string) => cleanMonth(month, spec("SR3"), rows, { asOf: utc(asOf) })!.contract;
    expect(at("2026-11-13T21:59:59").tick).toBe(0.005);
    expect(at("2026-11-13T22:00:00").tick).toBe(0.0025); // the next session is the first with the finer step
    expect(at("2026-11-16T15:00:00").tick).toBe(0.0025);
    expect(at("2026-11-16T15:00:00").close).toEqual([95.3725]);
  });
});

it("adds the coming session flat, with nothing traded, and never past the last trading day", () => {
  const { contract } = clean([day("2026-12-01", 70, 71, 69.9, 70.75)], []);
  const next = withComingSession(contract, "2026-12-02");
  expect(next.sessions).toEqual(["2026-12-01", "2026-12-02"]);
  expect([next.high[1], next.low[1], next.close[1], next.volume[1], next.hours![1]]).toEqual([70.75, 70.75, 70.75, 0, null]);
  expect(contract.sessions).toHaveLength(1);
  expect(withComingSession(contract, "2027-01-21")).toBe(contract);
});
