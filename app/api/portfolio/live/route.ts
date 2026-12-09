/**
 * GSPS — /api/portfolio/live
 * The signed-in member's own live Alpaca account for the Portfolio page's
 * Live view: account figures, positions and working orders, read from the
 * broker with the keys the member connected in Settings
 * (`lib/brokers/live-creds.ts`). Read only: nothing here places, changes or
 * cancels an order. No live connection answers `{ connected: false }`.
 */

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";
import { getAccount, getOrders, getPositions, type AlpacaOrder } from "@/lib/brokers/alpaca";
import { summarizeLiveAccount } from "@/lib/portfolio/live-account";
import { liveOptionInfo, type LiveOptionInfo } from "@/lib/portfolio/live-option-info";
import { parseOccSymbol } from "@/lib/portfolio/occ";
import { fetchDayRanges, fetchOptionSnapshots } from "@/lib/data/alpaca";
import { isOwnerUserId } from "@/lib/auth/owner-id";
import { createServiceClient } from "@/lib/supabase/server";

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const conn = await readLiveAlpacaConnection(supabase, user.id);
  if (!conn || conn.creds.mode !== "live") return NextResponse.json({ connected: false });

  try {
    const [account, positions, orders] = await Promise.all([
      getAccount(conn.creds),
      getPositions(conn.creds),
      getOrders(conn.creds, "open") as Promise<AlpacaOrder[]>,
    ]);
    const info = await optionInfoFor(user.id, positions.map((p) => p.symbol)).catch((err) => {
      console.error("portfolio/live options:", err instanceof Error ? err.message : String(err));
      return new Map<string, LiveOptionInfo>();
    });
    return NextResponse.json(summarizeLiveAccount(account, positions, orders ?? [], info));
  } catch (err) {
    console.error("portfolio/live:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Your live account couldn't be read from the broker just now." }, { status: 502 });
  }
}

/**
 * Plain-terms facts for each option contract held: the feed's snapshot (Greeks),
 * the stock's price, and, for the owner's app-placed contracts, the stock stop
 * the plan recorded when it bought. A failed read leaves the rows as they were.
 */
async function optionInfoFor(userId: string, symbols: string[]): Promise<Map<string, LiveOptionInfo>> {
  const out = new Map<string, LiveOptionInfo>();
  const contracts = symbols.filter((s) => parseOccSymbol(s));
  if (contracts.length === 0) return out;
  const unders = [...new Set(contracts.map((s) => parseOccSymbol(s)!.underlying))];
  const [snaps, prices, stops] = await Promise.all([
    fetchOptionSnapshots({ symbols: contracts }).catch(() => ({})),
    fetchDayRanges(unders).catch(() => new Map<string, { price: number }>()),
    planStops(userId, contracts).catch(() => new Map<string, number>()),
  ]);
  for (const sym of contracts) {
    const u = parseOccSymbol(sym)!.underlying;
    const info = liveOptionInfo(sym, (snaps as Record<string, never>)[sym], prices.get(u)?.price ?? null, stops.get(sym) ?? null);
    if (info) out.set(sym, info);
  }
  return out;
}

/** The stock stop the options plan recorded at each contract's purchase (the owner's mirror only). */
async function planStops(userId: string, contracts: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!(await isOwnerUserId(userId))) return out;
  const { data, error } = await createServiceClient()
    .from("paper_mirror_events")
    .select("symbol, stop_price, created_at")
    .eq("mode", "live")
    .eq("action", "plan_open")
    .in("symbol", contracts)
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  for (const r of data ?? []) {
    const stop = Number(r.stop_price);
    if (Number.isFinite(stop) && stop > 0 && !out.has(String(r.symbol))) out.set(String(r.symbol), stop);
  }
  return out;
}
