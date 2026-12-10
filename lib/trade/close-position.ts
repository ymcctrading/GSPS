/**
 * Closing a paper position at market, shared by `/api/positions/close` (one
 * position) and `/api/positions/close-all` (Gann's twice-a-year close-out and
 * rest, M-K4; owner's Q16, "Button"). The simulator fills synchronously, so
 * the fill and its trade log are written here.
 *
 * Two lifecycles meet: a protocol-managed position (a working `protocol_exits`
 * plan) is retired by `closeSimPlanForSymbol`, which writes its own blended
 * trade log; a plain position gets its trade log written directly, never both,
 * or the trade would be logged twice.
 *
 * No kill-switch check, deliberately: this only ever reduces or flattens an
 * existing position, and protective actions stay available (see
 * lib/trade/kill-switch.ts).
 */

import { regularSessionOpen } from "@/lib/trade/extended-hours";
import type { SupabaseClient } from "@supabase/supabase-js";
import { closePositionSim, getOpenPosition, hasWorkingPlan, listOpenPositions } from "@/lib/brokers/simulator";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { brokerStatusFrom, recordOrderExecution } from "@/lib/learning/record";
import { buildTradeLogRow } from "@/lib/portfolio/trade-log";
import { insertTradeLog } from "@/lib/portfolio/trade-log-insert";
import { closeSimPlanForSymbol, trimSimPlansForSymbol } from "@/lib/trade/exit-manager-sim";

export interface ClosedPosition {
  ok: true;
  alreadyFlat?: boolean;
  order?: { symbol: string; side: "buy" | "sell"; qty: number; filled_avg_price: number; status: "filled" };
  fullClose?: boolean;
  tradeLogged?: boolean;
  planRetired?: boolean;
  /**
   * Option closes only, so the person sees what the price was: a live quote,
   * or the contract's last real trade when no live quote was there.
   */
  price?: { source: "quote" | "last_trade"; asOf: string };
}

/** A close refused before anything was sold. */
export interface CloseRefused {
  ok: false;
  error: string;
  code: "managed_partial_close" | "market_closed";
}

/** True when every working plan on the symbol can give up part of its shares (no merged lots). */
async function canTrimPlans(supabase: SupabaseClient, userId: string, symbol: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("protocol_exits")
    .select("lots")
    .eq("user_id", userId)
    .eq("mode", "paper")
    .eq("symbol", symbol)
    .eq("status", "working")
    .is("merged_into", null);
  if (error) return false;
  return (data ?? []).every((r) => !Array.isArray(r.lots) || r.lots.length === 0);
}

/**
 * Close `qty` of a paper position (all of it when omitted) at market. A part
 * of a position with a working managed exit is sold and taken out of its
 * plan(s), which keep managing what is left.
 */
export async function closePaperPosition(
  supabase: SupabaseClient,
  userId: string,
  symbol: string,
  qty?: number,
): Promise<ClosedPosition | CloseRefused> {
  const ticker = symbol.toUpperCase();
  // Paper keeps live's hours (owner, 2026-12-10): nothing sells while the
  // market is closed; a coin trades around the clock.
  if (!regularSessionOpen(ticker)) {
    return {
      ok: false,
      error: `The market is closed (regular hours are 9:30 AM to 4:00 PM ET), so ${ticker} can't be sold now. Close it after the open. Nothing was sold.`,
      code: "market_closed",
    };
  }
  const startedAt = Date.now();
  const before = await getOpenPosition(supabase, userId, ticker);
  if (!before) return { ok: true, alreadyFlat: true };
  const part = qty != null && qty < before.qty - 1e-6;
  const managed = part ? (await hasWorkingPlan(supabase, userId, ticker)) !== false : false;
  // A part of a managed position is sold and taken out of its plan(s), which
  // keep managing the rest. A plan that can't be read, or a pyramided line
  // whose lots would no longer match, is refused with nothing sold.
  if (managed && !(await canTrimPlans(supabase, userId, ticker))) {
    return {
      ok: false,
      error: `Your ${ticker} position runs on a managed exit that can't be split here, so part of it can't be sold on its own. Close all of it, or edit its exit levels. Nothing was sold.`,
      code: "managed_partial_close",
    };
  }

  const fill = await closePositionSim(supabase, userId, ticker, qty);
  if (!fill) return { ok: true, alreadyFlat: true };

  const fullClose = qty == null || qty >= before.qty - 1e-6;

  // A full close retires a working protocol plan, which logs the trade
  // across whatever tranches already filled plus this close.
  const plan = fullClose ? await closeSimPlanForSymbol(supabase, userId, ticker, fill.price) : null;

  // A part of a managed position: the plans give up the shares and log them.
  const trimmed = managed ? await trimSimPlansForSymbol(supabase, userId, ticker, fill.qty, fill.price) : null;

  let tradeLogged = plan != null || (trimmed != null && trimmed.logged);
  if (!plan && !managed) {
    const row = buildTradeLogRow({
      userId,
      position: {
        id: before.id,
        symbol: before.symbol,
        asset_class: before.asset_class,
        qty: before.qty,
        avg_entry_price: before.avg_entry_price,
        opened_at: before.opened_at,
        side: before.side === "short" ? "sell" : "buy",
      },
      closedQty: fill.qty,
      exitPrice: fill.price,
    });
    const { error: logError } = await insertTradeLog(supabase, "paper", { ...row });
    if (logError) {
      console.error(`positions/close: trade log for ${row.symbol} not written — ${logError.message}`);
    } else {
      tradeLogged = true;
    }
  }

  await recordOrderExecution(userId, {
    symbol: ticker,
    assetClass: isCryptoSymbol(symbol) ? "crypto" : "us_equity",
    orderType: "market",
    side: before.side === "long" ? "sell" : "buy",
    quantity: fill.qty,
    filledPrice: fill.price,
    filledQty: fill.qty,
    brokerStatus: brokerStatusFrom("filled"),
    latencyMs: Date.now() - startedAt,
  });

  return {
    ok: true,
    order: { symbol: ticker, side: before.side === "long" ? "sell" : "buy", qty: fill.qty, filled_avg_price: fill.price, status: "filled" },
    fullClose,
    tradeLogged,
    planRetired: plan != null,
    ...(fill.priceSource && fill.priceAsOf ? { price: { source: fill.priceSource, asOf: fill.priceAsOf } } : {}),
  };
}

export interface CloseAllResult {
  closed: string[];
  failed: { symbol: string; error: string }[];
}

/** Close every open paper position at market, one after another. One failure doesn't stop the rest. */
export async function closeAllPaperPositions(supabase: SupabaseClient, userId: string): Promise<CloseAllResult> {
  const out: CloseAllResult = { closed: [], failed: [] };
  for (const p of await listOpenPositions(supabase, userId)) {
    try {
      const r = await closePaperPosition(supabase, userId, p.symbol);
      if (r.ok && !r.alreadyFlat) out.closed.push(p.symbol.toUpperCase());
    } catch (err) {
      out.failed.push({ symbol: p.symbol.toUpperCase(), error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
