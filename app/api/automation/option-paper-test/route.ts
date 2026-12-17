/**
 * GSPS — /api/automation/option-paper-test
 *
 * The scheduled pass of the owner's paper-only option test, EXP-OPT v2
 * (`lib/brokers/option-paper-test.ts`). Called by pg_cron about every 30
 * minutes on weekdays (migration 0170), with the same `Authorization: Bearer
 * CRON_SECRET` convention as the other scheduled routes. Paper keys only: the
 * runner refuses any other account, does nothing until its pre-registration is
 * frozen in code, and honours the kill switch.
 *
 * Its own route (not a slice of the portfolio manager's run) so the test's
 * reads fit inside the 60-second budget without taking time from that run.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { envCreds } from "@/lib/brokers/alpaca";
import { readClock } from "@/lib/brokers/paper-mirror";
import { runOptionPaperV2 } from "@/lib/brokers/option-paper-test";

export const maxDuration = 60;
/** Engineering choice: the runner stops starting new work after this, leaving room to finish a step and answer. */
const RUN_BUDGET_MS = 45_000;

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const creds = envCreds("paper");
  if (!creds || creds.mode !== "paper") return NextResponse.json({ ok: false, notes: ["no paper keys"] });
  const clock = await readClock(creds);
  if (!clock.isOpen) return NextResponse.json({ ok: true, notes: ["market closed (broker clock)"] });
  const supabase = createServiceClient();
  const result = await runOptionPaperV2(supabase as unknown as Parameters<typeof runOptionPaperV2>[0], creds, Date.now(), started + RUN_BUDGET_MS).catch(
    (err: unknown) => ({ placed: 0, notes: [] as string[], errors: [err instanceof Error ? err.message : String(err)] }),
  );
  if (result.errors.length) console.error(`automation/option-paper-test: ${result.errors.join("; ")}`);
  return NextResponse.json({ ok: result.errors.length === 0, ...result, elapsedMs: Date.now() - started });
}
