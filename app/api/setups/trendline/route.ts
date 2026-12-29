/**
 * GSPS — /api/setups/trendline?pass=session|nightly: the scheduled passes that
 * find the trendline break setups and carry them forward
 * (lib/setups/trendline/jobs.ts; migrations 0182 and 0183). Off every member's path:
 * nobody waits on it, and it places no order.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { getMarketDataProvider } from "@/lib/data/provider";
import { MARKET_DATA_UNAVAILABLE, syntheticDataRefusal } from "@/lib/data/feed-mode";
import { LARGE_CAP_UNIVERSE } from "@/lib/scan/large-cap-universe";
import { inBackgroundLane } from "@/lib/data/http";
import { runNightlyPass, runSessionPass, type PassResult } from "@/lib/setups/trendline/jobs";

// The evening pass waits its turn in the background lane (48 s measured), and no member waits on it.
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const pass = req.nextUrl.searchParams.get("pass");
  if (pass !== "session" && pass !== "nightly") return NextResponse.json({ error: "pass must be session or nightly" }, { status: 400 });
  const provider = getMarketDataProvider();
  if (syntheticDataRefusal("find trendline break setups", provider)) {
    return NextResponse.json({ error: MARKET_DATA_UNAVAILABLE, code: "synthetic_market_data" }, { status: 503 });
  }
  if (!provider.fetchBarsBatch) return NextResponse.json({ error: "The market data provider has no batched bars." }, { status: 503 });
  const started = Date.now();
  const now = new Date();
  try {
    const db = createServiceClient();
    // In the background lane: a member's own read never waits behind this one.
    const result = await inBackgroundLane<PassResult>(() =>
      pass === "session" ? runSessionPass(db, provider, now) : runNightlyPass(db, provider, LARGE_CAP_UNIVERSE, now),
    );
    if (result.held.length > 0) console.warn(`[trendline] ${pass}: ${result.held.length} held, first ${result.held.slice(0, 5).join("; ")}`);
    const ms = Date.now() - started;
    console.log(`[trendline] ${pass} ${result.day ?? "idle"}: ${result.live} live, ${result.moved} moved, ${result.confirmed} confirmed, ${ms} ms`);
    return NextResponse.json({ ...result, held: result.held.length, ms });
  } catch (err) {
    console.error(`[trendline] ${pass} failed: ${String(err)}`);
    return NextResponse.json({ error: "The trendline pass failed." }, { status: 500 });
  }
}
