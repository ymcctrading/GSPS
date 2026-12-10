import { describe, expect, it } from "vitest";
import { replay } from "@/lib/backtest/replay";
import type { Bar } from "@/lib/types";

/** A seeded random walk of weekday daily bars (as dailyEntryKinds.test.ts). */
function walk(seed: number, n: number, start: number): Bar[] {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out: Bar[] = [];
  let p = start;
  const d0 = Date.UTC(2019, 0, 2);
  for (let day = 0; out.length < n; day++) {
    const d = new Date(d0 + day * 86_400_000);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const o = p;
    const c = Math.max(1, o * (1 + (rnd() - 0.5) * 0.04));
    const h = Math.max(o, c) * (1 + rnd() * 0.01);
    const l = Math.min(o, c) * (1 - rnd() * 0.01);
    out.push({ t: `${d.toISOString().slice(0, 10)}T05:00:00Z`, o, h, l, c, v: 1e6 * (0.5 + rnd()) });
    p = c;
  }
  return out;
}

// Owner, 2026-12-08: a points system that enters earlier. The early rule
// rescores the same setups; it never changes which setups arm or how they fill.
describe("replay scoreRule", () => {
  const daily = walk(3, 260, 40);
  const opts = { targetR: 2, dailyBars: daily, usePlanLevels: true, entryRule: "reaction", exitRule: "structure", maxBarsHeld: 10, warmupBars: 60 } as const;
  const key = (t: { openedAt: string; direction: string; entry: number }) => `${t.openedAt}|${t.direction}|${t.entry}`;

  it("defaults to the live score", () => {
    const a = replay("TEST", daily, opts);
    const b = replay("TEST", daily, { ...opts, scoreRule: "current" });
    expect(b.trades.map((t) => [key(t), t.score, t.outputState])).toEqual(a.trades.map((t) => [key(t), t.score, t.outputState]));
  }, 60_000);

  it("early rescores the same trades and leaves six points as they were", () => {
    const live = replay("TEST", daily, opts).trades.filter((t) => !t.derived);
    const early = replay("TEST", daily, { ...opts, scoreRule: "early" }).trades.filter((t) => !t.derived);
    expect(live.length).toBeGreaterThan(0);
    expect(early.map(key)).toEqual(live.map(key));
    const kept = ["marketCycle", "relativeStrength", "activity", "timeFactors", "volumeAccumulation", "definiteIndication"];
    for (let i = 0; i < live.length; i++) {
      for (const k of kept) expect(early[i].criteria?.[k]).toBe(live[i].criteria?.[k]);
      expect(early[i].score).toBeGreaterThanOrEqual(0);
      expect(early[i].score).toBeLessThanOrEqual(9);
    }
  }, 60_000);

  it("level rescores the same trades and leaves four points as they were", () => {
    const live = replay("TEST", daily, opts).trades.filter((t) => !t.derived);
    const level = replay("TEST", daily, { ...opts, scoreRule: "level" }).trades.filter((t) => !t.derived);
    expect(level.map(key)).toEqual(live.map(key));
    for (let i = 0; i < live.length; i++) {
      for (const k of ["marketCycle", "relativeStrength", "activity", "definiteIndication"]) expect(level[i].criteria?.[k]).toBe(live[i].criteria?.[k]);
    }
  }, 60_000);

  it("refuses an unknown rule", () => {
    expect(() => replay("TEST", daily, { ...opts, scoreRule: "late" as never })).toThrow(/scoreRule/);
  });
});

// 2026-12-10, the two-sided reading: both sides read by the same nine points.
describe("replay sideRule", () => {
  const daily = walk(7, 300, 40);
  const opts = { targetR: 2, dailyBars: daily, usePlanLevels: true, entryRule: "reaction", exitRule: "structure", maxBarsHeld: 10, warmupBars: 60 } as const;
  const key = (t: { openedAt: string; direction: string; entry: number }) => `${t.openedAt}|${t.direction}|${t.entry}`;
  const lead = (t: { direction: string; sideCase?: Record<"bullish" | "bearish", { score: number }> }) =>
    t.sideCase!.bullish.score - t.sideCase!.bearish.score;

  it("the trend rule is production's and records no cases", () => {
    const a = replay("TEST", daily, opts).trades;
    const b = replay("TEST", daily, { ...opts, sideRule: "trend" }).trades;
    expect(b.map(key)).toEqual(a.map(key));
    expect(a.every((t) => t.sideCase === undefined)).toBe(true);
  }, 60_000);

  it("both records both sides' cases on every scored trade, each out of nine", () => {
    const both = replay("TEST", daily, { ...opts, sideRule: "both" }).trades.filter((t) => !t.derived);
    expect(both.length).toBeGreaterThan(0);
    for (const t of both) {
      for (const side of ["bullish", "bearish"] as const) {
        const c = t.sideCase![side];
        for (const v of [c.score, c.early, c.level]) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(9);
        }
        expect(c.pillars).toMatch(/^[01]{9}$/);
      }
      expect(t.sideCase![t.direction].armed).toBe(true);
    }
  }, 60_000);

  it("evidence trades only the side whose case leads by the margin", () => {
    const ev = replay("TEST", daily, { ...opts, sideRule: "evidence", evidenceMargin: 2 }).trades.filter((t) => !t.derived);
    for (const t of ev) expect(t.direction === "bullish" ? lead(t) : -lead(t)).toBeGreaterThanOrEqual(2);
    const wide = replay("TEST", daily, { ...opts, sideRule: "evidence", evidenceMargin: 9 }).trades.filter((t) => !t.derived);
    expect(wide).toEqual([]);
  }, 60_000);

  it("refuses an unknown rule", () => {
    expect(() => replay("TEST", daily, { ...opts, sideRule: "louder" as never })).toThrow(/sideRule/);
  });
});
