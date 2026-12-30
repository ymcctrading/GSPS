/**
 * GSPS — /api/nine-point/results
 *
 * After the close: scores the setups that first appeared during the session,
 * then records what became of every logged setup (`lib/scoring/nine/results.ts`;
 * migration 0180). Returns how many rows were settled, never what they came to:
 * the forward test is read once, when it is due. Bearer-secret auth like the
 * other scheduled routes.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { getMarketDataProvider } from "@/lib/data/provider";
import { MARKET_DATA_UNAVAILABLE, syntheticDataRefusal } from "@/lib/data/feed-mode";
import { recordNineResults, scoreIntradayRows } from "@/lib/scoring/nine/results";

export const maxDuration = 60;
/** The points stop starting new batches here, leaving the results their share. */
const SCORE_DEADLINE_MS = 15_000;
const DEADLINE_MS = 40_000;

export async function GET(req: NextRequest) {
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  if (syntheticDataRefusal("read the nine-point log's results", getMarketDataProvider())) {
    return NextResponse.json({ error: MARKET_DATA_UNAVAILABLE, code: "synthetic_market_data" }, { status: 503 });
  }
  const service = createServiceClient();
  const now = new Date(started);
  let scored = 0;
  try {
    scored = await scoreIntradayRows(service, now, started + SCORE_DEADLINE_MS);
  } catch (err) {
    // The results don't need the points; the next pass scores what is left.
    console.error(`[nine-point] intraday rows not scored: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const out = await recordNineResults(service, now, started + DEADLINE_MS);
    const ms = Date.now() - started;
    console.log(`[nine-point] results: ${scored} scored, ${out.settled} settled, ${out.left} left in ${ms}ms`);
    return NextResponse.json({ scored, ...out, ms });
  } catch (err) {
    console.error(`[nine-point] results failed: ${err instanceof Error ? err.message : String(err)}`);
    return NextResponse.json({ error: "The results were not recorded" }, { status: 500 });
  }
}
