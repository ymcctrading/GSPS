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
 * at the market once confirmed, never at a fixed price (ref:
 * SRC-007 pp.43-45), on the reaction after the crossing (ref: SRC-004
 * pp.20, 46-47). So the fill is near the advertised entry, not fixed on it.
 *
 * How long it stands: through the session it was set for, until the close
 * (`standingExpiry`). Holding it past that would act on levels the next scan
 * may have moved. A close through the stop calls it off sooner (stage
 * `dead`). It is sent only while the regular session is open, so a confirmed
 * entry always goes at the market and never rests as a limit outside it.
 *
 * Paper only: a scheduled job never sends a live order with no person
 * present (live trading is authorised by people, AGENTS.md).
 *
 * Three-question basis:
 * 1. Method: the reaction entry and the market-order rule above (ref:
 *    SRC-004, SRC-007); the order waits on its cause.
 * 2. Cycles: no periodicity claim, so the checklist does not apply.
 * 3. Design principle: cause and effect. The order is the effect, the
 *    confirmation its cause. Creation: the person's intent and the market's
 *    confirmation make an order that neither gives alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { OrderSchema, type OrderInput, type PlacedOrder } from "@/lib/trade/place-order";
import { etCloseInstantOn, etDateKey, nextClose } from "@/lib/market/session";
import { regularSessionOpen } from "@/lib/trade/extended-hours";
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
const TRANSIENT_CODES = new Set(["confirmation_unavailable", "synthetic_market_data", "book_unreadable", "order_in_progress"]);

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

/** "4:00 PM ET today" or "1:00 PM ET Thu, Dec 24": when a standing order stops standing. */
export function standingUntil(expiresAt: string, now: Date = new Date()): string {
  const at = new Date(expiresAt);
  const time = at.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  if (etDateKey(at) === etDateKey(now)) return `${time} ET today`;
  const day = at.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" });
  return `${time} ET ${day}`;
}

/** The line the ticket and Guided Mode show once the order is set. */
export function standingSetMessage(
  row: Pick<StandingOrderRow, "symbol" | "side" | "qty" | "entry_price" | "expires_at">,
  now: Date = new Date(),
): string {
  const verb = row.side === "sell" ? "Sell" : "Buy";
  return (
    `Order set: ${verb} ${row.qty} ${row.symbol} near ${fmt(row.entry_price)}. ` +
    "The entry hasn't confirmed yet, so GSPS holds the order and sends it at the market, with its stop and take profit, " +
    `as soon as a bar confirms it during market hours. You'll get an alert when it goes in. It stands until the close (${standingUntil(row.expires_at, now)}); cancel it any time in Portfolio.`
  );
}

/** Whether this order may become a standing order: paper only. */
export function canStand(input: Pick<OrderInput, "mode">): boolean {
  return input.mode !== "live";
}

/** Saves a refused-for-confirmation order as a standing order, or returns the one already waiting on that symbol and side. */
export async function saveStandingOrder(
  supabase: SupabaseClient,
  userId: string,
  input: OrderInput,
  opts: { automated?: boolean; guidedRecommendationId?: string; note?: string; now?: Date } = {},
): Promise<{ row: StandingOrderRow; existing: boolean } | { error: string }> {
  if (!canStand(input)) return { error: "live orders are not held" };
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
  /** Whether the regular session is open for this symbol now (defaults to `regularSessionOpen`). */
  sessionOpen?: (symbol: string, now: Date) => boolean;
  /** Stop claiming new rows after this many ms of the pass (the route's 60 s limit). */
  budgetMs?: number;
}

/** Default time budget for one pass: leaves headroom under the route's 60 s. */
export const SWEEP_BUDGET_MS = 45_000;

/**
 * The order a row sends: re-read through the order schema (a row is never
 * sent unvalidated), paper only, and without the extended-hours flag, since it
 * is sent only in the regular session, where the confirmed entry goes at the
 * market. Null when it doesn't parse or isn't paper.
 */
export function sendableInput(row: Pick<StandingOrderRow, "order_input">): OrderInput | null {
  const parsed = OrderSchema.safeParse(row.order_input);
  if (!parsed.success || !canStand(parsed.data)) return null;
  const { extendedHours: _extended, ...rest } = parsed.data as OrderInput & { extendedHours?: boolean };
  void _extended;
  return rest as OrderInput;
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
      // Says only that it stopped, and why: placement checks position limits
      // and capital before the confirmation, so the entry may not have
      // confirmed; and an interrupted send may have gone in.
      return {
        ...base,
        title: `${row.symbol}: standing order stopped`,
        body: `Your standing order to ${verb} ${head} stopped. ${detail ?? "The order was refused. Nothing was placed."}`,
      };
  }
}

async function finish(
  supabase: SupabaseClient,
  row: StandingOrderRow,
  status: StandingStatus,
  fields: { note?: string | null; order_id?: string | null } = {},
  fromStatus: StandingStatus = "placing",
  attempts = 1,
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    const { data, error } = await supabase
      .from(STANDING_TABLE)
      .update({ status, ...fields, updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", fromStatus)
      .select("id");
    if (Array.isArray(data) && data.length > 0) return true;
    if (!error) return false;
    console.error(`[standing-orders] ${row.id} -> ${status} not written: ${error.message}`);
  }
  return false;
}

/** A Guided Mode recommendation whose standing order ended without an order is resolved as expired. */
async function releaseGuided(supabase: SupabaseClient, row: StandingOrderRow, note: string): Promise<void> {
  if (!row.guided_recommendation_id) return;
  await supabase
    .from("guided_recommendations")
    .update({ status: "expired", resolution_note: note })
    .eq("id", row.guided_recommendation_id)
    .eq("user_id", row.user_id)
    .eq("status", "executed")
    .is("order_id", null);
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
      await releaseGuided(supabase, row, note);
      await deps.notify(row.user_id, standingNotice(row, "refused", note));
    }
  }

  const { data, error } = await supabase.from(STANDING_TABLE).select("*").eq("status", "waiting").order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const sessionOpen = deps.sessionOpen ?? ((symbol: string, at: Date) => regularSessionOpen(symbol, at));
  const budget = deps.budgetMs ?? SWEEP_BUDGET_MS;
  const started = Date.now();
  for (const row of (data ?? []) as StandingOrderRow[]) {
    // Never later than the close of the session it was set in, whatever the
    // row says.
    const expiry = Math.min(Date.parse(row.expires_at), standingExpiry(new Date(row.created_at)).getTime());
    if (!(expiry > now.getTime())) {
      if (await finish(supabase, row, "expired", {}, "waiting")) {
        counts.expired++;
        await releaseGuided(supabase, row, "Standing order ended at the close without the entry confirming.");
        await deps.notify(row.user_id, standingNotice(row, "expired"));
      } else counts.skipped++;
      continue;
    }
    // Sent only in the regular session, where the confirmed entry goes at the
    // market; outside it placement would rest a limit instead.
    if (!sessionOpen(row.symbol, now) || Date.now() - started > budget) {
      counts.skipped++;
      continue;
    }
    const input = sendableInput(row);
    if (!input) {
      const note = "This order couldn't be read back as a paper order, so it wasn't sent.";
      if (await finish(supabase, row, "refused", { note }, "waiting")) {
        counts.refused++;
        await releaseGuided(supabase, row, note);
        await deps.notify(row.user_id, standingNotice(row, "refused", note));
      }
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
      placed = await deps.place(supabase, row.user_id, input, { automated: row.automated });
    } catch (err) {
      // Thrown before an answer: treated like an unreadable feed, tried again next bar.
      console.error(`[standing-orders] ${row.id} threw:`, err);
      await finish(supabase, row, "waiting", { note: "Couldn't check the entry this time; trying again on the next bar." }, "placing", 3);
      counts.waiting++;
      continue;
    }
    const body = placed.body as { code?: string; stage?: string; error?: string; warning?: string };

    if (placed.status < 400) {
      // Retried: a lost write would leave the row to the stale pass, which
      // would report a filled order as interrupted.
      await finish(supabase, row, "placed", { order_id: placed.orderId ?? null, note: null }, "placing", 3);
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
      await releaseGuided(supabase, row, "Standing order called off: price closed through the stop.");
      await deps.notify(row.user_id, standingNotice(row, "called_off"));
    } else {
      const reason = typeof body.error === "string" ? body.error : `refused (${placed.status}).`;
      await finish(supabase, row, "refused", { note: reason });
      counts.refused++;
      await releaseGuided(supabase, row, `Standing order refused: ${reason}`);
      await deps.notify(row.user_id, standingNotice(row, "refused", reason));
    }
  }
  return counts;
}
