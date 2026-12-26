/**
 * GSPS — the weekend crypto scan (ROADMAP.md Q2, "Crypto scanner"; owner,
 * 2026-12-25: "Crypto first, then private forex").
 *
 * The market scan runs on weekdays, so the crypto pairs, whose market never
 * closes, went unread from Friday evening to Monday morning unless a person
 * refreshed the lists by hand. `/api/market-scan?universe=crypto` scores
 * `CRYPTO_UNIVERSE` alone at the weekend and republishes the lists with the
 * fresh pairs in them. Weekday runs, market holidays included, already score
 * the pairs beside the stocks, so this path does nothing on a weekday.
 *
 * Every reader of the lists takes the newest `scan_date` whole, so a list
 * holding crypto alone would hide the last session's stock plans until Monday.
 * The stock and fund rows are therefore carried over exactly as they were
 * written, `updated_at` and `detail.scannedAt` included: a carried plan never
 * claims a read it did not have.
 *
 * Mandate: (1) the score is `scanTicker`'s, unchanged, one method read in each
 * market (`cryptoUniverse.ts`); (2) no periodicity claim; (3) Rhythm, a
 * returning run anchored to the clock; (4) the stocks' closed-market plans and
 * the pairs' open-market plans are a mixture on one list, not a third thing.
 * The four-hour cadence (migration 0173) is an engineering choice.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isCryptoSymbol } from "@/lib/market/cryptoSymbol";
import { lastTradingDayBefore } from "@/lib/market/calendar";
import { etDateKey } from "@/lib/market/session";
import { cryptoBuyList, scanEveryChart } from "@/lib/marketScan";
import { CRYPTO_UNIVERSE } from "@/lib/scan/cryptoUniverse";
import { tierRank } from "@/lib/scan/listOrder";
import { buildScanRows, describeDbError, type DailyScanRow } from "@/lib/scan/publish";
import type { ScanResult } from "@/lib/types";
import type { UniverseThresholds } from "@/lib/universe/eligibility";

/** A stored row as it can be written again: the table's own id and creation time stay behind. */
type StoredRow = DailyScanRow & { id?: unknown; created_at?: unknown };

function tierOfRow(r: DailyScanRow): number {
  return tierRank(r.output_state === "Watch" && r.detail?.resting === true ? "Resting" : r.output_state);
}

/**
 * The weekend's lists: every carried stock and fund row, untouched but for its
 * date and rank, and the fresh crypto rows in place of the old ones. A pair in
 * `unread` (its scan errored) keeps its earlier plan the same way: not being
 * read is no verdict on it. Execute
 * ranks first, then Resting, then Watch, as `compareForList` does; within a
 * tier the carried rows keep their order and the pairs follow, because the
 * strength the scan orders a tier by is not stored on a row.
 */
export function mergeWeekendRows(
  scanDate: string,
  stored: readonly StoredRow[],
  crypto: readonly DailyScanRow[],
  unread: ReadonlySet<string> = new Set(),
): DailyScanRow[] {
  const out: DailyScanRow[] = [];
  for (const direction of ["bullish", "bearish"] as const) {
    const carried = stored
      .filter((r) => r.direction === direction && (!isCryptoSymbol(r.symbol) || unread.has(r.symbol)))
      .sort((a, b) => a.rank - b.rank)
      .map((r): DailyScanRow => {
        const row = { ...r };
        delete row.id;
        delete row.created_at;
        return row;
      });
    const merged = [...carried, ...crypto.filter((r) => r.direction === direction)].sort((a, b) => tierOfRow(b) - tierOfRow(a));
    merged.forEach((r, i) => out.push({ ...r, scan_date: scanDate, rank: i + 1 }));
  }
  return out;
}

export interface WeekendCryptoScan {
  scanDate: string;
  scans: ScanResult[];
  bullish: ScanResult[];
  rows: DailyScanRow[];
  /** Why the lists must not be published, or null when they may. */
  refusal: string | null;
}

/**
 * Scores the pairs and builds the weekend's lists. Refuses when no pair could
 * be read (the earlier crypto plans stand rather than vanish), or when the
 * newest stored lists are older than the last trading day: re-dating those
 * would hide that a session's scan never ran.
 */
export async function runWeekendCryptoScan(
  service: SupabaseClient,
  thresholds: UniverseThresholds,
  modelVersion: number | null,
  now: Date = new Date(),
  scan: typeof scanEveryChart = scanEveryChart,
): Promise<WeekendCryptoScan> {
  const scanDate = etDateKey(now);
  const scans = await scan(CRYPTO_UNIVERSE, "crypto", thresholds);
  const bullish = cryptoBuyList(scans);
  const refuse = (refusal: string): WeekendCryptoScan => ({ scanDate, scans, bullish, rows: [], refusal });
  if (scans.every((r) => r.error)) return refuse("no crypto pair was read; the earlier lists stand");

  // Read after the scan, so a manual refresh that landed meanwhile is carried.
  const { data: latest, error: latestError } = await service
    .from("daily_scans")
    .select("scan_date")
    .lte("scan_date", scanDate)
    .order("scan_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestError) return refuse(`stored lists not read: ${describeDbError(latestError)}`);
  const from = (latest as { scan_date: string } | null)?.scan_date ?? null;
  if (!from || from < lastTradingDayBefore(scanDate)) {
    return refuse(`the newest stored lists (${from ?? "none"}) are older than the last session; they are not re-dated`);
  }
  const { data: stored, error } = await service.from("daily_scans").select("*").eq("scan_date", from);
  if (error) return refuse(`stored lists not read: ${describeDbError(error)}`);

  const unread = new Set(scans.filter((r) => r.error).map((r) => r.symbol));
  const rows = mergeWeekendRows(scanDate, (stored ?? []) as StoredRow[], buildScanRows(scanDate, "bullish", bullish, modelVersion), unread);
  return { scanDate, scans, bullish, rows, refusal: null };
}
