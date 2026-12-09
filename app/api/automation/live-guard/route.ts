/**
 * GSPS — /api/automation/live-guard
 *
 * The one-minute watch on the live account's option loss caps (migration
 * 0166, `gsps-live-guard`): sells a contract at market once it has lost its
 * dollar cap (`lib/brokers/live-loss-guard.ts`). Does nothing, and reads
 * nothing from the broker, when no cap exists. Bearer-secret auth like the
 * other scheduled routes.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { guardLiveOptionLoss } from "@/lib/brokers/live-loss-guard";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("automation/live-guard: CRON_SECRET is not set; the scheduled run cannot execute");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const r = await guardLiveOptionLoss(createServiceClient() as unknown as Parameters<typeof guardLiveOptionLoss>[0]);
  if (r.errors.length > 0) console.error(`automation/live-guard: ${r.errors.join("; ")}`);
  return NextResponse.json(r);
}
