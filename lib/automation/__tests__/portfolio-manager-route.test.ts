import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const state = vi.hoisted(() => ({ orders: [] as { status: string }[], finish: vi.fn() }));
const step = vi.hoisted(() => (name: string, value: unknown) => () => {
  calls.push(name);
  return Promise.resolve(value);
});

vi.mock("@/lib/cron-auth", () => ({ isCronAuthorized: () => true }));
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "select", "eq", "gte"]) q[m] = () => q;
    q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: state.orders, error: null }).then(ok);
    return { from: () => q };
  },
}));
vi.mock("@/lib/trade/exit-manager-sim", () => ({ manageAllSimulatedExits: step("exits", {}) }));
vi.mock("@/lib/brokers/simulator", () => ({ evaluateAllRestingOrders: step("resting", {}) }));
vi.mock("@/lib/automation/pyramid-adds", () => ({ placeAutomatedPyramidAdds: step("adds", {}) }));
vi.mock("@/lib/automation/portfolio-manager", () => ({ runAutonomousPortfolioManager: step("manager", { errors: [] }) }));
vi.mock("@/lib/portfolio/paper-equity", () => ({ markAllPaperEquity: step("marks", { error: null }) }));
vi.mock("@/lib/brokers/paper-mirror", () => ({ runPaperMirror: step("paper mirror", { errors: [] }), runLiveMirror: step("live mirror", { errors: [] }) }));
vi.mock("@/lib/demo/practice", () => ({ findPracticeUserId: () => Promise.resolve("ws") }));
vi.mock("@/lib/risk/dailyLossLimit", () => ({ dailyLossHold: () => Promise.resolve(null) }));
vi.mock("@/lib/demo/tierRecords", () => ({
  startTierRun: step("open run", { id: 1 }),
  finishTierRun: state.finish,
  recordAllTierTrades: step("records", {}),
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/automation/portfolio-manager/run/route";

const run = () => GET(new NextRequest("http://localhost/api/automation/portfolio-manager/run"));

describe("the portfolio manager pass", () => {
  beforeEach(() => {
    calls.length = 0;
    state.finish.mockReset();
    vi.stubEnv("CRON_SECRET", "x");
  });

  it("opens the run first and records trades only after both mirrors", async () => {
    state.orders = [];
    expect((await run()).status).toBe(200);
    expect(calls).toEqual(["open run", "exits", "resting", "adds", "manager", "marks", "paper mirror", "live mirror", "records"]);
  });

  it.each([
    ["rejected", "no_trade"],
    ["canceled", "no_trade"],
    ["filled", "traded"],
    ["new", "traded"],
  ])("reads a pass whose only order is %s as %s", async (status, outcome) => {
    state.orders = [{ status }];
    await run();
    expect(state.finish.mock.calls[0][2]).toMatchObject({ outcome, result: { orders: [{ status }] } });
  });
});
