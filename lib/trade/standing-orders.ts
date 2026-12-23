/**
 * GSPS — standing orders: an entry GSPS holds until it confirms.
 *
 * Owner (2026-12-23): "Users should be able to place orders, that are
 * automatically filled once price hits the 'at advertised' price. In the
 * picture above, it mentions that nothing was placed." On the confirmation
 * case: "Ok. Yes. Wait for confirmation. We are in accord." And: "Alert the
 * user of this function as well". Plan approved: "This is good. Proceed
 * forward".
 *
 * Until this, an advised entry tapped before it confirmed was refused by
 * placement (`awaiting_confirmation`, `lib/trade/place-order.ts`) and the
 * person left with nothing. Now that refusal, and only that one, is kept as a
 * standing order: the order exactly as sent, held here, not at the broker.
 * The sweep (`/api/standing-orders/sweep`, after each closed 15-minute bar)
 * sends it again through the same `placeSimulatedOrder`, so every check runs
 * again at that moment, and the confirmation rule is unchanged. Once a bar
 * confirms, placement sends it at the market with its stop and targets.
 *
 * Why it is held here and not rested as a limit at the broker: the entry goes
 * at the market once confirmed, never at a fixed price (never-failing rule 9,
 * ref: SRC-007 pp.43-45), on the reaction after the crossing (ref: SRC-004
 * pp.20, 46-47). So the fill is near the advertised entry, not fixed on it.
 *
 * How long it stands: through the session it was set for, until the close
 * (`nextClose`). The ticket's and Guided Mode's orders carry no plan, so their
 * confirmation reads that session's bars only (`closedSessionBars`); holding
 * the order past it would act on levels the next scan may have moved. A close
 * through the stop calls it off sooner (stage `dead`).
 *
 * Three-question basis:
 * 1. Gann: the reaction buy and rule 9 above; the order waits on the cause.
 * 2. Cycles: no periodicity claim, so the checklist does not apply.
 * 3. Hermetic: Cause and Effect. The order is the effect, the confirmation
 *    its cause. Creation: the person's intent ⊗ the market's confirmation
 *    makes an order that neither gives alone (the tap alone was refused; the
 *    confirmation alone placed nothing for them).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { OrderInput, PlacedOrder } from "@/lib/trade/place-order";
import { etCloseInstantOn, etDateKey, nextClose } from "@/lib/market/session";
import type { KeyNotice } from "@/lib/notifications/keyNotice";

export const STANDING_TABLE = "standing_orders";

export type StandingStatus = "waiting" | "placing" | "placed" | "called_off" | "refused" | "expired" | "cancelled";

export interface StandingOrderRow {
  id: string;
  user_id: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  entry_price: number | null;
  stop_loss: number | null;
  take_profit: number | null;
  order_input: OrderInput;
  automated: boolean;
  guided_recommendation_id: string | null;
  status: StandingStatus;
  note: string | null;
  order_id: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

/** Placement codes that mean "try again on the next bar", not a refusal of the order. */
const TRANSIENT_CODES = new Set(["confirmation_unavailable", "synthetic_market_data", "book_unreadable"]);

/** A claimed row older than this is treated as lost mid-placement (an engineering choice: one sweep apart). */
export const PLACING_STALE_MS = 15 * 60_000;

/**
 * Whether a placement answer is the one refusal a standing order replaces:
 * waiting on confirmation, not called off by a close through the stop.
 */
export function isAwaitingConfirmation(placed: PlacedOrder): boolean {
  const body = placed.body as { code?: unknown; stage?: unknown };
  return placed.status === 409 && body.code === "awaiting_confirmation" && body.stage !== "dead" && body.stage != null;
}

/**
 * When a standing order set at `now` stops standing: the next regular close,
 * 13:00 ET on an early-close day (`nextClose` alone reads 16:00 every day).
 */
export function standingExpiry(now: Date): Date {
  let probe = now;
  for (let i = 0; i < 10; i++) {
    const day = nextClose(probe);
    const close = etCloseInstantOn(etDateKey(day));
    if (close.getTime() > now.getTime()) return close;
    probe = new Date(day.getTime() + 60_000);
  }
  return nextClose(now);
}

function fmt(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? "—" : n.toFixed(2);
}

/** The line the ticket and Guided Mode show once the order is set. */
export function standingSetMessage(row: Pick<StandingOrderRow, "symbol" | "side" | "qty" | "entry_price">): string {
  const verb = row.side === "sell" ? "Sell" : "Buy";
  return (
    `Order set: ${verb} ${row.qty} ${row.symbol} near ${fmt(row.entry_price)}. ` +
    "The entry hasn't confirmed yet, so GSPS holds the order and sends it at the market, with its stop and take profit, " +
    "as soon as a bar confirms it. You'll get an alert when it goes in. It stands until today's close; cancel it any time in Portfolio."
  );
}

/** Saves a refused-for-confirmation order as a standing order, or returns the one already waiting on that symbol and side. */
export async function saveStandingOrder(
  supabase: SupabaseClient,
  userId: string,
  input: OrderInput,
  opts: { automated?: boolean; guidedRecommendationId?: string; note?: string; now?: Date } = {},
): Promise<{ row: StandingOrderRow; existing: boolean } | { error: string }> {
  const symbol = input.symbol.toUpperCase();
  const { data: open, error: readErr } = await supabase
    .from(STANDING_TABLE)
    .select("*")
    .eq("user_id", userId)
    .eq("symbol", symbol)
    .eq("side", input.side)
    .in("status", ["waiting", "placing"])
    .maybeSingle();
  if (readErr) return { error: readErr.message };
  if (open) return { row: open as StandingOrderRow, existing: true };

  const now = opts.now ?? new Date();
  const { data, error } = await supabase
    .from(STANDING_TABLE)
    .insert({
      user_id: userId,
      symbol,
      side: input.side,
      qty: input.qty,
      entry_price: input.limitPrice ?? null,
      stop_loss: input.attachLevels?.stopLoss ?? input.entryStop ?? null,
      take_profit: input.attachLevels?.takeProfit ?? input.entryTarget ?? null,
      order_input: input,
      automated: opts.automated === true,
      guided_recommendation_id: opts.guidedRecommendationId ?? null,
      status: "waiting",
      note: opts.note ?? null,
      expires_at: standingExpiry(now).toISOString(),
    })
    .select("*")
    .single();
  if (error || !data) return { error: error?.message ?? "not saved" };
  return { row: data as StandingOrderRow, existing: false };
}

export type SweepOutcome = "placed" | "waiting" | "called_off" | "refused" | "expired" | "skipped";

export interface SweepDeps {
  place: (supabase: SupabaseClient, userId: string, input: OrderInput, options: { automated?: boolean }) => Promise<PlacedOrder>;
  notify: (profileId: string, notice: KeyNotice) => Promise<unknown>;
  now?: () => Date;
}

/** The notice for one ending, in plain trading words (no source is named on any surface). */
export function standingNotice(row: StandingOrderRow, outcome: Exclude<SweepOutcome, "waiting" | "skipped">, detail?: string): KeyNotice {
  const verb = row.side === "sell" ? "sell" : "buy";
  const head = `${row.qty} ${row.symbol}`;
  const base = { verdict: "Your trade" as const, symbol: row.symbol, url: "/portfolio#standing-orders", tag: `standing-${row.id}` };
  switch (outcome) {
    case "placed":
      return {
        ...base,
        title: `${row.symbol}: your order went in`,
        body: `The entry confirmed, so your standing order to ${verb} ${head} was sent at the market, with its stop at ${fmt(row.stop_loss)} and take profit at ${fmt(row.take_profit)}.${detail ? ` ${detail}` : ""}`,
      };
    case "called_off":
      return {
        ...base,
        title: `${row.symbol}: standing order called off`,
        body: `Price closed through the stop at ${fmt(row.stop_loss)} before the entry confirmed, so your standing order to ${verb} ${head} was called off. Nothing was placed.`,
      };
    case "expired":
      return {
        ...base,
        title: `${row.symbol}: standing order ended`,
        body: `The entry didn't confirm before the close, so your standing order to ${verb} ${head} ended. Nothing was placed.`,
      };
    case "refused":
      return {
        ...base,
        title: `${row.symbol}: standing order not placed`,
        body: `The entry confirmed, but your standing order to ${verb} ${head} couldn't be placed: ${detail ?? "it was refused."}`,
      };
  }
}

async function finish(
  supabase: SupabaseClient,
  row: StandingOrderRow,
  status: StandingStatus,
  fields: { note?: string | null; order_id?: string | null } = {},
  fromStatus: StandingStatus = "placing",
): Promise<boolean> {
  const { data } = await supabase
    .from(STANDING_TABLE)
    .update({ status, ...fields, updated_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("status", fromStatus)
    .select("id");
  return Array.isArray(data) && data.length > 0;
}

/**
 * One pass over every standing order: expire those past their close, send the
 * rest through placement, and tell the member about each ending. Each row is
 * claimed (`waiting` -> `placing`) before it is sent, so two passes never place
 * it twice.
 */
export async function runStandingOrderSweep(
  supabase: SupabaseClient,
  deps: SweepDeps,
): Promise<Record<SweepOutcome, number>> {
  const now = deps.now?.() ?? new Date();
  const counts: Record<SweepOutcome, number> = { placed: 0, waiting: 0, called_off: 0, refused: 0, expired: 0, skipped: 0 };

  // A row left `placing` by a pass that died: its order may or may not exist,
  // so it is never sent again; the member is told to check.
  const staleBefore = new Date(now.getTime() - PLACING_STALE_MS).toISOString();
  const { data: stale } = await supabase.from(STANDING_TABLE).select("*").eq("status", "placing").lt("updated_at", staleBefore);
  for (const row of (stale ?? []) as StandingOrderRow[]) {
    const note = "The send was interrupted, so it wasn't retried. Check your orders before placing it again.";
    if (await finish(supabase, row, "refused", { note })) {
      counts.refused++;
      await deps.notify(row.user_id, standingNotice(row, "refused", note));
    }
  }

  const { data, error } = await supabase.from(STANDING_TABLE).select("*").eq("status", "waiting").order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  for (const row of (data ?? []) as StandingOrderRow[]) {
    if (Date.parse(row.expires_at) <= now.getTime()) {
      if (await finish(supabase, row, "expired", {}, "waiting")) {
        counts.expired++;
        await deps.notify(row.user_id, standingNotice(row, "expired"));
      } else counts.skipped++;
      continue;
    }
    // Claim it: only one pass sends it.
    const { data: claimed } = await supabase
      .from(STANDING_TABLE)
      .update({ status: "placing", updated_at: now.toISOString() })
      .eq("id", row.id)
      .eq("status", "waiting")
      .select("id");
    if (!claimed || claimed.length === 0) {
      counts.skipped++;
      continue;
    }

    let placed: PlacedOrder;
    try {
      placed = await deps.place(supabase, row.user_id, row.order_input, { automated: row.automated });
    } catch (err) {
      // Thrown before an answer: treated like an unreadable feed, tried again next bar.
      console.error(`[standing-orders] ${row.id} threw:`, err);
      await finish(supabase, row, "waiting", { note: "Couldn't check the entry this time; trying again on the next bar." });
      counts.waiting++;
      continue;
    }
    const body = placed.body as { code?: string; stage?: string; error?: string; warning?: string };

    if (placed.status < 400) {
      await finish(supabase, row, "placed", { order_id: placed.orderId ?? null, note: null });
      if (row.guided_recommendation_id && placed.orderId) {
        await supabase
          .from("guided_recommendations")
          .update({ order_id: placed.orderId })
          .eq("id", row.guided_recommendation_id)
          .eq("user_id", row.user_id);
      }
      counts.placed++;
      await deps.notify(row.user_id, standingNotice(row, "placed", typeof body.warning === "string" ? body.warning : undefined));
    } else if (isAwaitingConfirmation(placed) || TRANSIENT_CODES.has(body.code ?? "") || placed.status === 503) {
      await finish(supabase, row, "waiting", { note: typeof body.error === "string" ? body.error : null });
      counts.waiting++;
    } else if (body.code === "awaiting_confirmation" && body.stage === "dead") {
      await finish(supabase, row, "called_off", { note: body.error ?? null });
      counts.called_off++;
      await deps.notify(row.user_id, standingNotice(row, "called_off"));
    } else {
      const reason = typeof body.error === "string" ? body.error : `refused (${placed.status}).`;
      await finish(supabase, row, "refused", { note: reason });
      counts.refused++;
      await deps.notify(row.user_id, standingNotice(row, "refused", reason));
    }
  }
  return counts;
}
