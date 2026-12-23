/**
 * GSPS — /api/indicators
 * Calculates technical indicators (MACD, RSI) for a given symbol and timeframe
 */

import { NextRequest, NextResponse } from "next/server";
import { getMarketDataProvider } from "@/lib/data/provider";
import { calculateMACD, calculateRSI } from "@/lib/analysis/indicators";
import { isCryptoSymbol } from "@/lib/data/alpaca";
import { TF_LOOKBACK_DAYS, TF_MAX_BARS, parseTimeframe } from "@/lib/timeframe";
import { barsQueryEnd } from "@/lib/data/timeliness";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get("symbol");
  // Callers pass shorthand ("5m"); resolve it to a real timeframe so the bars
  // behind MACD/RSI cover the interval the response claims.
  const timeframe = parseTimeframe(searchParams.get("timeframe"), "5Min");

  if (!symbol) {
    return NextResponse.json({ error: "Missing 'symbol'" }, { status: 400 });
  }

  const provider = getMarketDataProvider();
  const assetClass = isCryptoSymbol(symbol) ? "crypto" : "us_equity";
  const start = new Date(Date.now() - TF_LOOKBACK_DAYS[timeframe] * 24 * 3600 * 1000);
  const end = barsQueryEnd({ assetClass, isLive: provider.isLive, source: provider.name });

  try {
    const bars = await provider.fetchBars(
      symbol,
      timeframe,
      start,
      end,
      assetClass,
      TF_MAX_BARS[timeframe],
    );
    if (!bars || bars.length === 0) {
      return NextResponse.json({ error: "No bar data available" }, { status: 404 });
    }

    const closePrices = bars.map((b) => b.c);
    const timestamps = bars.map((b) => new Date(b.t).getTime() / 1000);

    const macd = calculateMACD(closePrices, timestamps);
    const rsi = calculateRSI(closePrices, timestamps);

    // Return only the most recent values for display
    const latestMACD = macd[macd.length - 1] || null;
    const latestRSI = rsi[rsi.length - 1] || null;

    return NextResponse.json({
      symbol: symbol.toUpperCase(),
      timeframe,
      macd: {
        current: latestMACD?.value ?? null,
        signal: latestMACD?.signal ?? null,
        histogram: latestMACD?.histogram ?? null,
      },
      rsi: {
        current: latestRSI?.value ?? null,
      },
      history: {
        macd: macd.slice(-50), // Last 50 values for charting
        rsi: rsi.slice(-50),
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}
