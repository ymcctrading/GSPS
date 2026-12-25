import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isAwaitingConfirmation,
  runStandingOrderSweep,
  saveStandingOrder,
  standingExpiry,
  standingSetMessage,
  standingUntil,
  type StandingOrderRow,
} from "@/lib/trade/standing-orders";
import type { OrderInput, PlacedOrder } from "@/lib/trade/place-order";

type Row = Record<string, unknown>;

/** A small in-memory stand-in for the query shapes the module issues. */
function fakeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = { ...seed };
  let n = 0;
  const client = {
    tables,
    from(table: string) {
      tables[table] ??= [];
      const rows = tables[table];
      const filters: ((r: Row) => boolean)[] = [];
      let op: { kind: "select" } | { kind: "update"; patch: Row } | { kind: "insert"; row: Row } = { kind: "select" };
      const run = () => {
        if (op.kind === "insert") {
          const row = { id: `id-${++n}`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...op.row };
          rows.push(row);
          return [row];
        }
        const matched = rows.filter((r) => filters.every((f) => f(r)));
        if (op.kind === "update") for (const r of matched) Object.assign(r, (op as { patch: Row }).patch);
        return matched;
      };
      const q = {
        select() { return q; },
        insert(row: Row) { op = { kind: "insert", row }; return q; },
        update(patch: Row) { op = { kind: "update", patch }; return q; },
        eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return q; },
        in(c: string, v: unknown[]) { filters.push((r) => v.includes(r[c])); return q; },
        is(c: string, v: unknown) { filters.push((r) => (r[c] ?? null) === v); return q; },
        lt(c: string, v: string) { filters.push((r) => String(r[c]) < v); return q; },
        order() { return q; },
        maybeSingle() { const d = run(); return Promise.resolve({ data: d[0] ?? null, error: null }); },
        single() { const d = run(); return Promise.resolve({ data: d[0] ?? null, error: null }); },
        then(res: (v: { data: Row[]; error: null }) => unknown) { return Promise.resolve({ data: run(), error: null }).then(res); },
      };
      return q;
    },
  };
  return client;
}

const input: OrderInput = {
  symbol: "tem",
  assetClass: "equity",
  side: "buy",
  qty: 6,
  entryMode: "advised",
  limitPrice: 70.5,
  entryStop: 66,
  entryTarget: 78,
  attachLevels: { stopLoss: 66, takeProfit: 78 },
  mode: "paper",
} as OrderInput;

const waiting = (body: Row = {}): PlacedOrder => ({
  status: 409,
  body: { error: "Waiting for the entry to confirm. … Nothing was placed.", code: "awaiting_confirmation", stage: "broken", ...body },
});

describe("isAwaitingConfirmation", () => {
  it("is true only for a confirmation wait that is not called off", () => {
    expect(isAwaitingConfirmation(waiting())).toBe(true);
    expect(isAwaitingConfirmation(waiting({ stage: "dead" }))).toBe(false);
    // The re-buy/reversal hold carries no stage: not a standing order.
    expect(isAwaitingConfirmation({ status: 409, body: { code: "awaiting_confirmation" } })).toBe(false);
    expect(isAwaitingConfirmation({ status: 409, body: { code: "risk_over_five_points" } })).toBe(false);
    expect(isAwaitingConfirmation({ status: 201, body: {} })).toBe(false);
  });
});

describe("standingExpiry", () => {
  it("stands until that day's close when set before it (EST)", () => {
    // 2026-12-23 09:01 ET = 14:01Z; close 16:00 ET = 21:00Z.
    expect(standingExpiry(new Date("2026-12-23T14:01:00Z")).toISOString()).toBe("2026-12-23T21:00:00.000Z");
  });
  it("stands until 13:00 ET on an early-close day", () => {
    expect(standingExpiry(new Date("2026-12-24T15:00:00Z")).toISOString()).toBe("2026-12-24T18:00:00.000Z");
  });
  it("set after the close, stands until the next session's close (skips the holiday)", () => {
    // Thu 2026-12-24 is an early close (13:00 ET), Fri 12-25 a holiday.
    const after = standingExpiry(new Date("2026-12-24T19:00:00Z"));
    expect(after.toISOString()).toBe("2026-12-28T21:00:00.000Z");
  });
});

describe("standingSetMessage", () => {
  it("says it is held, sent at the market with its stop and take profit, and alerted", () => {
    const m = standingSetMessage(
      { symbol: "TEM", side: "buy", qty: 6, entry_price: 70.5, expires_at: "2026-12-23T21:00:00.000Z" },
      new Date("2026-12-23T14:01:00Z"),
    );
    expect(m).toContain("4:00 PM ET today");
    expect(m).toContain("Buy 6 TEM near 70.50");
    expect(m).toContain("at the market");
    expect(m).toContain("alert");
    expect(m).not.toMatch(/gann/i);
  });
});

describe("standingUntil", () => {
  it("names the day when the close isn't today's", () => {
    expect(standingUntil("2026-12-28T21:00:00.000Z", new Date("2026-12-24T19:00:00Z"))).toBe("4:00 PM ET Mon, Dec 28");
  });
});

describe("saveStandingOrder", () => {
  it("never holds a live order", async () => {
    const db = fakeDb();
    const r = await saveStandingOrder(db as unknown as SupabaseClient, "u1", { ...input, mode: "live" } as OrderInput);
    expect("error" in r).toBe(true);
    expect(db.tables.standing_orders ?? []).toHaveLength(0);
  });

  it("saves one waiting row with the order as sent, and returns it again on a second tap", async () => {
    const db = fakeDb();
    const first = await saveStandingOrder(db as unknown as SupabaseClient, "u1", input, { now: new Date("2026-12-23T14:01:00Z") });
    expect("row" in first && first.existing).toBe(false);
    const row = db.tables.standing_orders[0];
    expect(row).toMatchObject({ user_id: "u1", symbol: "TEM", side: "buy", qty: 6, entry_price: 70.5, stop_loss: 66, take_profit: 78, status: "waiting" });
    expect(row.order_input).toEqual(input);
    const second = await saveStandingOrder(db as unknown as SupabaseClient, "u1", input);
    expect("row" in second && second.existing).toBe(true);
    expect(db.tables.standing_orders).toHaveLength(1);
  });
});

function seedRow(over: Partial<StandingOrderRow> = {}): Row {
  return {
    id: "s1",
    user_id: "u1",
    symbol: "TEM",
    side: "buy",
    qty: 6,
    entry_price: 70.5,
    stop_loss: 66,
    take_profit: 78,
    order_input: input,
    automated: false,
    guided_recommendation_id: null,
    status: "waiting",
    note: null,
    order_id: null,
    expires_at: "2026-12-23T21:00:00.000Z",
    created_at: "2026-12-23T14:01:00.000Z",
    updated_at: "2026-12-23T14:01:00.000Z",
    ...over,
  };
}

const at = () => new Date("2026-12-23T15:16:00Z");

describe("runStandingOrderSweep", () => {
  it("places a confirmed order through placement once, and alerts the member", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const place = vi.fn(async () => ({ status: 201, body: { order: { status: "filled" } }, orderId: "o1" }) as PlacedOrder);
    const notify = vi.fn(async () => undefined);
    const counts = await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify, now: at });
    expect(counts.placed).toBe(1);
    expect(place).toHaveBeenCalledWith(expect.anything(), "u1", expect.objectContaining({ qty: 6, side: "buy", mode: "paper", limitPrice: 70.5 }), { automated: false });
    expect(db.tables.standing_orders[0]).toMatchObject({ status: "placed", order_id: "o1" });
    expect(notify).toHaveBeenCalledWith("u1", expect.objectContaining({ verdict: "Your trade", title: "TEM: your order went in" }));
    // A second pass sends nothing.
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify, now: at });
    expect(place).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting, with no alert, while the entry hasn't confirmed or the bars can't be read", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place: async () => waiting(), notify, now: at });
    expect(db.tables.standing_orders[0].status).toBe("waiting");
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => ({ status: 503, body: { code: "confirmation_unavailable", error: "x" } }),
      notify,
      now: at,
    });
    expect(db.tables.standing_orders[0].status).toBe("waiting");
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => {
        throw new Error("feed down");
      },
      notify,
      now: at,
    });
    expect(db.tables.standing_orders[0].status).toBe("waiting");
    expect(notify).not.toHaveBeenCalled();
  });

  it("calls the order off on a close through the stop, and says nothing was placed", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place: async () => waiting({ stage: "dead" }), notify, now: at });
    expect(db.tables.standing_orders[0].status).toBe("called_off");
    expect(notify).toHaveBeenCalledWith("u1", expect.objectContaining({ body: expect.stringContaining("Nothing was placed") }));
  });

  it("ends a refused order with the refusal's words", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => ({ status: 409, body: { code: "kill_switch", error: "Trading is paused. Nothing was placed." } }),
      notify,
      now: at,
    });
    expect(db.tables.standing_orders[0]).toMatchObject({ status: "refused", note: "Trading is paused. Nothing was placed." });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("ends an order past its close without sending it", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ expires_at: "2026-12-23T15:00:00.000Z" })] });
    const place = vi.fn();
    const notify = vi.fn(async () => undefined);
    const counts = await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify, now: at });
    expect(counts.expired).toBe(1);
    expect(place).not.toHaveBeenCalled();
    expect(db.tables.standing_orders[0].status).toBe("expired");
  });

  it("never re-sends a row left mid-placement; it ends it and tells the member to check", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ status: "placing", updated_at: "2026-12-23T14:31:00.000Z" })] });
    const place = vi.fn();
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify, now: at });
    expect(place).not.toHaveBeenCalled();
    expect(db.tables.standing_orders[0].status).toBe("refused");
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("skips a cancelled row", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ status: "cancelled" })] });
    const place = vi.fn();
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify: vi.fn(), now: at });
    expect(place).not.toHaveBeenCalled();
  });

  it("attaches the order to its Guided Mode recommendation when it goes in", async () => {
    const db = fakeDb({
      standing_orders: [seedRow({ automated: true, guided_recommendation_id: "r1" })],
      guided_recommendations: [{ id: "r1", user_id: "u1", order_id: null }],
    });
    const place = vi.fn(async () => ({ status: 201, body: {}, orderId: "o9" }) as PlacedOrder);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify: vi.fn(async () => undefined), now: at });
    expect(place).toHaveBeenCalledWith(expect.anything(), "u1", expect.objectContaining({ qty: 6, mode: "paper" }), { automated: true });
    expect(db.tables.guided_recommendations[0].order_id).toBe("o9");
  });
});

describe("runStandingOrderSweep: guards from review", () => {
  it("a limit refusal's notice gives the reason and never claims the entry confirmed", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const notify = vi.fn<(id: string, notice: { title: string; body: string }) => Promise<undefined>>(async () => undefined);
    const error = "You already hold 5 stocks. GSPS trades at most 5 stocks at once, so close one before opening TEM. Nothing was placed.";
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => ({ status: 409, body: { code: "position_limit", error } }),
      notify,
      now: at,
    });
    const notice = notify.mock.calls[0][1];
    expect(notice.title).toBe("TEM: standing order stopped");
    expect(notice.body).toBe(`Your standing order to buy 6 TEM stopped. ${error}`);
    expect(notice.body).not.toMatch(/confirmed/i);
  });

  it("sends nothing outside the regular session, so a confirmed entry never rests as a limit", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const place = vi.fn();
    const counts = await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place,
      notify: vi.fn(),
      now: () => new Date("2026-12-23T14:16:00Z"), // 9:16 AM ET, premarket
    });
    expect(place).not.toHaveBeenCalled();
    expect(counts.skipped).toBe(1);
    expect(db.tables.standing_orders[0].status).toBe("waiting");
  });

  it("re-reads the order through the schema, refuses a live or malformed row, and sends it paper", async () => {
    const db = fakeDb({
      standing_orders: [
        seedRow({ id: "a", order_input: { ...input, mode: "live" } as OrderInput }),
        seedRow({ id: "b", order_input: { symbol: "TEM" } as unknown as OrderInput }),
      ],
    });
    const place = vi.fn();
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify, now: at });
    expect(place).not.toHaveBeenCalled();
    expect(db.tables.standing_orders.map((r) => r.status)).toEqual(["refused", "refused"]);
  });

  it("drops the extended-hours flag so the confirmed entry goes at the market", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ order_input: { ...input, extendedHours: true } as OrderInput })] });
    const place = vi.fn(async () => ({ status: 201, body: {}, orderId: "o1" }) as PlacedOrder);
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify: vi.fn(async () => undefined), now: at });
    const sent = (place.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(sent.extendedHours).toBeUndefined();
    expect(sent.mode).toBe("paper");
  });

  it("never stands past the close of the session it was set in, whatever the row says", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ expires_at: "2027-06-01T20:00:00.000Z", created_at: "2026-12-22T15:00:00.000Z" })] });
    const place = vi.fn();
    const counts = await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify: vi.fn(async () => undefined), now: at });
    expect(counts.expired).toBe(1);
    expect(place).not.toHaveBeenCalled();
  });

  it("keeps waiting when another order on the account holds the lock", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    const notify = vi.fn(async () => undefined);
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => ({ status: 409, body: { code: "order_in_progress", error: "Another order is being placed." } }),
      notify,
      now: at,
    });
    expect(db.tables.standing_orders[0].status).toBe("waiting");
    expect(notify).not.toHaveBeenCalled();
  });

  it("an awaiting refusal with no stage (the re-entry hold) ends as refused", async () => {
    const db = fakeDb({ standing_orders: [seedRow()] });
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => ({ status: 409, body: { code: "awaiting_confirmation", error: "The reversal waits." } }),
      notify: vi.fn(async () => undefined),
      now: at,
    });
    expect(db.tables.standing_orders[0].status).toBe("refused");
  });

  it("releases a Guided Mode recommendation when its standing order ends without an order", async () => {
    const db = fakeDb({
      standing_orders: [seedRow({ automated: true, guided_recommendation_id: "r1" })],
      guided_recommendations: [{ id: "r1", user_id: "u1", status: "executed", order_id: null }],
    });
    await runStandingOrderSweep(db as unknown as SupabaseClient, {
      place: async () => waiting({ stage: "dead" }),
      notify: vi.fn(async () => undefined),
      now: at,
    });
    expect(db.tables.guided_recommendations[0].status).toBe("expired");
  });

  it("stops claiming rows once the pass is over its time budget", async () => {
    const db = fakeDb({ standing_orders: [seedRow({ id: "a" }), seedRow({ id: "b", symbol: "XYZ" })] });
    const place = vi.fn(async () => waiting());
    await runStandingOrderSweep(db as unknown as SupabaseClient, { place, notify: vi.fn(), now: at, budgetMs: -1 });
    expect(place).not.toHaveBeenCalled();
  });
});
