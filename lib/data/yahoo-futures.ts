/**
 * Free futures prices, by contract month, for the private futures practice
 * accounts. Server only. About 15 minutes late.
 *
 * SWITCHED OFF by the owner on 2026-12-30: the provider's terms ask for its
 * permission before a program collects prices. Nothing may call `fetchMonth`
 * without his word. Another provider can stand in by returning the same
 * `FeedRows`.
 *
 * Months that have expired are no longer served, so a month's prices have to
 * be kept from before it expires.
 */

import type { ListedMonth } from "@/lib/futures/contractMonths";
import type { FeedDay, FeedHour, FeedRows } from "@/lib/futures/sessions";

const EXCHANGE: Record<string, string> = {
  ZB: "CBT", ZN: "CBT",
  SR3: "CME", "6E": "CME", "6S": "CME", "6B": "CME", "6J": "CME", "6C": "CME", ES: "CME",
  GC: "CMX", SI: "CMX", HG: "CMX",
  CL: "NYM", HO: "NYM", RB: "NYM",
  KC: "NYB", CC: "NYB", SB: "NYB", CT: "NYB",
};

/** Measured 2026-12-30 at 3:25 PM ET: quotes were 936 to 980 seconds old. Rounded up. */
export const FEED_DELAY_SECONDS = 20 * 60;
const TIMEOUT_MS = 15_000;

/** "warmup" reads two years, "update" the last few sessions. */
export type FeedSpan = "warmup" | "update";
const RANGES: Record<FeedSpan, { days: string; hours: string }> = {
  warmup: { days: "2y", hours: "2y" },
  update: { days: "1mo", hours: "5d" },
};

export function feedSymbol(month: ListedMonth): string {
  return `${month.symbol}${month.code}${String(month.year).slice(2)}.${EXCHANGE[month.symbol]}`;
}

interface ChartAnswer {
  chart?: {
    result?: {
      timestamp?: number[];
      indicators?: { quote?: Partial<Record<"open" | "high" | "low" | "close" | "volume", (number | null)[]>>[] };
    }[] | null;
  };
}

/** The answer's rows, without those that have no price. */
export function parseChart(answer: ChartAnswer): FeedHour[] {
  const result = answer.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  if (!result?.timestamp || !quote) return [];
  const rows: FeedHour[] = [];
  result.timestamp.forEach((time, i) => {
    const [open, high, low, close] = [quote.open?.[i], quote.high?.[i], quote.low?.[i], quote.close?.[i]];
    if (open == null || high == null || low == null || close == null) return;
    rows.push({ time, open, high, low, close, volume: quote.volume?.[i] ?? 0 });
  });
  return rows;
}

const newYorkDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });

/** Daily rows are stamped at an hour of their own New York day. */
export function toDays(rows: FeedHour[]): FeedDay[] {
  return rows.map(({ time, ...prices }) => ({ date: newYorkDay.format(new Date(time * 1000)), ...prices }));
}

async function readChart(symbol: string, interval: "1d" | "1h", range: string): Promise<FeedHour[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return []; // not listed yet, or expired
  if (!res.ok) throw new Error(`Futures prices for ${symbol}: HTTP ${res.status}`);
  return parseChart((await res.json()) as ChartAnswer);
}

/** One contract month. Two calls, one after the other, so only one answer is in memory at a time. */
export async function fetchMonth(month: ListedMonth, span: FeedSpan): Promise<FeedRows> {
  const symbol = feedSymbol(month);
  const days = toDays(await readChart(symbol, "1d", RANGES[span].days));
  const hours = await readChart(symbol, "1h", RANGES[span].hours);
  return { days, hours };
}
