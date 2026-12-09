/**
 * A hard dollar cap on what one live option contract may lose (owner,
 * 2026-12-09, on the MSTR put: "This trade is NOT allowed to surpass $9
 * loss. Auto close should this happen").
 *
 * The broker cannot rest a stop order on an option, so the app watches: this
 * guard runs every minute while the market is open (`/api/automation/live-guard`,
 * migration 0166), reads the contract's quote and sells at market when the
 * loss has reached the cap. A cap is a `plan_loss_cap` row in
 * `paper_mirror_events` (symbol = the contract, stop_price = the dollars),
 * so adding one needs no migration. It reads nothing from the broker when no
 * cap exists, and only ever sells; it never buys.
 *
 * How close it can hold: it sells when the bid is within one tick (one cent)
 * of the cap price, so the expected fill is at the cap price or a cent
 * better, but a market sell fills at the bid at that moment: a gap at the
 * open, or a bid that falls between two looks, fills past the cap.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { cancelOrder, closePosition, getOpenOrdersNested, getPositions, getOrder, type AlpacaCreds, type AlpacaOrder } from "@/lib/brokers/alpaca";
import { readLiveAlpacaConnection } from "@/lib/brokers/live-creds";
import { ownerUserId } from "@/lib/brokers/paper-mirror";
import { fetchOptionSnapshots } from "@/lib/data/alpaca";
import { parseOccSymbol } from "@/lib/portfolio/occ";

/** One cent: the option tick the trigger leads the cap price by. */
export const LOSS_GUARD_TICK = 0.01;

const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

/**
 * The per-share price at which the contract has lost `capDollars`, and
 * whether to sell now. Sells when the bid (else the last price) is at or
 * under that price plus one tick. Null when the figures can't be read, so an
 * unreadable quote never sells and never silently passes as safe (the caller
 * reports it).
 */
export function lossCapTrigger(p: { avgEntry: number; qty: number; capDollars: number; bid: number | null; last: number | null }): { capPrice: number; sell: boolean } | null {
  if (!(p.avgEntry > 0) || !(p.qty > 0) || !(p.capDollars > 0)) return null;
  const capPrice = Math.round((p.avgEntry - p.capDollars / (100 * p.qty)) * 10_000) / 10_000;
  const seen = p.bid != null && p.bid > 0 ? p.bid : p.last != null && p.last > 0 ? p.last : null;
  if (seen == null) return null;
  return { capPrice, sell: seen <= capPrice + LOSS_GUARD_TICK + 1e-9 };
}

export interface LossGuardResult {
  checked: number;
  closed: string[];
  errors: string[];
}

export async function guardLiveOptionLoss(supabase: SupabaseClient, now = Date.now()): Promise<LossGuardResult> {
  const out: LossGuardResult = { checked: 0, closed: [], errors: [] };
  if ((process.env.LIVE_MIRROR_DISABLED ?? "").trim().toLowerCase() === "true") return out;
  const { data: caps, error } = await supabase
    .from("paper_mirror_events")
    .select("symbol, stop_price, created_at")
    .eq("mode", "live")
    .eq("action", "plan_loss_cap")
    .order("created_at", { ascending: false });
  if (error) {
    out.errors.push(`loss caps: ${error.message}`);
    return out;
  }
  const capOf = new Map<string, number>();
  for (const r of caps ?? []) {
    const sym = String(r.symbol).toUpperCase();
    const d = num(r.stop_price);
    if (d > 0 && !capOf.has(sym) && parseOccSymbol(sym)) capOf.set(sym, d);
  }
  if (capOf.size === 0) return out;

  const userId = await ownerUserId(supabase);
  if (!userId) return out;
  const conn = await readLiveAlpacaConnection(supabase, userId);
  const creds: AlpacaCreds | null = conn && conn.creds.mode === "live" ? conn.creds : null;
  if (!creds) return out;

  const positions = (await getPositions(creds)).filter((p) => capOf.has(p.symbol.toUpperCase()) && num(p.qty) > 0);
  if (positions.length === 0) return out;
  const snaps = (await fetchOptionSnapshots({ symbols: positions.map((p) => p.symbol) }).catch(() => ({}))) as Record<string, { latestQuote?: { bp?: number } | null }>;

  for (const p of positions) {
    out.checked++;
    const sym = p.symbol.toUpperCase();
    const trig = lossCapTrigger({ avgEntry: num(p.avg_entry_price), qty: num(p.qty), capDollars: capOf.get(sym)!, bid: Number.isFinite(num(snaps[sym]?.latestQuote?.bp)) ? num(snaps[sym]?.latestQuote?.bp) : null, last: Number.isFinite(num(p.current_price)) ? num(p.current_price) : null });
    if (!trig) {
      out.errors.push(`${sym}: no readable quote or cost; the loss cap could not be checked.`);
      continue;
    }
    if (!trig.sell) continue;
    try {
      // A resting sell (the profit order) holds the contract; cancel it first.
      const open = (await getOpenOrdersNested(creds)).filter((o) => o.symbol === p.symbol && o.side === "sell");
      for (const o of open) {
        await cancelOrder(creds, o.id).catch(() => undefined);
        const c = (await getOrder(creds, o.id).catch(() => null)) as AlpacaOrder | null;
        if (c && c.status === "filled") throw new Error(`the resting sell ${o.id} filled first; nothing more to sell.`);
      }
      const sold = (await closePosition(creds, p.symbol)) as AlpacaOrder;
      out.closed.push(sym);
      const { error: e } = await supabase.from("paper_mirror_events").insert({
        mode: "live", position_id: crypto.randomUUID(), symbol: sym, side: "long", action: "plan_close", qty: num(p.qty), sim_price: null, stop_price: null,
        broker_order_id: sold.id, status: sold.status,
        note: `Loss cap: the contract had lost its $${capOf.get(sym)!.toFixed(2)} limit (cap price ${trig.capPrice}, cost ${num(p.avg_entry_price)}); sold at market at ${new Date(now).toISOString()}.`,
      });
      if (e) out.errors.push(`${sym}: sold, but the record failed: ${e.message}`);
    } catch (err) {
      out.errors.push(`${sym}: loss-cap sale failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}
