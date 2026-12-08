/**
 * GSPS — /api/webhooks/dispatch (scheduler only; migration 0162)
 *
 * Asked for by the database when a member with an active webhook gets a new
 * alert, and by the 15-minute safety net while a delivery is waiting. Sends
 * what is due (lib/webhooks/dispatch.ts).
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { runWebhookDispatch } from "@/lib/webhooks/dispatch";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const summary = await runWebhookDispatch(createServiceClient());
  if (summary.claimed > 0) console.log(`[webhooks] ${JSON.stringify(summary)} in ${Date.now() - startedAt}ms`);
  return NextResponse.json(summary);
}
