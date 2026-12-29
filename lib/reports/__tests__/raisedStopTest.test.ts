import { describe, expect, it, vi } from "vitest";
import type { Bar } from "@/lib/types";
import { testRaisedStop, TEST_TRADES_MAX } from "@/lib/reports/raisedStopTest";

const daily: Bar[] = Array.from({ length: 24 }, (_, i) => ({ t: new Date(Date.UTC(2026, 9, 26 + i, 5)).toISOString(), o: 100, h: 102, l: 98, c: 100, v: 1 }));
const FILL = "2026-11-25T14:30:00.000Z";
const NOW = Date.parse("2026-12-29T15:00:00Z");
const candles = (rows: [number, number, number, number][]): Bar[] =>
  rows.map(([o, h, l, c], i) => ({ t: new Date(Date.parse(FILL) + i * 60_000).toISOString(), o, h, l, c, v: 1 }));
// Up to 104, back through 103, then through the first stop.
const fade = candles([[100, 102, 99.8, 102], [102, 104, 101.9, 103.8], [103.8, 103.9, 102.5, 102.6], [102.6, 102.7, 95, 95]]);

const row = (over: Record<string, unknown> = {}) => ({
  symbol: "AAPL", user_id: "u", entry_price: 100, stop_loss: 96, take_profit_1: 110, master_profit: 120, entry_order_id: "o1", exit_profile: null, lots: null, created_at: FILL, ...over,
});
function db(rows: unknown[], orders: { id: string; source_plan_id: string | null }[] = []) {
  const writes = vi.fn();
  const from = (t: string) => {
    const data = t === "protocol_exits" ? rows : t === "orders" ? orders : t === "profiles" ? [{ id: "u", is_demo: false }] : [];
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "in", "order", "limit"]) q[m] = () => q;
    for (const m of ["insert", "update", "upsert", "delete"]) q[m] = writes;
    q.maybeSingle = async () => ({ data: data[0] ?? null, error: null });
    q.then = (ok: (v: unknown) => unknown) => ok({ data, error: null });
    return q;
  };
  return { client: { from } as never, writes };
}
const deps = (bars: Bar[] = fade) => ({ minutes: vi.fn(async (_s: string, from: Date, to: Date) => bars.filter((b) => Date.parse(b.t) >= from.getTime() && Date.parse(b.t) <= to.getTime())), charts: async () => ({ bars: daily, monthly: [] }), now: () => NOW });

describe("a member's test of their own raised stop", () => {
  it("follows each past trade from its fill, with today's stops and with their numbers", async () => {
    const { client, writes } = db([row(), row({ entry_order_id: "o2" })], [{ id: "o1", source_plan_id: null }, { id: "o2", source_plan_id: "tp" }]);
    const r = (await testRaisedStop(client, "u", { start: 0.5, keep: 0.75 }, deps()))!;
    expect(r).toMatchObject({ trades: 2, placedByYou: 1, placedByAutoTrader: 1, stillOpen: 0, leftOut: 0, older: 0 });
    // Today's: 96 on a $100 fill. Theirs: 3/4 of a $4 gain, 103.
    expect(r.today.averageNetPct).toBeCloseTo(-4.02, 2);
    expect(r.yours.averageNetPct).toBeCloseTo(2.98, 2);
    expect(r.today.closedInProfit).toBe(0);
    expect(r.yours).toMatchObject({ closedInProfit: 2, goodTradesClosedEarly: 0 });
    expect(writes).not.toHaveBeenCalled();
  });
  it("leaves out, and counts, a trade it can't follow", async () => {
    const { client } = db([row({ entry_order_id: null }), row({ stop_loss: 101 }), row({ entry_price: 400, stop_loss: 380 }), row({ symbol: "BTC/USD" })]);
    expect(await testRaisedStop(client, "u", { start: 0.5, keep: 0.5 }, deps())).toMatchObject({ trades: 0, leftOut: 3, today: { averageNetPct: null } });
  });
  it("reads on to now for a trade no candle closes, and counts one still open apart", async () => {
    const { client } = db([row()], [{ id: "o1", source_plan_id: null }]);
    const d = deps(candles([[100, 101, 99.8, 100.5]]));
    expect(await testRaisedStop(client, "u", { start: 0.5, keep: 0.5 }, d)).toMatchObject({ trades: 0, stillOpen: 1, leftOut: 0 });
    expect(d.minutes.mock.calls.at(-1)![2]).toEqual(new Date(NOW));
  });
  it("follows a trade held for weeks from its fill, however few candles one read holds", async () => {
    // Up 4 in the first minutes, back through 103, then quiet until today's stop goes weeks later.
    const quiet = Array.from({ length: 24 }, (_, d) => ({ t: new Date(Date.parse(FILL) + (d + 1) * 86_400_000).toISOString(), o: 100, h: 100.5, l: 99.5, c: 100, v: 1 }));
    const bars = [...fade.slice(0, 3), ...quiet, { t: new Date(Date.parse(FILL) + 26 * 86_400_000).toISOString(), o: 97, h: 97, l: 90, c: 91, v: 1 }];
    const d = deps(bars);
    const whole = d.minutes.getMockImplementation()!;
    d.minutes.mockImplementation(async (...a) => (await whole(...a)).slice(-12)); // the newest only, as the provider's limit does
    const { client } = db([row()], [{ id: "o1", source_plan_id: null }]);
    const r = (await testRaisedStop(client, "u", { start: 0.5, keep: 0.75 }, d))!;
    expect(r).toMatchObject({ trades: 1, leftOut: 0 });
    expect(r.yours.averageNetPct).toBeCloseTo(2.98, 2);
    expect(r.today.averageNetPct).toBeCloseTo(-4.02, 2);
  });
  it("leaves out a trade whose candles don't reach its fill, and one the time runs out on", async () => {
    const { client } = db([row()], [{ id: "o1", source_plan_id: null }]);
    const late = fade.map((b) => ({ ...b, t: new Date(Date.parse(b.t) + 8 * 86_400_000).toISOString() }));
    expect(await testRaisedStop(client, "u", { start: 0.5, keep: 0.5 }, deps(late))).toMatchObject({ trades: 0, leftOut: 1 });
    let t = NOW;
    expect(await testRaisedStop(client, "u", { start: 0.5, keep: 0.5 }, { ...deps(), now: () => (t += 20_000) })).toMatchObject({ trades: 0, leftOut: 1 });
  });
  it("follows the most recent trades only and says how many are older; answers null when the trades can't be read", async () => {
    const { client } = db(Array.from({ length: TEST_TRADES_MAX + 3 }, () => row()), [{ id: "o1", source_plan_id: null }]);
    expect(await testRaisedStop(client, "u", { start: 0.5, keep: 0.5 }, deps())).toMatchObject({ trades: TEST_TRADES_MAX, older: 3 });
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "order"]) q[m] = () => q;
    q.limit = async () => ({ data: null, error: { message: "down" } });
    expect(await testRaisedStop({ from: () => q } as never, "u", { start: 0.5, keep: 0.5 }, deps())).toBeNull();
  });
});
