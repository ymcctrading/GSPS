import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bar } from "@/lib/types";

// Broker and data are mocked; the runner's own logic runs for real.
const broker = vi.hoisted(() => ({
  orders: new Map<string, Record<string, unknown>>(),
  byCid: new Map<string, string>(),
  placed: [] as Record<string, unknown>[],
  cancelled: [] as string[],
  onCancel: null as null | ((id: string) => void),
  positions: [] as { symbol: string }[],
  n: 0,
}));
const market = vi.hoisted(() => ({ bars1: [] as Bar[], daily: [] as Bar[], quotes: {} as Record<string, unknown>, marks: {} as Record<string, unknown> }));

vi.mock("@/lib/brokers/alpaca", () => ({
  placeOrder: vi.fn(async (_c: unknown, o: { symbol: string; side: string; qty: number; limitPrice: number; clientOrderId: string }) => {
    const id = `o${++broker.n}`;
    const order = { id, client_order_id: o.clientOrderId, symbol: o.symbol, side: o.side, qty: String(o.qty), limit_price: String(o.limitPrice), status: "new", filled_qty: "0", filled_avg_price: null, type: "limit" };
    broker.orders.set(id, order); broker.byCid.set(o.clientOrderId, id); broker.placed.push(order);
    return order;
  }),
  getOrder: vi.fn(async (_c: unknown, id: string) => ({ ...broker.orders.get(id) })),
  getOrderByClientId: vi.fn(async (_c: unknown, cid: string) => { const id = broker.byCid.get(cid); return id ? { ...broker.orders.get(id) } : null; }),
  cancelOrder: vi.fn(async (_c: unknown, id: string) => {
    broker.cancelled.push(id);
    if (broker.onCancel) broker.onCancel(id); else { const o = broker.orders.get(id)!; if (o.status !== "filled") o.status = "canceled"; }
  }),
  getPositions: vi.fn(async () => broker.positions),
  getOrders: vi.fn(async () => [...broker.orders.values()].filter((o) => !["filled", "canceled"].includes(String(o.status)))),
  listOptionContracts: vi.fn(async () => Object.keys(market.quotes).map((symbol) => ({ symbol, open_interest: "500" }))),
}));
vi.mock("@/lib/data/alpaca", () => ({
  fetchBars: vi.fn(async (_s: string, tf: string) => (tf === "1Day" ? market.daily : market.bars1)),
  fetchOptionSnapshots: vi.fn(async (q: { symbols?: string[] }) => (q.symbols ? market.marks : market.quotes)),
}));

import { runSmallAccountPaper as run, VARIANT_SA1, VARIANT_SA2, type Position, type Variant } from "@/lib/brokers/small-account-paper";

/** SA1's entry and quoted-bid stop path, kept for the tests below (production SA1 is manage-only since SA2). */
const SA1_WITH_ENTRIES: Variant = { ...VARIANT_SA1, newEntries: true };
const runSmallAccountPaper = (db: Parameters<typeof run>[0], c: Parameters<typeof run>[1], own: boolean, now: number, V: Variant = SA1_WITH_ENTRIES) => {
  quoteAt = now;
  return run(db, c, own, now, Number.POSITIVE_INFINITY, V);
};

const creds = { key: "k", secret: "s", mode: "paper" as const };
const at = (etMin: number) => Date.parse("2026-12-17T05:00:00Z") + etMin * 60_000;
const iso = (etMin: number) => new Date(at(etMin)).toISOString();
const bar = (t: string, o: number, h: number, l: number, c: number): Bar => ({ t, o, h, l, c, v: 1000 }) as Bar;
const SYM = "SPY261217C00721000";
const SYM18 = "SPY261218C00728000";
let quoteAt = 0;
/** A quote stamped at the pass clock set by `pass()`. */
const snap = (bid: number, ask: number) => ({ latestQuote: { bp: bid, ap: ask, get t() { return new Date(quoteAt).toISOString(); } }, dailyBar: { v: 5000, t: "2026-12-17T14:30:00Z" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fakeDb() {
  const rows: { id: number; created_at: string; position_id: string; action: string; note: string }[] = [];
  let clock = 0;
  const from = () => ({
    insert: async (r: { position_id: string; action: string; note: string }) => {
      if (!UUID.test(r.position_id)) return { error: { message: `invalid input syntax for type uuid: "${r.position_id}"` } };
      rows.push({ id: rows.length + 1, created_at: new Date(quoteAt + clock++).toISOString(), ...r });
      return { error: null };
    },
    select: () => {
      const f: { action?: string; since?: string; pid?: string } = {};
      const q = {
        eq: (k: string, v: string) => { if (k === "action") f.action = v; if (k === "position_id") f.pid = v; return q; },
        gte: (_k: string, v: string) => { f.since = v; return q; },
        order: () => q,
        range: async (a: number, b: number) => ({ data: rows.filter((r) => r.action === f.action && (!f.since || r.created_at >= f.since) && (!f.pid || r.position_id === f.pid)).slice(a, b + 1), error: null }),
      };
      return q;
    },
  });
  return { rows, client: { from } as never };
}

/** Bullish Grade A day, with bars usable through `lastEt` (the feed's 15-minute delay applies at the clock). */
function bullishDay(lastEt: number) {
  market.daily = Array.from({ length: 20 }, (_, i) => bar(`2026-11-${String(i + 1).padStart(2, "0")}T05:00:00Z`, 700, 701, 699, 700));
  market.daily[19] = bar("2026-11-20T05:00:00Z", 700, 712, 700, 711);
  market.bars1 = [];
  for (let m = 570; m <= lastEt; m++) market.bars1.push(m < 600 ? bar(iso(m), 712, 714, 712, 713) : bar(iso(m), 715, 716, 715, 715.8));
}

describe("runSmallAccountPaper (paper flow, mocked broker)", () => {
  beforeEach(() => {
    broker.orders.clear(); broker.byCid.clear(); broker.placed = []; broker.cancelled = []; broker.onCancel = null; broker.positions = []; broker.n = 0;
    market.quotes = { [SYM]: snap(0.14, 0.15) };
    market.marks = { [SYM]: snap(0.14, 0.15) };
  });

  it("logs inputs and does not enter before the opening range is usable (the feed's delay)", async () => {
    bullishDay(600);
    const db = fakeDb();
    const r = await runSmallAccountPaper(db.client, creds, true, at(605));
    expect(r.notes).toContain("opening range not complete in usable bars yet");
    expect(broker.placed).toHaveLength(0);
  });

  it("Grade A: buys two contracts, rests two targets, moves contract 2's stop to break-even after contract 1's target", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    expect(broker.placed).toHaveLength(1);
    expect(broker.placed[0]).toMatchObject({ symbol: SYM, side: "buy", qty: "2", limit_price: "0.15" });
    const entry = broker.placed[0];
    Object.assign(broker.orders.get(entry.id as string)!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    const targets = broker.placed.slice(1);
    expect(targets.map((t) => t.limit_price)).toEqual(["0.22", "0.28"]);
    Object.assign(broker.orders.get(targets[0].id as string)!, { status: "filled", filled_qty: "1", filled_avg_price: "0.22" });
    await runSmallAccountPaper(db.client, creds, true, at(629));
    const state = JSON.parse(db.rows.filter((r) => r.action === "xsa_state").at(-1)!.note.replace(/^[^{]*/, "")) as Position;
    expect(state.contracts[0].exitReason).toBe("target");
    expect(state.contracts[1].stopNet).toBe(0);
    // Price back to entry: the break-even stop fires; the target is cancelled and confirmed before the close is sent.
    market.marks = { [SYM]: snap(0.15, 0.16) };
    await runSmallAccountPaper(db.client, creds, true, at(630));
    expect(broker.cancelled).toContain(targets[1].id);
    expect(broker.placed.at(-1)).toMatchObject({ side: "sell", qty: "1", limit_price: "0.15" });
  });

  it("a target that fills during the cancel is reconciled, and no close is sent", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    broker.onCancel = (id) => Object.assign(broker.orders.get(id)!, { status: "filled", filled_qty: "1", filled_avg_price: id === "o2" ? "0.22" : "0.28" });
    // Hard exit time: both contracts close, but each target filled during its cancel.
    const placedBefore = broker.placed.length;
    await runSmallAccountPaper(db.client, creds, true, at(15 * 60 + 30));
    expect(broker.placed.length).toBe(placedBefore);
    const closed = db.rows.filter((r) => r.action === "xsa_closed").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")));
    expect(closed.map((c) => c.reason)).toEqual(["target", "target"]);
    expect(closed.map((c) => c.net)).toEqual([6.88, 12.88]);
  });

  it("logs NO SETTLED CASH or a block when no contract fits, and never buys", async () => {
    bullishDay(610);
    market.quotes = { [SYM]: snap(0.5, 0.52) };
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    market.quotes = { [SYM]: snap(0.28, 0.3) };
    await runSmallAccountPaper(db.client, creds, true, at(627));
    expect(broker.placed).toHaveLength(0);
    const blocks = db.rows.filter((r) => r.action === "xsa_block").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")).reason);
    expect(blocks).toEqual(["NO SETTLED CASH", "no contract passes the checks at this budget"]);
  });

  it("a broker error on the entry send still tracks an order the broker took", async () => {
    bullishDay(610);
    const db = fakeDb();
    const { placeOrder } = await import("@/lib/brokers/alpaca");
    vi.mocked(placeOrder).mockImplementationOnce(async (_c, o) => {
      const order = { id: "late", client_order_id: o.clientOrderId, symbol: o.symbol, side: o.side, qty: String(o.qty), status: "new", filled_qty: "0", filled_avg_price: null, type: "limit" };
      broker.orders.set("late", order); broker.byCid.set(o.clientOrderId!, "late");
      throw new Error("timeout");
    });
    await runSmallAccountPaper(db.client, creds, true, at(626));
    const state = JSON.parse(db.rows.filter((r) => r.action === "xsa_state").at(-1)!.note.replace(/^[^{]*/, "")) as Position;
    expect(state.entryOrderId).toBe("late");
    expect(state.entryDone).toBe(false);
    expect(db.rows.some((r) => r.action === "xsa_error")).toBe(true);
  });

  it("a rejected entry is finalised and frees the day's slots", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "rejected" });
    await runSmallAccountPaper(db.client, creds, true, at(627));
    const states = db.rows.filter((r) => r.action === "xsa_state").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")) as Position);
    expect(states.filter((x) => x.id.endsWith("-p1")).at(-1)!.closed).toBe(true);
    // The slots are free again: the same pass enters a new Grade A position.
    expect(states.at(-1)!.id).toMatch(/-p2$/);
    expect(broker.placed.at(-1)).toMatchObject({ side: "buy", qty: "2" });
    expect(db.rows.filter((r) => r.action === "xsa_block").map((r) => r.note)).toEqual([expect.stringMatching(/entry not filled \(rejected\)/)]);
  });

  it("a next-day contract left open from a prior day is closed at once (hard)", async () => {
    bullishDay(610);
    market.quotes = { [SYM18]: snap(0.14, 0.15) };
    market.marks = { [SYM18]: snap(0.14, 0.15) };
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    // Next session, 9:45 AM ET (2026-12-18).
    await runSmallAccountPaper(db.client, creds, true, at(24 * 60 + 585));
    const exits = db.rows.filter((r) => r.action === "xsa_exit").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")).reason);
    expect(exits).toEqual(["hard", "hard"]);
  });

  it("a stale quote fires no premium stop", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    market.marks = { [SYM]: { latestQuote: { bp: 0.01, ap: 0.02, t: iso(600) }, dailyBar: { v: 5000, t: "2026-12-17T14:30:00Z" } } };
    await runSmallAccountPaper(db.client, creds, true, at(640));
    expect(db.rows.filter((r) => r.action === "xsa_exit")).toHaveLength(0);
  });

  it("a failed target send is adopted or re-sent next pass, and the stop still works", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    const { placeOrder } = await import("@/lib/brokers/alpaca");
    const real = vi.mocked(placeOrder).getMockImplementation()!;
    let calls = 0;
    vi.mocked(placeOrder).mockImplementation(async (c, o) => { if (++calls === 2) throw new Error("503"); return real(c, o); });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    vi.mocked(placeOrder).mockImplementation(real);
    let state = JSON.parse(db.rows.filter((r) => r.action === "xsa_state").at(-1)!.note.replace(/^[^{]*/, "")) as Position;
    expect(state.contracts[0].targetOrderId).not.toBeNull();
    expect(state.contracts[1].targetOrderId).toBeNull();
    await runSmallAccountPaper(db.client, creds, true, at(629));
    state = JSON.parse(db.rows.filter((r) => r.action === "xsa_state").at(-1)!.note.replace(/^[^{]*/, "")) as Position;
    expect(state.contracts[1].targetOrderId).not.toBeNull();
    expect(broker.placed.filter((o) => o.side === "sell").map((o) => o.limit_price)).toEqual(["0.22", "0.28"]);
  });

  it("a contract still held after its expiry is booked at $0 as expired, with no order", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    const before = broker.placed.length;
    // The expiry day's close, 715, is under the 721 strike: no intrinsic value.
    market.daily.push(bar("2026-12-17T05:00:00Z", 715, 716, 714, 715));
    await runSmallAccountPaper(db.client, creds, true, at(24 * 60 + 585));
    expect(broker.placed.length).toBe(before);
    const closed = db.rows.filter((r) => r.action === "xsa_closed").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")));
    expect(closed.map((c) => [c.reason, c.exit, c.sellDay])).toEqual([["expired", 0, "2026-12-17"], ["expired", 0, "2026-12-17"]]);
  });

  it("a target the broker took but the state lost is adopted and cancelled before a stop's close", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    const { placeOrder } = await import("@/lib/brokers/alpaca");
    const real = vi.mocked(placeOrder).getMockImplementation()!;
    let calls = 0;
    // The second target reaches the broker, but the answer is lost.
    vi.mocked(placeOrder).mockImplementation(async (c, o) => { const r = await real(c, o); if (++calls === 2) throw new Error("timeout"); return r; });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    vi.mocked(placeOrder).mockImplementation(real);
    const lostTarget = broker.placed.at(-1)!;
    // Premium stop due on both contracts.
    market.marks = { [SYM]: snap(0.08, 0.09) };
    await runSmallAccountPaper(db.client, creds, true, at(629));
    expect(broker.cancelled).toContain(lostTarget.id);
    const sells = broker.placed.filter((o) => o.side === "sell");
    expect(sells.filter((o) => String(o.client_order_id).includes("-x"))).toHaveLength(2);
  });

  it("an exit whose id the state lost is adopted, not answered with a restored target", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    market.marks = { [SYM]: snap(0.08, 0.09) };
    await runSmallAccountPaper(db.client, creds, true, at(629));
    // Drop the last state rows, as if the saves after the exit sends had failed.
    const firstWithExit = db.rows.findIndex((r) => r.action === "xsa_state" && (JSON.parse(r.note.replace(/^[^{]*/, "")) as Position).contracts.some((c) => c.exitOrderId != null));
    expect(firstWithExit).toBeGreaterThan(0);
    for (let i = db.rows.length - 1; i >= firstWithExit; i--) if (db.rows[i].action === "xsa_state") db.rows.splice(i, 1);
    const before = broker.placed.length;
    market.marks = { [SYM]: snap(0.15, 0.16) };
    await runSmallAccountPaper(db.client, creds, true, at(629.5));
    expect(broker.placed.length).toBe(before);
  });

  it("a broker error during the expiry check books nothing; the next pass retries", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628));
    // Both targets filled after the last pass that day.
    for (const o of broker.placed.slice(1)) Object.assign(o, { status: "filled", filled_qty: "1", filled_avg_price: String(o.limit_price), filled_at: iso(700) });
    const { getOrder } = await import("@/lib/brokers/alpaca");
    vi.mocked(getOrder).mockRejectedValueOnce(new Error("503"));
    await runSmallAccountPaper(db.client, creds, true, at(24 * 60 + 585));
    expect(db.rows.filter((r) => r.action === "xsa_closed").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")).reason)).not.toContain("expired");
    await runSmallAccountPaper(db.client, creds, true, at(24 * 60 + 586));
    const closed = db.rows.filter((r) => r.action === "xsa_closed").map((r) => JSON.parse(r.note.replace(/^[^{]*/, "")));
    expect(closed.map((c) => [c.reason, c.exit, c.sellDay])).toEqual([["target", 0.22, "2026-12-17"], ["target", 0.28, "2026-12-17"]]);
  });

  it("refuses a live account", async () => {
    const r = await runSmallAccountPaper(fakeDb().client, { ...creds, mode: "live" as never }, true, at(626));
    expect(r.notes).toEqual(["not paper: refused"]);
  });
});

const note = (r: { note: string }) => JSON.parse(r.note.replace(/^[^{]*/, ""));
/** SPY's 1-minute closes from 9:41 AM ET (`from`) through `to`, at `close` (in the range; no invalidation over 712). */
const spyTo = (from: number, to: number, close: number) => { for (let m = from; m <= to; m++) market.bars1.push(bar(iso(m), close, close + 0.1, close - 0.1, close)); };

describe("SA1 after SA2's first session (section 11): manage-only", () => {
  beforeEach(() => {
    broker.orders.clear(); broker.byCid.clear(); broker.placed = []; broker.cancelled = []; broker.onCancel = null; broker.positions = []; broker.n = 0;
    market.quotes = { [SYM]: snap(0.14, 0.15) };
    market.marks = { [SYM]: snap(0.14, 0.15) };
  });

  it("takes no entry and logs no inputs on a Grade A day", async () => {
    bullishDay(610);
    const db = fakeDb();
    const r = await runSmallAccountPaper(db.client, creds, true, at(626), VARIANT_SA1);
    expect(r.notes).toEqual(["manage-only: no open position"]);
    expect(broker.placed).toHaveLength(0);
    expect(db.rows).toHaveLength(0);
  });

  it("still manages a position it opened before the cutover", async () => {
    bullishDay(610);
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626));
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628), VARIANT_SA1);
    expect(broker.placed.filter((o) => o.side === "sell")).toHaveLength(2);
    market.marks = { [SYM]: snap(0.08, 0.09) };
    await runSmallAccountPaper(db.client, creds, true, at(629), VARIANT_SA1);
    expect(db.rows.filter((r) => r.action === "xsa_exit").map((r) => note(r).reason)).toEqual(["stop-premium", "stop-premium"]);
    expect(db.rows.some((r) => r.action === "xsa_inputs" && Date.parse(r.created_at) >= at(628))).toBe(false);
    expect(db.rows.some((r) => r.action.startsWith("xsb_"))).toBe(false);
  });
});

describe("SA2 (section 6A): premium stops on a modeled mark", () => {
  beforeEach(() => {
    broker.orders.clear(); broker.byCid.clear(); broker.placed = []; broker.cancelled = []; broker.onCancel = null; broker.positions = []; broker.n = 0;
    market.quotes = { [SYM]: snap(0.14, 0.15) };
    market.marks = { [SYM]: snap(0.14, 0.15) };
  });

  async function filledA(db: ReturnType<typeof fakeDb>, price = "0.15") {
    bullishDay(610);
    await runSmallAccountPaper(db.client, creds, true, at(626), VARIANT_SA2);
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: price, filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628), VARIANT_SA2);
  }

  it("logs xsb_ rows under its own ids, and solves the volatility from the fill at SPY's usable close", async () => {
    const db = fakeDb();
    await filledA(db);
    expect(db.rows.every((r) => r.action.startsWith("xsb_"))).toBe(true);
    expect(db.rows.every((r) => r.note.startsWith("EXP-OPT SA2 "))).toBe(true);
    const filled = note(db.rows.find((r) => r.action === "xsb_filled")!);
    expect(filled.id).toBe("sa2-2026-12-17-p1");
    expect(filled.stopMode).toBe("model");
    expect(filled.stopModel.spot).toBe(715.8);
    expect(filled.stopModel.iv).toBeCloseTo(0.2104, 3);
    expect(broker.placed.slice(1).map((t) => t.limit_price)).toEqual(["0.22", "0.28"]);
    // A mark row beside the quote on the pass after the fill.
    expect(db.rows.some((r) => r.action === "xsb_mark")).toBe(false);
    await runSmallAccountPaper(db.client, creds, true, at(629), VARIANT_SA2);
    const mark = note(db.rows.filter((r) => r.action === "xsb_mark").at(-1)!);
    expect(mark).toMatchObject({ stopMode: "model", bid: 0.14, ask: 0.15, spy: 715.8 });
    expect(mark.model).toBeCloseTo(0.147, 2);
  });

  it("the volatility's SPY is the close usable at the fill, never a later bar (no look-ahead)", async () => {
    const db = fakeDb();
    bullishDay(610);
    await runSmallAccountPaper(db.client, creds, true, at(626), VARIANT_SA2);
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    // Bars after the fill (usable only later) move SPY; the fill's spot stays 715.8.
    spyTo(612, 625, 718);
    await runSmallAccountPaper(db.client, creds, true, at(641), VARIANT_SA2);
    const filled = note(db.rows.find((r) => r.action === "xsb_filled")!);
    expect(filled.stopModel.spot).toBe(715.8);
    expect(filled.stopModel.iv).toBeCloseTo(0.2104, 3);
  });

  it("a quoted bid that falls while SPY holds fires no stop (the 2026-12-18 case)", async () => {
    const db = fakeDb();
    await filledA(db);
    market.marks = { [SYM]: snap(0.06, 0.12) };
    spyTo(611, 625, 715.8);
    await runSmallAccountPaper(db.client, creds, true, at(640), VARIANT_SA2);
    expect(db.rows.filter((r) => r.action === "xsb_exit")).toHaveLength(0);
  });

  it("SPY's fall fires the -$6 stop on the model while the quote holds, and closes at min(bid, model) - $0.02", async () => {
    const db = fakeDb();
    await filledA(db);
    market.marks = { [SYM]: snap(0.14, 0.15) };
    spyTo(611, 625, 715.0);
    await runSmallAccountPaper(db.client, creds, true, at(640), VARIANT_SA2);
    const exits = db.rows.filter((r) => r.action === "xsb_exit").map(note);
    expect(exits.map((e) => e.reason)).toEqual(["stop-premium", "stop-premium"]);
    expect(exits[0].model).toBeLessThan(0.0912);
    const limit = Math.round((Math.min(0.14, exits[0].model) - 0.02) * 100) / 100;
    expect(exits[0].limit).toBe(limit);
    expect(broker.placed.filter((o) => String(o.client_order_id).includes("-x")).map((o) => o.limit_price)).toEqual([String(limit), String(limit)]);
    // Filled: slippage is measured from the model mark at the trigger.
    for (const o of broker.placed.filter((x) => String(x.client_order_id).includes("-x"))) Object.assign(o, { status: "filled", filled_qty: "1", filled_avg_price: "0.05", filled_at: iso(641) });
    await runSmallAccountPaper(db.client, creds, true, at(641), VARIANT_SA2);
    const closed = db.rows.filter((r) => r.action === "xsb_closed").map(note);
    expect(closed).toHaveLength(2);
    expect(closed[0].triggerMark).toBe(exits[0].model);
    expect(closed[0].slippage).toBe(Math.round((0.05 - exits[0].model) * 100) / 100);
    expect(closed[0].slippage).toBeLessThan(0);
    expect(closed[0].label).toBe("PAPER-FILL / MODELED");
  });

  it("an unfilled close is re-sent each minute at the new min(bid, model) - $0.02", async () => {
    const db = fakeDb();
    await filledA(db);
    spyTo(611, 625, 715.0);
    await runSmallAccountPaper(db.client, creds, true, at(640), VARIANT_SA2);
    market.marks = { [SYM]: snap(0.05, 0.07) };
    await runSmallAccountPaper(db.client, creds, true, at(641), VARIANT_SA2);
    const resent = db.rows.filter((r) => r.action === "xsb_exit").map(note).filter((e) => e.kind === "re-sent");
    expect(resent).toHaveLength(2);
    expect(resent[0].limit).toBe(0.03);
    expect(resent[0].bid).toBe(0.05);
  });

  it("falls back to the quoted bid when the volatility cannot be solved (fill under intrinsic), and logs it", async () => {
    const db = fakeDb();
    // A 721 call filled at $0.15 with SPY at 721.9 is under its $0.90 intrinsic value.
    bullishDay(610);
    for (const b of market.bars1) if (Date.parse(b.t) >= at(600)) Object.assign(b, { o: 721.9, h: 722, l: 721.8, c: 721.9 });
    await runSmallAccountPaper(db.client, creds, true, at(626), VARIANT_SA2);
    Object.assign(broker.orders.get("o1")!, { status: "filled", filled_qty: "2", filled_avg_price: "0.15", filled_at: iso(627) });
    await runSmallAccountPaper(db.client, creds, true, at(628), VARIANT_SA2);
    const filled = note(db.rows.find((r) => r.action === "xsb_filled")!);
    expect(filled.stopMode).toBe("quote-fallback");
    expect(filled.fallback).toMatch(/not solvable/);
    market.marks = { [SYM]: snap(0.08, 0.09) };
    await runSmallAccountPaper(db.client, creds, true, at(629), VARIANT_SA2);
    const exits = db.rows.filter((r) => r.action === "xsb_exit").map(note);
    expect(exits.map((e) => [e.reason, e.limit])).toEqual([["stop-premium", 0.08], ["stop-premium", 0.08]]);
  });

  it("skips a contract SA1 holds in the same account, even on its own keys", async () => {
    bullishDay(610);
    broker.positions = [{ symbol: SYM }];
    const db = fakeDb();
    await runSmallAccountPaper(db.client, creds, true, at(626), VARIANT_SA2);
    expect(broker.placed).toHaveLength(0);
    const cand = note(db.rows.find((r) => r.action === "xsb_candidate")!);
    expect(cand.candidates[0][6]).toBe("held outside this test (shared paper account)");
    expect(cand.sharedAccount).toBe(true);
  });
});

