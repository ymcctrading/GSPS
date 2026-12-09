import { describe, expect, it } from "vitest";
import type { Bar } from "@/lib/types";
import { sessionStart, surgeEnabled, surgeEntryHold, surgeFaded, surgePeakSince } from "@/lib/trade/sim-option-surge";

const bar = (i: number, o: number, c: number, v: number, spread = 0.05): Bar => ({
  t: new Date(Date.UTC(2026, 11, 8, 15, i)).toISOString(),
  o,
  c,
  h: Math.max(o, c) + spread,
  l: Math.min(o, c) - spread,
  v,
});

/** 31 quiet bars, then the surge bars, then `after` bars built by `then`. */
function surgeSeries(after = 0, then: (i: number, p: number) => Bar = (i, p) => bar(i, p, p + 0.01, 1000)): Bar[] {
  const out: Bar[] = [];
  let p = 500;
  for (let i = 0; i < 31; i++) {
    const c = p + (i % 2 === 0 ? 0.02 : -0.02);
    out.push(bar(i, p, c, 1000));
    p = c;
  }
  for (let i = 31; i < 36; i++) {
    const b = bar(i, p, p + 0.2, 3500, 0.15);
    out.push(b);
    p = b.c;
  }
  for (let i = 36; i < 36 + after; i++) {
    const b = then(i, p);
    out.push(b);
    p = b.c;
  }
  return out;
}

// The buy, just after the surge's last bar closed (10:36 AM ET).
const BOUGHT = Date.UTC(2026, 11, 8, 15, 36, 30);

describe("the surge lane's readings", () => {
  it("enters on a surge in the plan's direction, above the stop", () => {
    expect(surgeEntryHold(surgeSeries(), "long", 495)).toBeNull();
  });

  it("holds without a surge, against the direction, past the stop, or with too few bars", () => {
    const quiet = surgeSeries().map((b) => ({ ...b, v: 1000 }));
    expect(surgeEntryHold(quiet, "long", 495)).toMatch(/No surge/);
    expect(surgeEntryHold(surgeSeries(), "short", 520)).toMatch(/No surge/);
    expect(surgeEntryHold(surgeSeries(), "long", 505)).toMatch(/past the plan's stop/);
    expect(surgeEntryHold(surgeSeries().slice(-10), "long", 495)).toMatch(/Not enough/);
  });

  it("finds the surge's peak from the buy's own window", () => {
    expect(surgePeakSince(surgeSeries(), "long", BOUGHT)).toBeGreaterThan(2);
    // Bars wholly before the window don't count.
    expect(Number.isNaN(surgePeakSince(surgeSeries().slice(0, 30), "long", BOUGHT))).toBe(true);
  });

  it("calls a fade once volume drains back, and not while the surge holds", () => {
    expect(surgeFaded(surgeSeries(), "long", BOUGHT)).toBe(false);
    expect(surgeFaded(surgeSeries(5), "long", BOUGHT)).toBe(true);
    const stillSurging = surgeSeries(2, (i, p) => bar(i, p, p + 0.2, 3500, 0.15));
    expect(surgeFaded(stillSurging, "long", BOUGHT)).toBe(false);
  });

  it("starts the session at 9:30 AM New York in winter and summer", () => {
    expect(sessionStart(new Date("2026-12-08T16:00:00Z")).toISOString()).toBe("2026-12-08T14:30:00.000Z");
    expect(sessionStart(new Date("2027-06-08T16:00:00Z")).toISOString()).toBe("2027-06-08T13:30:00.000Z");
  });

  it("turns off with either switch", () => {
    expect(surgeEnabled({})).toBe(true);
    expect(surgeEnabled({ SIM_SURGE_DISABLED: "true" })).toBe(false);
    expect(surgeEnabled({ SIM_OPTIONS_DISABLED: "true" })).toBe(false);
  });
});
