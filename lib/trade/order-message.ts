/**
 * What a person reads after pressing Buy or Sell, one message per order state.
 *
 * Owner (2026-12-23) approved the state table this file implements, in his
 * words "add a test that any unrecognized state shows the "couldn't confirm"
 * message". So "No order has been sent" is said only for the codes listed
 * below, each returned by the server before anything is written or sent; a
 * new or missing code, a lost reply and a reply that isn't JSON all read as
 * unconfirmed. Every order form uses `sendOrder`.
 */

import { formatUsd } from "@/lib/utils";

export type OrderMessageKind = "sent" | "standing" | "not_sent" | "refused" | "acted_on" | "incomplete" | "unconfirmed";

export interface OrderMessage {
  kind: OrderMessageKind;
  /** The order went through with nothing left for the person to check. */
  ok: boolean;
  text: string;
}

export interface OrderContext {
  mode: "paper" | "live";
  symbol: string;
  qty: number;
  option?: boolean;
}

/** The server's reply. Status 0: no readable reply arrived. */
export interface OrderReply {
  status: number;
  body: Record<string, unknown> | null;
}

export const NOT_SENT = "No order has been sent.";
export const UNCONFIRMED: Record<OrderContext["mode"], string> = {
  live: "We couldn't confirm this order. Check your broker before trying again.",
  paper: "We couldn't confirm this paper order. Check your Portfolio before trying again.",
};
const INCOMPLETE = "Order sent, but GSPS couldn't save all of it. Check your broker.";

/** A check couldn't run, so placement stopped before sending. */
export const CHECK_COULD_NOT_RUN: ReadonlySet<string> = new Set([
  "confirmation_unavailable",
  "synthetic_market_data",
  "book_unreadable",
  "no_reference_price",
  "live_equity_unreadable",
  "live_positions_unreadable",
  "live_open_risk_unreadable",
  "order_in_progress",
  "order_lock_unavailable",
]);

/** A rule or a request check refused the order before sending. */
export const REFUSED_BEFORE_SENDING: ReadonlySet<string> = new Set([
  // The request itself (app/api/orders, app/api/guided/execute).
  "not_signed_in",
  "invalid_order",
  "recommendation_not_found",
  // One standing order per stock and side: this one was not kept.
  "standing_order_exists",
  // lib/trade/place-order.ts
  "already_flat",
  "fill_outran_bracket",
  "flips_position",
  "invalid_bracket",
  "invalid_price_increment",
  "live_options_unsupported",
  "live_reserve_floor",
  "managed_limit_close",
  "managed_partial_close",
  "no_live_connection",
  "position_limit",
  "pro_intraday_gate",
  "risk_over_five_points",
  "shared_live_view_only",
  "stop_required",
  // The modules it asks: hours, options, capital, adds, shorts, the halt.
  "average_a_loss",
  "capital_per_share",
  "extended_hours_automated",
  "extended_hours_limit_required",
  "extended_hours_options",
  "market_closed",
  "market_closed_options",
  "max_open_symbols",
  "not_shortable",
  "option_expired",
  "option_same_day",
  "option_short_term",
  "risk_one_tenth",
  "risk_tenth_of_profits",
  "short_not_enabled",
  "short_study_only",
  "trading_disabled",
  // Guided, before its claim (app/api/guided/execute).
  "cap_reached",
  "changed",
  "expired",
  "live_brokerage",
  "resize_required",
  "unsizeable",
]);

/** Broker statuses of an order it holds and hasn't filled. */
const BROKER_ACCEPTED: ReadonlySet<string> = new Set(["new", "accepted", "pending_new", "accepted_for_bidding", "held"]);

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The server's reason without its own "Nothing was placed" ending, which `NOT_SENT` replaces. */
function reasonOf(error: string): string {
  const cut = error
    .replace(/(?:,? so|\s*[;—–-])?\s*nothing was (?:placed|sold)(?:[;,.]? try again (?:shortly|in a moment))?\.?$/i, "")
    .trim();
  return !cut || /[.!?]$/.test(cut) ? cut : `${cut}.`;
}

const join = (...parts: string[]) => parts.filter(Boolean).join(" ");

export function orderMessage(reply: OrderReply, order: OrderContext): OrderMessage {
  const unconfirmed: OrderMessage = { kind: "unconfirmed", ok: false, text: UNCONFIRMED[order.mode] };
  const { status, body } = reply;
  if (!body) return unconfirmed;
  if (status >= 200 && status < 300) return (order.mode === "live" ? liveSent(body, order) : paperSent(body, order)) ?? unconfirmed;
  if (status < 400) return unconfirmed;

  const code = str(body.code);
  const error = str(body.error);
  const notSent = (text: string): OrderMessage => ({ kind: "not_sent", ok: false, text });
  if (code === "awaiting_confirmation") {
    return notSent(
      body.stage === "dead"
        ? `This entry is off: price closed through the stop. ${NOT_SENT}`
        : `Entry conditions aren't met yet. ${NOT_SENT}`,
    );
  }
  if (code === "already_resolved") {
    return { kind: "acted_on", ok: false, text: "This was already acted on. Check your Portfolio before trying again." };
  }
  if (code === "live_order_rejected") {
    return { kind: "refused", ok: false, text: error || "The broker refused this order." };
  }
  if (CHECK_COULD_NOT_RUN.has(code)) return notSent(join(reasonOf(error), NOT_SENT, "Try again shortly."));
  if (code === "fill_outran_bracket") {
    // The server's sentence says "it filled at"; it wrote and sent nothing.
    return notSent(`The market moved past the plan's stop or target before this order could be placed. Refresh the setup and try again at current prices. ${NOT_SENT}`);
  }
  if (REFUSED_BEFORE_SENDING.has(code)) return notSent(join(reasonOf(error), NOT_SENT));
  return unconfirmed;
}

function sizeText(order: OrderContext): string {
  return order.option ? `${order.qty} contract${order.qty === 1 ? "" : "s"}` : `${order.qty} ${order.symbol.toUpperCase()}`;
}

function liveSent(body: Record<string, unknown>, order: OrderContext): OrderMessage | null {
  const status = str(body.status);
  if (status === "rejected") return { kind: "refused", ok: false, text: "The broker refused this order." };
  const sent =
    status === "filled"
      ? `Order filled: ${sizeText(order)}.`
      : status === "partially_filled"
        ? `Order partly filled, out of ${sizeText(order)}.`
        : BROKER_ACCEPTED.has(status)
          ? "Order accepted. Waiting for it to fill."
          : null;
  if (!sent || !str(body.brokerOrderId)) return null;
  // A losing streak warns and never blocks (owner, 2026-12-16): any warning is shown.
  const warning = str(body.warning);
  if (!str(body.orderId) || str(body.caveat)) return { kind: "incomplete", ok: false, text: join(INCOMPLETE, warning) };
  return { kind: "sent", ok: true, text: join(sent, warning) };
}

function paperSent(body: Record<string, unknown>, order: OrderContext): OrderMessage | null {
  // Saved, not sent: it goes in once a bar confirms the entry (lib/trade/standing-orders.ts, `standingSetMessage`).
  if (str((body.standing as { id?: unknown } | null | undefined)?.id) && str(body.message)) {
    return { kind: "standing", ok: true, text: str(body.message) };
  }
  const placed = (body.order ?? null) as Record<string, unknown> | null;
  const warning = str(body.warning);
  if (str(placed?.status) === "filled" || body.closedPosition === true) {
    const price = Number(placed?.filled_avg_price ?? NaN);
    const at = Number.isFinite(price) && price > 0 ? ` at ${formatUsd(price)}` : "";
    return { kind: "sent", ok: !warning, text: join(`Paper order filled: ${sizeText(order)}${at}.`, warning) };
  }
  if (str(placed?.status) === "new") {
    return { kind: "sent", ok: !warning, text: join("Paper order set. It fills when price reaches your limit.", warning) };
  }
  return null;
}

/**
 * Sends an order once and says what happened to it. Never throws and never
 * retries: a request that fails, or a reply that can't be read, is unconfirmed.
 */
export async function sendOrder(
  url: "/api/orders" | "/api/guided/execute",
  payload: unknown,
  order: OrderContext,
): Promise<{ reply: OrderReply; message: OrderMessage }> {
  let reply: OrderReply = { status: 0, body: null };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body: unknown = await res.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      reply = { status: res.status, body: body as Record<string, unknown> };
    }
  } catch {
    // Left as no readable reply.
  }
  return { reply, message: orderMessage(reply, order) };
}
