/**
 * A paper account's own starting capital (`paper_accounts.starting_cash`,
 * migration 0174). Until 2026-12-23 every rule that asks what an account began
 * with read the shared $100,000; the tier practice accounts now start at their
 * own figures (owner, 2026-12-23), so the trading unit, the profit rules and
 * the risk page read it here.
 *
 * An unreadable figure falls back to the shared one. That can't oversize a
 * smaller account: the trading unit is never more than the equity left
 * (`gannRiskCapital`).
 *
 * Intentional exceptions, still on the shared figure: Track Record promotion
 * (`lib/promotion/*`), which practice accounts can't use.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** What every account starts with unless its own row says otherwise. */
export const DEFAULT_STARTING_CASH = 100_000;

export async function readPaperStartingCash(supabase: SupabaseClient, userId: string): Promise<number> {
  return (await readPaperStartingCashOrNull(supabase, userId)) ?? DEFAULT_STARTING_CASH;
}

/**
 * The same figure, or null when it can't be read, for a rule the shared figure
 * could oversize (`lib/risk/tierRisk.ts`). An account not opened yet will open
 * with the shared figure, so that is its answer, not null.
 */
export async function readPaperStartingCashOrNull(supabase: SupabaseClient, userId: string): Promise<number | null> {
  try {
    const { data, error } = await supabase.from("paper_accounts").select("starting_cash").eq("user_id", userId).maybeSingle();
    if (error) return null;
    if (!data) return DEFAULT_STARTING_CASH;
    const value = Number((data as { starting_cash?: number | string }).starting_cash);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}
