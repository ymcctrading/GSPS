/**
 * The daily loss limit for automated paper trading (owner, 2026-12-23: "Block
 * on these four only", then 2%). Once an account's closed trades have lost its
 * limit in one New York day, no new entry is placed for it until the next day.
 * Exits never read this.
 *
 * Who it covers is decided in one place, `dailyLossPolicyFor`: today the four
 * tier practice accounts. Extending it to another auto-trader is a new policy
 * there, not a new check at each caller.
 *
 * The day's loss is the net realised result of paper trades closed today, the
 * same basis as the intraday loss warning (`lib/promotion/intraday-gate-usage.ts`);
 * open losses are not counted. The limit is a share of the capital the account
 * is set to start with, so it does not grow with the balance.
 *
 * Basis: 1. The method's rules on small, limited losses (private full text);
 * the 2% and the daily window are engineering choices. 2. Cycles: no
 * periodicity claim, the day is a bookkeeping window. 3. Cause and Effect: the
 * day's own losses are what stop the day.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { etDateKey } from "@/lib/market/session";
import { TIER_PAPER_FIGURES } from "@/lib/demo/tierFigures";
import type { PlatformTier } from "@/lib/tiers";

export const DAILY_LOSS_LIMIT_PCT = 2;

export interface DailyLossHold {
  /** `limit`: the account is covered and held. `unreadable`: whether it is covered could not be read. */
  code: "limit" | "unreadable";
  reason: string;
}

/** The account's limit in dollars, null when none applies, or "unreadable". */
export async function dailyLossPolicyFor(supabase: SupabaseClient, userId: string): Promise<number | null | "unreadable"> {
  const { data, error } = await supabase.from("profiles").select("is_demo, tier").eq("id", userId).maybeSingle();
  if (error) return "unreadable";
  const row = data as { is_demo?: boolean; tier?: string } | null;
  if (row?.is_demo !== true) return null;
  const figures = TIER_PAPER_FIGURES[row.tier as PlatformTier];
  return figures ? (figures.startingCash * DAILY_LOSS_LIMIT_PCT) / 100 : "unreadable";
}

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** Why this account may open nothing more today, or null. Fails closed for a covered account. */
export async function dailyLossHold(supabase: SupabaseClient, userId: string, now: Date = new Date()): Promise<DailyLossHold | null> {
  const limit = await dailyLossPolicyFor(supabase, userId);
  if (limit === null) return null;
  if (limit === "unreadable") return { code: "unreadable", reason: "Whether a daily loss limit applies could not be read, so no new entry is placed." };

  // A New York day is at most 25 hours long; the date key then decides.
  const { data, error } = await supabase
    .from("trade_logs")
    .select("profit_loss_dollars, exit_timestamp")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .gte("exit_timestamp", new Date(now.getTime() - 25 * 3600_000).toISOString());
  if (error) return { code: "limit", reason: "Today's closed trades could not be read, so no new entry is placed." };
  const today = etDateKey(now);
  const net = ((data ?? []) as { profit_loss_dollars: number | string | null; exit_timestamp: string }[])
    .filter((t) => etDateKey(new Date(t.exit_timestamp)) === today)
    .reduce((sum, t) => sum + Number(t.profit_loss_dollars ?? 0), 0);
  // Half a cent of tolerance: a sum of cents is not exact in floating point.
  if (net > -limit + 0.005) return null;
  return { code: "limit", reason: `Daily loss limit reached: ${usd(-net)} lost today against a limit of ${usd(limit)}. New entries resume the next day; exits are unaffected.` };
}
