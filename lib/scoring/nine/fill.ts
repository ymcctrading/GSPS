/**
 * Fills in the nine points of the setups logged for a session
 * (`record.ts`), before that session opens, off every person's path
 * (`/api/nine-point/score`). A pre-open row not scored by the open stays
 * unscored and is never counted; an intraday row is scored after the close,
 * from the same completed sessions.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { getMarketDataProvider, type MarketDataProvider } from "@/lib/data/provider";
import { etDateKey, etParts } from "@/lib/market/session";
import { shadowSessionComplete } from "@/lib/shadow/session";
import { LARGE_CAP_UNIVERSE } from "@/lib/scan/large-cap-universe";
import { NINE_TABLE, OPEN_MINUTES, type NinePhase } from "@/lib/scoring/nine/record";
import { ninePointScore, readNinePoints, type StrengthPeers } from "@/lib/scoring/nine/points";
import { nineVerdict, type Reach } from "@/lib/scoring/nine/setup";

/** The Dow fund, the market of point 1. */
export const MARKET_FUND = "DIA";
/** Stocks read at a time, so six years of daily bars fit the server's memory. */
const BATCH = 15;
/**
 * Rows a pass scores at most. The feed's reads stay in memory for 15 seconds
 * (`lib/data/http.ts`), so this is what caps a pass at about 40 MB; the timer
 * runs often enough to cover the night's list.
 */
export const ROWS_PER_PASS = 75;
/** Calendar years of daily bars before the session's own: five of yearly extremes and one to stand on. */
const HISTORY_YEARS = 6;
/**
 * Whether the feed's daily volume is the whole market's. Point 6 scores 0
 * until it is; set true in the change that follows PR #761's release.
 */
export const WHOLE_MARKET_VOLUME = false;

export interface NineLogRow {
  session_date: string;
  symbol: string;
  phase: NinePhase;
  scanned_at: string;
  scored_at: string | null;
  reach: Reach | null;
  level_price: number | string;
  level_since: string | null;
  level_crossed: boolean;
  indication_shown: boolean;
  tp1_beyond_risk: boolean;
  holds: string[];
}

const COLUMNS =
  "session_date, symbol, phase, scanned_at, scored_at, reach, level_price, level_since, level_crossed, indication_shown, tp1_beyond_risk, holds";

const day = (date: string) => new Date(`${date}T00:00:00Z`);

/** How long one read of the scan's strength serves: the night's pass to the open, about 6 hours, and the evening's. */
const PEERS_KEPT_MS = 12 * 3600_000;
let kept: { sessionDay: string; at: number; peers: StrengthPeers } | null = null;

/**
 * `readPeers`, kept for the session it was read for: it is about 50 requests of
 * the feed's 200 a minute, and nothing in it changes until the next close.
 */
async function peersFor(provider: MarketDataProvider, sessionDay: string): Promise<StrengthPeers> {
  if (kept && kept.sessionDay === sessionDay && Date.now() - kept.at < PEERS_KEPT_MS) return kept.peers;
  const peers = await readPeers(provider, sessionDay);
  // A thin read is used, never kept.
  if (peers.size >= LARGE_CAP_UNIVERSE.length * 0.9) kept = { sessionDay, at: Date.now(), peers };
  return peers;
}

/** Each scanned stock's last close divided by last calendar year's high (table row 9). */
export async function readPeers(provider: MarketDataProvider, sessionDay: string): Promise<StrengthPeers> {
  if (!provider.fetchBarsBatch) throw new Error("the feed has no batch read");
  const year = Number(sessionDay.slice(0, 4));
  const end = day(sessionDay);
  const [months, days] = await Promise.all([
    provider.fetchBarsBatch(LARGE_CAP_UNIVERSE, "1Month", day(`${year - 1}-01-01`), end, "us_equity"),
    provider.fetchBarsBatch(LARGE_CAP_UNIVERSE, "1Day", new Date(end.getTime() - 10 * 86_400_000), end, "us_equity"),
  ]);
  const out = new Map<string, number>();
  for (const symbol of LARGE_CAP_UNIVERSE) {
    const highs = (months.get(symbol) ?? []).filter((b) => b.t.slice(0, 4) === String(year - 1)).map((b) => b.h);
    const close = (days.get(symbol) ?? []).filter((b) => b.t.slice(0, 10) < sessionDay).at(-1)?.c;
    const high = Math.max(...highs);
    if (close && close > 0 && Number.isFinite(high) && high > 0) out.set(symbol, close / high);
  }
  return out;
}

/** Points, score and verdict for one logged row. Pure. */
export function scoreNineRow(row: NineLogRow, daily: readonly Bar[], market: readonly Bar[], peers: StrengthPeers) {
  const points = readNinePoints({
    symbol: row.symbol,
    sessionDay: row.session_date,
    daily,
    market,
    level: { price: Number(row.level_price), since: row.level_since, crossed: row.level_crossed },
    peers,
    wholeMarketVolume: WHOLE_MARKET_VOLUME,
  });
  const score = ninePointScore(points);
  const verdict = nineVerdict(score, {
    reach: row.reach,
    indicationShown: row.indication_shown,
    tp1BeyondRisk: row.tp1_beyond_risk,
    holds: row.holds,
  });
  return { points, score, verdict };
}

/** Whether a row may be scored now: a pre-open row before its open, an intraday row after its close. */
export function mayScore(row: Pick<NineLogRow, "session_date" | "symbol" | "phase">, now: Date): boolean {
  if (row.phase === "intraday") return shadowSessionComplete(row.session_date, row.symbol, now);
  const today = etDateKey(now);
  return row.session_date > today || (row.session_date === today && etParts(now).minutes < OPEN_MINUTES);
}

/** Scores up to `ROWS_PER_PASS` of the session's rows not scored since they were last scanned, until `deadline` (ms since epoch). */
export async function scoreNineRows(
  service: SupabaseClient,
  sessionDay: string,
  phase: NinePhase,
  deadline: number,
  provider: MarketDataProvider = getMarketDataProvider(),
): Promise<{ scored: number; left: number; failed: number }> {
  const { data, error } = await service
    .from(NINE_TABLE)
    .select(COLUMNS)
    .eq("session_date", sessionDay)
    .eq("phase", phase)
    .is("withdrawn_at", null)
    .order("symbol")
    .limit(1000);
  if (error) throw new Error(`rows not read: ${error.message}`);
  const due = ((data ?? []) as NineLogRow[]).filter((r) => !r.scored_at || Date.parse(r.scored_at) < Date.parse(r.scanned_at));
  const out = { scored: 0, left: due.length, failed: 0 };
  if (due.length === 0 || !mayScore(due[0], new Date())) return out;
  if (!provider.fetchBarsBatch) throw new Error("the feed has no batch read");

  const end = day(sessionDay);
  const start = day(`${Number(sessionDay.slice(0, 4)) - HISTORY_YEARS}-01-01`);
  const [peers, market] = await Promise.all([
    peersFor(provider, sessionDay),
    provider.fetchBars(MARKET_FUND, "1Day", new Date(end.getTime() - 400 * 86_400_000), end, "us_equity"),
  ]);
  const pass = due.slice(0, ROWS_PER_PASS);
  for (let i = 0; i < pass.length && Date.now() < deadline; i += BATCH) {
    const batch = pass.slice(i, i + BATCH);
    const bars = await provider.fetchBarsBatch(batch.map((r) => r.symbol), "1Day", start, end, "us_equity");
    await Promise.all(
      batch.map(async (row) => {
        const daily = bars.get(row.symbol) ?? [];
        // No bars is a failed read, tried again on the next pass, not a score of 0.
        if (daily.length === 0) return void out.failed++;
        const now = new Date();
        if (!mayScore(row, now)) return;
        const { points, score, verdict } = scoreNineRow(row, daily, market, peers);
        // Only the scan it was read from: a refresh in between is scored next pass.
        const { data: done, error: writeError } = await service
          .from(NINE_TABLE)
          .update({ points, score, verdict, scored_at: now.toISOString() })
          .eq("session_date", row.session_date)
          .eq("symbol", row.symbol)
          .eq("phase", row.phase)
          .eq("scanned_at", row.scanned_at)
          .select("symbol");
        if (writeError) return void out.failed++;
        out.scored += (done ?? []).length;
      }),
    );
  }
  out.left = due.length - out.scored;
  return out;
}
