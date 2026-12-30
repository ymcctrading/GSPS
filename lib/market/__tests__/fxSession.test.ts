import { describe, expect, it } from "vitest";
import { fxDayClose, fxDayOpen, fxTradeDate, isFxOpen } from "@/lib/market/fxSession";

const at = (iso: string) => new Date(iso);

describe("the forex week", () => {
  it("opens Sunday 17:00 and closes Friday 17:00 New York time, winter and summer", () => {
    // Winter: 17:00 ET is 22:00 UTC. Summer: 21:00 UTC.
    for (const [sunday, friday, hour] of [["2026-12-06", "2026-12-11", 22], ["2026-07-05", "2026-07-10", 21]] as const) {
      const turn = (d: string) => at(`${d}T${hour}:00:00Z`).getTime();
      expect(isFxOpen(new Date(turn(sunday) - 1000))).toBe(false);
      expect(isFxOpen(new Date(turn(sunday)))).toBe(true);
      expect(isFxOpen(new Date(turn(friday) - 1000))).toBe(true);
      expect(isFxOpen(new Date(turn(friday)))).toBe(false);
    }
    expect(isFxOpen(at("2026-12-09T07:00:00Z"))).toBe(true);
    expect(isFxOpen(at("2026-12-12T17:00:00Z"))).toBe(false);
  });

  it("turns the day at 17:00, and gives the weekend to Monday", () => {
    expect(fxTradeDate(at("2026-12-08T21:59:59Z"))).toBe("2026-12-08");
    expect(fxTradeDate(at("2026-12-08T22:00:00Z"))).toBe("2026-12-09");
    // 00:30 New York time is still the same trade date.
    expect(fxTradeDate(at("2026-12-09T05:30:00Z"))).toBe("2026-12-09");
    for (const t of ["2026-12-11T22:00:00Z", "2026-12-12T15:00:00Z", "2026-12-13T15:00:00Z", "2026-12-13T22:00:00Z"]) {
      expect(fxTradeDate(at(t))).toBe("2026-12-14");
    }
  });

  it("opens and closes a day at 17:00 across both clock changes", () => {
    // Clocks went forward on Sunday 8 March 2026 and back on Sunday 1 November.
    expect(fxDayClose("2026-03-06").toISOString()).toBe("2026-03-06T22:00:00.000Z");
    expect(fxDayOpen("2026-03-09").toISOString()).toBe("2026-03-08T21:00:00.000Z");
    expect(fxDayClose("2026-10-30").toISOString()).toBe("2026-10-30T21:00:00.000Z");
    expect(fxDayOpen("2026-11-02").toISOString()).toBe("2026-11-01T22:00:00.000Z");
  });
});
