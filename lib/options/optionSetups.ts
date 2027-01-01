/**
 * The setups an option may be bought on: a person's open monitors that read
 * Execute (7 or more of 9, choice C5 of the approved option rule table,
 * 2026-12-30), evaluated in the last day. One reader for the simulated option
 * trader, the broker paper plan and the live plan, so all three decide on the
 * same list.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { EXECUTE_SCORE_THRESHOLD } from "@/lib/scoring/weights";
import type { OptionType } from "@/lib/options/optionTiming";

export interface OptionSetup {
  /** The monitor's id: a setup is bought once. */
  id: string;
  symbol: string;
  side: "long" | "short";
  /** The stock plan's stop and first target. */
  stop: number;
  target: number | null;
  score: number;
  /** Buys nothing on this setup; what is already held is managed as before. */
  noBuy?: boolean;
}

const SETUP_FRESH_MS = 24 * 3600 * 1000;
const num = (v: unknown): number => (v == null || v === "" ? NaN : Number(v));

/** Rule 1: a call for a rise, a put for a fall. */
export const optionTypeFor = (side: "long" | "short"): OptionType => (side === "long" ? "call" : "put");

export async function readExecuteSetups(supabase: SupabaseClient, userId: string, now = Date.now()): Promise<OptionSetup[]> {
  const { data, error } = await supabase
    .from("active_monitors")
    .select("id, symbol, direction, score, stop_loss, take_profit_1, last_evaluated_at")
    .eq("profile_id", userId)
    .eq("state", "EXECUTE")
    .gte("last_evaluated_at", new Date(now - SETUP_FRESH_MS).toISOString());
  if (error) throw new Error(`active_monitors: ${error.message}`);
  return ((data ?? []) as Record<string, unknown>[]).flatMap((m) => {
    const symbol = String(m.symbol).toUpperCase();
    const stop = num(m.stop_loss);
    const target = num(m.take_profit_1);
    const score = num(m.score);
    if (m.direction !== "bullish" && m.direction !== "bearish") return [];
    if (!(stop > 0) || !(score >= EXECUTE_SCORE_THRESHOLD) || !/^[A-Z]{1,5}$/.test(symbol)) return [];
    return [{ id: String(m.id), symbol, side: m.direction === "bullish" ? ("long" as const) : ("short" as const), stop, target: target > 0 ? target : null, score }];
  });
}
