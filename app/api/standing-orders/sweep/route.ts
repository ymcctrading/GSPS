/**
 * GSPS — /api/standing-orders/sweep
 *
 * Sends each standing order through placement once a bar confirms its entry
 * (lib/trade/standing-orders.ts), ends those past their close or called off
 * by a close through the stop, and tells the member about each ending on the
 * bell and by push (`deliverKeyNotice`, "Your trade": the member's own order,
 * a statement of what happened, never "act now" wording, so the intraday
 * alert freshness check does not apply). Scheduled by pg_cron after each
 * closed 15-minute bar (migration 0175). Bearer-secret auth like every other
 * scheduled route.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { placeSimulatedOrder } from "@/lib/trade/place-order";
import { deliverKeyNotice } from "@/lib/notifications/keyNotice";
import { runStandingOrderSweep } from "@/lib/trade/standing-orders";

export const maxDuration = 60;

async function handle(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    console.error("standing-orders/sweep: CRON_SECRET is not set — the sweep cannot run");
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const service = createServiceClient();
  try {
    const counts = await runStandingOrderSweep(service, {
      place: placeSimulatedOrder,
      notify: (profileId, notice) => deliverKeyNotice(profileId, notice, service),
    });
    return NextResponse.json({ ok: true, ...counts });
  } catch (err) {
    console.error("standing-orders/sweep failed:", err);
    return NextResponse.json({ error: "Could not read the standing orders" }, { status: 503 });
  }
}

export const GET = handle;
export const POST = handle;
