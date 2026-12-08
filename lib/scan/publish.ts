/**
 * Turning a market scan into the rows the dashboard reads, and saving them.
 *
 * Two rules the previous write path broke, both of which left the dashboard
 * showing a stale day with no explanation:
 *
 * 1. A published row is a trade plan. Migration `0006` makes the four price
 *    columns NOT NULL, so one planless result in the batch makes Postgres
 *    reject all thirty rows — not just that one.
 * 2. The day is never cleared until its replacement is safely stored. The old
 *    path deleted the day first and inserted second, so a rejected insert
 *    emptied the lists instead of leaving the previous run in place.
 */

import { decisionRecordFields, type DecisionRecordFields } from "@/lib/scan/decisionRecord";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hasTradePlan } from "@/lib/marketScan";
import { toPublicSignalSummary } from "@/lib/signals/publicSummary";
import { toPublicScoreSummary } from "@/lib/scoring/public-summary";
import type { ScanResult } from "@/lib/types";
import { STORED_STRATEGY_VERSION } from "@/lib/backtest/publicVersion";

export type Direction = "bullish" | "bearish";

const DIRECTIONS: Direction[] = ["bullish", "bearish"];

export interface DailyScanRow extends Partial<Omit<DecisionRecordFields, "strategy_version">> {
  scan_date: string;
  direction: Direction;
  rank: number;
  symbol: string;
  score: number;
  output_state: string;
  /** STRATEGY_VERSION's label when written (migrations 0094, 0128). */
  strategy_version: string;
  entry: number;
  stop_loss: number;
  take_profit_1: number;
  master_profit: number;
  detail: Record<string, unknown>;
  /**
   * Set explicitly on every write (migration 0072) — a Postgres
   * ON CONFLICT DO UPDATE only refreshes columns present in the payload, so
   * this has to travel with every row rather than relying on the column's
   * own `default now()`, which only fires on first insert.
   */
  updated_at: string;
}

/**
 * A Postgres error arriving through PostgREST is a plain object, not an
 * `Error`, so `String(err)` renders it "[object Object]" — which is what the
 * refresh button reported for two days while a NOT NULL violation went unread.
 * Everything the driver knows about the failure is kept, in the order an
 * operator needs it.
 */
export function describeDbError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;

  if (err !== null && typeof err === "object") {
    const e = err as { message?: string; details?: string; hint?: string; code?: string };
    const text = [e.message, e.details, e.hint].filter(Boolean).join(" — ");
    if (text) return e.code ? `${text} [${e.code}]` : text;
    try {
      return JSON.stringify(err);
    } catch {
      /* circular or otherwise unserialisable — fall through to String() */
    }
  }

  return String(err);
}

/**
 * Last line of defence before the table: nothing without a full trade plan is
 * published, whatever ranking upstream decided. Ranks are assigned after the
 * filter so the stored list stays 1..n with no gaps.
 */
export function buildScanRows(
  scanDate: string,
  direction: Direction,
  results: ScanResult[],
  /** The live score-adjustment model's version the scan ran with (null: default weights). */
  modelVersion: number | null = null,
): DailyScanRow[] {
  const writtenAt = new Date().toISOString();
  return results.filter(hasTradePlan).map((r, i) => ({
    // The canonical decision record's fields (lib/scan/decisionRecord.ts, migration 0161).
    ...decisionRecordFields(r, modelVersion),
    scan_date: scanDate,
    direction,
    rank: i + 1,
    symbol: r.symbol,
    score: r.decision.score,
    output_state: r.decision.outputState,
    // The rules that produced this verdict (review finding P-02, migration 0094).
    strategy_version: STORED_STRATEGY_VERSION,
    updated_at: writtenAt,
    // hasTradePlan has already established these four are finite numbers.
    entry: r.levels!.entry,
    stop_loss: r.levels!.stopLoss,
    take_profit_1: r.levels!.takeProfit1,
    master_profit: r.levels!.masterProfit,
    detail: {
      currentPrice: r.currentPrice,
      // A day's range, so the lists can tell a plan to take today from a
      // resting order (lib/setups/resting.ts, owner 2026-10-21).
      dayRange: r.dayRange ?? null,
      // The Resting tier (lib/setups/resting.ts#setupTier, 2026-10-28): the
      // plan would be Execute but its order rests at its level.
      resting: r.decision.outputState !== "Reject" && r.decision.resting === true,
      // Whether the plan's crossing still waits on its daily close 3 points
      // past the level (W006 Rule 3(b)), so the intraday scan times only a
      // reaction to a crossing made (lib/scanner/intraday.ts, plan_level_held).
      entryAwaitsCrossing: r.levels?.entryAwaitsCrossing === true,
      // The decision state, and the buying point set aside against the trend
      // (never-failing rule 5), so the lists can say so (D-06).
      decisionState: r.decision.decisionState ?? null,
      setAsideEntry: r.setAsideEntry ?? null,
      // The setup brief, public strings only (lib/setups/brief.ts, owner
      // 2026-11-11). The trace stays on the server.
      brief: r.brief ?? null,
      // When the plan was priced, not just which day it is filed under. The
      // pre-open cron reads the previous session's closed bars, and the date
      // alone cannot show that — see pricedBeforeSession in scan/freshness.
      scannedAt: r.scannedAt,
      // Which bet the row is: a reversion against the trend, or a setup
      // taken with it. The lists render
      // them together, so the distinction has to survive the round trip.
      setupKind: r.setupKind,
      momentumElevated: r.momentumElevated,
      pattern: r.pattern,
      // The per-pillar rollup, never the breakdown. `daily_scans` is read by
      // anyone with the public key (production policy "daily_scans public
      // read"), and the breakdown is the scoring model written out longhand:
      // every check, its pillar and its note (`lib/scoring/public-summary.ts`
      // keeps it server-side everywhere else). The Gann readings (fans, the
      // square, cycles) were stored here too and read by nothing.
      scoreSummary: r.decision.summary ?? toPublicScoreSummary(r.decision),
      retired: r.decision.breakdown.some((b) => b.key === "stopBreach" && !b.passed),
      trends: r.trends.map((t) => ({ timeframe: t.timeframe, direction: t.direction })),
      // The Signal and Regime Engine's rollup — computed by every scan
      // (scanTicker), but until now dropped on the daily/cron persistence
      // path while the manual scanner (app/(app)/scanner/page.tsx's own
      // toRow) kept it. That gap is exactly the "not existing everywhere it
      // applies is equal to not existing anywhere" case AGENTS.md's
      // cross-platform-consistency principle names: the dashboard and any
      // other view fed by `daily_scans` never showed Watchlist/Qualified/
      // A-tier or the regime state, only a manually-run scan did.
      signal: toPublicSignalSummary(
        r.signals?.trendPullback,
        r.signals?.trendBreakout,
        r.signals?.confirmedReversal,
        r.signals?.rangeReversion,
      ),
    },
  }));
}

/**
 * Why a scan's lists must not be published, or null when they may. A run whose
 * stock bars never arrived scored no stock (`MarketScanOutput.equitiesRead`);
 * its lists hold only crypto and funds, and writing them would overwrite and
 * prune the day's stock rows, which share the (scan_date, direction, rank) key.
 */
export function publishRefusal(output: { equitiesRead: boolean }): string | null {
  return output.equitiesRead ? null : "stock bars not read by the deadline; the earlier lists stand";
}

export interface PersistOutcome {
  persisted: boolean;
  /** Rows now published for the day. */
  count: number;
  /** Why nothing was saved. Null on success. */
  error: string | null;
}

/**
 * Publish a day's rows, upserting over the unique (scan_date, direction, rank)
 * key so the previous run stays readable until the replacement lands. Rows
 * beyond the new list — a shorter day than the last one — are pruned after the
 * upsert succeeds.
 */
export async function persistDailyScans(
  client: SupabaseClient,
  scanDate: string,
  rows: DailyScanRow[],
): Promise<PersistOutcome> {
  if (rows.length === 0) {
    // Not a failure to save: there was nothing worth saving. Wiping the day
    // over it would trade a stale list for an empty one.
    return {
      persisted: false,
      count: 0,
      error: "no setup cleared the protocol with a complete trade plan",
    };
  }

  const { error } = await client
    .from("daily_scans")
    .upsert(rows, { onConflict: "scan_date,direction,rank" });
  if (error) {
    return { persisted: false, count: 0, error: describeDbError(error) };
  }

  // A shorter list than the run it replaces leaves higher ranks behind. The new
  // rows are already live, so a failure here is a stale tail, not a failed save.
  //
  // A direction that produced nothing is pruned to nothing, deliberately. The
  // alternative — skipping the prune at zero to protect the earlier run — keeps
  // rows the current scan does not stand behind, and the reader cannot tell:
  // both sides render as one list under one scan date. "Six shorts, priced this
  // morning, that this afternoon's scan no longer finds" is exactly the kind of
  // half-true screen this pipeline has already been burned by. `gt(rank, 0)`
  // deletes every row for that direction when the new run wrote none.
  //
  // The case that skipping was meant to guard — a run that failed rather than
  // found nothing — is caught above: a scan that resolves no symbol at all
  // produces zero rows on BOTH sides and returns before touching the table. One
  // side empty while the other is full is a real reading of the tape.
  for (const direction of DIRECTIONS) {
    const written = rows.filter((r) => r.direction === direction).length;
    const { error: pruneError } = await client
      .from("daily_scans")
      .delete()
      .eq("scan_date", scanDate)
      .eq("direction", direction)
      .gt("rank", written);
    if (pruneError) {
      console.warn(
        `daily_scans: ${direction} rows above rank ${written} on ${scanDate} were not cleared — ${describeDbError(pruneError)}`,
      );
    }
  }

  return { persisted: true, count: rows.length, error: null };
}
