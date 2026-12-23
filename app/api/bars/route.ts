import { NextRequest, NextResponse } from "next/server";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { getMarketDataProvider } from "@/lib/data/provider";
import { TF_LOOKBACK_DAYS, TF_MAX_BARS, isTimeframe } from "@/lib/timeframe";
import { barsQueryEnd, resolveFeedPolicy } from "@/lib/data/timeliness";

// See app/api/scan/route.ts's comment on this same constant — without it,
// this route (the chart's own data source, polled on every timeframe
// switch) falls back to Vercel's 10s Hobby default instead of the 60s
// ceiling every other market-data route already opts into. A single-symbol
// fetch is normally fast, but the shared per-provider rate limiter
// (lib/data/http.ts) can queue this request behind whatever a concurrent
// market-scan or another chart tab is already doing, and 3 retries with
// backoff on a 429/5xx alone can exceed 10s.
export const maxDuration = 60;

// A feed with no delay (crypto, a verified real-time equity feed) is served
// stale for less long.
const BARS_CACHE_CONTROL = "public, s-maxage=15, stale-while-revalidate=60";
const LIVE_BARS_CACHE_CONTROL = "public, s-maxage=15, stale-while-revalidate=15";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get("symbol");
  const timeframe = searchParams.get("timeframe") ?? "1Day";

  if (!symbol) {
    return NextResponse.json({ error: "Missing 'symbol'" }, { status: 400 });
  }
  if (!isTimeframe(timeframe)) {
    return NextResponse.json({ error: `Invalid timeframe '${timeframe}'` }, { status: 400 });
  }

  const provider = getMarketDataProvider();
  const assetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
  const start = new Date(Date.now() - TF_LOOKBACK_DAYS[timeframe] * 24 * 3600 * 1000);
  // The feed policy decides how recent the chart may reach (`barsQueryEnd`):
  // up to now on a verified real-time feed, crypto and synthetic data (the
  // still-forming candle is shown, as a chart should); the delay plus a minute
  // back on a delayed feed (owner, 2026-12-23: lift the 16-minute hold).
  const delayMs = resolveFeedPolicy({ assetClass, isLive: provider.isLive, source: provider.name }).contractualDelayMs;
  const end = barsQueryEnd({ assetClass, isLive: provider.isLive, source: provider.name });

  try {
    // Extended hours: pre-market and after-hours prints on the free IEX feed
    // used to be dropped entirely, so a candle only ever appeared once the
    // regular 9:30 ET session opened. Requesting them here (sub-daily
    // timeframes only — see supportsExtendedHours in lib/data/alpaca.ts)
    // carries the same feed delay as the rest of this route's data (the `end`
    // cutoff above), just no longer withholds the bars once they exist.
    const bars = await provider.fetchBars(
      symbol,
      timeframe,
      start,
      end,
      assetClass,
      TF_MAX_BARS[timeframe],
      true,
    );
    return NextResponse.json(
      {
        symbol: symbol.toUpperCase(),
        timeframe,
        assetClass,
        bars,
        source: provider.name,
        // The delay the window above applied, so the chart says how fresh it is.
        feedDelayMs: delayMs,
      },
      // The same bars for every caller, so Vercel's CDN may answer a repeat
      // (another member, another tab, a timeframe switched back) without
      // running this function: fresh for the bar cache's own 15 s, then served
      // stale for up to a minute while one request refreshes it (Q2 "Scale
      // safely", 2026-10-22). Errors carry no cache header, and an empty
      // answer (a vendor hiccup) is never stored.
      {
        headers: {
          "Cache-Control":
            bars.length === 0 ? "no-store" : delayMs === 0 ? LIVE_BARS_CACHE_CONTROL : BARS_CACHE_CONTROL,
        },
      },
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}
