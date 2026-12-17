/**
 * GSPS — /api/automation/small-account-paper
 *
 * The scheduled pass of the owner's small-account SPY option test, EXP-OPT SA1
 * (`lib/brokers/small-account-paper.ts`). Called by pg_cron each minute on
 * weekdays (migration 0171), with the same `Authorization: Bearer CRON_SECRET`
 * convention as the other scheduled routes. Paper keys only: the runner
 * refuses any other account, does nothing until its pre-registration hash is
 * in code, and honours the kill switch.
 */

import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { isCronAuthorized } from "@/lib/cron-auth";
import { envCreds } from "@/lib/brokers/alpaca";
import { readClock } from "@/lib/brokers/paper-mirror";
import { runSmallAccountPaper, saCreds } from "@/lib/brokers/small-account-paper";

export const maxDuration = 60;
/** Engineering choice: the runner stops starting new work after this, leaving room to finish a step and answer. */
const RUN_BUDGET_MS = 40_000;

export async function GET(req: NextRequest) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured on this deployment" }, { status: 503 });
  }
  if (!isCronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const { creds, own } = saCreds(envCreds("paper"));
  if (!creds || creds.mode !== "paper") return NextResponse.json({ ok: false, notes: ["no paper keys"] });
  const clock = await readClock(creds);
  if (!clock.isOpen) return NextResponse.json({ ok: true, notes: ["market closed (broker clock)"] });
  const supabase = createServiceClient();
  const result = await runSmallAccountPaper(supabase as unknown as Parameters<typeof runSmallAccountPaper>[0], creds, own, Date.now(), started + RUN_BUDGET_MS).catch(
    (err: unknown) => ({ placed: 0, notes: [] as string[], errors: [err instanceof Error ? err.message : String(err)] }),
  );
  if (result.errors.length) console.error(`automation/small-account-paper: ${result.errors.join("; ")}`);
  return NextResponse.json({ ok: result.errors.length === 0, ownAccount: own, ...result, elapsedMs: Date.now() - started });
}
