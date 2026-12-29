/**
 * GSPS — /api/automation/paper-stops
 *
 * The one-minute pass on the auto-trader's paper stock buys (migration 0178, `gsps-paper-stops`):
 * raises each trade's stop as it gains and closes the ones that came back to
 * it (`lib/trade/exit-manager-sim.ts#managePaperStockStops`). Reads nothing
 * outside the regular session. Paper only: it never talks to a broker.
 * Bearer-secret auth like the other scheduled routes.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { managePaperStockStops } from "@/lib/trade/exit-manager-sim";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("automation/paper-stops: CRON_SECRET is not set; the scheduled run cannot execute");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const r = await managePaperStockStops(createServiceClient() as unknown as Parameters<typeof managePaperStockStops>[0]);
  if (r.errors.length > 0) console.error(`automation/paper-stops: ${r.errors.join("; ")}`);
  return NextResponse.json({ ...r, elapsedMs: Date.now() - started });
}
