/**
 * Chart time labels read New York time on a 12-hour clock (owner, 2026-12-23:
 * "Change time to 12 hr format, as well as est"). A 12:03 PM ET candle used to
 * read "17:03", the library's UTC default.
 */
import { describe, expect, it } from "vitest";
import {
  TICK_DAY_OF_MONTH,
  TICK_MONTH,
  TICK_TIME,
  TICK_YEAR,
  etClock,
  etCrosshair,
  etDate,
  etTickMark,
  timeToSeconds,
} from "../etTime";

const sec = (iso: string) => Date.parse(iso) / 1000;

describe("chart time in New York, 12-hour clock", () => {
  it("labels the screenshot's 17:03 UTC candle 12:03 PM (EST, winter)", () => {
    const t = sec("2026-12-23T17:03:00Z");
    expect(etTickMark(t, TICK_TIME)).toBe("12:03 PM");
    expect(etCrosshair(t, true)).toBe("Dec 23, 2026 12:03 PM");
    expect(etClock(t)).toBe("12:03 PM");
  });

  it("follows daylight time in summer (EDT, UTC-4)", () => {
    expect(etTickMark(sec("2026-07-01T13:30:00Z"), TICK_TIME)).toBe("9:30 AM");
    expect(etTickMark(sec("2026-07-01T20:00:00Z"), TICK_TIME)).toBe("4:00 PM");
  });

  it("puts a pre-market or after-hours bar on the right New York day", () => {
    // 01:00 UTC on the 24th is 8:00 PM on the 23rd in New York.
    const t = sec("2026-12-24T01:00:00Z");
    expect(etTickMark(t, TICK_DAY_OF_MONTH)).toBe("23");
    expect(etTickMark(t, TICK_TIME)).toBe("8:00 PM");
  });

  it("labels a daily bar (stamped midnight ET) with its own date, no clock", () => {
    const t = sec("2026-12-23T05:00:00Z");
    expect(etCrosshair(t, false)).toBe("Dec 23, 2026");
    expect(etDate(t, false)).toBe("Dec 23");
    expect(etDate(t, true)).toBe("Dec 23, 2026");
  });

  it("labels month and year ticks", () => {
    const t = sec("2027-01-04T05:00:00Z");
    expect(etTickMark(t, TICK_MONTH)).toBe("Jan");
    expect(etTickMark(t, TICK_YEAR)).toBe("2027");
  });

  it("reads every Time shape the library hands back, and refuses junk", () => {
    expect(timeToSeconds({ year: 2026, month: 12, day: 23 })).toBe(sec("2026-12-23T12:00:00Z"));
    expect(timeToSeconds("2026-12-23")).toBe(sec("2026-12-23T12:00:00Z"));
    expect(timeToSeconds(Number.NaN)).toBeNull();
    expect(timeToSeconds(undefined)).toBeNull();
    expect(etTickMark(null, TICK_TIME)).toBeNull();
    expect(etCrosshair("not a date", true)).toBe("");
  });
});
