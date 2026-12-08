/**
 * Stock shorts are for study only (owner, 2026-12-08; lib/trade/short-study.ts):
 * shown, never alerted or auto-traded; a member's own short goes with a
 * warning; a bought put is untouched.
 */
import { describe, expect, it } from "vitest";
import {
  isShortDirection,
  isStudyOnlyShort,
  SHORT_STUDY_HOLD,
  SHORT_STUDY_WARNING,
  STOCK_SHORTS_STUDY_ONLY,
  studyOnlyShortRefusal,
  studyOnlyShortWarning,
} from "@/lib/trade/short-study";
import { tradeHold } from "@/lib/scanner/intradayDisplay";
import { readPremarketGap } from "@/lib/notifications/premarketGap";
import { readPreOpenLine } from "@/lib/notifications/preOpenLines";
import type { DailyPlanLevels } from "@/lib/scanner/intraday";

describe("short study rule", () => {
  it("is switched on", () => {
    expect(STOCK_SHORTS_STUDY_ONLY).toBe(true);
  });

  it("reads every spelling of a short, and never a buy", () => {
    for (const d of ["bearish", "down", "short", "sell", "SELL"]) expect(isShortDirection(d)).toBe(true);
    for (const d of ["bullish", "up", "long", "buy", "none", null, undefined, ""]) expect(isShortDirection(d)).toBe(false);
  });

  it("holds a stock short but never an option", () => {
    expect(isStudyOnlyShort("bearish")).toBe(true);
    expect(isStudyOnlyShort("sell", "equity")).toBe(true);
    expect(isStudyOnlyShort("sell", "option")).toBe(false);
    expect(isStudyOnlyShort("bullish")).toBe(false);
  });

  it("refuses an automated short and warns on a member's own", () => {
    expect(studyOnlyShortRefusal({ symbol: "aapl", assetClass: "equity", automated: true }, true)?.body.code).toBe("short_study_only");
    expect(studyOnlyShortRefusal({ symbol: "aapl", assetClass: "equity", automated: true }, true)?.body.error).toMatch(/^AAPL: /);
    expect(studyOnlyShortRefusal({ symbol: "aapl", assetClass: "equity", automated: false }, true)).toBeNull();
    expect(studyOnlyShortRefusal({ symbol: "aapl", assetClass: "equity", automated: true }, false)).toBeNull();
    expect(studyOnlyShortRefusal({ symbol: "aapl", assetClass: "option", automated: true }, true)).toBeNull();
    expect(studyOnlyShortWarning({ assetClass: "equity", automated: false }, true)).toBe(SHORT_STUDY_WARNING);
    expect(studyOnlyShortWarning({ assetClass: "equity", automated: true }, true)).toBeNull();
    expect(studyOnlyShortWarning({ assetClass: "equity", automated: false }, false)).toBeNull();
    expect(studyOnlyShortWarning({ assetClass: "option", automated: false }, true)).toBeNull();
  });

  it("holds an intraday sale for study, after any other reason, and leaves a buy alone", () => {
    expect(tradeHold({ type: "trend_continuation", direction: "down" })).toBe(SHORT_STUDY_HOLD);
    expect(tradeHold({ type: "trend_continuation", direction: "down", againstDailyTrend: true })).toMatch(/Against the weekly trend/);
    expect(tradeHold({ type: "trend_continuation", direction: "up" })).toBeNull();
    // A reversal-risk warning protects a held position: never held.
    expect(tradeHold({ type: "reversal_risk", direction: "down" })).not.toBe(SHORT_STUDY_HOLD);
  });

  it("sends no pre-open notice for a short plan", () => {
    const short = { direction: "down", entry: 100, stop: 105, verdict: "Execute" } as unknown as DailyPlanLevels;
    const long = { direction: "up", entry: 100, stop: 95, verdict: "Execute" } as unknown as DailyPlanLevels;
    const at = "2026-12-08T13:00:00Z";
    expect(readPremarketGap("XYZ", short, { price: 98, at }, 101)).toBeNull();
    expect(readPremarketGap("XYZ", long, { price: 102, at }, 99)).not.toBeNull();
    expect(readPreOpenLine("XYZ", short, 101, "2026-12-07")).toBeNull();
  });
});

describe("automation makes no order for a short plan", () => {
  it("deriveOrderInputFromPlan refuses a bearish plan and sizes a bullish one", async () => {
    const { deriveOrderInputFromPlan } = await import("@/lib/automation/service");
    const plan = (direction: string) =>
      ({
        planId: "11111111-1111-4111-8111-111111111111",
        instrument: "AMD",
        direction,
        coordinates: { entryTrigger: 100, invalidation: direction === "bullish" ? 95 : 105, takeProfit1: 110, masterProfit: null },
      }) as never;
    const profile = { configuration: { allocatedDollarRisk: 100 }, execution_mode: "paper" } as never;
    expect(deriveOrderInputFromPlan(plan("bearish"), profile)).toEqual({ ok: false, error: SHORT_STUDY_HOLD });
    expect(deriveOrderInputFromPlan(plan("bullish"), profile)).toMatchObject({ ok: true, input: { side: "buy", qty: 20 } });
  });
});

describe("the portfolio's plan pick keeps reading the other side", () => {
  it("names a plan on the other side of a position", async () => {
    const { intradayPlanForSide } = await import("@/lib/portfolio/plan-levels");
    const up = { entry: 100, stop: 98, firstTarget: 104, masterTarget: null } as never;
    expect(intradayPlanForSide(up, "short")).toEqual({ ok: false, reason: "The intraday plan is on the other side of a short." });
    expect(intradayPlanForSide(up, "long")).toMatchObject({ ok: true });
  });
});
