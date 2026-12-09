import { describe, expect, it } from "vitest";
import { buildScorecard, scorecardText, weekStart } from "@/lib/reports/exitProfileScorecard";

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
    expect(card.options!.month.closed).toBe(2);
    expect(card.options!.today.pl).toBeCloseTo(-11);
    expect(card.options!.month.won).toBe(1);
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
    expect(scorecardText(day, { styles: [], options: null })).toContain("No paper plan closed in the last 30 days.");
  });
});
