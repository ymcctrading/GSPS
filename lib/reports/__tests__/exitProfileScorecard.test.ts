import { describe, expect, it } from "vitest";
import { buildScorecard, closedPlanOptions, scorecardText, weekStart } from "@/lib/reports/exitProfileScorecard";

const plan = (id: string, profile: string | null, closed_at: string, o: Partial<{ entry: number; stop: number; qty: number }> = {}) => ({
  id,
  exit_profile: profile ? { id: profile } : null,
  entry_price: o.entry ?? 100,
  stop_loss: o.stop ?? 98,
  qty: o.qty ?? 10,
  closed_at,
});

describe("exit style scorecard", () => {
  const day = "2026-12-10"; // a Thursday
  const plans = [
    plan("p1", "cautious", "2026-12-10T18:00:00Z"),
    plan("p2", "cautious", "2026-12-08T18:00:00Z"),
    plan("p3", "cautious", "2026-12-01T18:00:00Z"),
    plan("p4", null, "2026-12-10T18:00:00Z"),
    plan("old", "cautious", "2026-10-01T18:00:00Z"),
    plan("future", "cautious", "2026-12-12T18:00:00Z"),
    plan("nolegs", "cautious", "2026-12-10T18:00:00Z"),
    plan("unknown", "mystery", "2026-12-10T18:00:00Z"),
  ];
  const legs = [
    // p1: two partials and a stop on the rest, net +10 on 20 risk
    { exit_plan_id: "p1", profit_loss_dollars: 15 },
    { exit_plan_id: "p1", profit_loss_dollars: "5" },
    { exit_plan_id: "p1", profit_loss_dollars: -10 },
    { exit_plan_id: "p2", profit_loss_dollars: -20 },
    { exit_plan_id: "p3", profit_loss_dollars: 40 },
    { exit_plan_id: "p4", profit_loss_dollars: 0 },
    { exit_plan_id: "old", profit_loss_dollars: 999 },
    { exit_plan_id: "future", profit_loss_dollars: 999 },
    { exit_plan_id: "unknown", profit_loss_dollars: 1 },
    { exit_plan_id: null, profit_loss_dollars: 5 },
  ];
  const options = [
    { entry_premium: 1, exit_premium: 1.5, qty: 1, closed_at: "2026-12-09T18:00:00Z" },
    { entry_premium: "0.25", exit_premium: "0.14", qty: 1, closed_at: "2026-12-10T14:30:00Z" },
    { entry_premium: 1, exit_premium: null, qty: 1, closed_at: null },
  ];
  const card = buildScorecard({ day, plans, legs, options });

  it("counts each plan once, adding its partial exits", () => {
    const passive = card.styles.find((s) => s.key === "cautious")!;
    expect(passive.label).toBe("Passive");
    expect(passive.today).toEqual({ closed: 1, won: 1, winRate: 1, meanR: 0.5, pl: 10 });
    expect(passive.week.closed).toBe(2);
    expect(passive.week.pl).toBe(-10);
    // 30 days: p1, p2, p3; not "old" (October), not after the day, not a plan with no legs
    expect(passive.month.closed).toBe(3);
    expect(passive.month.won).toBe(2);
    expect(passive.month.meanR).toBeCloseTo((0.5 - 1 + 2) / 3);
  });

  it("puts plans with no saved style, or an unknown one, under the structure exit; a zero result is not a win", () => {
    const s = card.styles.find((x) => x.key === "structure")!;
    expect(s.today.closed).toBe(2);
    expect(s.today.won).toBe(1);
    expect(card.styles.map((x) => x.key)).toEqual(["cautious", "structure"]);
  });

  it("scores options by premium, with the premium as the risk", () => {
    expect(card.options!.total.month.closed).toBe(2);
    expect(card.options!.total.today.pl).toBeCloseTo(-11);
    expect(card.options!.total.month.won).toBe(1);
  });

  it("weeks start on Monday in New York", () => {
    expect(weekStart("2026-12-10")).toBe("2026-12-07");
    expect(weekStart("2026-12-07")).toBe("2026-12-07");
    expect(weekStart("2026-12-13")).toBe("2026-12-07");
  });

  it("states Passive against the 70% target and keeps losses in", () => {
    const text = scorecardText(day, card);
    expect(text).toContain("Passive against the 70% target: 67% over 3 closed in 30 days, below the target.");
    expect(text).toContain("-$10.00");
    expect(text).toContain("(behind for the week)");
    expect(scorecardText(day, { styles: [], options: null, planOptions: null })).toContain("No paper plan closed in the last 30 days.");
  });

  it("reports options by timing rule, a trade bought on two rules on both lines", () => {
    const c = buildScorecard({
      day, plans: [], legs: [],
      options: [
        { entry_premium: 1, exit_premium: 1.5, qty: 1, closed_at: "2026-12-09T18:00:00Z", timing_rule: "old_level_crossed,half_giveback" },
        { entry_premium: 1, exit_premium: 0.5, qty: 2, closed_at: "2026-12-10T18:00:00Z", timing_rule: "half_giveback" },
        { entry_premium: 1, exit_premium: 0.9, qty: 1, closed_at: "2026-12-10T18:00:00Z" },
      ],
    });
    expect(c.options!.total.month.closed).toBe(3);
    expect(c.options!.byTimingRule.map((l) => [l.key, l.month.closed, l.month.won])).toEqual([["old_level_crossed", 1, 1], ["half_giveback", 2, 1], ["none", 1, 0]]);
    expect(c.options!.byTimingRule[1].month.pl).toBeCloseTo(-50);
    expect(c.planOptions).toBeNull();
    const text = scorecardText(day, c);
    expect(text).toContain("    a 40 to 50% give-back of the last move: 2 closed, 1 won (50%), mean 0.00R, -$50.00.".replace("0.00R", "+0.00R"));
    expect(text).toContain("no timing rule recorded: 1 closed");
  });

  it("pairs the broker copy's sales with the buy before each, and skips what never filled", () => {
    const e = (action: string, created_at: string, fill_price: number | null, timing_rule: string | null = null, symbol = "A260130C00100000") =>
      ({ symbol, action, fill_price, filled_qty: fill_price == null ? null : 1, filled_at: null, created_at, timing_rule, status: "filled" });
    const { closed, unfilledAt } = closedPlanOptions([
      e("plan_close", "2026-12-08T15:00:00Z", 1.4),
      e("plan_open", "2026-12-01T15:00:00Z", 1, "third_turn"),
      e("plan_open", "2026-12-09T15:00:00Z", null, "repeated_level"),
      e("plan_open", "2026-12-09T16:00:00Z", 0.8, "months_at_level"),
      e("plan_close", "2026-12-10T15:00:00Z", 0.6),
      e("plan_close", "2026-12-10T15:00:00Z", 2, null, "B260130P00050000"),
    ]);
    expect(closed).toEqual([
      { entry_premium: 1, exit_premium: 1.4, qty: 1, closed_at: "2026-12-08T15:00:00Z", timing_rule: "third_turn" },
      { entry_premium: 0.8, exit_premium: 0.6, qty: 1, closed_at: "2026-12-10T15:00:00Z", timing_rule: "months_at_level" },
    ]);
    expect(unfilledAt).toEqual([]);
    // A sale whose fill was never recorded is named, not dropped; a cancelled one sold nothing.
    const bought = e("plan_open", "2026-12-08T15:00:00Z", 1);
    expect(closedPlanOptions([bought, e("plan_close", "2026-12-09T15:00:00Z", null)])).toEqual({ closed: [], unfilledAt: ["2026-12-09T15:00:00Z"] });
    expect(closedPlanOptions([bought, { ...e("plan_close", "2026-12-09T15:00:00Z", null), status: "canceled" }]).unfilledAt).toEqual([]);
    expect(scorecardText(day, buildScorecard({ day, plans: [], legs: [], options: [], planUnfilledAt: ["2026-12-09T15:00:00Z", "2026-10-01T15:00:00Z"] }))).toContain("1 sold in the last 30 days with no fill price recorded");
    const c = buildScorecard({ day, plans: [], legs: [], options: [], planOptions: closed });
    expect(c.options).toBeNull();
    expect(c.planOptions!.total.month.closed).toBe(2);
    expect(scorecardText(day, c)).toContain("the broker's paper copy");
  });

  describe("the broker copy's record with gaps (cold review of #794)", () => {
    const e = (action: string, day: string, fill_price: number | null, qty = 1) =>
      ({ symbol: "A260130C00100000", action, fill_price, filled_qty: fill_price == null ? null : qty, filled_at: null, created_at: `2026-12-${day}T15:00:00Z`, timing_rule: null, status: "filled" });

    it("still names a sale with no price after the same contract is bought and sold again", () => {
      const r = closedPlanOptions([e("plan_open", "01", 1), e("plan_close", "02", null), e("plan_open", "03", 1), e("plan_close", "04", 2)]);
      expect(r.closed).toHaveLength(1);
      expect(r.unfilledAt).toEqual(["2026-12-02T15:00:00Z"]);
    });

    it("counts a contract sold in two parts once, at the average price, with both parts' money", () => {
      const r = closedPlanOptions([e("plan_open", "01", 1, 2), e("plan_close", "02", 1.5), e("plan_close", "03", 0.7)]);
      expect(r).toEqual({ closed: [{ entry_premium: 1, exit_premium: 1.1, qty: 2, closed_at: "2026-12-03T15:00:00Z", timing_rule: null }], unfilledAt: [] });
      // Half sold so far: that half is reported.
      expect(closedPlanOptions([e("plan_open", "01", 1, 2), e("plan_close", "02", 1.5)]).closed).toMatchObject([{ exit_premium: 1.5, qty: 1 }]);
    });

    it("drops the note once a later sale of the whole contract is recorded", () => {
      expect(closedPlanOptions([e("plan_open", "01", 1), e("plan_close", "02", null), e("plan_close", "03", 2)]).unfilledAt).toEqual([]);
    });
  });
});
