/**
 * The trader's option record (migration 0165): what was bought and sold, and
 * why an entry was held, written once a day per symbol and reason; and a bell
 * notice for each buy and sale. Neither ever throws: a failed log never stops
 * a trade or an exit.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { nyDate } from "@/lib/brokers/live-momentum";

export type OptionLogKind = "bought" | "sold" | "held";

export async function logOption(supabase: SupabaseClient, userId: string, kind: OptionLogKind, symbol: string, note: string, now = Date.now()): Promise<void> {
  try {
    const { error } = await supabase
      .from("sim_option_log")
      .upsert({ user_id: userId, day: nyDate(now), kind, symbol: symbol.toUpperCase(), note }, { onConflict: "user_id,day,kind,symbol,note", ignoreDuplicates: true });
    if (error) console.error(`sim-option-log: ${symbol} ${kind} not logged: ${error.message}`);
  } catch (e) {
    console.error(`sim-option-log: ${symbol} ${kind} not logged: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A bell notice for a buy or a sale. The title says what, the body says why. */
export async function noticeOption(supabase: SupabaseClient, userId: string, symbol: string, title: string, body: string): Promise<void> {
  try {
    const { error } = await supabase.from("in_app_notifications").insert({ profile_id: userId, transition_id: null, symbol, verdict: "Your trade", title, body });
    if (error) console.error(`sim-option-log: bell notice for ${symbol} not written: ${error.message}`);
  } catch (e) {
    console.error(`sim-option-log: bell notice for ${symbol} not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}
