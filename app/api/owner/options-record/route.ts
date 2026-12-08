/**
 * GSPS — /api/owner/options-record
 * GET: the owner's record of the trader's own options: the last days' log
 * (bought, sold, held and why) and the contracts still open, with the same
 * text the 5 PM report carries. 404 for anyone but the owner.
 */

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { ownerOf } from "@/lib/auth/owner";
import { nyDate } from "@/lib/brokers/live-momentum";
import { optionRecordText, type OpenOptionLine, type OptionLogLine } from "@/lib/trade/sim-option-record";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const owner = ownerOf(user);
  if (!owner) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const since = nyDate(Date.now() - 6 * 86_400_000);
  const [{ data: log }, { data: open }] = await Promise.all([
    supabase.from("sim_option_log").select("day, kind, symbol, note, at").eq("user_id", owner.id).gte("day", since).order("at", { ascending: false }).limit(200),
    supabase.from("sim_option_exits").select("symbol, underlying, entry_premium, held_reason, same_day").eq("user_id", owner.id).eq("status", "working"),
  ]);
  const lines = (log ?? []) as OptionLogLine[];
  const openLines = ((open ?? []) as Record<string, unknown>[]).map((o): OpenOptionLine => ({
    symbol: String(o.symbol),
    underlying: String(o.underlying),
    entry_premium: Number(o.entry_premium),
    held_reason: (o.held_reason as string | null) ?? null,
    same_day: o.same_day === true,
  }));
  const day = nyDate(Date.now());
  return NextResponse.json({ day, log: lines, open: openLines, text: optionRecordText(day, lines, openLines) }, { headers: { "cache-control": "private, no-store" } });
}
