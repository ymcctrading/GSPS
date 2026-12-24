/**
 * The one question every paper auto-trader asks before it opens anything new
 * (owner, 2026-12-23, approved plan, build 3: "pause after 3 straight losses,
 * and lock for the day at a 2% loss"; "Block auto-traders, warn people").
 *
 * - The lock: `dailyLossHold`, for the rest of the New York day.
 * - The pause: `readUserLossSeries`, three losing closes in a row, for the
 *   rest of that day and the next trading day. It is the same reading, over
 *   the same window, that a person's order is warned with, so the screen and
 *   the auto-trader never disagree. It counts every close on the account, a
 *   person's own included, as the lock does.
 *
 * Asked by the Portfolio Manager and member automations
 * (`lib/automation/portfolio-manager.ts`, `service.ts`), automated adds
 * (`pyramid-adds.ts`), the tier accounts' trader (`lib/demo/auto-trade.ts`),
 * the paper options trader (`lib/trade/sim-option-trader.ts`) and an automated
 * order resting at its fill (`lib/trade/resting-entry-guard.ts`). Exits, stops
 * and closes never ask.
 *
 * Intentional exceptions: a person's own order, Guided Mode's included (warned
 * by `ownEntryDayLossWarning` and `lossSeriesWarning`); live orders, since no
 * strategy may trade live (`strategyRegistry.ts`); the broker-held paper tests,
 * which run under their own frozen rules; and the replay, which holds no
 * account.
 *
 * Basis: 1. Stopping to study after two or three losses is the method's
 * (ref: SRC-007 pp. 12, 17, class A). The 2%, the count of exactly three and
 * the length of the pause are the owner's and engineering choices; no edge is
 * claimed. 2. Cycles: no periodicity claim, the day is a bookkeeping window.
 * 3. Rhythm, and Cause and Effect: losses come in runs, and the run itself is
 * what stops the next trade.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getOpenPosition } from "@/lib/brokers/simulator";
import { dailyLossHold, dailyLossNote, readDailyLoss } from "@/lib/risk/dailyLossLimit";
import { readUserLossSeries, shortDate } from "@/lib/risk/lossSeries";
import { isProtectiveOrder } from "@/lib/trade/kill-switch";

export interface AutoEntryHold {
  /** `limit`: locked for the day. `series`: paused after three losses. `unreadable`: a figure could not be read. */
  code: "limit" | "series" | "unreadable";
  reason: string;
}

/** Why an auto-trader may open nothing new for this account, or null. Fails closed. */
export async function autoEntryHold(supabase: SupabaseClient, userId: string, now: Date = new Date()): Promise<AutoEntryHold | null> {
  const day = await dailyLossHold(supabase, userId, now);
  if (day) return day;
  const series = await readUserLossSeries(supabase, userId, now).catch(() => null);
  if (!series) return { code: "unreadable", reason: "The last closed trades could not be read, so no new entry is placed." };
  if (!series.paused) return null;
  const until = series.resumesOn ? ` New entries resume ${shortDate(series.resumesOn)};` : "";
  return { code: "series", reason: `Paused after ${series.consecutiveLosses} losing trades in a row.${until} exits are unaffected.` };
}

/** One of GSPS's own practice accounts, where every order is an auto-trader's. An unreadable profile is not treated as one. */
export async function isPracticeAccount(supabase: SupabaseClient, userId: string): Promise<boolean> {
  const { data } = await supabase.from("profiles").select("is_demo").eq("id", userId).maybeSingle();
  return (data as { is_demo?: boolean } | null)?.is_demo === true;
}

/**
 * The warning for a person's own paper order once the day's limit is reached.
 * Read before the order is placed, so a close is told from an entry on the
 * book as it stood. Null for a close, a live order, or anything unreadable: a
 * warning never stands in an order's way.
 */
export async function ownEntryDayLossWarning(
  supabase: SupabaseClient,
  userId: string,
  order: { symbol: string; side: "buy" | "sell"; qty: number; mode: "paper" | "live" },
): Promise<string | null> {
  if (order.mode !== "paper") return null;
  try {
    const note = dailyLossNote(await readDailyLoss(supabase, userId));
    if (!note) return null;
    const held = await getOpenPosition(supabase, userId, order.symbol);
    return isProtectiveOrder(held?.side ?? null, order.side, order.qty, held?.qty ?? 0) ? null : note;
  } catch {
    return null;
  }
}

/** An accepted order's response with the warning added to any it already carries. */
export function withDayLossWarning(status: number, body: Record<string, unknown>, warning: string | null): Record<string, unknown> {
  if (!warning || status !== 200) return body;
  const prior = typeof body.warning === "string" && body.warning ? `${body.warning} ` : "";
  return { ...body, warning: `${prior}${warning}` };
}
