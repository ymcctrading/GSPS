/**
 * The trendline breaks a member sees: their tier's version only
 * (`trendlineBreakVersion`, lib/entitlements/policy.ts), decided here on the
 * server. One reader for the Dashboard and the stock's own page, so the two
 * never disagree.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { EntitlementPolicy } from "@/lib/entitlements/policy";
import { trendlineBreakView, type TrendlineBreakView } from "@/lib/setups/trendline/card";
import { toRow } from "@/lib/setups/trendline/store";
import { etDateKey, mostRecentClose } from "@/lib/market/session";

export interface TrendlineBreaks {
  /** Waiting for the buy, newest confirmation first, as many as the tier's lists show. */
  waiting: TrendlineBreakView[];
  /** How many more are waiting than shown. */
  moreWaiting: number;
  /** Bought and still running. */
  bought: TrendlineBreakView[];
  /** Ended since the last close, so a member who took one learns it is over. */
  ended: TrendlineBreakView[];
}

export const NO_TRENDLINE_BREAKS: TrendlineBreaks = { waiting: [], moreWaiting: 0, bought: [], ended: [] };

type Policy = Pick<EntitlementPolicy, "trendlineBreakVersion" | "maxDashboardSetupsPerScan">;

const COLUMNS = "id, symbol, version, status, confirm_date, confirmed_at, last_bar, closed_through, closed_through_price, last_price, ended_on, state, updated_at";

async function read(service: SupabaseClient, policy: Policy, now: Date, symbol?: string): Promise<TrendlineBreakView[]> {
  const since = etDateKey(mostRecentClose(now));
  let q = service
    .from("trendline_setups")
    .select(COLUMNS)
    .eq("version", policy.trendlineBreakVersion)
    .or(`status.in.(waiting,open),and(status.eq.ended,ended_on.gte.${since})`)
    .order("confirmed_at", { ascending: false })
    .order("symbol")
    .limit(1000);
  if (symbol) q = q.eq("symbol", symbol);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (
    ((data ?? []) as Record<string, unknown>[])
      .map(toRow)
      // One that never had a first target was never shown, so its end isn't either.
      .filter((r) => r.setup.state.target != null)
      .map((r) => trendlineBreakView(r, now))
  );
}

export async function getTrendlineBreaks(service: SupabaseClient, policy: Policy, now = new Date()): Promise<TrendlineBreaks> {
  const all = await read(service, policy, now);
  const waiting = all.filter((v) => v.status === "waiting");
  const shown = waiting.slice(0, policy.maxDashboardSetupsPerScan);
  return {
    waiting: shown,
    moreWaiting: waiting.length - shown.length,
    bought: all.filter((v) => v.status === "bought"),
    ended: all.filter((v) => v.status === "ended"),
  };
}

export async function getTrendlineBreaksForSymbol(service: SupabaseClient, policy: Policy, symbol: string, now = new Date()): Promise<TrendlineBreakView[]> {
  return read(service, policy, now, symbol.toUpperCase());
}
