/**
 * The daily loss limit on paper (owner, 2026-12-23: 2%, and "Block auto-traders,
 * warn people"). Once an account's closed trades have lost its limit in one
 * New York day, no auto-trader opens anything new for it until the next day,
 * and an order the person places carries a warning. Exits never read this.
 *
 * Auto-traders ask through `autoEntryHold` (`lib/risk/autoEntryHold.ts`),
 * which adds the pause after three losses. The limit itself is decided in one
 * place, `dailyLossPolicyFor`: the four tier practice accounts at their own
 * figures, every other account at 2% of the capital it started with.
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
import { readPaperStartingCashOrNull } from "@/lib/portfolio/startingCash";
import type { PlatformTier } from "@/lib/tiers";

export const DAILY_LOSS_LIMIT_PCT = 2;

export interface DailyLossHold {
  /** `limit`: the account is held. `unreadable`: its limit could not be read. */
  code: "limit" | "unreadable";
  reason: string;
}

/** The account's limit in dollars, or "unreadable". */
export async function dailyLossPolicyFor(supabase: SupabaseClient, userId: string): Promise<number | "unreadable"> {
  const { data, error } = await supabase.from("profiles").select("is_demo, tier").eq("id", userId).maybeSingle();
  if (error) return "unreadable";
  const row = data as { is_demo?: boolean; tier?: string } | null;
  if (row?.is_demo !== true) {
    const start = await readPaperStartingCashOrNull(supabase, userId);
    return start == null ? "unreadable" : (start * DAILY_LOSS_LIMIT_PCT) / 100;
  }
  const figures = TIER_PAPER_FIGURES[row.tier as PlatformTier];
  return figures ? (figures.startingCash * DAILY_LOSS_LIMIT_PCT) / 100 : "unreadable";
}

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export interface DailyLossReading {
  limitUsd: number;
  /** The day's net realised result, or null when it could not be read. */
  netUsd: number | null;
  reached: boolean;
}

/** Today's paper result against the account's limit, or "unreadable" when the limit can't be read. */
export async function readDailyLoss(supabase: SupabaseClient, userId: string, now: Date = new Date()): Promise<DailyLossReading | "unreadable"> {
  const limitUsd = await dailyLossPolicyFor(supabase, userId);
  if (limitUsd === "unreadable") return "unreadable";

  // A New York day is at most 25 hours long; the date key then decides.
  const { data, error } = await supabase
    .from("trade_logs")
    .select("profit_loss_dollars, exit_timestamp")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .gte("exit_timestamp", new Date(now.getTime() - 25 * 3600_000).toISOString());
  if (error) return { limitUsd, netUsd: null, reached: false };
  const today = etDateKey(now);
  const netUsd = ((data ?? []) as { profit_loss_dollars: number | string | null; exit_timestamp: string }[])
    .filter((t) => etDateKey(new Date(t.exit_timestamp)) === today)
    .reduce((sum, t) => sum + Number(t.profit_loss_dollars ?? 0), 0);
  // Half a cent of tolerance: a sum of cents is not exact in floating point.
  return { limitUsd, netUsd, reached: netUsd <= -limitUsd + 0.005 };
}

/** Why no auto-trader may open anything more for this account today, or null. Fails closed. */
export async function dailyLossHold(supabase: SupabaseClient, userId: string, now: Date = new Date()): Promise<DailyLossHold | null> {
  const day = await readDailyLoss(supabase, userId, now);
  if (day === "unreadable") return { code: "unreadable", reason: "The daily loss limit could not be read, so no new entry is placed." };
  if (day.netUsd == null) return { code: "unreadable", reason: "Today's closed trades could not be read, so no new entry is placed." };
  if (!day.reached) return null;
  return { code: "limit", reason: `Daily loss limit reached: ${usd(-day.netUsd)} lost today against a limit of ${usd(day.limitUsd)}. New entries resume the next day; exits are unaffected.` };
}

/** The warning a person's own paper entry carries once the limit is reached, or null. Never a block. */
export function dailyLossNote(day: DailyLossReading | "unreadable"): string | null {
  if (day === "unreadable" || day.netUsd == null || !day.reached) return null;
  return `Warning: your paper account has lost ${usd(-day.netUsd)} today, at or past its daily loss limit of ${usd(day.limitUsd)}. Consider stopping for the day. Your own orders still go through; any automated trading opens nothing new until tomorrow.`;
}
