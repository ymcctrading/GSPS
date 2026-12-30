/**
 * Logs every buy setup for the nine-point score's forward test, whatever it
 * scores (owner, 2026-12-29). Rows are written here with their gates; the
 * points are filled in before the open (`fill.ts`) and the result after the
 * close (`outcome.ts`). Service role only: nothing here reaches a member, the
 * live score, a plan, an alert or an order.
 *
 * "pre_open" rows are the list before 9:30 AM New York time: the overnight
 * sweep's, refreshed by any scan that re-reads the stock before the open. A
 * setup that first appears during the session is "intraday", kept apart and
 * never counted.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ScanResult } from "@/lib/types";
import { hasTradePlan } from "@/lib/marketScan";
import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { etDateKey, etParts } from "@/lib/market/session";
import { shadowTradeSession } from "@/lib/shadow/session";
import { reachOf } from "@/lib/scoring/nine/setup";

export const NINE_TABLE = "nine_point_log";
/** 9:30 AM New York time, in minutes since midnight. */
export const OPEN_MINUTES = 9 * 60 + 30;

export type NinePhase = "pre_open" | "intraday";

/** A setup's session and phase from the time it was scanned. */
export function ninePhase(scannedAt: string, symbol: string): { session: string; phase: NinePhase } {
  const session = shadowTradeSession(scannedAt, symbol);
  const at = new Date(scannedAt);
  const during = etDateKey(at) === session && etParts(at).minutes >= OPEN_MINUTES;
  return { session, phase: during ? "intraday" : "pre_open" };
}

const finite = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n : null);

/** The row one scanned stock logs, or null when it has no buy setup. */
export function buildNineRow(r: ScanResult, source: string) {
  const setup = r.nineSetup;
  if (r.error || !setup || setup.rejected || r.direction !== "bullish" || !hasTradePlan(r) || !r.levels) return null;
  if (isCryptoSymbol(r.symbol)) return null;
  const { session, phase } = ninePhase(r.scannedAt, r.symbol);
  return {
    session_date: session,
    symbol: r.symbol.toUpperCase(),
    phase,
    source,
    scanned_at: r.scannedAt,
    entry: r.levels.entry,
    stop_loss: r.levels.stopLoss,
    take_profit_1: r.levels.takeProfit1,
    master_profit: r.levels.masterProfit,
    price_at_scan: r.currentPrice,
    day_range: finite(r.dayRange),
    reach: reachOf(r.currentPrice, r.levels.entry, r.dayRange),
    level_price: setup.level.price,
    level_since: setup.level.since,
    level_crossed: setup.level.crossed,
    indication_shown: setup.indicationShown,
    tp1_beyond_risk: setup.tp1BeyondRisk,
    holds: setup.holds,
    current_score: r.decision.score,
    current_state: r.decision.outputState,
    withdrawn_at: null as string | null,
  };
}

export type NineRow = NonNullable<ReturnType<typeof buildNineRow>>;

/**
 * Writes one batch of scanned stocks. Before the open a re-read replaces the
 * stock's row, and a stock read again with no buy setup left is marked
 * withdrawn: it was not on the list at the open. During the session only a
 * stock with no standing pre-open row is added, once. Best effort: a failure is
 * logged and never reaches the scan.
 */
export async function recordNineSetups(service: SupabaseClient, results: readonly ScanResult[], source: string): Promise<{ recorded: number; withdrawn: number }> {
  const out = { recorded: 0, withdrawn: 0 };
  try {
    // The market scan reads some stocks twice, the second time with a side
    // asked for: the first read with a buy setup is the row, and only a stock
    // every read found without one is off the list.
    const read = new Map<string, ScanResult[]>();
    for (const r of results) {
      // The sweep's stand-in for a scan that threw carries no symbol.
      if (!r.symbol || isCryptoSymbol(r.symbol)) continue;
      const symbol = r.symbol.toUpperCase();
      read.set(symbol, [...(read.get(symbol) ?? []), r]);
    }
    const rows: NineRow[] = [];
    const gone = new Map<string, string[]>();
    for (const [symbol, reads] of read) {
      const row = reads.map((r) => buildNineRow(r, source)).find((r) => r !== null);
      if (row) {
        rows.push(row);
        continue;
      }
      const { session, phase } = ninePhase(reads[0].scannedAt, symbol);
      if (phase === "pre_open" && reads.every((r) => !r.error)) gone.set(session, [...(gone.get(session) ?? []), symbol]);
    }

    const before = rows.filter((r) => r.phase === "pre_open");
    if (before.length > 0) {
      const { error } = await service.from(NINE_TABLE).upsert(before, { onConflict: "session_date,symbol,phase" });
      if (error) throw new Error(error.message);
      out.recorded += before.length;
    }

    for (const [session, symbols] of gone) {
      const { data, error } = await service
        .from(NINE_TABLE)
        .update({ withdrawn_at: new Date().toISOString() })
        .eq("session_date", session)
        .eq("phase", "pre_open")
        .is("withdrawn_at", null)
        .in("symbol", symbols)
        .select("symbol");
      if (error) throw new Error(error.message);
      out.withdrawn += (data ?? []).length;
    }

    const during = rows.filter((r) => r.phase === "intraday");
    if (during.length > 0) {
      const { data, error } = await service
        .from(NINE_TABLE)
        .select("symbol")
        .eq("session_date", during[0].session_date)
        .eq("phase", "pre_open")
        .is("withdrawn_at", null)
        .in("symbol", during.map((r) => r.symbol));
      if (error) throw new Error(error.message);
      const listed = new Set((data ?? []).map((d) => (d as { symbol: string }).symbol));
      const fresh = during.filter((r) => !listed.has(r.symbol));
      if (fresh.length > 0) {
        const { data: added, error: addError } = await service
          .from(NINE_TABLE)
          .upsert(fresh, { onConflict: "session_date,symbol,phase", ignoreDuplicates: true })
          .select("symbol");
        if (addError) throw new Error(addError.message);
        out.recorded += (added ?? []).length;
      }
    }
  } catch (err) {
    console.warn(`[nine-point] ${source} not logged: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}

/**
 * The scheduled market scan's part. A run after the close reads bars only
 * through the day before (`scanTicker`'s `sessions`), so its setups are not
 * the next session's list: the overnight sweep's are.
 */
export async function recordNineScan(service: SupabaseClient, results: readonly ScanResult[]): Promise<void> {
  const started = Date.now();
  const current = results.filter((r) => ninePhase(r.scannedAt, r.symbol).session === etDateKey(new Date(r.scannedAt)));
  if (current.length === 0) return;
  const { recorded, withdrawn } = await recordNineSetups(service, current, "market_scan");
  console.log(`[nine-point] market scan: ${recorded} rows, ${withdrawn} withdrawn in ${Date.now() - started}ms (after the response)`);
}
