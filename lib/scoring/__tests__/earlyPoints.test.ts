import { describe, expect, it } from "vitest";
import { EARLY_POINT_NOTE, earlyPointOverrides } from "@/lib/scoring/earlyPoints";
import { computeScore } from "@/lib/scoring/score";
import { CRITERION_KEYS } from "@/lib/scoring/weights";
import { passingPillarFacts } from "@/lib/scoring/__tests__/pillarFixtures";

describe("earlyPointOverrides (replay study, 2026-12-08)", () => {
  it("scores trend with the weekly trend only while the short-term swing is still against it", () => {
    expect(earlyPointOverrides({ withWeeklyTrend: true, swingChartTrend: false }).trendAllTimeframes).toBe(true);
    expect(earlyPointOverrides({ withWeeklyTrend: true }).trendAllTimeframes).toBe(true);
    // Every timeframe already up: the late reading the early point replaces.
    expect(earlyPointOverrides({ withWeeklyTrend: true, swingChartTrend: true }).trendAllTimeframes).toBe(false);
    expect(earlyPointOverrides({ withWeeklyTrend: false, swingChartTrend: false }).trendAllTimeframes).toBe(false);
  });

  it("scores price levels on a level tested three times and angles on an angle, and a missing reading fails", () => {
    expect(earlyPointOverrides({ leanedOnLevelTestedThreePlus: true, onPatternAngle: true })).toMatchObject({ priceLevels: true, geometricAngles: true });
    expect(earlyPointOverrides({})).toEqual({ trendAllTimeframes: false, priceLevels: false, geometricAngles: false });
  });

  it("touches only three of the nine points", () => {
    expect(Object.keys(earlyPointOverrides({})).sort()).toEqual(["geometricAngles", "priceLevels", "trendAllTimeframes"]);
  });
});

describe("computeScore with earlyPoints", () => {
  const base = {
    direction: "bullish",
    macroTrends: [],
    hourlyTrend: { timeframe: "1Hour", direction: "sideways", support: [], resistance: [] },
    gann: { fanLines: [], squareOf9: [], timeCycleActive: false, angleSlopes: [], retracementLevels: [], digitalRootConfluences: [] },
    nearSupportResistance: false,
    pattern: null,
    momentumElevated: false,
    levels: null,
    pillarFacts: passingPillarFacts("bullish"),
  };
  const score = (extra: Record<string, unknown> = {}) =>
    computeScore({ ...base, ...extra } as unknown as Parameters<typeof computeScore>[0]);

  it("without it, is the live score unchanged", () => {
    const a = score();
    const b = score({ earlyPoints: undefined });
    expect(b.score).toBe(a.score);
    expect(b.breakdown).toEqual(a.breakdown);
  });

  it("replaces the three points and recounts the score; the other six are as live", () => {
    const live = score();
    const on = score({ earlyPoints: { withWeeklyTrend: true, leanedOnLevelTestedThreePlus: true, onPatternAngle: true } });
    const off = score({ earlyPoints: { withWeeklyTrend: false, leanedOnLevelTestedThreePlus: false, onPatternAngle: false } });
    const pts = (d: ReturnType<typeof score>) => Object.fromEntries(d.breakdown.filter((b) => b.pillar).map((b) => [b.key, b.passed]));
    const replaced = new Set(["trendAllTimeframes", "priceLevels", "geometricAngles"]);
    for (const k of CRITERION_KEYS) {
      if (replaced.has(k)) {
        expect(pts(on)[k]).toBe(true);
        expect(pts(off)[k]).toBe(false);
      } else {
        expect(pts(on)[k]).toBe(pts(live)[k]);
        expect(pts(off)[k]).toBe(pts(live)[k]);
      }
    }
    expect(on.score - off.score).toBe(3);
    expect(on.breakdown.filter((b) => b.note.includes(EARLY_POINT_NOTE)).map((b) => b.key).sort()).toEqual([...replaced].sort());
    // Checks (not points) are never rewritten.
    expect(on.breakdown.filter((b) => b.checkOf && b.note.includes(EARLY_POINT_NOTE))).toEqual([]);
  });

  it("reads the swing-chart check itself: no early trend point when the short-term trend already agrees", () => {
    const read = (threeDay: string) => score({ swingChart: { threeDay, weekly: "bullish" }, earlyPoints: { withWeeklyTrend: true } });
    const aligned = read("bullish");
    expect(aligned.breakdown.find((b) => b.key === "swingChartTrend")?.passed).toBe(true);
    expect(aligned.breakdown.find((b) => b.key === "trendAllTimeframes")?.passed).toBe(false);
    const reacting = read("bearish");
    expect(reacting.breakdown.find((b) => b.key === "swingChartTrend")?.passed).toBe(false);
    expect(reacting.breakdown.find((b) => b.key === "trendAllTimeframes")?.passed).toBe(true);
  });
});
