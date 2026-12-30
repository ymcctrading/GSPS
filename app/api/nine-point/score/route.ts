/**
 * GSPS — /api/nine-point/score
 *
 * Fills in the points of the setups logged for the next session, before it
 * opens (`lib/scoring/nine/fill.ts`; migration 0180). Off every person's path.
 * Returns row counts only. Bearer-secret auth like the other scheduled routes.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { getMarketDataProvider } from "@/lib/data/provider";
import { MARKET_DATA_UNAVAILABLE, syntheticDataRefusal } from "@/lib/data/feed-mode";
import { ninePhase } from "@/lib/scoring/nine/record";
import { MARKET_FUND, scoreNineRows } from "@/lib/scoring/nine/fill";

export const maxDuration = 60;
/** No new batch starts after this many ms. */
const DEADLINE_MS = 40_000;

export async function GET(req: NextRequest) {
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const { session, phase } = ninePhase(new Date(started).toISOString(), MARKET_FUND);
  if (phase !== "pre_open") return NextResponse.json({ skipped: "the session is open" });
  if (syntheticDataRefusal("score the nine-point log", getMarketDataProvider())) {
    return NextResponse.json({ error: MARKET_DATA_UNAVAILABLE, code: "synthetic_market_data" }, { status: 503 });
  }
  try {
    const out = await scoreNineRows(createServiceClient(), session, "pre_open", started + DEADLINE_MS);
    const ms = Date.now() - started;
    console.log(`[nine-point] score ${session}: ${out.scored} scored, ${out.left} left, ${out.failed} failed in ${ms}ms`);
    return NextResponse.json({ session, ...out, ms });
  } catch (err) {
    console.error(`[nine-point] score ${session} failed: ${err instanceof Error ? err.message : String(err)}`);
    return NextResponse.json({ error: "The rows were not scored" }, { status: 500 });
  }
}
