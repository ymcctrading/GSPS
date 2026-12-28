/**
 * Currency pair history from OANDA, as the bars the scan reads.
 *
 * **Private to the owner.** The feed's licence is for the account holder's own
 * use: nothing read here may be shown to a member, written to a table a member
 * can read (`daily_scans` is one), or sent in an alert. So this is not wired
 * into `getMarketDataProvider()`, which every member's page reads through, and
 * `lib/__tests__/forex-private.test.ts` lists the only files that may import it.
 *
 * What a bar is:
 * - **Middle price** in `o h l c`, with the bid and the ask kept beside it: a
 *   buy fills on the ask and its stop on the bid, so a replay can charge the
 *   spread that was really quoted.
 * - **A day turns at 17:00 New York time** (`lib/market/fxSession.ts`). A daily
 *   bar carries its own trade date, not the evening it opened, because the scan
 *   reads a bar's day from the first ten characters of `t`.
 * - **Weeks and months are built from those days**, so every chart shares one
 *   calendar. The newest week or month may still be in progress, as it is from
 *   the stock feed; its days are all closed.
 * - **Closed bars only.** A bar still forming is never returned.
 * - `v` counts price updates, not currency traded: spot forex has no central
 *   volume. A reading that needs true volume can't be taken from it.
 */

import { fetchWithRetry, MarketDataError } from "@/lib/data/http";
import { normalizeOandaSymbol, OANDA_BASE, oandaHeaders } from "@/lib/data/oanda";
import { redactCredentials } from "@/lib/data/redact";
import { isForexPair } from "@/lib/instruments/spec";
import { fxDayClose, fxTradeDate } from "@/lib/market/fxSession";
import { TF_INTERVAL_MS } from "@/lib/timeframe";
import type { Bar, Timeframe } from "@/lib/types";

/** The seven most traded pairs against the dollar: an engineering choice, not the method's. */
export const FOREX_MAJORS: readonly string[] = Object.freeze([
  "EUR/USD",
  "USD/JPY",
  "GBP/USD",
  "USD/CHF",
  "AUD/USD",
  "USD/CAD",
  "NZD/USD",
]);

export interface Ohlc {
  o: number;
  h: number;
  l: number;
  c: number;
}

/** A bar at the middle price, with both sides of the spread. */
export interface ForexBar extends Bar {
  bid: Ohlc;
  ask: Ohlc;
}

interface RawSide {
  o: string;
  h: string;
  l: string;
  c: string;
}
interface RawCandle {
  time: string;
  complete: boolean;
  volume: number;
  mid?: RawSide;
  bid?: RawSide;
  ask?: RawSide;
}

const PROVIDER = "OANDA";
/** The most candles one request may ask for. */
const PAGE = 5000;
/** Far under the published 120 requests a second. */
const RATE_PER_MINUTE = 600;
const DAY_MS = 24 * 3600 * 1000;

/** The candle each timeframe is read from; weeks, months and years come from days. */
const GRANULARITY: Record<Timeframe, string> = {
  "1Year": "D",
  "1Month": "D",
  "1Week": "D",
  "1Day": "D",
  "4Hour": "H4",
  "2Hour": "H2",
  "1Hour": "H1",
  "15Min": "M15",
  "5Min": "M5",
  "1Min": "M1",
};

const bad = (message: string, status = 502) => new MarketDataError(message, { status, provider: PROVIDER });

function side(raw: RawSide | undefined, at: string): Ohlc {
  const out = { o: Number(raw?.o), h: Number(raw?.h), l: Number(raw?.l), c: Number(raw?.c) };
  // A gap would read as a price move, so a broken candle stops the read.
  if (![out.o, out.h, out.l, out.c].every((n) => Number.isFinite(n) && n > 0)) {
    throw bad(`${PROVIDER} sent a candle without a full price at ${at}`);
  }
  return out;
}

interface Candle extends ForexBar {
  ms: number;
  complete: boolean;
}

async function readPage(instrument: string, granularity: string, from: Date, first: boolean): Promise<Candle[]> {
  const url = new URL(`${OANDA_BASE}/instruments/${instrument}/candles`);
  url.searchParams.set("price", "MBA");
  url.searchParams.set("granularity", granularity);
  url.searchParams.set("from", from.toISOString());
  url.searchParams.set("count", String(PAGE));
  url.searchParams.set("includeFirst", String(first));
  // The feed's own defaults, sent so a change to them can't move a day.
  url.searchParams.set("dailyAlignment", "17");
  url.searchParams.set("alignmentTimezone", "America/New_York");

  let body: { candles?: RawCandle[] };
  try {
    const res = await fetchWithRetry(url, { headers: oandaHeaders(), cache: "no-store" }, { provider: PROVIDER, ratePerMinute: RATE_PER_MINUTE });
    body = (await res.json()) as { candles?: RawCandle[] };
  } catch (err) {
    // A failed request's text can carry the key it was sent with.
    const message = redactCredentials(err instanceof Error ? err.message : String(err));
    throw bad(message, err instanceof MarketDataError ? err.status : 502);
  }
  if (!Array.isArray(body.candles)) throw bad(`${PROVIDER} sent no candle list for ${instrument}`);

  return body.candles.map((c) => {
    // Nanoseconds on the wire; a Date holds milliseconds.
    const ms = Date.parse(String(c.time).replace(/(\.\d{3})\d+/, "$1"));
    if (!Number.isFinite(ms)) throw bad(`${PROVIDER} sent a candle without a time for ${instrument}`);
    const t = new Date(ms).toISOString();
    return {
      ms,
      complete: c.complete === true,
      t,
      ...side(c.mid, t),
      v: Number.isFinite(c.volume) ? c.volume : 0,
      bid: side(c.bid, t),
      ask: side(c.ask, t),
    };
  });
}

async function readCandles(instrument: string, granularity: string, from: Date, until: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let cursor = from;
  for (let first = true; cursor.getTime() < until; first = false) {
    const page = await readPage(instrument, granularity, cursor, first);
    const last = out.length ? out[out.length - 1].ms : -Infinity;
    const fresh = page.filter((c) => c.ms > last);
    out.push(...fresh);
    if (page.length < PAGE - 1 || fresh.length === 0) break;
    cursor = new Date(fresh[fresh.length - 1].ms);
  }
  return out;
}

const joinSide = (a: Ohlc, b: Ohlc): Ohlc => ({ o: a.o, h: Math.max(a.h, b.h), l: Math.min(a.l, b.l), c: b.c });

/** One bar per `YYYY-MM-DD` key, from bars in time order, stamped on that date. */
function rollUp<T extends ForexBar>(bars: readonly T[], keyOf: (b: T) => string): ForexBar[] {
  const out: { key: string; bar: ForexBar }[] = [];
  for (const b of bars) {
    const key = keyOf(b);
    const last = out[out.length - 1];
    if (last?.key === key) {
      last.bar = {
        t: last.bar.t,
        ...joinSide(last.bar, b),
        v: last.bar.v + b.v,
        bid: joinSide(last.bar.bid, b.bid),
        ask: joinSide(last.bar.ask, b.ask),
      };
    } else {
      // 05:00 UTC falls on the key's own date in New York and in UTC, all year.
      out.push({ key, bar: { t: `${key}T05:00:00.000Z`, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, bid: b.bid, ask: b.ask } });
    }
  }
  return out.map((x) => x.bar);
}

/** The Monday of a date's week, the first of its month, or of its year. */
function periodStart(dateKey: string, timeframe: "1Week" | "1Month" | "1Year"): string {
  if (timeframe === "1Month") return `${dateKey.slice(0, 7)}-01`;
  if (timeframe === "1Year") return `${dateKey.slice(0, 4)}-01-01`;
  const at = Date.parse(`${dateKey}T00:00:00Z`);
  return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
}

/** Weeks, months or years built from daily bars, the newest one perhaps still in progress. */
export function rollForexDays(days: readonly ForexBar[], timeframe: "1Week" | "1Month" | "1Year"): ForexBar[] {
  return rollUp(days, (d) => periodStart(d.t.slice(0, 10), timeframe));
}

/** How far before `start` to read, so the first bar returned is whole. */
const LEAD_DAYS: Partial<Record<Timeframe, number>> = { "1Day": 4, "1Week": 11, "1Month": 35, "1Year": 370 };

/**
 * A pair's closed bars stamped from `start` and closed by `end` (or by now).
 * Throws `MarketDataError` when the feed fails or sends a broken candle.
 */
export async function fetchForexBars(
  symbol: string,
  timeframe: Timeframe,
  start: Date,
  end: Date | null,
  now: Date = new Date(),
): Promise<ForexBar[]> {
  if (!isForexPair(symbol)) throw bad(`${symbol} is not a currency pair`, 404);
  const instrument = normalizeOandaSymbol(symbol);
  const until = Math.min(end?.getTime() ?? Infinity, now.getTime());
  const from = new Date(start.getTime() - (LEAD_DAYS[timeframe] ?? 0) * DAY_MS);
  const candles = await readCandles(instrument, GRANULARITY[timeframe], from, until);

  let bars: ForexBar[];
  if (GRANULARITY[timeframe] === "D") {
    const dateOf = (c: Candle) => fxTradeDate(new Date(c.ms));
    const open = new Set(candles.filter((c) => !c.complete).map(dateOf));
    const days = rollUp(
      // A candle that opens in the closed weekend belongs to Monday's bar.
      candles.filter((c) => !open.has(dateOf(c)) && fxDayClose(dateOf(c)).getTime() <= until),
      dateOf,
    );
    bars = timeframe === "1Day" ? days : rollForexDays(days, timeframe as "1Week" | "1Month" | "1Year");
  } else {
    bars = candles
      .filter((c) => c.complete && c.ms + TF_INTERVAL_MS[timeframe] <= until)
      .map(({ t, o, h, l, c, v, bid, ask }) => ({ t, o, h, l, c, v, bid, ask }));
  }
  return bars.filter((b) => Date.parse(b.t) >= start.getTime());
}
