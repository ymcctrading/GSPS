import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_COULD_NOT_RUN,
  NOT_SENT,
  REFUSED_BEFORE_SENDING,
  UNCONFIRMED,
  orderMessage,
  sendOrder,
  type OrderContext,
} from "@/lib/trade/order-message";

const paper: OrderContext = { mode: "paper", symbol: "aapl", qty: 10 };
const live: OrderContext = { ...paper, mode: "live" };
const say = (status: number, body: Record<string, unknown> | null, order = paper) => orderMessage({ status, body }, order).text;

describe("orderMessage: the approved table", () => {
  it("before anything is sent", () => {
    expect(say(409, { code: "awaiting_confirmation", stage: "broken", error: "Waiting. Nothing was placed." })).toBe(
      "Entry conditions aren't met yet. No order has been sent.",
    );
    expect(say(409, { code: "awaiting_confirmation", stage: "dead", error: "Off. Nothing was placed." })).toBe(
      "This entry is off: price closed through the stop. No order has been sent.",
    );
    expect(say(409, { code: "max_open_symbols", error: "Close one first. Nothing was placed." })).toBe("Close one first. No order has been sent.");
    expect(say(503, { code: "confirmation_unavailable", error: "Couldn't read the bars. Nothing was placed; try again shortly." })).toBe(
      "Couldn't read the bars. No order has been sent. Try again shortly.",
    );
    expect(say(503, { code: "synthetic_market_data", error: "Market data is unavailable right now, so nothing was placed." })).toBe(
      "Market data is unavailable right now. No order has been sent. Try again shortly.",
    );
    expect(say(409, { code: "order_in_progress", error: "Another order is being placed. Nothing was placed; try again in a moment." })).toBe(
      "Another order is being placed. No order has been sent. Try again shortly.",
    );
    expect(say(409, { code: "expired", error: "This recommendation has expired. Refresh for a current one — nothing was placed." })).toBe(
      "This recommendation has expired. Refresh for a current one. No order has been sent.",
    );
    expect(say(409, { code: "fill_outran_bracket", error: "it filled at 476" })).not.toContain("filled");
    expect(say(409, { code: "already_resolved", error: "x" })).toBe("This was already acted on. Check your Portfolio before trying again.");
  });

  it("live", () => {
    const sent = { orderId: "o1", brokerOrderId: "b1", caveat: null };
    for (const status of ["new", "accepted", "pending_new"]) {
      expect(say(200, { ...sent, status }, live)).toBe("Order accepted. Waiting for it to fill.");
    }
    expect(say(200, { ...sent, status: "filled" }, live)).toBe("Order filled: 10 AAPL.");
    expect(say(200, { ...sent, status: "partially_filled" }, live)).toBe("Order partly filled, out of 10 AAPL.");
    expect(say(200, { ...sent, status: "accepted", warning: "Warning: 5 losses." }, live)).toBe(
      "Order accepted. Waiting for it to fill. Warning: 5 losses.",
    );
    expect(say(502, { code: "live_order_rejected", error: "The broker refused this order — no funds" }, live)).toBe("The broker refused this order — no funds");
    expect(say(200, { ...sent, status: "rejected" }, live)).toBe("The broker refused this order.");
    const partSaved = "Order sent, but GSPS couldn't save all of it. Check your broker.";
    expect(say(200, { ...sent, orderId: null, status: "accepted" }, live)).toBe(partSaved);
    expect(say(200, { ...sent, caveat: "exit not saved", status: "filled" }, live)).toBe(partSaved);
    expect(say(502, { code: "live_order_unconfirmed", error: "x" }, live)).toBe("We couldn't confirm this order. Check your broker before trying again.");
  });

  it("paper", () => {
    expect(say(200, { order: { status: "filled", filled_avg_price: 159.2 } })).toBe("Paper order filled: 10 AAPL at $159.20.");
    expect(say(200, { order: { status: "filled", filled_avg_price: 3.1 } }, { ...paper, qty: 2, option: true })).toBe(
      "Paper order filled: 2 contracts at $3.10.",
    );
    const unsaved = orderMessage({ status: 200, body: { order: { status: "filled" }, warning: "The exit wasn't saved." } }, paper);
    expect(unsaved).toEqual({ kind: "sent", ok: false, text: "Paper order filled: 10 AAPL. The exit wasn't saved." });
    expect(say(200, { order: { status: "new", filled_avg_price: null } })).toBe("Paper order set. It fills when price reaches your limit.");
    expect(say(502, { code: "simulated_order_error", error: "No live price" })).toBe(
      "We couldn't confirm this paper order. Check your Portfolio before trying again.",
    );
  });
});

describe("standing orders", () => {
  const body = { standing: { id: "s1", existing: false }, message: "Order set: Buy 10 AAPL near $100.00. GSPS sends it once the entry confirms." };
  it("says the order is set, and never that none was sent or that one filled", () => {
    expect(orderMessage({ status: 202, body }, paper)).toEqual({ kind: "standing", ok: true, text: body.message });
  });
  it("is unconfirmed without a saved id, and for a live order, which is never held", () => {
    expect(say(202, { message: body.message })).toBe(UNCONFIRMED.paper);
    expect(say(202, body, live)).toBe(UNCONFIRMED.live);
  });
  it("says a second one for the stock wasn't kept", () => {
    expect(say(409, { code: "standing_order_exists", error: "You already have a standing order for AAPL waiting. Cancel it first." })).toBe(
      `You already have a standing order for AAPL waiting. Cancel it first. ${NOT_SENT}`,
    );
  });
});

describe("any unrecognized state says it couldn't confirm", () => {
  const unknown: [string, number, Record<string, unknown> | null][] = [
    ["no reply", 0, null],
    ["an empty body", 200, {}],
    ["a refusal with no code", 400, { error: "Nothing was placed." }],
    ["a code nobody mapped", 409, { code: "brand_new_code", error: "Nothing was placed." }],
    ["a code that names an object property", 409, { code: "constructor" }],
    ["a server error page", 500, null],
    ["a redirect", 302, { code: "market_closed" }],
    ["an order status nobody mapped", 200, { order: { status: "weird" }, status: "weird", orderId: "o", brokerOrderId: "b" }],
    ["an ended live order", 200, { status: "canceled", orderId: "o", brokerOrderId: "b" }],
  ];
  it.each(unknown)("%s", (_name, status, body) => {
    expect(orderMessage({ status, body }, live)).toEqual({ kind: "unconfirmed", ok: false, text: UNCONFIRMED.live });
    expect(orderMessage({ status, body }, paper)).toEqual({ kind: "unconfirmed", ok: false, text: UNCONFIRMED.paper });
  });
});

describe(`"${NOT_SENT}" appears only where the code proves nothing was submitted`, () => {
  const proven = new Set([...CHECK_COULD_NOT_RUN, ...REFUSED_BEFORE_SENDING, "awaiting_confirmation"]);
  const source = readFileSync("lib/trade/place-order.ts", "utf8");
  const codesIn = (text: string) => [...text.matchAll(/code: "([a-z_]+)"/g)].map((m) => m[1]);

  /** Every placement code that is not proof, and why it isn't. */
  const notProof = new Set(["simulated_order_error", "live_order_rejected", "live_order_unconfirmed"]);

  it("every code placement returns is either proven or deliberately not", () => {
    const codes = new Set(codesIn(source));
    expect(codes.size).toBeGreaterThan(20);
    for (const code of codes) expect(proven.has(code) !== notProof.has(code), code).toBe(true);
  });

  it("no code returned after the live send, or after a paper write, is on the list", () => {
    const paperStart = source.indexOf('.from("orders")\n      .insert({');
    const paperEnd = source.indexOf("async function placeLiveOrder(");
    const liveSend = source.indexOf("order = await placeOrder(connection.creds");
    expect(paperStart).toBeGreaterThan(0);
    expect(paperEnd).toBeGreaterThan(paperStart);
    expect(liveSend).toBeGreaterThan(paperEnd);
    const after = [...codesIn(source.slice(paperStart, paperEnd)), ...codesIn(source.slice(liveSend))];
    expect(after.sort()).toEqual([...notProof].sort());
  });

  it("every listed code is one the server really returns", () => {
    const files = [
      "app/api/orders/route.ts", "app/api/guided/execute/route.ts", "lib/trade/place-order.ts", "lib/trade/close-position.ts",
      "lib/trade/order-lock.ts", "lib/trade/kill-switch.ts", "lib/trade/extended-hours.ts", "lib/trade/short-eligibility.ts",
      "lib/trade/short-study.ts", "lib/risk/gannCapital.ts", "lib/gann/pyramid.ts", "lib/options/tierMode.ts",
    ];
    const returned = new Set(files.flatMap((f) => codesIn(readFileSync(f, "utf8"))));
    expect([...proven].filter((code) => !returned.has(code))).toEqual([]);
  });

  it("closing a paper position refuses only before it sells, and Guided's own refusals come before its order", () => {
    const close = readFileSync("lib/trade/close-position.ts", "utf8");
    const sells = close.indexOf("await closePositionSim(");
    expect(sells).toBeGreaterThan(0);
    expect(codesIn(close.slice(0, sells))).toContain("market_closed");
    expect(codesIn(close.slice(sells))).toEqual([]);
    const guided = readFileSync("app/api/guided/execute/route.ts", "utf8");
    const places = guided.indexOf("await placeSimulatedOrder(");
    expect(places).toBeGreaterThan(0);
    // A standing order refused as a duplicate is written nowhere and sent nowhere.
    expect(codesIn(guided.slice(places))).toEqual(["standing_order_exists"]);
  });

  it("shows for the proven codes only, whatever the reply's own words", () => {
    for (const code of [...proven, ...notProof, "already_resolved", "other", ""]) {
      for (const status of [200, 409, 502]) {
        const shown = orderMessage({ status, body: { code, error: "Nothing was placed." } }, live).text.includes(NOT_SENT);
        expect(shown, `${code} ${status}`).toBe(status >= 400 && proven.has(code));
      }
    }
  });

  it("is written in one file only", () => {
    const files = ["app", "components", "lib"].flatMap((root) =>
      readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f))
        .map((f) => join(root, f)),
    );
    expect(files.filter((f) => /no order has been sent/i.test(readFileSync(f, "utf8")))).toEqual([join("lib", "trade", "order-message.ts")]);
  });
});

describe("sendOrder", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends once and reads a lost or unreadable reply as unconfirmed", async () => {
    const lost = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", lost);
    expect((await sendOrder("/api/orders", {}, live)).message.text).toBe(UNCONFIRMED.live);
    expect(lost).toHaveBeenCalledTimes(1);
    const page = vi.fn().mockResolvedValue(new Response("<html>", { status: 504 }));
    vi.stubGlobal("fetch", page);
    expect((await sendOrder("/api/orders", {}, paper)).message.text).toBe(UNCONFIRMED.paper);
    expect(page).toHaveBeenCalledTimes(1);
  });
});
