/**
 * GSPS — /api/scan-fanout
 *
 * Serves the scans' queued member fan-out (`lib/entitlements/fanout-queue.ts`):
 * visible results, monitors, alerts and the trade plans they create, for every
 * member, with this request's own budget instead of what a scan left over.
 * Called when there is work (migration 0158): the database requests this
 * route when a scan queues a job, and again at once when a call releases a
 * job with members still to serve (at most 6 times a job). A safety-net tick
 * (`gsps-scan-fanout-safety-net`, :10 :25 :40 :55 in scan hours) calls it
 * only when a live job is open and unclaimed, so a failed request is made up
 * within 15 minutes. Before 0158 it ran every 5 minutes (0143), and every
 * minute before that (0116-0118). Same bearer secret as every scheduled
 * route. A call with nothing pending reads one query and returns.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { WORKER_START_DEADLINE_MS, runFanOutQueue } from "@/lib/entitlements/fanout-queue";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const outcome = await runFanOutQueue(createServiceClient(), {
    deadlineAt: startedAt + WORKER_START_DEADLINE_MS,
  });
  if (outcome.jobsServed + outcome.jobsSuperseded + outcome.jobsExpired > 0) {
    console.log(`[scan-fanout] ${JSON.stringify(outcome)} in ${Date.now() - startedAt}ms`);
  }
  return NextResponse.json(outcome);
}
