/**
 * A push and a bell notice for every live trade, as it happens (owner,
 * 2026-12-09: "I didn't receive a notification on my phone as it was
 * happening. which needs to be built"), and a warning each time the live
 * account's open positions reach another five (owner, 2026-12-09: "Live
 * should have the (soft) limits, with warnings for every 5 positions
 * opened").
 * -----------------------------------------------------------------------------
 * Every live order the app fills is already written to `paper_mirror_events`
 * (mode `live`): the stock and coin mirror's opens, adds, reductions, closes
 * and broker stops (`lib/brokers/paper-mirror.ts`), the options plan's buys
 * and sells (`lib/brokers/option-plan.ts`) and the loss guard's sells
 * (`lib/brokers/live-loss-guard.ts`). Each of those writes calls
 * `noticeLiveEvent` with the same row, so the account's owner gets one
 * "Your trade" notice per fill through `deliverKeyNotice`: the bell always,
 * and a push to every device where push is on, quiet hours ignored, since his
 * own money is moving.
 *
 * Freshness: these report a fill that has already happened, never a signal to
 * act on, so `checkAlertFreshness` (AGENTS.md, "Equity data delay") does not
 * apply, as for the simulator's own "Your trade" notices.
 *
 * The recipient is the member whose connection the live account is
 * (`broker_connections`, `alpaca_live`, active): the account's own owner, and
 * nobody else. Best effort: a notice that fails is logged and never stops the
 * order path.
 *
 * Mandate: a delivery channel, no market content, so the cycle checklist does
 * not apply. Hermetic: Cause and Effect, a notice is owed because a fill
 * happened. Law of Creation: fill ⊗ channel is a mixture; what it creates is
 * the owner's knowing at the moment it happens, which neither holds alone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { deliverKeyNotice, PORTFOLIO_PATH } from "@/lib/notifications/keyNotice";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { longDate } from "@/lib/portfolio/long-date";

/** A live event row as the writers insert it (only what a notice reads). */
export interface LiveEventRow {
  symbol: string;
  side?: string | null;
  action: string;
  qty?: number | string | null;
  status?: string | null;
  fill_price?: number | string | null;
  note?: string | null;
}

/** Open positions at each multiple of this bring a warning (owner's soft limit). */
export const LIVE_OPEN_WARNING_EVERY = 5;

const num = (v: unknown) => (v == null || v === "" ? NaN : Number(v));

/** What the contract or stock is, in plain words. */
function instrument(symbol: string): string {
  const o = parseOccSymbol(symbol);
  if (!o) return symbol;
  return `${o.underlying} $${o.strike} ${o.type === "call" ? "call" : "put"} (expires ${longDate(o.expiration)})`;
}

/** The notice for a live event, or null when the row is not a fill worth one. */
export function liveEventMessage(row: LiveEventRow): { title: string; body: string } | null {
  const filled = row.status === "filled" || row.status === "partially_filled";
  const qty = num(row.qty);
  const price = num(row.fill_price);
  const at = Number.isFinite(price) && price > 0 ? ` at $${price.toFixed(2)}` : "";
  const n = Number.isFinite(qty) && qty > 0 ? `${qty} ` : "";
  const what = instrument(row.symbol);
  const why = row.note ? ` ${row.note}` : "";
  switch (row.action) {
    case "open":
    case "add":
      if (!filled) return null;
      return { title: `Live: bought ${row.symbol}`, body: `Bought ${n}${what}${at}${row.side === "short" ? " (short)" : ""} in your live account.` };
    case "reduce":
      if (!filled) return null;
      return { title: `Live: sold part of ${row.symbol}`, body: `Sold ${n}${what}${at} in your live account, banking part of the trade.` };
    case "close":
      if (!filled) return null;
      return { title: `Live: sold ${row.symbol}`, body: `Sold ${n}${what}${at} in your live account.` };
    case "broker_stopped":
      return { title: `Live: ${row.symbol} stopped out`, body: `The resting stop on ${what} filled in your live account.` };
    case "plan_open":
      if (!filled) return null;
      return { title: `Live: bought ${instrument(row.symbol)}`, body: `Bought ${n}${what}${at} in your live account.${why}` };
    case "plan_close":
    case "plan_tp_filled":
      if (!filled) return null;
      return { title: `Live: sold ${instrument(row.symbol)}`, body: `Sold ${n}${what}${at} in your live account.${why}` };
    default:
      return null;
  }
}

/** The member whose live account this is, or null. */
async function liveAccountOwner(supabase: SupabaseClient): Promise<string | null> {
  const { data, error } = await supabase
    .from("broker_connections")
    .select("user_id")
    .eq("provider", "alpaca_live")
    .eq("status", "active")
    .limit(2);
  if (error || !data || data.length !== 1) return null;
  return (data[0] as { user_id?: string }).user_id ?? null;
}

/** Sends the notice for one live event row. Never throws. */
export async function noticeLiveEvent(
  supabase: SupabaseClient,
  row: LiveEventRow,
  deps: { deliver?: typeof deliverKeyNotice; owner?: (s: SupabaseClient) => Promise<string | null> } = {},
): Promise<void> {
  try {
    const msg = liveEventMessage(row);
    if (!msg) return;
    const owner = await (deps.owner ?? liveAccountOwner)(supabase);
    if (!owner) return;
    await (deps.deliver ?? deliverKeyNotice)(
      owner,
      { verdict: "Your trade", symbol: row.symbol, title: msg.title, body: msg.body, url: PORTFOLIO_PATH, tag: `live-${row.symbol}-${row.action}` },
      supabase,
    );
  } catch (e) {
    console.error(`live-notice: ${row.symbol} ${row.action}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * The soft limit: after an open, a warning when the open positions now
 * number a multiple of `LIVE_OPEN_WARNING_EVERY`. Nothing is refused.
 */
export function openCountWarning(openNow: number): { title: string; body: string } | null {
  if (!(openNow > 0) || openNow % LIVE_OPEN_WARNING_EVERY !== 0) return null;
  return {
    title: `Live: ${openNow} positions open`,
    body: `Your live account now holds ${openNow} open positions. There is no hard limit; this is a reminder every ${LIVE_OPEN_WARNING_EVERY} to check the account's total risk.`,
  };
}

/** Sends the soft-limit warning when the count calls for one. Never throws. */
export async function noticeOpenCount(
  supabase: SupabaseClient,
  openNow: number,
  deps: { deliver?: typeof deliverKeyNotice; owner?: (s: SupabaseClient) => Promise<string | null> } = {},
): Promise<void> {
  try {
    const msg = openCountWarning(openNow);
    if (!msg) return;
    const owner = await (deps.owner ?? liveAccountOwner)(supabase);
    if (!owner) return;
    await (deps.deliver ?? deliverKeyNotice)(owner, { verdict: "Your trade", symbol: "", title: msg.title, body: msg.body, url: PORTFOLIO_PATH, tag: "live-open-count" }, supabase);
  } catch (e) {
    console.error(`live-notice: open count: ${e instanceof Error ? e.message : String(e)}`);
  }
}
