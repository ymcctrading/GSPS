/**
 * Whole-market volume on daily bars (owner, 2026-12-23).
 *
 * The free real-time stock feed is one exchange, which prints about 5% of a
 * large stock's shares (median of 832 stocks over 20 sessions to 2026-12-22;
 * 3% to 8% for nine in ten). Every rule that reads volume as an amount read
 * that slice as the whole: of those 832 stocks, 129 cleared the 500,000 shares
 * a day floor where 767 do on the whole market's volume, and turnover against
 * shares outstanding could not reach its thresholds.
 *
 * The same account may read the consolidated tape once it is 15 minutes old.
 * So a daily bar keeps the real-time feed's prices and takes the consolidated
 * tape's volume. Prices are deliberately left alone: only volume was wrong.
 *
 * Today's bar can't have a finished consolidated figure until the session has
 * closed and the 15 minutes have passed. Until then its one-exchange volume is
 * scaled by the stock's own recent share of the market (`SHARE_SESSIONS`), an
 * estimate that keeps today comparable with the sessions before it: the ratio
 * of today to the recent average is what it was when both came from one feed.
 *
 * A series is converted whole or not at all. With no consolidated read, or no
 * session on both feeds to measure the share from, every bar keeps the
 * one-exchange figure, so no average or ratio ever mixes the two. Weekly and
 * monthly bars stay on the one feed: volume summed from daily bars must never be
 * compared with theirs.
 */

import type { Bar } from "@/lib/types";
import { etDateKey } from "@/lib/market/session";
import { CONTRACTUAL_EQUITY_DELAY_MS, sessionCloseAt } from "@/lib/data/timeliness";

/**
 * How far behind now the consolidated tape may be read: the plan's 15 minutes
 * and one more. It holds back this volume read alone; the bars themselves still
 * end where `barsQueryEnd` says.
 */
export const CONSOLIDATED_DELAY_MS = CONTRACTUAL_EQUITY_DELAY_MS + 60_000;

/** Sessions the stock's share of the market is measured over, the liquidity floor's own 20. */
export const SHARE_SESSIONS = 20;

/** The latest moment a consolidated request may reach, or null when the window starts after it. */
export function consolidatedEnd(start: Date, end: Date | null, now: number): Date | null {
  const latest = Math.min(end ? end.getTime() : Infinity, now - CONSOLIDATED_DELAY_MS);
  return latest > start.getTime() ? new Date(latest) : null;
}

/** Whether today's consolidated volume is finished: 16 minutes past the session's close. */
export function todayFinal(now: number): boolean {
  return now >= sessionCloseAt(etDateKey(new Date(now))).getTime() + CONSOLIDATED_DELAY_MS;
}

/** One stock's finished consolidated sessions, packed [open in epoch ms, close, volume] so a year of the universe stays small. */
export type WholeSeries = Float64Array;

/**
 * Pack the sessions finished by `now`. Today's part-day bar is left out here,
 * at the door: a series can be kept past the close, and by then nothing in it
 * would tell a part-day volume from a whole one.
 */
export function packSeries(bars: readonly Bar[], now: number): WholeSeries {
  const today = etDateKey(new Date(now));
  const done = todayFinal(now) ? bars : bars.filter((b) => etDateKey(new Date(b.t)) < today);
  const out = new Float64Array(done.length * 3);
  done.forEach((b, i) => out.set([Date.parse(b.t), b.c, b.v], i * 3));
  return out;
}

/** Daily `bars` (oldest first) with the consolidated tape's volume; `bars` unchanged when it can't be read. */
export function withConsolidatedVolume(bars: Bar[], whole: WholeSeries | undefined): Bar[] {
  if (bars.length === 0 || !whole || whole.length === 0) return bars;
  // Both feeds stamp a day at New York midnight, so the stamps match exactly.
  const byOpen = new Map<number, number>();
  for (let i = 0; i < whole.length; i += 3) byOpen.set(whole[i], whole[i + 2]);

  const volumes = bars.map((b) => {
    const v = byOpen.get(Date.parse(b.t));
    return v != null && Number.isFinite(v) && v > 0 ? v : null;
  });

  let one = 0;
  let all = 0;
  for (let i = bars.length - 1, n = 0; i >= 0 && n < SHARE_SESSIONS; i--) {
    const v = volumes[i];
    if (v == null || !Number.isFinite(bars[i].v)) continue;
    one += bars[i].v;
    all += v;
    n++;
  }
  if (!(one > 0) || !(all > 0)) return bars;
  const scale = all / one;
  return bars.map((b, i) => ({ ...b, v: volumes[i] ?? Math.round(b.v * scale) }));
}

/** Numbers kept at once, about 16 MB: a year of the whole universe is under a third of it. */
const KEEP_MAX_VALUES = 2_000_000;
/** A kept close this far from the live one means the stock has split since it was read. */
const SPLIT_TOLERANCE = 0.1;
/** Read this much further back than asked, so windows a few hours apart (365 days, 365.25) share one read. */
export const KEEP_PAD_MS = 7 * 86_400_000;

/**
 * Consolidated sessions already read, so the second feed costs each stock two
 * reads a day (one before today's volume is final, one after) and not one a
 * scan: the account's 200 requests a minute are shared by everything.
 */
export class WholeSeriesCache {
  private readonly kept = new Map<string, { phase: string; from: number; series: WholeSeries }>();
  private values = 0;

  constructor(private readonly maxValues = KEEP_MAX_VALUES) {}

  private phase(now: number): string {
    return `${etDateKey(new Date(now))}:${todayFinal(now)}`;
  }

  /** Only a window that runs up to now, on today's symbols, can be reused. */
  static keeps(end: Date | null, now: number, asOf?: string): boolean {
    return !asOf && (end === null || end.getTime() >= now - CONSOLIDATED_DELAY_MS - 60_000);
  }

  get(symbol: string, start: Date, now: number): WholeSeries | undefined {
    const hit = this.kept.get(symbol);
    return hit && hit.phase === this.phase(now) && hit.from <= start.getTime() ? hit.series : undefined;
  }

  /** The last series read, however old: what a failed read falls back to. Its missing sessions are scaled. */
  last(symbol: string): WholeSeries | undefined {
    return this.kept.get(symbol)?.series;
  }

  set(symbol: string, from: Date, now: number, series: WholeSeries): void {
    if (series.length === 0) return;
    this.values += series.length - (this.kept.get(symbol)?.series.length ?? 0);
    if (this.values > this.maxValues) {
      this.kept.clear();
      this.values = series.length;
    }
    this.kept.set(symbol, { phase: this.phase(now), from: from.getTime(), series });
  }

  clear(): void {
    this.kept.clear();
    this.values = 0;
  }
}

/**
 * Whether a kept series is still in the live bars' units. Alpaca restates a
 * stock's history when it splits, so the newest session both hold must close at
 * about the same price. With no session in common there is nothing to compare.
 */
export function sameUnits(bars: readonly Bar[], series: WholeSeries): boolean {
  const closes = new Map<number, number>();
  for (let i = 0; i < series.length; i += 3) closes.set(series[i], series[i + 1]);
  // Today's bar may still be moving, so the comparison is the last one before the newest.
  for (let i = bars.length - 2; i >= 0; i--) {
    const c = closes.get(Date.parse(bars[i].t));
    if (c != null && c > 0) return Math.abs(bars[i].c / c - 1) <= SPLIT_TOLERANCE;
  }
  return true;
}
