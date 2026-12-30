/**
 * Records what became of each logged setup once its session is over
 * (`outcome.ts` decides; this reads the bars and writes the row). Off every
 * person's path (`/api/nine-point/results`). Says only how many rows were
 * settled: the results are read once, when the forward test is due.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Bar } from "@/lib/types";
import { getMarketDataProvider, type MarketDataProvider } from "@/lib/data/provider";
import { etInstant, sessionCloseAt } from "@/lib/data/timeliness";
import { etDateKey } from "@/lib/market/session";
import { FEED_GAP_RETRY_DAYS, feedGapMayClose } from "@/lib/shadow/evaluate";
import { shadowSessionComplete } from "@/lib/shadow/session";
import { MARKET_FUND, scoreNineRows } from "@/lib/scoring/nine/fill";
import { nineFill, nineWalks, type NineFill } from "@/lib/scoring/nine/outcome";
import { NINE_TABLE, OPEN_MINUTES, type NinePhase } from "@/lib/scoring/nine/record";

const DAY_MS = 86_400_000;
/** Stocks read at a time: a session of one-minute bars for each fits one page of the feed. */
const BATCH = 25;
/** Rows a pass settles at most, to bound its memory; see `ROWS_PER_PASS` (`fill.ts`). */
export const RESULTS_PER_PASS = 100;
/** Calendar days before the session read for a crossing still to be made, as live reads them. */
const PRIOR_DAYS = 4;
/** Calendar days of daily bars: the 14-session range and the last year's highs. */
const DAILY_DAYS = 400;
/** Monthly bars reach back to here for the all-time high. */
const MONTHLY_FROM = new Date("2016-01-01T00:00:00Z");

interface DueRow {
  session_date: string;
  symbol: string;
  phase: NinePhase;
  scanned_at: string;
  entry: number | string;
  stop_loss: number | string;
  take_profit_1: number | string;
  master_profit: number | string | null;
  indication_shown: boolean;
}

const COLUMNS = "session_date, symbol, phase, scanned_at, entry, stop_loss, take_profit_1, master_profit, indication_shown";

/** Bars of the regular session that opened at or after `from`. */
export function sessionBarsFrom(bars: readonly Bar[], sessionDay: string, from: number): Bar[] {
  const open = Math.max(from, etInstant(sessionDay, OPEN_MINUTES).getTime());
  const close = sessionCloseAt(sessionDay).getTime();
  return bars.filter((b) => Date.parse(b.t) >= open && Date.parse(b.t) < close);
}

/** Points for the setups that first appeared during a session, once it is over. */
export async function scoreIntradayRows(
  service: SupabaseClient,
  now: Date,
  deadline: number,
  provider: MarketDataProvider = getMarketDataProvider(),
): Promise<number> {
  const { data, error } = await service
    .from(NINE_TABLE)
    .select("session_date")
    .eq("phase", "intraday")
    .is("scored_at", null)
    .gte("session_date", etDateKey(new Date(now.getTime() - FEED_GAP_RETRY_DAYS * DAY_MS)))
    .lte("session_date", etDateKey(now))
    .limit(1000);
  if (error) throw new Error(`rows not read: ${error.message}`);
  let scored = 0;
  for (const session of [...new Set((data ?? []).map((r) => (r as { session_date: string }).session_date))].sort()) {
    if (Date.now() >= deadline) break;
    if (!shadowSessionComplete(session, MARKET_FUND, now)) continue;
    scored += (await scoreNineRows(service, session, "intraday", deadline, provider)).scored;
  }
  return scored;
}

/** Settles the rows whose session is over, until `deadline` (ms since epoch). */
export async function recordNineResults(
  service: SupabaseClient,
  now: Date,
  deadline: number,
  provider: MarketDataProvider = getMarketDataProvider(),
): Promise<{ settled: number; left: number }> {
  const { data, error } = await service
    .from(NINE_TABLE)
    .select(COLUMNS)
    .is("evaluated_at", null)
    .is("withdrawn_at", null)
    .lte("session_date", etDateKey(now))
    // Rows never looked at first, so ones waiting on the feed can't hold up the rest.
    .order("checked_at", { ascending: true, nullsFirst: true })
    .order("session_date")
    .order("symbol")
    .limit(1000);
  if (error) throw new Error(`rows not read: ${error.message}`);
  const due = ((data ?? []) as DueRow[]).filter((r) => shadowSessionComplete(r.session_date, r.symbol, now));
  const bySession = new Map<string, DueRow[]>();
  for (const r of due.slice(0, RESULTS_PER_PASS)) bySession.set(r.session_date, [...(bySession.get(r.session_date) ?? []), r]);
  let settled = 0;
  for (const [session, rows] of bySession) {
    for (let i = 0; i < rows.length && Date.now() < deadline; i += BATCH) {
      settled += await settleBatch(service, provider, session, rows.slice(i, i + BATCH), now);
    }
  }
  return { settled, left: due.length - settled };
}

async function settleBatch(service: SupabaseClient, provider: MarketDataProvider, session: string, rows: DueRow[], now: Date): Promise<number> {
  if (!provider.fetchBarsBatch) throw new Error("the feed has no batch read");
  const read = provider.fetchBarsBatch.bind(provider);
  const open = etInstant(session, OPEN_MINUTES);
  // The feed's window includes its end: stop before the first bar after the close.
  const last = new Date(sessionCloseAt(session).getTime() - 1);
  const midnight = new Date(`${session}T00:00:00Z`);
  const symbolsOf = (rs: readonly DueRow[]) => [...new Set(rs.map((r) => r.symbol))];
  const none = Promise.resolve(new Map<string, Bar[]>());

  const crossing = rows.filter((r) => !r.indication_shown);
  const [execution, prior] = await Promise.all([
    read(symbolsOf(rows), "15Min", open, last, "us_equity"),
    crossing.length > 0 ? read(symbolsOf(crossing), "15Min", new Date(midnight.getTime() - PRIOR_DAYS * DAY_MS), new Date(open.getTime() - 1), "us_equity") : none,
  ]);
  const fills = new Map<DueRow, NineFill | null>();
  const unread: DueRow[] = [];
  for (const row of rows) {
    const all = sessionBarsFrom(execution.get(row.symbol) ?? [], session, 0);
    if (all.length === 0) {
      unread.push(row);
      continue;
    }
    const scanned = Date.parse(row.scanned_at);
    fills.set(
      row,
      nineFill({
        entry: Number(row.entry),
        stop: Number(row.stop_loss),
        tp1: Number(row.take_profit_1),
        indicationShown: row.indication_shown,
        bars: all.filter((b) => Date.parse(b.t) >= scanned),
        // For a setup found during the session, its earlier bars are prior too.
        prior: [...(prior.get(row.symbol) ?? []), ...all.filter((b) => Date.parse(b.t) < scanned)],
      }),
    );
  }

  const filled = rows.filter((r) => fills.get(r));
  const dailyFor = symbolsOf([...filled, ...unread]);
  const [minutes, daily, monthly] = await Promise.all([
    filled.length > 0 ? read(symbolsOf(filled), "1Min", open, last, "us_equity") : none,
    dailyFor.length > 0 ? read(dailyFor, "1Day", new Date(midnight.getTime() - DAILY_DAYS * DAY_MS), null, "us_equity") : none,
    filled.length > 0 ? read(symbolsOf(filled), "1Month", MONTHLY_FROM, midnight, "us_equity") : none,
  ]);

  const at = now.toISOString();
  const written = await Promise.all(
    rows.map(async (row) => {
      const fill = fills.get(row);
      const days = daily.get(row.symbol) ?? [];
      let values: Record<string, unknown>;
      if (fill === null) {
        values = { result: "not_filled", evaluated_at: at };
      } else {
        const outcomes = fill
          ? nineWalks({
              sessionDay: session,
              fill,
              entry: Number(row.entry),
              stop: Number(row.stop_loss),
              tp1: Number(row.take_profit_1),
              mtp: row.master_profit === null ? null : Number(row.master_profit),
              minutes: sessionBarsFrom(minutes.get(row.symbol) ?? [], session, 0),
              daily: days,
              monthly: monthly.get(row.symbol) ?? [],
            })
          : null;
        if (outcomes && fill) {
          values = { result: outcomes.half.result, fill_price: fill.price, filled_at: fill.at, outcomes, evaluated_at: at };
        } else {
          // Bars missing: read again on a later pass while the feed may still bring them.
          values = feedGapMayClose(session, days, now) ? {} : { result: "no_data", evaluated_at: at };
        }
      }
      const { error } = await service
        .from(NINE_TABLE)
        .update({ ...values, checked_at: at })
        .eq("session_date", row.session_date)
        .eq("symbol", row.symbol)
        .eq("phase", row.phase);
      if (error) console.warn(`[nine-point] ${row.symbol} ${session} not written: ${error.message}`);
      return !error && "evaluated_at" in values;
    }),
  );
  return written.filter(Boolean).length;
}
